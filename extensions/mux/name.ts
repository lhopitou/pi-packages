/**
 * name — the model-facing address of a mux agent.
 *
 * Two identities, kept apart on purpose:
 *
 * - the **pane id** is the mesh's internal key: descriptor filename, socket
 *   name, every backend call. It is dialect-shaped and the multiplexer
 *   recycles it (`close-pane` then `new-pane` hands the number out again), so
 *   it is never what a model is asked to spell.
 * - the **name** is a slug claimed in the session's descriptor directory: the
 *   pi session name when there is one, a minted pair otherwise, with a tail
 *   slice of the pi session id appended when the slug is taken.
 *
 * The slice is a *tail* rather than a prefix because session ids are UUIDv7:
 * their leading hex is a millisecond timestamp, so every session started
 * within ~65 s shares a 4-char prefix, while the trailing hex is random.
 *
 * Claims are `O_EXCL` files next to the descriptors, which makes allocation
 * atomic without a coordinator (two agents may start at the same instant) and
 * keeps a name retired for the life of the session directory — a name in
 * someone's transcript never later means a different agent. A claim is
 * re-takeable only by the agent that owns it, recognised by its recorded pi
 * session id: that is what keeps `/reload` and a resumed session on their own
 * name without opening a window in which a stranger could steal one.
 */

import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { listDescriptors, pidAlive } from "./socket.ts";

/** Longest slug kept — names are spoken, pasted and read by models. */
const MAX_SLUG_LENGTH = 32;

/** Shortest-to-longest session id tails tried before random fallback. */
const TAIL_LENGTHS = [6, 8, 10, 12] as const;

/** Lowercase, dash-separated, safe as a filename and as a tool argument. */
export function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, "");
}

/** Trailing hex of a session id: unique where its prefix is a timestamp. */
export function sessionIdTail(sessionId: string, length = 6): string {
  return sessionId
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .slice(-length);
}

const ADJECTIVES = [
  "swift",
  "quiet",
  "bright",
  "steady",
  "hazy",
  "nimble",
  "plucky",
  "plain",
  "keen",
  "tidy",
  "brisk",
  "candid",
  "mellow",
  "solar",
  "lunar",
  "amber",
] as const;

const NOUNS = [
  "otter",
  "harbor",
  "falcon",
  "willow",
  "cinder",
  "meadow",
  "compass",
  "lantern",
  "quartz",
  "heron",
  "thistle",
  "basalt",
  "delta",
  "ember",
  "juniper",
  "marlin",
] as const;

/** A legible default when nothing names this agent (`swift-otter`). */
export function mintName(): string {
  const pick = <T>(list: readonly T[]): T =>
    list[randomBytes(1)[0]! % list.length]!;
  return `${pick(ADJECTIVES)}-${pick(NOUNS)}`;
}

export interface ClaimOptions {
  /** This agent's pi session id — the collision suffix and the ownership key. */
  sessionId: string;
}

export interface ClaimResult {
  name: string;
  /** The candidate claimed is the preferred slug itself (no suffix). */
  fresh: boolean;
  /** This agent already held the claim (a /reload or a rename back). */
  reused: boolean;
}

/**
 * Claim a name in `dir`, suffixing with the session id's tail until one is
 * free. Never throws for a taken name — that is the normal collision path.
 *
 * A claim counts as one's own only when the recorded session id matches, so
 * `/reload` re-takes its name through the same path that refuses a stranger's,
 * and no reuse window exists between claiming and publishing a descriptor.
 */
