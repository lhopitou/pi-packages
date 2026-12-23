/**
 * tool — the mux tool family and its human-invoked twin, the `/broadcast`
 * slash command. Four tools, one per action family, so each family's
 * required parameters live in the JSON schema itself — a single
 * action-discriminated tool cannot mark per-action requirements, and
 * schema-required members survive emission where models that stochastically
 * drop trailing *optional* arguments mid-emission (GLM) would lose them:
 *
 * - `mux_send`  — deliver a message to one agent, or broadcast to every
 *                 live agent (both require `text`)
 * - `mux_pane`  — inspect an agent (read) or abort and close it (stop)
 *                 (both require `agent`)
 * - `mux_list`  — the session's live mux agents
 * - `mux_spawn` — spawn a new agent pane/tab (requires `task` or
 *                 `task_file`, oneOf at the schema level)
 *
 * Cross-validation remains in `execute()` returning instructive errors —
 * echoing the received arguments — so a model that believes it emitted a
 * parameter can see the mismatch and self-correct in one turn.
 *
 * Addressing is by *name*, never by the backend's pane id: an agent's name
 * lives in its descriptor (`name.ts`), and the pane id — backend-shaped and
 * recycled by the multiplexer — stays the mesh's internal key. A raw pane id
 * is still accepted as a tolerated alias, so ids from an older transcript or
 * a human's shell keep resolving.
 *
 * Failure taxonomy (no silent or fallback paths):
 * - no agent with that name → name miss (the target may be someone's shell,
 *                       which mux does not address) — hard error carrying the
 *                       backend's own `paneHint` for reaching such a pane;
 * - dead pid (hot) / failed signal (cold) → peer died — prune + error
 *                       pointing at `mux_list`;
 * - connect refused with a live pid → mid-/reload or a crashed listener —
 *                       retry-window error; `mux_pane` `view=screen` still
 *                       reaches the pane.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  truncateTail,
  type AgentToolResult,
  type ExtensionAPI,
  type SessionEntry,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  backendHints,
  type ActiveMux,
  type MuxPane,
  type Multiplexer,
  type MultiplexerSession,
} from "./multiplexer.ts";
import { claimName, mintName, releaseName, slugify } from "./name.ts";
import { senderText } from "./sender.ts";
import * as mux from "./socket.ts";

/**
 * `{ type: "string", enum: [...] }` — the Google-compatible enum schema
 * (anyOf/const are not supported there), same runtime schema as pi-ai's
 * StringEnum. Built with Type.Unsafe because pi-ai's returns a pi-schema
 * `Schema<T>`, which TypeBox's `Static` cannot infer — fields built with it
 * degrade to `unknown` in `parameters`, breaking exhaustive `switch` and
 * every string-typed use of `action`/`view`/`placement`.
 */
const StringEnum = <T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
) =>
  Type.Unsafe<T[number]>({
    type: "string",
    enum: [...values],
    ...options,
  });

const SEND_TOOL = "mux_send";
const PANE_TOOL = "mux_pane";
const LIST_TOOL = "mux_list";
const SPAWN_TOOL = "mux_spawn";
const DEFAULT_WAIT_TIMEOUT_S = 10;
const WAIT_POLL_INTERVAL_MS = 1_000;

export interface MuxToolDeps {
  /**
   * The multiplexer this process runs under, or null outside all of them.
   * Null unregisters nothing: the tools stay registered and callable and hide
   * their own declaration (the describe-image pattern), so a call that gets
   * through anyway gets an instructive guard error.
   */
  multiplexer: ActiveMux | null;
  /**
   * Load-time snapshot of the environment forwarded to spawned agents:
   * `PI_CODING_AGENT_DIR`, `PATH`, and every `PI_*` variable. Snapshotted at
   * load because the interactive shell's vars never reach the mux server's
   * environment otherwise (a zellij pane inherits the zellij server's env).
   */
  envForward: Record<string, string>;
  /**
   * Arm a wait interrupt: `fn` fires with the sender (its name, or `pane <id>`
   * from a peer without one) when a peer message lands while a `read` is
   * blocking. Returns the disarm. A blocked agent cannot act on an inbound
   * message — steering enters only after the in-flight tool call returns — so
   * the read must yield to the message.
   */
  armWaitInterrupt: (fn: (from: string) => void) => () => void;
  /** This agent's own name, for provenance forwarded to spawned children. */
  selfName: () => string;
  /** This agent's pi session id: the stable `session` in its sender block. */
  selfSessionId: () => string;
  /**
   * This agent's leaf id from just before its current run started (tracked
   * at before_agent_start), so context=fork copies the conversation as it was
   * before this turn; null when the run has no prior history.
   */
  runBaseLeafId: () => string | null;
}

/** One loose details shape across every result of the tool. */
export interface MuxDetails {
  action: string;
  /** The agent addressed, by name — the model-facing address. */
  agent?: string;
  /** Its pane id — diagnostics only, never an address to spell back. */
  pane?: string;
  summary?: string;
  pruned?: string[];
  delivery?: string;
  /** Broadcast fan-out: per-pane outcomes. */
  deliveredTo?: string[];
  failed?: string[];
  handle?: string;
  sessionId?: string;
  /** spawn: the child's context (fork falls back to fresh without history). */
  context?: "fresh" | "fork";
  /** Spawned pane id (bare number), when a pane was created. */
  paneId?: string;
  matched?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  /** A peer message released the waiting read. */
  interrupted?: boolean;
  interruptedBy?: string;
  /** send: the message released the target's blocking read. */
  woken?: boolean;
}

export type MuxResult = AgentToolResult<MuxDetails>;

/** A read probe: `subject` is what wait_for tests, `final` is the full render. */
interface Probe {
  subject: string;
  final: string;
}

/** One broadcast fan-out outcome, shared by the tool action and the
 *  `/broadcast` slash command. */
interface BroadcastOutcome {
  /** Full multi-line per-pane report. */
  report: string;
  deliveredTo: string[];
  failed: string[];
  /** Prune receipts from the scan. */
  pruned: string[];
  /** Fan-out target count (0 → nothing to deliver to, not an error). */
  targetCount: number;
}

// ── schemas ─────────────────────────────────────────────────────────────

// One tool per action family. Schema-level `required` is load-bearing:
// GLM-family models stochastically drop trailing *optional* arguments
// mid-emission (then replay the malformed pattern from their own history),
// while required members survive — so actions that share a required field
// are grouped (send/broadcast → text; read/stop → pane), and spawn's
// task/task_file live in a schema of their own under a oneOf.

