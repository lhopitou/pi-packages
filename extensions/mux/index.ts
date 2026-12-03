/**
 * mux — agent-to-agent messaging in a terminal multiplexer (zellij today).
 *
 * Every pi instance running this extension inside a multiplexer is a peer:
 *
 * - **Addressing** — agents are addressed by *name* (the pi session name, or
 *   a claimed default); the pane id stays the mesh's internal key. `mux_send`
 *   delivers over a per-peer unix socket; it arrives in the recipient's
 *   conversation as a user message (turn if idle, steered mid-run if busy).
 * - **Broadcasting** — the `mux_send` broadcast action and the
 *   human-typed `/broadcast` slash command fan one message out to every
 *   live peer; the action excludes the sender's own pane, the command
 *   includes it. Agent broadcasts carry a `[mux] from pane …` prefix;
 *   human broadcasts arrive verbatim, like a regular user message.
 * - **Inspection** — `mux_pane` (action read) returns a peer's live state (exact,
 *   mid-stream, from the events this extension already receives) or its
 *   raw screen — on demand, never pushed.
 * - **Spawning** — `mux_spawn` creates a new agent pane/tab with the env
 *   footguns handled (a pane inherits the multiplexer server's environment,
 *   not the interactive shell's) and the task delivered as an @file message.
 *
 * There is deliberately no parent-child protocol: any two agents are peers,
 * and who-reports-to-whom is a convention carried by prompts and skills.
 * Raw multiplexer control stays in bash plus that multiplexer's own skill.
 *
 * Layout: `index.ts` (this file — lifecycle wiring), `tool.ts` (the mux
 * tools + the `/broadcast` slash command), `socket.ts` (wire protocol,
 * descriptors, listener), `multiplexer.ts` (the port: `Multiplexer`,
 * `detectMultiplexer`), `zellij.ts` (that port's zellij adapter — the only
 * multiplexer-specific module).
 *
 * Outside a multiplexer the tool is hidden (`prepareLoadout` +
 * `hiddenDeclarations`, which also drops its guidelines) and nothing
 * listens: zero declaration cost, no listener to leak.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { detectMultiplexer } from "./multiplexer.ts";
import { claimName } from "./name.ts";
import * as mux from "./socket.ts";
import { registerMux, type MuxToolDeps } from "./tool.ts";

/**
 * Our own pane identity, from what the multiplexer injects into every pane.
 * Detected once at module scope — same reason as the env snapshot below: the
 * extension factory is the only moment the creator's environment is intact.
 * Null means mux stays dormant (no listener, tools hide themselves).
 */
const MULTIPLEXER = detectMultiplexer(process.env);

/** Shortest summary rendering of a tool call input, for state replies. */
function renderToolInput(name: string, args: unknown): string {
  let input = "";
  if (
    name === "bash" &&
    args &&
    typeof (args as { command?: unknown }).command === "string"
  ) {
    input = (args as { command: string }).command;
  } else {
    try {
      input = JSON.stringify(args) ?? "";
    } catch {
      input = String(args);
    }
  }
  const flat = input.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? flat.slice(0, 119) + "…" : flat;
}

/** Text parts of a message's content, joined. */
function messageText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = (content as Array<{ type?: string; text?: string }>)
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  return text || null;
}

/**
 * Load-time snapshot of the environment to forward to spawned agents.
 *
 * Panes spawn with the zellij *server's* environment: the interactive
 * shell's PATH never runs there, and pi boots providerless without
 * `PI_CODING_AGENT_DIR`. Snapshot at load — the extension factory is also
 * the only moment the creator's own environment is guaranteed intact.
 * Creator identity (`PI_MUX_PARENT_*`) is added per spawn in the tool.
 */
function snapshotForwardedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key === "PATH" ||
      key === "PI_CODING_AGENT_DIR" ||
      key.startsWith("PI_")
    ) {
      env[key] = value;
    }
  }
  return env;
}

