/**
 * multiplexer — the mux tools' port to the terminal multiplexer they run in.
 *
 * Everything below the tool surface is multiplexer-agnostic by construction:
 * `socket.ts` (sockets, descriptors, peer state, the wire protocol) and
 * `tool.ts` (send / read / list / spawn) know panes only through this
 * interface. `zellij.ts` is the only adapter today; a second one (tmux) means
 * another file plus a line in `backends` — no change above the seam.
 *
 * Identity is a value, not adapter state: backends stay stateless and the
 * session a process lives in travels as `MultiplexerSession`, detected once at
 * load (`detectMultiplexer`) while the creator's environment is intact.
 *
 * Deliberate non-goals, so "mux agnostic" does not become scope creep:
 * cross-session and cross-server discovery, layouts and floating panes, remote
 * multiplexers, arbitrary key injection. Raw multiplexer control stays in bash
 * plus that multiplexer's own skill.
 */

import { zellijMultiplexer } from "./zellij.ts";

/** The session this pi process lives in. */
export interface MultiplexerSession {
  /** Namespace for mux sockets and descriptors; unique per mux server. */
  readonly sessionName: string;
  /** Own pane, already canonical (see `normalizePaneId`). */
  readonly paneId: string;
}

/** The backend this process runs under, plus the session it lives in. */
export interface ActiveMux {
  readonly backend: Multiplexer;
  readonly session: MultiplexerSession;
}

/** An addressable pane. */
export interface MuxPane {
  /** Canonical id — what `pane` arguments accept and descriptor files are
   *  named after, so ids from here always compare equal to canonical ones. */
  readonly id: string;
  /** Display title, for `mux_list`. */
  readonly title: string;
}

export interface SpawnCommand {
  readonly name: string;
  readonly cwd: string;
  readonly focus: boolean;
  /**
   * Full argv, exec'd directly — no shell, so environment forwarding rides in
   * the `env K=V …` prefix (a POSIX assumption shared with every backend
   * here: each spawns a local process). An adapter whose multiplexer takes a
   * command line instead of argv (tmux) quotes this itself.
   */
  readonly argv: readonly string[];
}

export type SpawnResult =
  | { readonly ok: true; readonly paneId: string }
  | {
      /** A normal, caller-actionable refusal — not a command failure. */
      readonly ok: false;
      /** What the backend refused to do, in its own dialect. */
      readonly reason: string;
      /** What the caller can do about it, in that dialect. */
      readonly hint: string;
    };

/**
 * One terminal multiplexer, in its own dialect behind neutral verbs.
 *
 * Failure classes, so adapters report them the same way: a command that fails
 * throws (the tool renders it as an error); a normal refusal with a fixable
 * cause returns `SpawnResult` with `ok: false` and a hint. Adapters phrase
 * `reason` and `hint`; `tool.ts` composes the consequence.
 */
export interface Multiplexer {
  /** Dialect name ("zellij"), used in user-visible text. */
  readonly name: string;
  /** The variables this backend reads, for the "not available" guard text. */
  readonly envHint: string;
  /**
   * How to inspect a pane that is not a mux agent, phrased in this dialect:
   * mux addresses agents only, so the failure text hands the caller the
   * backend's own command instead of pretending to reach the pane.
   */
  readonly paneHint: string;

  /** The session this process lives in, or null when outside this backend. */
  detect(env: NodeJS.ProcessEnv): MultiplexerSession | null;

  /** Canonicalize a user-supplied pane id: "17" ≡ "terminal_17". */
  normalizePaneId(pane: string): string;

  /**
   * The addressable panes of the current session. Two invariants the mux scan
   * depends on: `id` is canonical, and panes that can never host an agent
   * (zellij plugins) are filtered out here. Bare terminal panes are *not*
   * filtered — absence from this list is the pane-existence half of the
   * liveness check that prunes stale descriptors.
   */
  listPanes(): Promise<MuxPane[]>;

  /** Viewport text of a pane, ANSI stripped. */
  dumpScreen(paneId: string): Promise<string>;

  /**
   * Abort an in-flight agent run in the pane (zellij: Ctrl-c). Best effort by
   * contract: the only caller tolerates failure, so an adapter whose
   * multiplexer cannot inject keys resolves instead of throwing.
   */
  interrupt(paneId: string): Promise<void>;

  closePane(paneId: string): Promise<void>;

  /** Open a pane beside this one. */
  spawnPane(
    cmd: SpawnCommand & { placement: "right" | "down" },
  ): Promise<SpawnResult>;

  /** Open a tab and resolve the pane inside it (two steps in zellij). */
  spawnTab(cmd: SpawnCommand): Promise<SpawnResult>;
}

/** Every backend the extension knows; adding one adds a line. */
const backends: readonly Multiplexer[] = [zellijMultiplexer];

/**
 * The backend this process runs under, or null outside all of them — in which
 * case mux stays dormant: nothing listens, and every tool hides its
 * declaration.
 */
export function detectMultiplexer(env: NodeJS.ProcessEnv): ActiveMux | null {
  for (const backend of backends) {
    const session = backend.detect(env);
    if (session) return { backend, session };
  }
  return null;
}

/** What the guard says when nothing was detected: every backend's env needs. */
export function backendHints(): string {
  return backends.map((b) => `${b.name} needs ${b.envHint}`).join("; ");
}
