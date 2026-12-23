# mux — agent-to-agent messaging in a terminal multiplexer

**Status:** implemented — v1 (pane-id addressing) superseded by v2: the
multiplexer seam plus [Names](#names); validated live in zellij 0.46, with the
name-claim rules covered by unit checks
**Scope:** v1 ships one backend (zellij) behind a multiplexer seam — see
[The multiplexer seam](#the-multiplexer-seam)
**Planned location:** `~/pi-packages/extensions/mux/` (`index.ts`, `tool.ts`,
`socket.ts`, `multiplexer.ts`, `zellij.ts`, `name.ts`), wired into `settings.json`
via the `pi-packages` package entry.

## Motivation

Multi-agent work in zellij is currently hand-assembled from the zellij skill
(raw CLI via bash) and pi-worktree (status-file polling). Observed friction:

- **Discovery ceremony** — agents run `list-sessions` → `list-panes` before
  doing anything, and re-derive pane state every turn.
- **Clunky output reading** — `dump-screen` polling loops with ANSI noise, no
  wait-for-signal primitive.
- **Polling coordination** — the coordinator babysits status files in
  `worktree_wait` rounds instead of being notified.

mux gives every pi agent inside zellij two capabilities: **addressing other
agent panes** (send messages that arrive as user messages; inspect their live
state without screen-scraping) and **spawning new agent panes** with the
environment footguns handled. There is deliberately no parent-child protocol:
any two agents are peers, so the user can open two panes by hand and prompt
them to collaborate as easily as a coordinator can spawn a fleet.
Who-reports-to-whom is a convention carried by prompts and skills, not by the
extension.

Raw multiplexer control stays in bash — agents keep direct zellij CLI access
for everything that is not an agent.

pi-worktree will eventually migrate onto this extension (see
[Migration path](#migration-path-pi-worktree)); v1 does not interoperate with
it and does not need to.

## Goals / non-goals

**Goals**

- `send`: deliver a message from one agent pane to another; it arrives as a
  user message in the recipient's conversation (turn if idle, steered mid-run if busy).
- `read`: inspect another agent pane's current activity (tool call, streaming
  text, idle state) without screen-scraping — on demand, never pushed.
- `spawn`: create a new agent pane (or tab) with correct env forwarding and
  task delivery, fire-and-forget.
- Stateless discovery — no registries, handshakes, or connection state.
  (Names add *claims*: `O_EXCL` files that allocate an address and keep it
  retired. They are not a registry — nothing is looked up by anything but a
  directory scan, and no claim is ever consulted for liveness.)
- Zero declaration cost when not inside zellij.

**Non-goals (v1)**

- A second backend (tmux). The seam exists so this is an adapter plus a line in
  `multiplexer.ts`, not a redesign; nothing is implemented until zellij is
  validated.
- Generic multiplexer tooling — raw zellij control remains bash + the zellij skill.
- Arbitrary-command panes (`mux_spawn` spawns pi only).
- Git worktree creation (`mux_spawn` takes a cwd; worktree setup stays with the
  coordinator flow, for now).
- Pushed state, reports, or crash notifications — everything is on demand.
  Coordination semantics (who reports what to whom) live in prompts/skills.
- Cross-zellij-session messaging — settled non-goal: panes in *other* zellij
  sessions are never addressable; no `session` parameter is planned.

## Architecture

Single mode — every pi instance running this extension inside a multiplexer
is a peer. Each peer:

1. **Listens** on a unix socket at a path derived from what the multiplexer
   already injects into every pane (zellij: `ZELLIJ_PANE_ID`,
   `ZELLIJ_SESSION_NAME`):

   ```
   $TMPDIR/pi-mux/<backend>/<session>/<pane-id>.sock
   ```

2. **Publishes a descriptor file** next to it:

   ```
   $TMPDIR/pi-mux/<backend>/<session>/<pane-id>.json   (mode 0600)
   {"socketPath": "…", "token": "…", "pid": 1234, "backend": "zellij",
    "sessionName": "api-refactor", "sessionId": "01a23ad9-…",
    "name": "reviewer", "startedAt": 1710000000000}
   ```

   The directory is namespaced by backend so two multiplexers' sessions of the
   same name never share it, and their bare pane ids never cross-address.

3. **Serves two request types** on that socket (connect–send–close, NDJSON):
   `message` (inject as user message) and `state` (live activity snapshot).

**File keys vs. addresses.** Socket and descriptor *filenames* use the
backend's canonical pane id (zellij: the bare pane number — `$ZELLIJ_PANE_ID`
is already bare, and `normalizePaneId` maps `terminal_17` → `17`), because that
is the id the backend guarantees per live pane and what the pane-list
correlation prunes by. The **name** a model or human spells lives *inside* the
descriptor — see [Names](#names). Discovery stays a directory scan: a sender
needs no registry, handshake, or prior relationship, and `list` is computed on
demand by correlating descriptors with `list-panes`.

```mermaid
flowchart LR
    subgraph S["$TMPDIR/pi-mux/&lt;backend&gt;/&lt;session&gt;/"]
        D5["5.json + .sock<br/>name: architect"]
        D9["9.json + .sock<br/>name: reviewer"]
        C9["reviewer.name<br/>claim"]
    end
    D9 -.->|"claimed before it published"| C9
    A["pi, pane 5 (architect)"] -->|"mux_send agent=reviewer 'done, PR opened'"| D9
    D9 --> B["pi, pane 9 (reviewer)"]
    B -->|"sendUserMessage('<sender …/>' + body)"| B2[agent loop]
    A -->|"mux_pane action=read agent=reviewer view=state"| D9
    B -->|"tool call, streaming tail, idle…"| A
    A -->|"mux_spawn handle=tests task='…'"| Z[zellij new-pane]
```

### Names

Agents are addressed by **name**; the pane id is internal plumbing.

| | Name | Pane id |
|---|---|---|
| Role | the address a model spells and a human speaks | the mesh's internal key |
| Shape | slug — `reviewer`, `swift-otter` | backend-shaped — `17` in zellij |
| Stability | claimed, never reassigned within a session | recycled by the multiplexer |
| Lives in | `name` in the descriptor + `<name>.name` claim | descriptor/socket filename |

Why not the pane id: the multiplexer recycles it (`close-pane` then `new-pane`
hands the number out again), so a transcript saying "pane 9 said this" can
later mean a different agent; and `terminal_<n>` is a zellij shape a second
backend would have to imitate. A name is legible, unambiguous within the
session, and retired when its agent goes away.

**Claiming.** One `O_EXCL` file per name in the session directory —
`<name>.name`, `{ name, sessionId, claimedAt }` — created by
`claimName(dir, preferred, { sessionId })` in `name.ts`:

1. `preferred` is `PI_MUX_NAME` (a spawner claimed on the child's behalf),
   else the pi session name (`/name`, `--name`, a resumed session's own name).
2. With nothing preferred, the claim **this session id already owns** is
   re-taken (`ownClaim`, latest `claimedAt`) — which is how a minted name
   survives `/reload`; only then does `mintName()` pick an adjective-noun pair
   (256 combinations).
3. Otherwise: the slug, then the same slug with a tail slice of the session id
   (6, 8, 10, 12 hex chars), then random hex.

Ownership is exact — a claim is re-takeable only by the agent whose session id
it records. That one rule covers `/reload` and a resume into another pane
keeping their address, and it leaves no window in which a stranger could steal
a name between claiming it and publishing the descriptor that shows it.

**Why the tail, not the prefix.** pi session ids are UUIDv7: the leading hex is
a millisecond timestamp (`01a23ad9-…`), so sessions started within ~65 s share
a 4-char prefix, while the trailing 62 bits are random. Unit-checked against
two ids that differ only in their tail.

**Retirement.** A dead agent's claim is kept for the directory's life, so a
new agent cannot inherit an identity a transcript mentions — and re-spawning a
finished `reviewer` yields `reviewer-9f4c21` rather than a silent second
`reviewer`. One exception, safe because nothing observed it: a spawn the
backend refuses releases its claim (`releaseName`), so the retry keeps the name
that was asked for.

**Sources by agent kind.**

| Agent | Name from |
|---|---|
| spawned by an agent | its `handle` — the spawner claims it *before* the child starts, so the spawn receipt is the child's real address rather than a guess |
| started by a human | `--name` or `/name`; else minted |

**Rename.** `/name` fires `session_info_changed` → re-claim →
`MuxServer.rename()` republishes the descriptor. Peers resolve names at send
time (a descriptor scan per request), so nobody needs notifying; a peer still
holding the old name fails loudly instead of misdelivering.

**Limits.** Names live in `$TMPDIR` with the descriptors, so they survive
`/reload` and a resume into another pane of the same multiplexer session, but
not an OS tmp cleanup or a resume into a *different* multiplexer session —
where no peer of the name exists anyway. An oversized slug is capped at 32
characters; a session name with spaces or punctuation is slugged
(`Refactor auth module` → `refactor-auth-module`).

**Tolerated alias.** A raw pane id still resolves (an older transcript, a human
typing one), but nothing mux prints is a pane id, and the alias is not
documented in the tool descriptions.

### Listener lifecycle

Created on `session_start` (never from the factory — the extension docs forbid
background resources there), **and only when a backend detects its session** —
outside a multiplexer there is no pane to address and the tool is hidden
anyway. Removed on `session_shutdown`. `/reload`
replaces the runtime: the listener comes back
at the same deterministic path with a fresh token in the descriptor. Senders
re-read the descriptor per message, so a reload is at worst a brief window of
delivery failures, not a protocol event.

### Descriptor lifecycle and pruning

Descriptors die two ways, and both are needed because each alone has a hole:
**best-effort removal at the source** and **authoritative verification at
every use**.

### The multiplexer seam

Everything below the tools is multiplexer-agnostic by construction: `socket.ts`
(sockets, descriptors, peer state, wire protocol) and `tool.ts` (send / read /
list / spawn) reach panes only through the `Multiplexer` interface declared in
`multiplexer.ts`. `zellij.ts` is its only implementation.

```ts
name, envHint, paneHint // dialect words: this backend's name, the env it needs,
                         //   and how to inspect a pane that is not an agent
                         //   (`paneHint` = zellij's `dump-screen -p <pane-id>`)
detect(env)              // → { sessionName, paneId } | null
normalizePaneId(pane)    // canonical id: "17" ≡ "terminal_17"
listPanes()              // → MuxPane[] { id, title } — plugins filtered here,
                         //   bare terminal panes kept (pruning needs them)
dumpScreen(paneId)       // viewport text, ANSI stripped (agents only, by contract)
interrupt(paneId)        // abort a run (zellij: ctrl-c); best effort, may no-op
closePane(paneId)
spawnPane({ …cmd, placement: "right" | "down" })
spawnTab(cmd)             // two steps in zellij: new-tab, then resolve the pane
```

Four rules keep the seam honest:

- **Identity is a value, not adapter state.** Backends are stateless; the
  detected `{backend, session}` pair travels explicitly (`detectMultiplexer`,
  once at load, while the creator's env is intact). No singletons — `/reload`
  and sessions in different panes must not share it.
- **The adapter measures, the tool reasons.** `listPanes()` returns panes, not
  verdicts; the tool decides what is an agent (that is what descriptors are
  for) and composes receipts.
- **Two failure classes.** A failed command throws (the tool renders it as an
  error). A normal, caller-actionable refusal returns
  `SpawnResult` `{ok: false, reason, hint}` — the adapter phrases *what*
  happened in its dialect ("zellij destroys new tabs in sessions with zero
  attached clients" → attach once, or use a pane), the tool composes the
  consequence (nothing was registered; the task file stays at …).
- **Spawn commands are argv.** `env K=V …` prefixing is POSIX-generic, so
  `tool.ts` builds one argv; an adapter whose multiplexer takes a command
  *line* instead (tmux) quotes it itself.

Adding a backend: write `<mux>.ts` exporting a `Multiplexer`, add it to
`backends` in `multiplexer.ts`, add its env hint. No change to `tool.ts`,
`index.ts`, or `socket.ts`. Socket paths namespace by `backend.name`, so two
multiplexers never cross-address, and declarations stay static: a backend that
could not honour a schema value (say `placement: "tab"`) would need a
capability flag consumed by the *declaration* builder, not a runtime branch —
not added yet because no backend needs it.

Deliberately outside the seam: cross-session and cross-server discovery,
layouts and floating panes, remote multiplexers, arbitrary key injection.

**Graceful removal (best effort).** On `session_shutdown` the extension closes
its listener and unlinks its own descriptor and socket file. This covers
`/exit` and pane closes that let pi shut down (SIGTERM/SIGHUP). It covers
nothing under SIGKILL, a crash, or power loss — pruning must assume it never
ran.

**Verification at use (authoritative), in two cost tiers.** The hot path
(`send`, `read`) spawns no backend process: it re-reads the target descriptor
(already mandatory — fresh token), then `kill(pid, 0)`. The cold path (`list`)
additionally correlates every descriptor against the backend's pane list
(zellij: `list-panes --json`):

| Signal | Check | Catches |
|---|---|---|
| pid alive | `kill(pid, 0)` — `ESRCH` = dead | killed/crashed pis, including ones whose pane still shows `exited` |
| pane exists | pane id present in the backend's pane list (`list-panes --json`) | pid **reuse** — a fresh unrelated process answering signal 0 for the recycled number |

The signals are complementary: a reused pid false-passes signal 0 but its
pane is absent from `list-panes`; a dead pi inside a live pane is invisible to
`list-panes` alone. `list` reports a pane as a live mux agent only where both
pass; the hot path approximates that cheaply with pid alone.

**Prune rule.** Hot path: dead pid → unlink the descriptor *and* socket file,
then return the instructive error below — no delivery attempt. Cold path:
either signal failing → unlink both, omit the pane, and say it was pruned.
Unlink is same-user, idempotent, race-safe against concurrent prunes
(`ENOENT` ignored), and guarded against racing the target's `/reload`:
re-read the descriptor immediately before unlinking and abort the prune if
the on-disk `pid` no longer matches the one observed dead — a reload has
rewritten the file, and unlinking the fresh descriptor would silently drop a
live peer from the mesh until its next reload. Connect refused with a *live*
pid is never pruned: it is ambiguous (mid-`/reload`, crashed listener) and
the pane still lives.

**`send`/`read` failure taxonomy** — three instructive errors, no silent or
fallback path:

| Situation | Diagnosis | Result |
|---|---|---|
| No agent is named that | wrong name, or the target is not an agent at all (a shell pane, a non-pi pane, an extension-less pi) | hard error — there is **no paste fallback**; the message carries the backend's `paneHint` for reaching a non-agent pane |
| Dead pid (hot) / failed signal (cold) | peer died | prune + error pointing at `mux_list` |
| Connect refused, pid alive | mid-`/reload` or a crashed listener | retry-window error; if persistent, the peer is wedged — `mux_pane action=read agent=<name> view:screen` still reaches its pane |

**Deliberately not done.** No background sweeper, no TTL or mtime staleness —
pruning rides on demand, and age is not a liveness signal (a weeks-old agent
is healthy). No `stop` special case — `mux_pane action=stop` strands the target's
descriptor for at most one pruning cycle. Whole-session orphans (the zellij
session itself destroyed, so no peer of it survives to scan its directory)
are accepted garbage: `$TMPDIR` is transient, the files are ~150 bytes, and
sweeping sibling sessions would need `zellij list-sessions` correlation —
cross-session scope, rejected.

## Tool surface

Four tools, one per action family — `mux_send`, `mux_pane`, `mux_list`,
`mux_spawn` — so each family's required parameters live in the JSON schema
itself. A single `action`-discriminated tool cannot mark per-action
requirements, and schema-required members survive emission where models that
stochastically drop trailing *optional* arguments mid-emission (GLM) would
lose them: actions that share a required field are grouped (send/broadcast → `text`;
read/stop → `agent`), and spawn's `task`/`task_file` get a schema of their own
under a `oneOf`. `execute()` cross-validation remains as the
runtime backstop, returning instructive errors that echo the received
arguments so a model that believes it emitted a parameter can see the
mismatch and self-correct in one turn.

```typescript
// mux_send — message agents
Type.Object({
  action: StringEnum(["send", "broadcast"]), // required
  text: Type.String(),                       // required — both actions deliver text
  agent: Type.Optional(Type.String()),       // send: target agent name, as mux_list reports it
})

// mux_pane — inspect / tear down
Type.Object({
  action: StringEnum(["read", "stop"]),                 // required
  agent: Type.String(),                                  // required — target agent name
  view: Type.Optional(StringEnum(["state", "screen"])), // default "state"
  wait_for: Type.Optional(Type.String()),    // regex; blocks until matched (read)
  timeout_s: Type.Optional(Type.Number()),   // default 10 for waiting reads
})

// mux_list — the session's live mux agents
Type.Object({})

// mux_spawn — create an agent pane/tab
Type.Unsafe<SpawnParams>({
  type: "object",
  properties: {
    handle: Type.Optional(Type.String()),    // the child's address; also its pane title and pi session name
    task: Type.Optional(Type.String()),      // inline task text (written to a prompt file)
    task_file: Type.Optional(Type.String()), // existing prompt file; its contents are wrapped in the task @file
    cwd: Type.Optional(Type.String()),       // child working directory (default: own cwd)
    model: Type.Optional(Type.String()),     // child model, "provider/modelId" (default: child's own settings)
    context: Type.Optional(StringEnum(["fresh", "fork"])), // default "fresh"
    placement: Type.Optional(StringEnum(["right", "down", "tab"])), // default "right"
    focus: Type.Optional(Type.Boolean()),    // default false — never steal the user's focus
    profile: Type.Optional(Type.String()),   // named system-prompt profile for the child (--profile <name>)
  },
  oneOf: [{ required: ["task"] }, { required: ["task_file"] }],
})
```

`StringEnum` here is a local helper, not pi-ai's: pi-ai's returns a pi-schema
`Schema<T>`, which TypeBox's `Static` cannot infer, so enum fields degrade to
`unknown` in `parameters`. The local one wraps the same
`{ type: "string", enum: [...] }` runtime schema in `Type.Unsafe` to keep the
literal-union static type (tool.ts) — `spawnParameters` uses `Type.Unsafe`
directly, for the literal unions plus the root-level `oneOf`.

### Actions

| Tool / action | Semantics |
|---|---|
| `mux_list` | Live mux agents of the current session by **name**, each with its pane id (diagnostics) and pid, own line marked. Bare panes are correlated against descriptors only to drive pruning — they are not mux-addressable, so they are not listed (a hidden-count note is the only trace). Computed on demand — nothing is cached; stale descriptors are verified and pruned during the scan. |
| `mux_send` `send` | `agent` + `text` → resolve the name to a descriptor, connect to its socket, deliver, disconnect. Recipient injects a user message whose first part is `<sender kind="agent" session="<pi session id>" name="<sender name>"/>` and whose second part is `<text>` (idle → turn, busy → `steer` — the message enters after the current assistant turn, not queued behind the whole run). No such agent → instructive error (wrong name, or not an agent at all — carrying the backend's `paneHint`); target dead → descriptor pruned; mid-`/reload` → retry window; see [Descriptor lifecycle and pruning](#descriptor-lifecycle-and-pruning). |
| `mux_send` `broadcast` | `text` → the same message to every live mux agent of the session: the `mux_list` scan's agent set (verification + pruning included), the own pane excluded — self-delivery would inject into the sender's own run. Delivery is the send wire path per pane, reached fresh per target so a mid-scan reload is picked up, not failed. Per-pane outcomes; a failing pane is reported, not fatal — partial delivery is a normal result, total failure an error. |
| `mux_pane` `read` | Inspect an agent on demand, by name. Views below. The only blocking action (only with `wait_for`). |
| `mux_spawn` | Create an agent pane/tab with env forwarding + task delivery + optional named profile (`profile`) and context (`context`: `fresh` default, or `fork`, details below), claim the child's name before it starts, return `{agent, paneId}`. Fire-and-forget — the new agent is an ordinary peer; whether and how it reports back is up to the prompt that tasked it. |
| `mux_pane` `stop` | Resolve the name, abort the agent (Ctrl-c if streaming) and close its pane. The name stays retired. |

There is deliberately **no `wait` action and no report hook**. An agent that
wants to block can use `mux_pane` `read` with `wait_for: "^idle$"` on
`view: "state"`. Reporting conventions ("message `reviewer` when done") belong
to the instructing prompt — the coordinator and worktree skills carry them.

### The `/broadcast` slash command

The `mux_send` broadcast action has a human-invoked twin registered by the same
`registerMux` (tool.ts): `/broadcast <message>`. Same `runBroadcast` core —
the `list` scan and pruning, a fresh reach per target, per-pane outcomes —
with the flags the action never sets:

| | Invoked by | Own pane | Message |
|---|---|---|---|
| `mux_send` broadcast (tool action) | the agent, steered by its prompt | excluded — self-delivery would inject into the sender's own run | agent-to-agent: a `<sender …/>` block naming the sender, then the text — provenance a peer needs |
| `/broadcast <message>` (slash command) | the human, typing it | included — the user wants every agent to get it, this pane's too | `human: true` on the wire request → injected verbatim: a regular user message, indistinguishable from typing, in this pane too |

Self-delivery rides the same socket path as any peer (idle → turn, busy →
steer), so the current session receives the message and starts processing
it like any user input. The fan-out report goes to the human as a UI
notification, not into the conversation. Outside zellij the command is not
registered at all (the tools hide themselves there too).

### `read` views

| View | Source | Freshness | Use |
|---|---|---|---|
| `state` (default) | Socket query to the target peer's listener | Exact, mid-stream | Current tool call (name, truncated input, duration), streaming text tail, last user/assistant messages, working/idle, session file. With `wait_for`: polls the peer's live state until the pattern matches. |
| `screen` | `zellij action dump-screen`, on the pane resolved from the agent's descriptor | What you see | Last resort: the target stuck in a TUI dialog, terminal-level detail. `wait_for` here matches terminal output. A pane that is not an agent is not a mux address — the failure says how to reach it in the backend's own dialect (`paneHint`). |

`state` replies are served from events the extension already receives:
`tool_execution_start`/`end` (current tool call + duration), `message_update`
(streaming tail), `message_end` (last assistant text), `agent_start` /
`agent_settled` (working/idle).

**`wait_for` match targets:** for `state`, the pattern is matched against a
compact rendered summary line of the reply — `idle`, or
`working: bash — cargo test (41s)` — which is what makes `wait_for: "^idle$"`
meaningful; for `screen`, the terminal output. Nothing else in the result is
matched: the streaming tail and the last user/assistant messages are printed
but never tested, which the tool description states outright (agents otherwise
read `wait_for` as covering the whole snapshot they see).

### An inbound message releases a blocking read

`steer` is not preemptive: pi delivers a steering message after the current
assistant turn finishes executing its tool calls. A `read` with `wait_for`
sits exactly there, so without an explicit release a busy waiting peer is
deaf for up to `timeout_s` — and the sender was already told "delivered".
That starves the reply the wait is usually waiting for, and pairs with
retry-on-timeout into an unbounded stall.

So the wait yields to a message:

- `index.ts` keeps a `waitInterrupts` set; `MuxServer.onMessage` injects the
  message and then fires every armed interrupt with the sender (its name, or
  `pane <id>` from a peer that predates names).
- `doRead` arms one for the duration of its poll loop (`armWaitInterrupt`,
  disarmed in `finally`) and races the poll sleep against the interrupt, so
  release is immediate rather than at the next 1s tick.
- The result is **not an error** — `details.interrupted: true`, naming the
  sender and the last observation, plus a note when that observation already
  matched. Not retrying is the point; `isError` invites a retry. The message
  text follows as the next user message, so the result carries the notice and
  never duplicates the body.
- The `ok` reply gains `woken`, which turns the sender's receipt into
  "the peer was blocked in a mux_pane read wait — this message released it".

This only releases our own tool call: a peer blocked in `bash` stays blocked.
It also dissolves the two-agent deadlock whenever either side speaks — a pane
blocked in a wait is `working`, never `idle`, so "wait for the other to go
idle" can never resolve; the release lets the waiting agent answer instead.
Silent cycles (A waits B, B waits C) still need the wait state to be visible,
which `state` currently does not report.

### Declaration (hidden outside a multiplexer)

The describe-image pattern: the tools register active, but `prepareLoadout`
returns `hiddenDeclarations: [<tool>]` for each unless a backend was detected.
Hidden declarations also drop the tools' `promptGuidelines`, so outside a
multiplexer the model sees nothing (the tools stay registered and callable;
every `execute` gates on the same detection and returns a guard error naming
which backend needs which environment variables). Inside a multiplexer, the
guidelines are distributed
per tool — mux_send carries delivery etiquette (brief payloads, reports come
from the tasking prompt), mux_pane the pull-vs-push verification guidance and
the raw-zellij-control redirect, mux_list the pre-flight note, mux_spawn the
self-contained-task and delegate-heavy-work guidance.

## Ambient context injection

At `session_start`, the `context` event injects a short block:

- **Every peer:** its own **name** (the address peers spell), pane id (detail),
  backend and session name, and the note that other agents are addressable by
  name via `mux_send` / `mux_pane action=read` / `mux_list` — plus that panes
  which are not agents are reached with bash and the backend's own CLI.
- **Spawned agents additionally** (detected via `PI_MUX_PARENT_*` env):
  creator identity — parent **name** (falling back to its pane id), session
  name, cwd — plus the practical channel: "you were spawned by `reviewer`
  (session S); you are peers — reach them with `mux_send`, inspect them with
  `mux_pane action=read`. Whether and when to report back is set by your task,
  not by the extension." This stays *informational*: the injection identifies
  the creator and how to address them, but reporting expectations come from the
  task prompt, never from the protocol.

## Message delivery

- **Wire format** (one NDJSON line per request, connection closed after the
  reply):

```jsonc
// sender → recipient (agent-to-agent: sender block on injection)
{"type": "message", "token": "…", "fromPane": "5",
 "fromName": "architect", "fromSessionId": "01a2…",
 "fromSessionName": "pi-packages", "text": "done, PR opened"}

// sender → recipient (the /broadcast command: human, injected verbatim)
{"type": "message", "token": "…", "fromPane": "5",
 "fromName": "architect", "fromSessionId": "01a2…",
 "fromSessionName": "pi-packages",
 "human": true, "text": "standup time"}

// sender → recipient (read view:state; replyTo correlates)
{"type": "state", "token": "…", "replyTo": "req-7"}

// recipient → sender
{"type": "state", "replyTo": "req-7", "state": "working",
 "currentToolCall": {"name": "bash", "input": "cargo test", "runningMs": 41000},
 "streamingTail": "…", "lastUserMessage": "…", "lastAssistantText": "…",
 "sessionFile": "…", "sessionName": "api-refactor"}
```

- **Sender blocks:** the `<sender …/>` pattern is borrowed from pi-roam's
  harness (`plugins/harness/own.ts` and `senders.ts`). An agent-to-agent
  message is a user message whose **first content part** is its sender block
  and whose next part is the body; `human` messages (the `/broadcast` command)
  stay verbatim, with no block, so they remain indistinguishable from typing.
  - Fixed attributes per kind — `kind`, then `session`, then `name` — so the
    same sender is the same text and provider prompt caches hold; every value
    is escaped (`&`, `"`, `<`, `>`). `session` is the sender's pi session id
    (stable across `/reload` and resume), `name` its mux address.
  - Position, not text parsing, says who sent a message: a `<sender>` written
    inside the message's text does not count, matching pi-roam's rule. An
    older peer's request has no `fromSessionId` and no `fromName`; those fall
    back to an empty `session` and `pane <id>`.
  - A `senders` system-prompt section (`sender.ts`, `SENDERS_TEXT`) tells the
    model how to read the block, that an input with no block is local (typed
    at the terminal, a human `/broadcast`, or mux's ambient context), and that
    an agent's `name` is its `mux_send` address. Installed from
    `before_agent_start` into `systemPromptOptions.sections` (right for prompt
    caching: fixed text, Pi diffs sections and patches only when it changes).
- **Injection:** the recipient calls `pi.sendUserMessage()`. Idle → triggers
  a turn; busy → `deliverAs: "steer"` — the message steers the current run
  (enters after the current assistant turn), it does not queue behind the
  whole run. Messages integrate with the recipient's agent loop natively.
- **Auth:** every request carries the target's token from its descriptor.
  The honest threat model is the OS user account (descriptor and socket are
  `0600`); the token is defense-in-depth against same-user processes that
  guess the socket path without reading the descriptor.
- **Size:** no code-level limit and no truncation — messages are
  instructions, not data, and a truncated instruction silently changes
  meaning. A `send` injects verbatim into the recipient's context; keeping
  payloads brief is a tool guideline (see Declaration), and bulk data
  travels by file path.
- **Failure:** connect failure or token mismatch → the `send`/`read` tool
  result says so plainly (failure taxonomy in
  [Descriptor lifecycle and pruning](#descriptor-lifecycle-and-pruning));
  the sender decides what to do (retry after a moment, `list` to check).

## Spawn mechanics (zellij details)

- **Addressing:** by the name `handle` asks for — the spawner claims it
  *before* the child starts (from the child's `session-id`, its own env came
  from the parent), passes it as `PI_MUX_NAME`, and reports the claimed name
  in the receipt. A collision suffixes it (`reviewer` → `reviewer-9f4c21`) and
  the receipt says so. `handle` also sets the pane title and the child's pi
  session name (`-n`), so `/resume` shows it — the name is the address, the
  pane id is only where it lives.
- **Panes:** `zellij action new-pane --name <handle> --cwd <cwd> --no-focus
  -- <argv>`; the printed pane id is captured. `focus: true` drops
  `--no-focus`.
- **Tabs:** `zellij action new-tab --name <handle> --cwd <cwd> -- <argv>`
  prints the *tab* id; the pane id is resolved via `list-panes --json` by
  matching the non-plugin pane with that `tab_id`. Verified on zellij 0.46.
- **Headless-tab guard:** zellij destroys new tabs created in sessions with
  zero attached clients (verified). After a tab spawn, the extension confirms
  the pane exists; if it vanished, the result is an instructive error
  ("no attached client — attach once or use a pane instead").
- **Child argv:**
  `pi -a -n <handle> --session-id <handle>-<rand> [--fork <fork-source>] [--model <model>] [--profile <name>] "@<taskfile>"`.
  `-a` avoids the interactive trust prompt blocking a headless child;
  `--model` selects the child's model in `"provider/modelId"` form — omitted,
  the child falls back to its own `defaultProvider`/`defaultModel` settings
  (fleet patterns typically pin a cheaper/delegate model here);
  `--session-id` gives the child's session a predictable identity — the key
  its name claim is owned under, and something a human can `/resume` later;
  addressing itself is by name. The task is passed as an `@file` message so the
  child starts working immediately with no quoting hazards.
- **Profile (`profile`):** passed as `--profile <name>` (profiles.ts), so
  spawned subagents start with a chosen system-prompt profile. There is
  deliberately **no raw flag passthrough**: the `@<taskfile>` argument sits
  immediately after the caller-provided flags, so a value-taking flag passed
  without its value would silently swallow the task file as the flag's value
  — e.g. `--model` alone made the child die on `Model "@/tmp/..." not found`
  and `--name` alone would have consumed the task file as the session name
  with the child starting idle, no task, no error. A constrained parameter
  cannot dangle; the child just notifies and starts unprofiled on an unknown
  name.
- **Context (`context`):** borrowed from pi-roam's subagents. `fresh` (the
  default) starts the child with the task alone. `fork` starts it from the
  spawner's conversation **before the current run**: `before_agent_start`
  records the leaf id it saw (before the run's own prompt, tool calls and
  results), and `mux_spawn` writes that branch plus the parent header to a
  mode-0600 temp session file passed as `pi --fork <source>`. The child gets
  its own id (via `--session-id`) and a new session file under `--fork`,
  inheriting the conversation but never the `mux_spawn` call itself. Fork
  falls back to fresh when there is no prior history (first turn) or the
  parent is sessionless. `--fork` sets the child header's `parentSession` to
  the temp source; the child rewrites that header line at startup to
  `PI_MUX_PARENT_SESSION_FILE` so session-picker nesting points at the real
  spawner.
- **Task delivery:** the spawner's `<sender …/>` block comes first, then a
  blank line, then the task. Inline `task` text is written to
  `$TMPDIR/pi-mux-task-<handle>.md`; a `task_file` is read into the same
  temp wrapper, leaving the caller's file untouched.
- **Env forwarding:** panes are spawned with the mux server's environment
  (zellij panes inherit the zellij server's), which lacks the interactive
  shell's vars. The extension snapshots `PI_CODING_AGENT_DIR`, `PATH`, and all
  `PI_*` at load and passes them via `env` in the argv, along with the creator
  vars:

```
PI_MUX_NAME,                       # the name this child must claim
PI_MUX_PARENT_NAME,                # the spawner's name (its address)
PI_MUX_PARENT_PANE, PI_MUX_PARENT_SESSION,
PI_MUX_PARENT_CWD, PI_MUX_PARENT_PID,
PI_MUX_PARENT_SESSION_FILE
```

`PI_MUX_PARENT_SESSION` was `PI_MUX_PARENT_ZELLIJ_SESSION` before the seam;
both are written and either is read for one release, so spawner and child pair
up whichever vintage each side is. `PI_MUX_NAME` is read first by the child's
registration, ahead of any pi session name, so a spawner's choice wins over
whatever the child's session is later renamed to — and `PI_MUX_PARENT_NAME`
feeds the child's ambient context, with the parent's pane id as fallback.

`PI_MUX_PARENT_SESSION_FILE` is the spawner's own session file (empty when
it runs sessionless): at `session_start` the child writes it into its
session header's `parentSession`, so the session picker nests spawned
sessions under their spawner instead of listing each at the root. A fresh
child's header is only flushed once the first user or assistant message is
persisted, so an in-memory mutation at startup persists the link without
rewriting any file; a forked child's header is already on disk (from
`--fork`) and has that temp source rewritten in place to the real spawner.

## Zellij behaviors relied on (verified on 0.46.0)

- `new-pane` / `new-tab` print the created pane/tab id to stdout — capture it.
- `list-panes --json` includes `tab_id` per pane and, with a client attached,
  covers multiple tabs — used for tab→pane resolution and `list`'s
  pane-absence pruning.
- New tabs in sessions with **zero attached clients are destroyed
  immediately**; panes are not affected. Hence the spawn-time guard.
- `go-to-tab` takes a position index, not a tab id.
- Panes get `ZELLIJ_PANE_ID` / `ZELLIJ_SESSION_NAME` injected — every peer
  self-identifies, and socket paths are deterministic, without any forwarding.
- Commands spawned via `new-pane`/`new-tab` run with the zellij server's
  environment, exec'd directly (no shell) — hence explicit env forwarding.

## Rejected alternatives

**Zellij as transport for `send`** (`paste` + `send-keys Enter` into the
recipient's composer). Far simpler — no listener, no token — but rejected:
paste lands in whatever widget is focused, so a message arriving while the
recipient shows a **confirm dialog can confirm it** (e.g. auto-approving a
permission-gated action); no structured state queries are possible (readback
degrades to `dump-screen`, the exact friction this project exists to kill);
and zellij actions carry no authentication. Socket delivery has none of these
problems at the cost of one small listener per peer. Settled: `send` is
socket-only — no paste fallback and no `via` parameter; a pane without a
listener is a hard, instructive error ([Descriptor lifecycle and
pruning](#descriptor-lifecycle-and-pruning) has the taxonomy).

**Parent-child push protocol** (an earlier iteration of this design):
persistent connections, automatic reports on every `agent_settled`, crash
detection by connection drop, reload farewells with grace timers, a spawn
registry rebuilt by handshakes. Superseded by the peer model: it assumed a
coordinator-owned fleet, could not express two user-opened panes
collaborating, pushed state the parent did not ask for, and carried
significant connection-lifecycle machinery. Reporting moved into prompts
(deliberate `mux_send` calls), inspection became on-demand, and discovery
became stateless.

**Pane id as the address** (v1). Simpler — no claims, no naming — but the
multiplexer recycles pane numbers, so "pane 9 said this" in a transcript can
later mean a different agent; and `"17" ≡ "terminal_17"` puts a zellij shape in
front of the model, which the seam exists to avoid. Replaced by [Names](#names):
the pane id stays the descriptor filename, the name is what is addressed.

**pi session id as the address.** Unique by construction (UUIDv7), and stable
across `/reload` and a resume into another pane — but opaque where a name is
spoken, pasted into prompts, and read back in a receipt. It is used instead as
*the claim's ownership key*: it decides which agent may re-take a name, without
being something anyone has to spell.

**`transcript` read view** (tail of the target's session file, rendered from
its JSONL). Cut after living briefly in v1: session files are the whole
conversation, so the view reads large rendered entries into the observing
agent's context — token-expensive by default — and it duplicates what
`state` already answers ("what happened": the reply carries the last
user/assistant messages, plus the session-file path for a human who wants
full history via `/resume`). Reading a peer's history is a human job;
agents ask the peer.

## Migration path (pi-worktree)

Not in v1. When mux is proven:

1. The worktree skill's spawn step (its hand-rolled
   `zellij action new-tab … env PI_WORKTREE_* pi …` line) becomes `mux_spawn`.
2. The pi-worktree reporter's status-file writing is dropped entirely. The
   task prompt (worktree skill) instructs the agent to report back with
   `mux_send` to the coordinator pane when done — reporting becomes an
   explicit act by the agent, visible in both transcripts.
3. The coordinator tools change shape: `worktree_status` → `mux_list` +
   on-demand `mux_pane action=read`; `worktree_wait` rounds → replaced by reports
   arriving as user messages, with `read view:state wait_for:"^idle$"` as the
   blocking primitive when truly needed; `worktree_message` (session-file
   scraping) → dropped with the `transcript` view — reading whole session
   files into the model's context is token-expensive, and the state reply
   already carries the last user/assistant messages.
4. The coordinator skill and pi-worktree extension are updated/retired in the
   same change; the AGENTS.md conventions (worktree location, base-branch
   config) move to the worktree skill, which keeps owning git concerns.

## Validation plan

1. `pi -e ~/pi-packages/extensions/mux/index.ts` in two panes of a scratch
   zellij session; verify both listeners and descriptors appear.
2. `send` both directions with agents idle and busy (verify turn vs queue);
   verify the `<sender …/>` block formatting and the `senders` prompt section.
3. `read` both views against a working and an idle peer.
4. `spawn` end-to-end: pane created, env forwarded (child boots with models),
   creator context injected, task from `@file` starts work (once with an
   explicit `--model` override, once without), child reports
   back via `send` when the task prompt says to. Repeat with `context: "fork"`
   → the child starts from the conversation before the spawning run (not the
   `mux_spawn` call), and its session header's `parentSession` is the real
   spawner; a first-turn/sessionless spawn with `context: "fork"` reports
   fresh.
5. Tab spawn + headless guard (instructive error with no attached client).
6. `/reload` a peer → listener returns at the same path; `send` fails briefly
   then succeeds; descriptor token rotates correctly; a concurrent sender's
   prune is aborted by the pid re-read.
7. Kill -9 a peer → hot-path `send` returns a delivery error and unlinks
   descriptor + socket; close a pane without killing → `list` prunes it via
   the pane-absence signal; verify the files are gone in both cases.
8. Outside zellij → the mux tools absent from the model's tool list, and `/broadcast`
   absent from the command list.
9. `broadcast` end-to-end: the tool action excludes the own pane and
   delivers `<sender …/>`-prefixed messages; `/reload`, then `/broadcast <text>`
   (human-typed) includes it — every recipient gets the message verbatim,
   no `<sender>` block, and the current session starts a turn on it; a pane
   dying mid-scan shows as NOT delivered, not fatal.
10. Then wire `-extensions/mux/index.ts` into the `pi-packages` entry in
   `settings.json` and validate with `/reload`.

**Name checks (v2, run live unless noted).**

11. `mux_spawn` two agents with handles → receipts name them; `mux_list`
   lists `name (pane id)`; `mux_send agent=<name>` delivers and the peer sees
   `<sender kind="agent" … name="<sender name>"/>`; `mux_pane read agent=<name>` (state, `wait_for`)
   and `view=screen` work; `mux_pane stop agent=<name>` closes the pane.
12. Unknown name → instructive error carrying the backend's `paneHint`; a raw
   pane id still resolves (tolerated alias).
13. Re-spawn an occupied or retired handle → suffixed name in the receipt and
   in the spawn output's name note; descriptors and claims stay distinct.
14. `/name <x>` on a running peer → descriptor `name` rewritten, `mux_list`
   and later receipts show it; a peer holding the old name fails loudly.
15. `/reload` → the name is unchanged, for a named agent and for a minted one
   (the latter covered by unit checks: `ownClaim` finds the claim by session
   id). Kill a peer then respawn with the same handle → the name is retired,
   so the new agent is suffixed.

## Open question

- Tab naming: zellij ≥0.46 draws its own working/needs-you/done markers from
  pi's OSC 7501 program status (pi-worktree hides its renames for that
  reason) — confirm mux needs no rename logic of its own.

The other former questions are settled in the body: no paste fallback
(Rejected alternatives), no cross-session `send` (Non-goals), no code-level
message truncation (Message delivery), and descriptor pruning specified in
[Descriptor lifecycle and pruning](#descriptor-lifecycle-and-pruning).