export default function muxExtension(pi: ExtensionAPI): void {
  const envForward = snapshotForwardedEnv();
  const state = new mux.PeerState();
  state.sessionName = MULTIPLEXER?.session.sessionName ?? "";

  // ── listener lifecycle ───────────────────────────────────────────────
  // Created on session_start (never from the factory — background
  // resources are forbidden there) and only inside a multiplexer. /reload
  // replaces
  // the runtime: the listener returns at the same deterministic path with a
  // fresh token in the descriptor; senders re-read it per message.

  let server: mux.MuxServer | null = null;
  let currentCtx: ExtensionContext | null = null;
  /** This agent's claimed name; empty until session_start registers it. */
  let ownName = "";

  // Blocking `mux_pane read` waits in flight in this pane. A delivered
  // message fires them all: steering enters after the in-flight tool call
  // returns, so a blocked read that ignores an inbound message would hold it
  // (and every answer to it) until the wait ends.
  const waitInterrupts = new Set<(from: string) => void>();

  function armWaitInterrupt(fn: (from: string) => void): () => void {
    waitInterrupts.add(fn);
    return () => {
      waitInterrupts.delete(fn);
    };
  }

  /**
   * This agent's address — the name every other agent spells. Claimed before
   * the listener starts, because the descriptor it publishes carries it.
   *
   * Sources, in order: `PI_MUX_NAME` (set by the spawner, which claimed on
   * this agent's behalf), the pi session name (a human `/name`, `--name`, or a
   * resumed session's own name), and a minted pair when neither exists. A
   * name already claimed under this session id is re-taken — that is what
   * keeps a /reload on its own address; anyone else's is suffixed.
   */
  function claimOwnName(ctx: ExtensionContext | null): string {
    const active = MULTIPLEXER;
    if (!active) return "";
    const { backend, session } = active;
    const preferred =
      process.env.PI_MUX_NAME?.trim() ||
      ctx?.sessionManager.getSessionName()?.trim() ||
      "";
    try {
      const claim = claimName(
        mux.muxDir(backend.name, session.sessionName),
        preferred,
        { sessionId: ctx?.sessionManager.getSessionId() ?? "" },
      );
      return claim.name;
    } catch (err) {
      // A claim failure must not cost the listener: unnamed beats unreachable.
      // Peers can still reach this agent by its pane id (the tolerated alias).
      ctx?.ui.notify(
        `mux: could not claim an agent name (${err instanceof Error ? err.message : String(err)}) — peers will see this pane's id instead.`,
        "error",
      );
      return "";
    }
  }

  function stopListener(): void {
    if (server) {
      server.stop(); // Graceful removal: closes + unlinks descriptor and socket.
      server = null;
    }
  }

  async function startListener(): Promise<void> {
    const active = MULTIPLEXER;
    if (!active) return;
    stopListener();
    const { backend, session } = active;
    const paths = mux.muxPaths(
      backend.name,
      session.sessionName,
      session.paneId,
    );
    server = new mux.MuxServer({
      paths,
      backend: backend.name,
      sessionName: session.sessionName,
      sessionId: currentCtx?.sessionManager.getSessionId() ?? "",
      name: ownName,
      state,
      onMessage: (text, from) => {
        // Idle → triggers a turn; busy → steer the current run (the message
        // enters after the current assistant turn). The delivery mode rides
        // back on the ok reply for the sender's receipt.
        const idle = currentCtx?.isIdle() ?? true;
        if (idle) pi.sendUserMessage(text);
        else pi.sendUserMessage(text, { deliverAs: "steer" });
        // Release any blocking read so a busy agent reads this now rather
        // than after the wait. Injected first: `woken` promises delivery.
        const woken = waitInterrupts.size > 0;
        for (const interrupt of waitInterrupts) interrupt(from);
        return { delivery: idle ? "turn" : "steer", woken };
      },
    });
    try {
      await server.start();
    } catch (err) {
      server = null;
      currentCtx?.ui.notify(
        `mux: listener failed to start (${err instanceof Error ? err.message : String(err)}) — this peer cannot be addressed; mux_send/mux_pane to others still works.`,
        "error",
      );
    }
  }

  pi.on("session_start", async (event, ctx) => {
    currentCtx = ctx;
    state.sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    state.onAgentSettled(); // Reset transient state for the new runtime.
    ownName = claimOwnName(ctx);
    adoptParentSession(event, ctx);
    await startListener();
  });

  // `/name` after startup: re-claim and re-publish the descriptor. Peers
  // resolve names at send time, so nobody needs notifying — and a peer still
  // holding the old name fails loudly rather than reaching this agent.
  pi.on("session_info_changed", () => {
    if (!server) return;
    const renamed = claimOwnName(currentCtx);
    if (!renamed || renamed === ownName) return;
    ownName = renamed;
    server.rename(renamed);
    currentCtx?.ui.notify(`mux: you are now "${renamed}"`, "info");
  });

  pi.on("session_shutdown", () => {
    stopListener();
    currentCtx = null;
  });

  /**
   * A pane spawned by mux_spawn (PI_MUX_PARENT_SESSION_FILE is forwarded)
   * links the spawner's session file as its parent, so the session picker
   * nests spawned sessions under their spawner instead of listing every
   * one at the root.
   *
   * Only on a fresh startup, and only while the header carries no parent:
   * a session file is created (header first) only once the first user or
   * assistant message is persisted, so mutating the in-memory header before
   * that flush persists the link — no file rewrite needed. Every other
   * reason is too late or wrong: reload/resume of an already-flushed session
   * cannot be rewritten from here, and /new or /fork in a spawned pane is a
   * new conversation with its own lineage. The guard also keeps /reload
   * from re-adopting on every restart of the same runtime.
   */
  function adoptParentSession(
    event: { reason: "startup" | "reload" | "new" | "resume" | "fork" },
    ctx: ExtensionContext,
  ): void {
    const parentFile = process.env.PI_MUX_PARENT_SESSION_FILE;
    if (!parentFile || event.reason !== "startup") return;
    const header = ctx.sessionManager.getHeader();
    if (header && !header.parentSession) header.parentSession = parentFile;
  }

  // ── peer state wiring ────────────────────────────────────────────────
  // `state` replies are served from events the extension already receives:
  // no polling of our own process, nothing pushed to anyone.

  pi.on("agent_start", () => {
    state.onAgentStart();
  });

  pi.on("agent_settled", () => {
    state.onAgentSettled();
  });

  pi.on("tool_execution_start", (event) => {
    state.onToolStart(
      event.toolCallId,
      event.toolName,
      renderToolInput(event.toolName, event.args),
    );
  });

  pi.on("tool_execution_end", (event) => {
    state.onToolEnd(event.toolCallId);
  });

  pi.on("message_update", (event) => {
    const text = messageText((event.message as { content?: unknown }).content);
    if (text) state.onAssistantStream(text);
  });

  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; content?: unknown };
    state.onMessageEnd(message.role ?? "?", messageText(message.content));
  });

  // ── ambient context injection ────────────────────────────────────────
  // Injected once per runtime, on the first LLM call after session_start:
  // ephemeral (not persisted into the session file, so it never duplicates
  // across /reload or /resume), and re-derived after every session switch.

  let contextInjected = false;
  pi.on("context", async (event) => {
    if (contextInjected) return;
    contextInjected = true;
    const active = MULTIPLEXER;
    if (!active) return;
    const { backend, session } = active;

    const lines = [
      `[mux] You are \"${ownName}\" — a pi agent running in ${backend.name} pane ${session.paneId} (${backend.name} session "${session.sessionName}").`,
      `Other agent panes in this ${backend.name} session are peers, addressed by name with the mux tools: mux_list (discover them), mux_send agent=<name> (deliver a message that arrives as a user message), mux_pane action=read agent=<name> (inspect live state or screen). Tells them your name on arrival — that is how they answer.`,
      `Panes that are not agents are outside mux: inspect them with bash plus ${backend.name}'s own CLI.`,
    ];
    if (process.env.PI_MUX_PARENT_PANE) {
      // PI_MUX_PARENT_SESSION is the multiplexer-agnostic name;
      // PI_MUX_PARENT_ZELLIJ_SESSION is the pre-rename one — still written and
      // still read for one release, so spawner and child pair up whichever
      // vintage each side is.
      const parentSession =
        process.env.PI_MUX_PARENT_SESSION ||
        process.env.PI_MUX_PARENT_ZELLIJ_SESSION ||
        "?";
      const parent =
        process.env.PI_MUX_PARENT_NAME?.trim() ||
        `pane ${process.env.PI_MUX_PARENT_PANE}`;
      lines.push(
        `[mux] You were spawned by ${parent} (${backend.name} session "${parentSession}", cwd ${process.env.PI_MUX_PARENT_CWD ?? "?"}). You are peers, not parent and child: reach them with mux_send, inspect them with mux_pane action=read. Whether and when to report back is set by your task, not by the extension.`,
      );
    }
    return {
      messages: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: lines.join("\n") }],
          timestamp: Date.now(),
        },
        ...event.messages,
      ],
    };
  });

  // ── the tool ─────────────────────────────────────────────────────────

  const deps: MuxToolDeps = {
    multiplexer: MULTIPLEXER,
    envForward,
    armWaitInterrupt,
    selfName: () => ownName,
  };
  registerMux(pi, deps);
}