export function claimName(
  dir: string,
  preferred: string,
  opts: ClaimOptions,
): ClaimResult {
  mkdirSync(dir, { recursive: true });
  const wanted = slugify(preferred);
  // Nothing named this agent (no session name, no handle): a minted name must
  // survive /reload, and the only record of it is the claim — found by owner,
  // which is why the claim stores the session id.
  if (!wanted) {
    const owned = ownClaim(dir, opts.sessionId);
    if (owned) {
      writeClaim(claimPath(dir, owned), owned, opts.sessionId);
      return { name: owned, fresh: false, reused: true };
    }
  }
  const base = wanted || mintName();
  const takenByLive = liveAgentNames(dir);

  const candidates = [base];
  for (const length of TAIL_LENGTHS) {
    const tail = sessionIdTail(opts.sessionId, length);
    if (tail) candidates.push(`${base}-${tail}`);
  }
  // Last resort, never reached in practice (65k-way distinct).
  candidates.push(`${base}-${randomBytes(2).toString("hex")}`);

  for (const name of candidates) {
    const path = claimPath(dir, name);
    const existing = readClaim(path);
    if (existing && ownsClaim(existing, opts.sessionId)) {
      writeClaim(path, name, opts.sessionId);
      return { name, fresh: name === base, reused: true };
    }
    if (existing || takenByLive.has(name)) continue;
    try {
      writeClaim(path, name, opts.sessionId, "wx");
      return { name, fresh: name === base, reused: false };
    } catch (err) {
      // Lost an O_EXCL race against a simultaneously starting peer.
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
  return {
    name: candidates[candidates.length - 1]!,
    fresh: candidates[candidates.length - 1] === base,
    reused: false,
  };
}

/**
 * Drop a claim this agent made but never published a descriptor for (a spawn
 * the backend refused). Safe exactly because nothing observed the name: no
 * receipt went out, so no transcript can be pointing at it. Only the owner may
 * release, checked by session id like the re-claim path.
 */
export function releaseName(
  dir: string,
  name: string,
  sessionId: string,
): void {
  const path = claimPath(dir, name);
  const claim = readClaim(path);
  if (!claim || !ownsClaim(claim, sessionId)) return;
  try {
    rmSync(path);
  } catch {
    // Already gone — a concurrent release, or the session dir was cleared.
  }
}

/** `$TMPDIR/pi-mux/<backend>/<session>/<name>.name` — ignored by the
 *  descriptor scan, which only reads `<pane>.json`. */
function claimPath(dir: string, name: string): string {
  return join(dir, `${name}.name`);
}

function writeClaim(
  path: string,
  name: string,
  sessionId: string,
  flag?: "wx",
): void {
  const claim = { name, sessionId, claimedAt: Date.now() };
  writeFileSync(path, JSON.stringify(claim, null, 2) + "\n", {
    mode: 0o600,
    flag: flag ?? "w",
  });
}

interface ClaimFile {
  name?: unknown;
  sessionId?: unknown;
  claimedAt?: unknown;
}

/** The name this session id last claimed, if any (a reload, or a rename back). */
function ownClaim(dir: string, sessionId: string): string | null {
  let best: { name: string; claimedAt: number } | null = null;
  for (const name of claimNames(dir)) {
    const claim = readClaim(claimPath(dir, name));
    if (!claim || !ownsClaim(claim, sessionId)) continue;
    const claimedAt = typeof claim.claimedAt === "number" ? claim.claimedAt : 0;
    if (!best || claimedAt > best.claimedAt) best = { name, claimedAt };
  }
  return best?.name ?? null;
}

/** Every `*.name` file in the descriptor directory. */
function claimNames(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((file) => file.endsWith(".name"))
      .map((file) => file.slice(0, -".name".length));
  } catch {
    return [];
  }
}

function readClaim(path: string): ClaimFile | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ClaimFile;
  } catch {
    return null;
  }
}

/** A claim is ours when it records our session id — and only then: an empty
 *  id (sessionless runs) can never prove ownership. */
function ownsClaim(claim: ClaimFile, sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    typeof claim.sessionId === "string" &&
    claim.sessionId === sessionId
  );
}

/** Names held by live agents right now — the claims liveness check. */
function liveAgentNames(dir: string): Set<string> {
  const names = new Set<string>();
  for (const entry of listDescriptors(dir)) {
    const { name, pid } = entry.descriptor;
    if (name && pidAlive(pid)) names.add(name);
  }
  return names;
}