const sendParameters = Type.Object({
  action: StringEnum(["send", "broadcast"] as const, {
    description:
      "send: deliver to the agent named by `agent`. broadcast: deliver to every live mux agent at once (yourself excluded), per-pane outcomes reported.",
  }),
  text: Type.String({
    description:
      "Message body. Delivered verbatim — keep it brief; bulk data travels by file path.",
  }),
  agent: Type.Optional(
    Type.String({
      description:
        "send: target agent name, exactly as mux_list reports it (e.g. reviewer). Names are the only address; pane titles mean nothing.",
    }),
  ),
});

const paneParameters = Type.Object({
  action: StringEnum(["read", "stop"] as const, {
    description:
      "read: inspect the agent on demand. stop: abort it (Ctrl-c if mid-run) and close its pane.",
  }),
  agent: Type.String({
    description:
      "Target agent name, exactly as mux_list reports it (e.g. reviewer). Names are the only address; pane titles mean nothing.",
  }),
  view: Type.Optional(
    StringEnum(["state", "screen"] as const, {
      description:
        "read: what to inspect. state (default): live snapshot from the peer. screen: raw terminal dump of that agent's pane (last resort when state misleads — a stuck prompt, a half-drawn TUI).",
    }),
  ),
  wait_for: Type.Optional(
    Type.String({
      description:
        'read: JavaScript regex. Blocks until it matches. view=state matches the one-line summary only ("idle" / "working: bash — cargo test (41s)") — NOT the streaming tail, last user message or last assistant text the result also prints. view=screen matches the terminal output. Any inbound peer message releases the wait early.',
    }),
  ),
  timeout_s: Type.Optional(
    Type.Number({
      description: `read with wait_for: give up after this many seconds. Default ${DEFAULT_WAIT_TIMEOUT_S}.`,
    }),
  ),
});

const listParameters = Type.Object({});

interface SpawnParams {
  handle?: string;
  task?: string;
  task_file?: string;
  cwd?: string;
  model?: string;
  context?: "fresh" | "fork";
  placement?: "right" | "down" | "tab";
  focus?: boolean;
  profile?: string;
}

const spawnParameters = Type.Unsafe<SpawnParams>({
  type: "object",
  properties: {
    handle: Type.Optional(
      Type.String({
        description:
          "Name for the new agent — the address you and the human will use (mux_send agent=<name>). Also names its pane/tab and pi session, so /resume shows it. Name it after its role (reviewer, test-runner); default: minted (swift-otter).",
      }),
    ),
    task: Type.Optional(
      Type.String({
        description:
          "Inline task text. Written to a prompt file and passed as an @file message so the agent starts working immediately.",
      }),
    ),
    task_file: Type.Optional(
      Type.String({
        description:
          "Existing prompt file to pass as the @file task (mutually exclusive with task).",
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        description:
          "Working directory for the new agent. Default: this session's cwd.",
      }),
    ),
    model: Type.Optional(
      Type.String({
        description:
          'Model for the new agent, "provider/modelId". Default: the child\'s own settings.',
      }),
    ),
    context: Type.Optional(
      StringEnum(["fresh", "fork"] as const, {
        description:
          'Context for the child. "fresh" (default) starts with the task alone; "fork" starts from your conversation as it was before this turn (it knows what you discussed). Fork falls back to fresh when there is no prior history or the parent session is sessionless.',
      }),
    ),
    placement: Type.Optional(
      StringEnum(["right", "down", "tab"] as const, {
        description:
          "Where to open. right (default) / down: a pane. tab: a new tab (some multiplexers destroy tabs in sessions with no attached client — the error says so).",
      }),
    ),
    focus: Type.Optional(
      Type.Boolean({
        description: "Steal focus to the new pane. Default false.",
      }),
    ),
    profile: Type.Optional(
      Type.String({
        description:
          "Named system-prompt profile for the child (~/.pi/agent/profiles or the project's .pi/profiles — see /profile). Passed as --profile <name>; the child starts without a profile if the name is unknown.",
      }),
    ),
  },
  // Exactly one of task / task_file, at the schema level — see the
  // schemas comment above.
  oneOf: [{ required: ["task"] }, { required: ["task_file"] }],
});

// ── small helpers ───────────────────────────────────────────────────────

function result(text: string, details: MuxDetails, isError = false): MuxResult {
  return { content: [{ type: "text", text }], details, isError };
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/** Session manager surface mux_spawn needs to snapshot history for a fork. */
interface ForkSourceManager {
  getHeader(): SessionHeader | null;
  getBranch(fromId?: string): SessionEntry[];
}

/**
 * Write the parent's conversation before the current run to a temp session
 * file for `pi --fork`, or null when there is nothing to copy. The file holds
 * the parent header plus the active branch up to `baseLeafId`; `--fork` gives
 * the child its own id and header, so the temp source is never needed again.
 * Mode 0600: the conversation is as private as the session file it came from.
 */
function writeForkSource(
  handle: string,
  sessionManager: ForkSourceManager,
  baseLeafId: string | null,
): string | null {
  if (!baseLeafId) return null;
  const header = sessionManager.getHeader();
  if (!header) return null;
  const branch = sessionManager.getBranch(baseLeafId);
  if (branch.length === 0) return null;
  const path = join(
    tmpdir(),
    `pi-mux-fork-${handle}-${randomBytes(4).toString("hex")}.jsonl`,
  );
  const lines = [
    JSON.stringify(header),
    ...branch.map((entry) => JSON.stringify(entry)),
  ];
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  return path;
}

/** First text part of a result's content; "" when none (reach errors are
 *  text-shaped, but the content union admits image parts). */
function textOf(content: MuxResult["content"]): string {
  for (const part of content) {
    if (part.type === "text") return part.text;
  }
  return "";
}

function isConnRefused(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED";
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function compileWaitFor(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "m");
  } catch (err) {
    throw new Error(
      `wait_for is not a valid regular expression: ${errText(err)}`,
    );
  }
}

/** Discriminate read-probe results: probes carry a match subject. */
function isProbe(value: Probe | MuxResult): value is Probe {
  return (value as Probe).subject !== undefined;
}

/** Last few lines of a rendered subject, for wait timeout/abort receipts. */
function tailLines(text: string): string {
  return text.split("\n").slice(-3).join("\n");
}

/** `zellij session "main"` — a session label in the backend's dialect. */
function sessionLabel(
  backend: Multiplexer,
  session: MultiplexerSession,
): string {
  return `${backend.name} session "${session.sessionName}"`;
}

/** `reviewer (pane 9)` — the name first, the pane id as diagnostic detail. */
function agentLabel(name: string, paneId: string): string {
  return `${name} (pane ${paneId})`;
}

// ── the tool ───────────────────────────────────────────────────────────

export function registerMux(pi: ExtensionAPI, deps: MuxToolDeps): void {
  /** The active multiplexer. Throws only on a programming error: every tool
   *  and command runs `backendGuard()` before reaching here. */
  function active(): ActiveMux {
    if (!deps.multiplexer) {
      throw new Error("mux is not running inside a multiplexer session");
    }
    return deps.multiplexer;
  }

  /** Every tool's and command's first gate: mux works only inside a mux. */
  function backendGuard(): MuxResult | null {
    if (deps.multiplexer) return null;
    return result(
      `mux requires a terminal multiplexer session — none detected (${backendHints()}).`,
      { action: "guard" },
      true,
    );
  }

  /** Why a name did not resolve: agents are addressed by name, and a pane
   *  that is not one is outside mux — the backend says how to reach it. */
  function unknownAgent(target: string, dir: string): MuxResult {
    const { backend, session } = active();
    // The hint is an adapter sentence fragment, so it starts lowercase; a
    // sentence of its own needs the capital.
    const hint = backend.paneHint;
    const remedy = hint.charAt(0).toUpperCase() + hint.slice(1);
    return result(
      `No mux agent is named "${target}" in ${sessionLabel(backend, session)}.\n` +
        `Agents are addressed by name — mux_list shows the live ones. ${remedy}.\n` +
        `Descriptors: ${dir}`,
      { action: "reach" },
      true,
    );
  }

  /** Hot path: resolve an address to a live peer. A name first (a descriptor
   *  scan), then — tolerated alias — a raw backend pane id, so ids from an
   *  older transcript or a human's shell still resolve. Never spawns a
   *  backend process. */
  function resolveAgent(
    target: string,
  ):
    | { ok: true; name: string; paneId: string; descriptor: mux.MuxDescriptor }
    | { ok: false; error: MuxResult } {
    const { backend, session } = active();
    const dir = mux.muxDir(backend.name, session.sessionName);
    const wanted = slugify(target);
    const aliasId = backend.normalizePaneId(target);
    const entries = mux.listDescriptors(dir);
    const named = wanted
      ? entries.filter((entry) => entry.descriptor.name === wanted)
      : [];
    const chosen =
      named.find((entry) => mux.pidAlive(entry.descriptor.pid)) ??
      named[0] ??
      entries.find((entry) => entry.paneId === aliasId);
    if (!chosen) return { ok: false, error: unknownAgent(target, dir) };

    const { paneId, path } = chosen;
    const name = chosen.descriptor.name || paneId;
    if (mux.pidAlive(chosen.descriptor.pid)) {
      return { ok: true, name, paneId, descriptor: chosen.descriptor };
    }
    // Reload-race guard: re-read immediately before unlinking. A /reload
    // rewrites the descriptor (fresh token); if the pid moved, the prune
    // is aborted so a live peer is not dropped from the mesh.
    const fresh = mux.readDescriptor(path);
    if (!fresh) {
      return {
        ok: false,
        error: result(
          `${agentLabel(name, paneId)}'s descriptor vanished mid-check (pruned concurrently?) — retry, or run mux_list.`,
          { action: "reach", agent: name, pane: paneId },
          true,
        ),
      };
    }
    const current =
      fresh.pid !== chosen.descriptor.pid ? fresh : chosen.descriptor;
    if (mux.pidAlive(current.pid)) {
      return {
        ok: true,
        name: current.name || name,
        paneId,
        descriptor: current,
      };
    }
    mux.pruneFiles(mux.muxPaths(backend.name, session.sessionName, paneId));
    return {
      ok: false,
      error: result(
        `${agentLabel(name, paneId)} is dead (pid ${current.pid}) — pruned its stale descriptor and socket.\n` +
          `Use mux_list to see the live agents.`,
        { action: "reach", agent: name, pane: paneId, pruned: [paneId] },
        true,
      ),
    };
  }

  /** Retry-window error: connect refused / token mismatch with a live pid. */
  function retryWindow(
    target: { name: string; paneId: string },
    pid: number,
    cause: string,
  ): MuxResult {
    const { name, paneId } = target;
    return result(
      `${cause}\n` +
        `${agentLabel(name, paneId)}'s pid ${pid} is alive, so this is a mid-/reload window or a crashed listener, not a dead peer. ` +
        `Retry after a moment. If it persists, the peer is wedged — mux_pane action=read agent=${name} view=screen still reaches its pane; mux_list re-verifies.`,
      { action: "reach", agent: name, pane: paneId, summary: "retry-window" },
      true,
    );
  }

  // ── actions ────────────────────────────────────────────────────────

  /** Cold path: correlate every descriptor against list-panes and prune on
   *  either failed signal. Shared by list (render) and broadcast (fan-out). */
  async function scanAgents(): Promise<{
    panes: MuxPane[];
    agents: Map<string, mux.MuxDescriptor>;
    pruned: string[];
  }> {
    const { backend, session } = active();
    // The backend's addressable panes. Absence from this list is the
    // pane-existence half of the liveness check, so bare panes stay in it.
    const panes = await backend.listPanes();
    const descriptors = mux.listDescriptors(
      mux.muxDir(backend.name, session.sessionName),
    );
    const paneExists = (paneId: string): boolean =>
      panes.some((p) => p.id === paneId);

    const agents = new Map<string, mux.MuxDescriptor>();
    const pruned: string[] = [];
    for (const entry of descriptors) {
      const alive = mux.pidAlive(entry.descriptor.pid);
      if (alive && paneExists(entry.paneId)) {
        agents.set(entry.paneId, entry.descriptor);
        continue;
      }
      // Verification failed: prune, but re-read first — a /reload racing us
      // rewrites the descriptor, and unlinking the fresh one would drop a
      // live peer from the mesh until its next reload.
      const fresh = mux.readDescriptor(entry.path);
      if (fresh && fresh.pid !== entry.descriptor.pid) {
        if (mux.pidAlive(fresh.pid) && paneExists(entry.paneId)) {
          agents.set(entry.paneId, fresh);
        }
        continue; // Abort the prune: the descriptor was rewritten.
      }
      mux.pruneFiles(
        mux.muxPaths(backend.name, session.sessionName, entry.paneId),
      );
      const reason = alive
        ? "pane gone from the pane list (pid reuse?)"
        : `pid ${entry.descriptor.pid} dead`;
      pruned.push(`pane ${entry.paneId} (${reason})`);
    }
    return { panes, agents, pruned };
  }

  /** list: cold path — scan, prune, render. */
  async function doList(): Promise<MuxResult> {
    const { backend, session } = active();
    const { panes, agents, pruned } = await scanAgents();

    // Render live agents only. Bare panes are not mux-addressable, so
    // listing them is noise — the scan above still verifies them
    // (pane-absence pruning), only the output hides them.
    const lines: string[] = [];
    let hidden = 0;
    for (const pane of panes) {
      const id = pane.id;
      const descriptor = agents.get(id);
      if (!descriptor) {
        hidden++; // bare or exited — not mux-addressable
        continue;
      }
      const you = session.paneId === id ? " ← you" : "";
      // The name is the address; the pane id is detail a human may type, and
      // the pane title is only where the multiplexer displays it.
      const name = descriptor.name || `(unnamed) pane ${id}`;
      lines.push(
        `  ${name} (pane ${id}) — live mux agent (pid ${descriptor.pid})${you}`,
      );
    }
    lines.unshift(
      `${sessionLabel(backend, session)} — ${lines.length} live mux agent(s)` +
        (hidden ? ` (${hidden} non-agent pane(s) hidden)` : "") +
        ":",
    );
    if (pruned.length) {
      lines.push(`pruned stale descriptors: ${pruned.join("; ")}`);
    }
    return result(lines.join("\n"), { action: "list", pruned });
  }

  /** Core message delivery against a verified peer: connect–send–close.
   *  Shared by send (single pane) and broadcast (fan-out); callers render.
   *  `retry` marks retry-window failures (connect refused / token
   *  mismatch with a live pid) for the fuller retryWindow text.
   *  `human` messages (the /broadcast command) arrive verbatim, like
   *  a regular user message; agent messages arrive with a sender block —
   *  see MessageRequest. */
  async function deliverMessage(
    target: { name: string; paneId: string },
    descriptor: mux.MuxDescriptor,
    text: string,
    opts?: { human?: boolean },
  ): Promise<
    | { ok: true; delivery: "turn" | "steer"; woken?: boolean }
    | { ok: false; retry: boolean; error: string }
  > {
    const { session } = active();
    const label = agentLabel(target.name, target.paneId);
    let reply: mux.MuxReply;
    try {
      reply = await mux.muxRequest(descriptor.socketPath, {
        type: "message",
        token: descriptor.token,
        fromPane: session.paneId,
        fromName: deps.selfName(),
        fromSessionId: deps.selfSessionId(),
        fromSessionName: session.sessionName,
        text,
        human: opts?.human,
      });
    } catch (err) {
      return isConnRefused(err)
        ? {
            ok: false,
            retry: true,
            error: `could not connect to ${label}'s mux listener (connection refused).`,
          }
        : {
            ok: false,
            retry: false,
            error: `delivery failed: ${errText(err)}`,
          };
    }
    if (reply.type === "error") {
      return reply.error.includes("token mismatch")
        ? {
            ok: false,
            retry: true,
            error: `token mismatch — ${label} reloaded with a fresh token mid-delivery.`,
          }
        : { ok: false, retry: false, error: `delivery failed: ${reply.error}` };
    }
    return {
      ok: true,
      delivery:
        reply.type === "ok" && reply.delivery === "steer" ? "steer" : "turn",
      woken: reply.type === "ok" && reply.woken === true,
    };
  }

  /** send: socket delivery to one agent, connect–send–close. */
  async function doSend(target: string, text: string): Promise<MuxResult> {
    const { backend } = active();
    const reached = resolveAgent(target);
    if (!reached.ok) return reached.error;
    const reached_ = { name: reached.name, paneId: reached.paneId };
    const outcome = await deliverMessage(reached_, reached.descriptor, text);
    if (!outcome.ok) {
      return outcome.retry
        ? retryWindow(reached_, reached.descriptor.pid, outcome.error)
        : result(
            outcome.error,
            { action: "send", agent: reached.name, pane: reached.paneId },
            true,
          );
    }
    const how = outcome.woken
      ? "the peer was blocked in a mux_pane read wait — this message released it, so it reads it now"
      : outcome.delivery === "steer"
        ? "the peer was busy — steered its current run (enters after the current assistant turn)"
        : "the peer was idle — started a turn";
    return result(
      `Delivered to ${reached.name} (pane ${reached.paneId}, ${backend.name} session "${reached.descriptor.sessionName}", pid ${reached.descriptor.pid}): ${how}.`,
      {
        action: "send",
        agent: reached.name,
        pane: reached.paneId,
        delivery: outcome.delivery,
        woken: outcome.woken,
      },
    );
  }

  /** Broadcast core shared by the tool's `broadcast` action (own pane
   *  excluded — self-delivery would inject into the sender's own run) and
   *  the `/broadcast` slash command (own pane included — the human wants
   *  this pane's agent to receive it too, and verbatim — a `human`
   *  message arrives as a regular user message, no sender block). The
   *  list action's scan and pruning, a fresh reach per target, per-pane
   *  outcomes: a peer failing mid-fan-out (reload window, death) is
   *  reported, not fatal. */
  async function runBroadcast(
    text: string,
    opts: { includeSelf: boolean; human?: boolean },
  ): Promise<BroadcastOutcome> {
    const { backend, session } = active();
    const { agents, pruned } = await scanAgents();
    const targets = [...agents.entries()]
      .filter(([paneId]) => opts.includeSelf || paneId !== session.paneId)
      .map(([paneId, descriptor]) => ({
        paneId,
        name: descriptor.name || paneId,
      }));

    if (targets.length === 0) {
      return {
        report:
          `No ${opts.includeSelf ? "" : "other "}live mux agents in ${sessionLabel(backend, session)} — nothing to broadcast.` +
          (pruned.length
            ? `\npruned stale descriptors: ${pruned.join("; ")}`
            : ""),
        deliveredTo: [],
        failed: [],
        pruned,
        targetCount: 0,
      };
    }

    const deliveredTo: string[] = [];
    const failed: string[] = [];
    const lines: string[] = [];
    for (const target of targets) {
      // Per-target resolve: fresh descriptor per delivery, so a peer that
      // reloaded (or renamed) between scan and send is picked up, not failed.
      const reached = resolveAgent(target.name);
      if (!reached.ok) {
        failed.push(target.name);
        lines.push(
          `  ${agentLabel(target.name, target.paneId)}: NOT delivered — ${truncate(
            textOf(reached.error.content) || "unreachable",
            160,
          )}`,
        );
        continue;
      }
      const deliverTo = { name: reached.name, paneId: reached.paneId };
      const outcome = await deliverMessage(
        deliverTo,
        reached.descriptor,
        text,
        {
          human: opts.human,
        },
      );
      if (outcome.ok) {
        deliveredTo.push(reached.name);
        lines.push(
          `  ${agentLabel(reached.name, reached.paneId)}: delivered (${
            outcome.delivery === "steer"
              ? "busy — steered its current run"
              : "idle — started a turn"
          })${session.paneId === reached.paneId ? " ← you" : ""}`,
        );
      } else {
        failed.push(reached.name);
        lines.push(
          `  ${agentLabel(reached.name, reached.paneId)}: NOT delivered — ${truncate(outcome.error, 160)}` +
            (outcome.retry
              ? " (retry window: the peer's pid is alive — it likely just reloaded; retry after a moment)"
              : ""),
        );
      }
    }
    const head =
      `Broadcast "${truncate(text, 80)}" to ${deliveredTo.length}/${targets.length} live mux agent(s) of ${sessionLabel(backend, session)}` +
      (pruned.length
        ? ` (${pruned.length} stale descriptor(s) pruned during the scan)`
        : "") +
      (failed.length ? ` — ${failed.length} failed:` : ":");
    return {
      report: [head, ...lines].join("\n"),
      deliveredTo,
      failed,
      pruned,
      targetCount: targets.length,
    };
  }

  /** broadcast action: every live mux agent except this pane. Only total
   *  failure is an error — an empty agent set is a plain report. */
  async function doBroadcast(text: string): Promise<MuxResult> {
    const outcome = await runBroadcast(text, { includeSelf: false });
    return result(
      outcome.report,
      {
        action: "broadcast",
        deliveredTo: outcome.deliveredTo,
        failed: outcome.failed.length ? outcome.failed : undefined,
        pruned: outcome.pruned,
      },
      outcome.targetCount > 0 && outcome.failed.length === outcome.targetCount,
    );
  }

  // ── read ────────────────────────────────────────────────────────────

  function renderState(
    reply: mux.StateReply,
    name: string,
    paneId: string,
  ): string {
    const { backend } = active();
    const lines = [
      `${name} (pane ${paneId}, ${backend.name} session "${reply.sessionName}"): ${mux.renderStateSummary(reply)}`,
    ];
    if (reply.currentToolCall) {
      lines.push(
        `  current tool call: ${reply.currentToolCall.name} — ${reply.currentToolCall.input} (${Math.round(reply.currentToolCall.runningMs / 1000)}s)`,
      );
    }
    if (reply.streamingTail) {
      lines.push(`  streaming tail: …${truncate(reply.streamingTail, 300)}`);
    }
    if (reply.lastUserMessage) {
      lines.push(
        `  last user message: ${truncate(reply.lastUserMessage, 200)}`,
      );
    }
    if (reply.lastAssistantText) {
      lines.push(
        `  last assistant text: ${truncate(reply.lastAssistantText, 400)}`,
      );
    }
    if (reply.sessionFile) {
      lines.push(`  session file: ${reply.sessionFile}`);
    }
    return lines.join("\n");
  }

  /** Raw state query against a reached peer; shared by `probeState` and
   *  `stop`. */
  async function queryState(reached: {
    name: string;
    paneId: string;
    descriptor: mux.MuxDescriptor;
  }): Promise<mux.StateReply | MuxResult> {
    const label = agentLabel(reached.name, reached.paneId);
    const details = {
      action: "read",
      agent: reached.name,
      pane: reached.paneId,
    };
    let reply: mux.MuxReply;
    try {
      reply = await mux.muxRequest(reached.descriptor.socketPath, {
        type: "state",
        token: reached.descriptor.token,
      });
    } catch (err) {
      if (isConnRefused(err)) {
        return retryWindow(
          reached,
          reached.descriptor.pid,
          `could not connect to ${label}'s mux listener (connection refused).`,
        );
      }
      return result(`state query failed: ${errText(err)}`, details, true);
    }
    if (reply.type === "error") {
      if (reply.error.includes("token mismatch")) {
        return retryWindow(
          reached,
          reached.descriptor.pid,
          `token mismatch — ${label} reloaded with a fresh token mid-query.`,
        );
      }
      return result(`state query failed: ${reply.error}`, details, true);
    }
    if (reply.type !== "state") {
      return result(
        `unexpected reply type from ${label}: ${reply.type}`,
        details,
        true,
      );
    }
    return reply;
  }

  async function probeState(reached: {
    name: string;
    paneId: string;
    descriptor: mux.MuxDescriptor;
  }): Promise<Probe | MuxResult> {
    const reply = await queryState(reached);
    if (!("type" in reply)) return reply as MuxResult;
    return {
      subject: mux.renderStateSummary(reply),
      final: renderState(reply, reached.name, reached.paneId),
    };
  }

  async function doRead(
    target: string,
    params: {
      view?: "state" | "screen";
      wait_for?: string;
      timeout_s?: number;
    },
    signal: AbortSignal | undefined,
    onUpdate: ((update: MuxResult) => void) | undefined,
  ): Promise<MuxResult> {
    const view = params.view ?? "state";
    const { backend } = active();
    // Resolve once for the address and the labels; the state probe re-resolves
    // per poll (fresh token, so a peer that reloaded mid-wait still answers).
    const first = resolveAgent(target);
    if (!first.ok) return first.error;
    const { name, paneId } = first;
    const label = agentLabel(name, paneId);
    const details: MuxDetails = { action: "read", agent: name, pane: paneId };

    // Wait state shared across the loop variants.
    const waitFor = params.wait_for;
    let re: RegExp | null = null;
    if (waitFor !== undefined) {
      re = compileWaitFor(waitFor);
    }
    const timeoutMs = (params.timeout_s ?? DEFAULT_WAIT_TIMEOUT_S) * 1_000;
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();

    const probe: () => Promise<Probe | MuxResult> =
      view === "screen"
        ? async () => {
            const dump = await backend.dumpScreen(paneId);
            const text = truncateTail(dump).content;
            return { subject: text, final: text };
          }
        : async () => {
            const reached = resolveAgent(name);
            if (!reached.ok) return reached.error;
            return probeState(reached);
          };

    // First probe doubles as the no-wait answer.
    const current = await probe();
    if (!isProbe(current)) return current;
    if (!re) {
      return result(current.final, {
        ...details,
        summary: current.subject.split("\n")[0],
      });
    }

    // Blocking read: poll until the pattern matches the subject — or until a
    // peer message lands, which must win: a message steered into a busy agent
    // enters only after the in-flight tool call returns, so a blocked read
    // would hold the message (and any answer to it) for the whole wait.
    let last = current;
    let interruptedBy: string | null = null;
    let wake: (from: string) => void = () => {};
    const woken = new Promise<void>((resolve) => {
      wake = (from) => {
        interruptedBy ??= from;
        resolve();
      };
    });
    const disarm = deps.armWaitInterrupt(wake);
    try {
      while (true) {
        if (signal?.aborted) {
          return result(
            `Wait aborted by the user after ${Math.round((Date.now() - startedAt) / 1000)}s. Last observation of ${label}:\n${tailLines(last.subject)}`,
            { ...details, aborted: true },
          );
        }
        if (interruptedBy !== null) {
          const satisfied = re.test(last.subject)
            ? " (which already matched the pattern)"
            : "";
          return result(
            `Interrupted: ${interruptedBy} sent a message while waiting for /${waitFor}/ on ${label}. Last observation: ${last.subject}${satisfied}. The message follows this result — read it and answer it; do not retry this wait.`,
            { ...details, interrupted: true, interruptedBy },
          );
        }
        if (re.test(last.subject)) {
          return result(last.final, {
            ...details,
            matched: true,
            summary: last.subject.split("\n").slice(-1)[0],
          });
        }
        if (Date.now() >= deadline) {
          return result(
            `Timed out after ${params.timeout_s ?? DEFAULT_WAIT_TIMEOUT_S}s waiting for /${waitFor}/ on ${label} (view=${view}). Last observation:\n${tailLines(last.subject)}`,
            { ...details, timedOut: true },
            true,
          );
        }
        onUpdate?.(
          result(
            `waiting for /${waitFor}/ on ${label} (view=${view}) — ${Math.round((Date.now() - startedAt) / 1000)}s elapsed`,
            details,
          ),
        );
        try {
          await Promise.race([mux.sleep(WAIT_POLL_INTERVAL_MS, signal), woken]);
        } catch {
          // Aborted — the loop top reports it.
        }
        // Released by a message: the loop top reports it without probing again.
        if (interruptedBy !== null) continue;
        const next = await probe();
        if (isProbe(next)) {
          last = next;
        } else {
          return next;
        }
      }
    } finally {
      disarm();
    }
  }

  // ── spawn ───────────────────────────────────────────────────────────

  async function doSpawn(
    params: {
      handle?: string;
      task?: string;
      task_file?: string;
      cwd?: string;
      model?: string;
      profile?: string;
      context?: "fresh" | "fork";
      placement?: "right" | "down" | "tab";
      focus?: boolean;
    },
    cwd: string,
    parentSessionFile: string | undefined,
    sessionManager: ForkSourceManager,
    baseLeafId: string | null,
  ): Promise<MuxResult> {
    const { backend, session } = active();
    const dir = mux.muxDir(backend.name, session.sessionName);
    // Validate the prompt file *before* claiming a name, so a mistyped path
    // does not retire the name the caller wanted.
    const givenTaskFile =
      params.task_file === undefined
        ? null
        : isAbsolute(params.task_file)
          ? params.task_file
          : resolve(cwd, params.task_file);
    if (givenTaskFile !== null && !existsSync(givenTaskFile)) {
      return result(
        `task_file not found: ${givenTaskFile}`,
        { action: "spawn", handle: params.handle?.trim() },
        true,
      );
    }

    // The child's identity is settled *here*, before it starts: the pi session
    // id feeds the collision suffix, and the claimed name rides in its
    // environment, so the receipt below is the child's real address rather
    // than a guess at what it will pick.
    const requested = params.handle?.trim() || mintName();
    const sessionId = `${slugify(requested) || "agent"}-${randomBytes(4).toString("hex")}`;
    const claim = claimName(dir, requested, { sessionId });
    const handle = claim.name;
    // The child's task is a message from the spawner, like any mux_send: the
    // `<sender>` block comes first so the senders rule holds for the initial
    // task too. A caller's task_file is never rewritten — the block goes in
    // front in a temp wrapper.
    const senderBlock = senderText({
      kind: "agent",
      session: deps.selfSessionId(),
      name: deps.selfName(),
    });
    const taskBody =
      givenTaskFile !== null
        ? readFileSync(givenTaskFile, "utf8")
        : params.task!;
    const taskFile = join(tmpdir(), `pi-mux-task-${handle}.md`);
    writeFileSync(taskFile, `${senderBlock}\n\n${taskBody}`);

    // context=fork: copy the conversation from before this run into a temp
    // session file and let `pi --fork` clone it under the child's new id.
    // No prior history (first turn) or a sessionless parent → fresh.
    const wantsFork = params.context === "fork";
    const forkSource =
      wantsFork && parentSessionFile
        ? writeForkSource(handle, sessionManager, baseLeafId)
        : null;
    const contextUsed: "fresh" | "fork" = forkSource ? "fork" : "fresh";
    const forkNote =
      wantsFork && !forkSource
        ? parentSessionFile
          ? " (no prior history to fork)"
          : " (parent is sessionless)"
        : "";

    const childCwd = params.cwd
      ? isAbsolute(params.cwd)
        ? params.cwd
        : resolve(cwd, params.cwd)
      : cwd;
    const focus = params.focus ?? false;

    // Env forwarding: panes spawn with the mux server's environment, which
    // lacks the interactive shell's vars. Snapshot at load + creator vars.
    const envPairs: Record<string, string> = {
      ...deps.envForward,
      // The name this child will claim — claimed above on its behalf, so it
      // cannot collide with a sibling that is starting at the same moment.
      PI_MUX_NAME: handle,
      PI_MUX_PARENT_PANE: session.paneId,
      PI_MUX_PARENT_NAME: deps.selfName(),
      PI_MUX_PARENT_SESSION: session.sessionName,
      // Renamed from PI_MUX_PARENT_ZELLIJ_SESSION when mux became
      // multiplexer-agnostic. Written alongside for one release, so a child
      // of either vintage understands the pair; index.ts reads with the same
      // fallback.
      PI_MUX_PARENT_ZELLIJ_SESSION: session.sessionName,
      PI_MUX_PARENT_CWD: cwd,
      PI_MUX_PARENT_PID: String(process.pid),
      // The child links this session file as its parent (see index.ts), so
      // the session picker nests it here instead of listing it at the root.
      // Always set (empty overrides a forwarded grandparent value when this
      // spawner itself runs sessionless); the child skips empty values.
      PI_MUX_PARENT_SESSION_FILE: parentSessionFile ?? "",
    };
    const argv = [
      "env",
      ...Object.entries(envPairs).map(([key, value]) => `${key}=${value}`),
      "pi",
      "-a",
      "-n",
      handle,
      "--session-id",
      sessionId,
    ];
    if (forkSource) argv.push("--fork", forkSource);
    if (params.model) argv.push("--model", params.model);
    if (params.profile) argv.push("--profile", params.profile);
    argv.push(`@${taskFile}`);

    const spawnArgs = { name: handle, cwd: childCwd, focus, argv };
    // null = a tab; otherwise the directional pane split to ask for.
    const placement =
      params.placement === "tab" ? null : (params.placement ?? "right");
    // The backend phrases a refusal in its own dialect (zellij: tabs die in
    // sessions with no attached client); the consequence — nothing
    // registered, task file kept — is mux's.
    const spawned =
      placement === null
        ? await backend.spawnTab(spawnArgs)
        : await backend.spawnPane({ ...spawnArgs, placement });
    if (!spawned.ok) {
      // No child ever started, and nobody got a receipt naming it: drop the
      // claim so the retry keeps the name the caller asked for.
      releaseName(dir, handle, sessionId);
      return result(
        `${spawned.reason}.\n${spawned.hint}. Nothing was registered; the task file stays at ${taskFile}.`,
        { action: "spawn", handle },
        true,
      );
    }
    const paneId = spawned.paneId;
    const where =
      placement === null ? "a new tab" : `a new pane (${placement} of yours)`;

    return result(
      `Spawned agent "${handle}" in ${where} of ${sessionLabel(backend, session)}:\n` +
        `  pane: ${paneId} (its name is the address; the pane id is only where it lives)\n` +
        (claim.fresh
          ? ""
          : `  name note: "${requested}" was taken or retired, so this agent is "${handle}"\n`) +
        `  pi session-id: ${sessionId}\n` +
        `  cwd: ${childCwd}\n` +
        `  model: ${params.model ?? "(the child's own default settings)"}\n` +
        (params.profile ? `  profile: ${params.profile}\n` : "") +
        `  context: ${contextUsed}${forkNote}\n` +
        `  task: @${taskFile}\n` +
        `Fire-and-forget — the new agent is an ordinary peer: address it with mux_send agent=${handle}, inspect it with mux_pane action=read agent=${handle}.`,
      {
        action: "spawn",
        agent: handle,
        handle,
        paneId,
        sessionId,
        context: contextUsed,
      },
    );
  }

  // ── stop ───────────────────────────────────────────────────────────

  async function doStop(target: string): Promise<MuxResult> {
    const { backend } = active();
    const reached = resolveAgent(target);
    if (!reached.ok) return reached.error;
    const { name, paneId, descriptor } = reached;
    const details: MuxDetails = { action: "stop", agent: name, pane: paneId };

    // Best effort: if the peer is mid-run, send Ctrl-c first so it aborts
    // cleanly instead of being cut down by the close. (A MuxResult from
    // queryState has no `state` field and simply skips.)
    let note = "";
    try {
      const reply = await queryState({ name, paneId, descriptor });
      if ("state" in reply && reply.state === "working") {
        await backend.interrupt(paneId);
        await mux.sleep(300);
        note = " — it was working, so Ctrl-c was sent first";
      }
    } catch {
      // Best effort only; the close below is the real stop.
    }
    try {
      await backend.closePane(paneId);
    } catch (err) {
      return result(
        `closing ${agentLabel(name, paneId)} failed: ${errText(err)}`,
        details,
        true,
      );
    }
    return result(
      `Stopped ${agentLabel(name, paneId)}${note}: the pane is closed. Its mux descriptor, if not cleaned up by the shutdown itself, is pruned on the next mux_list or failed send. The name stays retired for this session, so the same agent cannot be reassigned underneath a transcript that mentions it.`,
      details,
    );
  }

  // ── registration ───────────────────────────────────────────────────

  /** Validation error echoing the received arguments: a model that
   *  believes it emitted a parameter can see the mismatch — models that
   *  drop trailing arguments mid-emission (GLM) otherwise loop on the
   *  bare requirement, replaying their own malformed call from history. */
  function invalidArgs(
    action: string,
    received: unknown,
    message: string,
  ): MuxResult {
    return result(
      `${message}\n\nReceived arguments:\n${JSON.stringify(received, null, 2)}`,
      { action },
      true,
    );
  }

  /** Error wrapper shared by every tool execute. */
  async function run(
    action: string,
    fn: () => Promise<MuxResult>,
  ): Promise<MuxResult> {
    try {
      return await fn();
    } catch (err) {
      return result(`${action} failed: ${errText(err)}`, { action }, true);
    }
  }

  // The describe-image pattern: registered and active, but hidden from the
  // model (declaration + guidelines dropped) outside a multiplexer, where
  // there is no pane to address. Each tool hides itself.

  pi.registerTool({
    name: SEND_TOOL,
    label: "Mux send",
    description:
      "Message mux agents by name. " +
      "send: deliver text to one agent — it arrives as a user message (turn if idle, steered mid-run if busy). " +
      "broadcast: deliver one message to every live mux agent at once (the mux_list set; yourself excluded) — per-pane outcomes reported. " +
      "Agents are addressed by name, exactly as mux_list reports it; pane titles never address anything.",
    promptSnippet:
      "send a message to one mux agent by name, or broadcast to every live agent at once",
    promptGuidelines: [
      "Deliver agent-to-agent messages with mux_send: action send targets one agent by name, action broadcast fans one message out to every live agent at once (yourself excluded). A busy peer receives it after its current tool call finishes; if the receipt says it released a blocked read, the peer sees it immediately. Messages carry your name, which is how a peer answers you.",
      "Reports and coordination expectations come from the tasking prompt, not from mux: deliver them with mux_send when your task says to report back.",
      "Keep mux_send payloads brief — there is no size limit and no truncation in the protocol, so a message is injected verbatim into the peer's context; bulk data travels by file path, never inside a message.",
    ],
    parameters: sendParameters,
    prepareLoadout: () =>
      deps.multiplexer ? undefined : { hiddenDeclarations: [SEND_TOOL] },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      let content =
        theme.fg("toolTitle", theme.bold("mux_send ")) +
        theme.fg("toolTitle", args.action ?? "…");
      if (args.agent) content += theme.fg("muted", ` agent=${args.agent}`);
      text.setText(content);
      return text;
    },

    async execute(_toolCallId, params): Promise<MuxResult> {
      const guard = backendGuard();
      if (guard) return guard;
      if (!params.text) {
        return invalidArgs(
          params.action,
          params,
          `action "${params.action}" requires a non-empty "text"`,
        );
      }
      const { action, agent, text } = params;
      if (action === "send") {
        if (!agent) {
          return invalidArgs(action, params, 'action "send" requires "agent"');
        }
        return run(action, () => doSend(agent, text));
      }
      return run(action, () => doBroadcast(text));
    },
  });

  pi.registerTool({
    name: PANE_TOOL,
    label: "Mux pane",
    description:
      "Inspect or stop mux agents by name. " +
      "read: inspect a peer on demand — view=state (default; live tool call, streaming tail, last messages) or view=screen (raw terminal dump of that agent's pane); with wait_for, block until a regex matches the observation subject (view=state: the summary line alone, not the last-message text the snapshot also prints). " +
      "A blocking read ends early when a peer messages you, so you are never deaf while waiting. " +
      "stop: abort the agent (Ctrl-c if mid-run) and close its pane. " +
      "Agents are addressed by name, exactly as mux_list reports it; pane titles never address anything.",
    promptSnippet:
      "inspect a mux agent by name (live state or screen, with wait_for) or stop it",
    promptGuidelines: [
      'Inspect mux peers on demand with mux_pane action=read: view=state is the live snapshot; view=screen the raw terminal; wait_for blocks until a pattern matches (e.g. "^idle$"). wait_for tests the observation subject only — for view=state the summary line, never the streaming tail or last messages shown in the result. Pull (inspect) when a report is overdue or a claim needs checking; push (report-in prompts) for completion.',
      'A blocking read keeps your turn busy: an inbound peer message releases it early and the result says "Interrupted" (read and answer that message instead of waiting again); without one, nothing reaches you until the wait returns. Prefer short waits, and never retry a wait that timed out — an agent blocked in a wait is working, never idle, so waiting on a peer that is waiting on you can never resolve. Answer it with mux_send instead.',
      "mux_pane action=stop aborts an agent (Ctrl-c if mid-run) and closes its pane — how you tear down finished subagents.",
      "mux addresses agents only. A pane that is not one — your shell, a non-pi program, an agent without this extension — is outside mux: reach it with bash plus the multiplexer's own CLI (see that multiplexer's skill), not with mux tools.",
    ],
    parameters: paneParameters,
    prepareLoadout: () =>
      deps.multiplexer ? undefined : { hiddenDeclarations: [PANE_TOOL] },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      let content =
        theme.fg("toolTitle", theme.bold("mux_pane ")) +
        theme.fg("toolTitle", args.action ?? "…");
      if (args.agent) content += theme.fg("muted", ` agent=${args.agent}`);
      text.setText(content);
      return text;
    },

    async execute(_toolCallId, params, signal, onUpdate): Promise<MuxResult> {
      const guard = backendGuard();
      if (guard) return guard;
      const { action, agent } = params;
      if (action === "read") {
        return run(action, () => doRead(agent, params, signal, onUpdate));
      }
      return run(action, () => doStop(agent));
    },
  });

  pi.registerTool({
    name: LIST_TOOL,
    label: "Mux list",
    description:
      "List the live mux agents of the current multiplexer session: each one's name (the address the mux tools take), its pane id (diagnostics only) and pid, yourself marked. Stale descriptors are verified and pruned during the scan; panes that are not agents are hidden (a hidden-count note is the only trace).",
    promptSnippet: "list the live mux agents of this multiplexer session",
    promptGuidelines: [
      "Run mux_list before spawning — it confirms the session state and gives you your own name, which report-back prompts should embed (a peer addresses you by it).",
    ],
    parameters: listParameters,
    prepareLoadout: () =>
      deps.multiplexer ? undefined : { hiddenDeclarations: [LIST_TOOL] },

    async execute(): Promise<MuxResult> {
      const guard = backendGuard();
      if (guard) return guard;
      return run("list", () => doList());
    },
  });

  pi.registerTool({
    name: SPAWN_TOOL,
    label: "Mux spawn",
    description:
      "Spawn a new pi agent pane/tab in this multiplexer session with env forwarding, a task delivered as an @file message, an optional context (fresh default = the task alone; fork = starts from your conversation before this turn), and an optional named profile. Fire-and-forget — the new agent is an ordinary peer: message it with mux_send, inspect it with mux_pane. Give exactly one of task (inline text) or task_file (an existing prompt file).",
    promptSnippet:
      "spawn a pi agent into a new mux pane/tab, with env forwarding and a task",
    promptGuidelines: [
      "Spawn subagents with mux_spawn — fire-and-forget: give a handle (its name, and how you and the human will refer to it — name it after its role, e.g. reviewer), a self-contained task (inline task text, or task_file for bulk), and optionally context (fresh default = the task alone, the child sees none of your conversation; fork = starts from your conversation before this turn when it needs what you discussed), cwd, model, placement (right/down = pane beside you for short-lived agents; tab = own tab for long-lived or many), profile, focus.",
      "Address the spawned agent by the name the receipt reports (mux_send agent=…), not by pane id: the name is what survives a reload, a resume into another pane, and the human's /resume list.",
      "For context-demanding tasks — exploring an unfamiliar codebase, reading or scanning many files, broad searches — prefer spawning a subagent (task as prompt file) and reviewing its output with mux_pane action=read, keeping your own context lean. Do not delegate small tasks (a few files, a quick lookup) or work that needs your conversation context: a fresh spawned agent sees none of it (pass context=fork when it needs what you discussed before this turn), so give it a self-contained task with objective, constraints, and expected output.",
      "For raw multiplexer control (layouts, floating panes, arbitrary commands), use bash plus that multiplexer's skill instead of mux.",
    ],
    parameters: spawnParameters,
    prepareLoadout: () =>
      deps.multiplexer ? undefined : { hiddenDeclarations: [SPAWN_TOOL] },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const content =
        theme.fg("toolTitle", theme.bold("mux_spawn ")) +
        theme.fg("muted", args.handle ?? "…");
      text.setText(content);
      return text;
    },

    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<MuxResult> {
      const guard = backendGuard();
      if (guard) return guard;
      // Cross-validation (the oneOf mostly covers this at the schema
      // level) with instructive, echoed errors: a model that believes it
      // emitted a task sees the mismatch and self-corrects in one turn.
      const invalid =
        params.task === undefined && params.task_file === undefined
          ? 'spawning requires "task" or "task_file"'
          : params.task !== undefined && params.task_file !== undefined
            ? '"task" and "task_file" are mutually exclusive'
            : null;
      if (invalid) return invalidArgs("spawn", params, invalid);
      return run("spawn", () =>
        doSpawn(
          params,
          ctx.cwd,
          ctx.sessionManager.getSessionFile(),
          ctx.sessionManager,
          deps.runBaseLeafId(),
        ),
      );
    },
  });
  // ── /broadcast slash command ──────────────────────────────────────

  // The human-invoked twin of the broadcast action: the same runBroadcast
  // core with the flags the action never sets — includeSelf, so this
  // pane's agent receives the message too, and human, so every recipient
  // (this pane included) gets it verbatim, as a regular user message — no
  // `<sender>` block. The report goes to the user
  // as a UI notification, not into the conversation. Registered only
  // inside a multiplexer, where there is a pane to deliver from — outside it
  // the tool hides itself (prepareLoadout) and the command is simply absent.
  if (deps.multiplexer) {
    pi.registerCommand("broadcast", {
      description:
        "Broadcast a message to every live mux agent in this multiplexer session — yourself included (the mux_send broadcast action excludes you)",
      handler: async (args: string, ctx) => {
        const text = args.trim();
        if (!text) {
          ctx.ui.notify("Usage: /broadcast <message>", "error");
          return;
        }
        const outcome = await runBroadcast(text, {
          includeSelf: true,
          human: true,
        });
        ctx.ui.notify(
          outcome.report,
          outcome.targetCount > 0 &&
            outcome.failed.length === outcome.targetCount
            ? "error"
            : "info",
        );
      },
    });
  }
}
