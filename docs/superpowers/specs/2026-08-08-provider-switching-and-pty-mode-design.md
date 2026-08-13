# Provider switching, PTY mode, and the conversation/binding split

**Status:** design, awaiting review
**Date:** 2026-08-08
**Touches:** `@cadre/protocol`, `@cadre/adapter`, `cadred`, `@cadre/client`
**Relates to:** DESIGN.md §4.1, §4.2, §6.2, §8

## 1. Problem

Three limitations, one root cause.

**1a. Vendor is fixed at spawn.** `Vendor` is a closed two-member enum
(`packages/protocol/src/primitives.ts:3`). `AdapterRegistry.resolve(vendor, adapterId?)`
runs once at spawn (`packages/daemon/src/manager.ts:303-316`), and `Session` holds
`private readonly agent: AgentSession` with no setter
(`packages/daemon/src/session.ts:37-48`). Every resume path — takeover
(`manager.ts:897-934`), archive fork (`:710-745`), mirror re-materialise (`:463-489`) —
mints a **new sessionId** and deliberately re-resolves the **same** vendor.

**1b. Mirror sessions are one-way.** For `class === "human-started"` sessions the daemon
tails a vendor transcript (`claude-tail` / `codex-tail`) and `send()` throws
`ReadOnlySessionError`. This is not a missing feature: the transcript is append-only
*output*, so there is no inbound path. The only escape is takeover, which is a one-way
door, and its safety rule is advisory text (`SessionPanel.tsx:215`) rather than an
enforced invariant.

**1c. Cross-vendor handover is lossy by construction.** The common industry approach —
observed in a peer product — is to start a fresh session on the new provider seeded with
a prose "handover message". Prior tool_use/tool_result pairs collapse into narrative, the
new agent reads a *claim* that a file was read rather than its contents, prompt cache is
discarded, and each successive switch summarises a summary.

**Root cause.** `sessionId` is a *binding* masquerading as a *conversation*. It
simultaneously identifies the durable thread and the specific process executing it, so
neither can change without destroying the other.

### 1.1 Design principle: CLI-first

**CLI support is a first-class concern, co-equal with the chat UI — not a fallback and not
a later phase. The chat UI reproduces what the CLI can do, and CADRE does not invent
session affordances the CLI lacks.**

This is a statement about *capability parity and priority*, not about defaults: `sdk`
remains the default mode (§3), and CLI-first does not mean PTY-first. Both surfaces are
supported at the same level of quality, and a feature is not done when it works in only
one of them.

This governs the **session interaction surface** — what a user can do to or with a running
agent. It does not govern CADRE's **orchestration layer** (multi-machine, multi-human,
presence, share roles, archival), none of which any CLI provides and all of which are the
reason CADRE exists.

Four consequences:

- **The chat UI's feature set is derived, not debated.** Any proposed chat affordance must
  name its CLI counterpart. Absent one, it is out of scope.
- **Capability parity is testable.** Whatever the CLI can do in `pty` mode is the
  specification for what the chat view must be able to reproduce: run the same conversation
  in both modes and diff the surfaces. This is a conformance check between two co-equal
  surfaces, not a claim that either is primary.
- **Slash commands must pass through.** Today `MessageInput` has no slash handling and
  `session.input` forwards text verbatim (`session.ts:108-110`), so `/model` reaches the
  agent as prose. `sdk` mode can satisfy the principle: `Query.supportedCommands()`
  (`sdk.d.ts:2273`) enumerates them, and a push notification carries mid-session changes
  (`:2687-2692`) — noting that `supportedCommands()` is captured at initialize and never
  reflects later changes, so clients must **replace** their cached list on that push rather
  than re-fetching. The chat composer therefore *derives* its command palette from the
  agent instead of hardcoding one.
- **Losing `canUseTool` in `pty` mode is not a regression** (§8.1). The CLI's own approval
  prompt is the reference behaviour; the structured `PermissionPrompt` in `sdk` mode is
  valuable only because it reproduces that prompt remotely. `respondPermission`'s
  `decision × scope` (`allow|deny` × `once|session`, `adapter.ts:83-92`) already mirrors
  the CLI's own options.

### 1.2 Implementation constraint: TypeScript now, Rust later

`cadred` is implemented in TypeScript and stays that way for this work. A Rust rewrite is
**deferred, not cancelled**, so the design is language-neutral even though the implementation
is not.

**The portability rule:** where the CLI and the Node SDK offer the same capability, use the
**CLI surface** — it is what the SDK wraps, it is documented, and it ports for free. Use
SDK-only APIs only where they are strictly better than restarting the process, and record each
as a known port cost.

Verified CLI surface: `--print` with `--input-format stream-json` /
`--output-format stream-json`, `--include-partial-messages`, `--replay-user-messages`,
`--permission-mode` / `--allowed` / `--disallowed` / `--tools`, `--mcp-config` /
`--strict-mcp-config`, `--model` / `--fallback-model` / `--effort`, `--session-id` /
`--resume` / `--fork-session`, `--settings` / `--setting-sources`.

#### Portability ledger

| Capability | TS mechanism | Rust path | Port cost |
|---|---|---|---|
| Spawn, resume, fork | CLI flags | identical | none |
| **T2 transplant + restore** | write JSONL, then `--resume` | identical | **none** — see below |
| Per-session MCP | `--mcp-config` | identical | none — also avoids the `mcpServers` collision caveat (§12) |
| Per-session model/endpoint | CLI flags + `env` | identical | none |
| Metadata store | `node:sqlite` (in-core, verified) | `rusqlite` (bundled) | none — same SQLite file, driver swap only |
| Mid-session model switch (T0) | `Query.setModel()` | stdin control protocol (undocumented) or restart | **T0 may degrade to T1** |
| Approval interception | `canUseTool` | permission frames in stream-json — *unverified* | needs a spike before the port |
| Slash-command palette (§1.1) | `Query.supportedCommands()` | no known CLI equivalent | needs a spike before the port |
| PTY + VT | `node-pty` + a JS VT emulator | `portable-pty` + `vte` / `wezterm-term` | reimplementation, but better crates |
| ACP mode (§6) | Node subprocess, stdio JSON-RPC | identical — `codex-acp` is already a Rust binary | none |

**Do not use `sessionStore` for T2, even though it is available in TypeScript.** Its `load()`
is documented as *"materialized to a temporary JSONL file; the subprocess resumes from that
file using its existing resume code"* — so the real primitive is **write a transcript, then
resume from it**. Implementing that primitive directly is portable, avoids the `@alpha`
dependency, and is *the same mechanism* as durability layer 3 (§2.2). One primitive serves
the cross-vendor transplant and vendor-cleanup survival both. `sessionStore.append()` remains
worth using for *capture* in `sdk` mode, where it is fed by the SDK with `uuid` idempotency
and has no CLI equivalent.

**Sequencing:** P1–P3 (§11) target the TypeScript daemon and are implementable now. The three
"needs a spike" rows above are the entire scope of the eventual port's unknowns.

## 2. Layering

Split the session into two layers.

**Conversation** — durable. `conversationId`, cwd, project/worktree, the normalized event
log (DESIGN.md §8), lineage. Survives every rebind.

**Binding** — ephemeral. `{ vendor, mode, model, endpoint, mcp }`. How the conversation is
*currently* being executed.

```
Conversation (durable)
  └── Binding (at most one live)  ── vendor · mode · model · endpoint · mcp
        └── Views (unbounded)     ── chat · terminal · diff · cadre attach
```

This unifies four features that look separate: PTY-vs-SDK, model switching, endpoint
switching, and provider switching are all **one operation — rebind**.

### 2.1 Invariants

- **I1. At most one live binding per conversation.** Enforced in `cadred`. Two bindings
  means two processes with the same `--session-id` writing the same transcript in the same
  cwd — corruption, not a tunable race.
- **I2. Views are unbounded and are pure projections.** They hold no state the binding
  does not own. Tabs are therefore never limited.
- **I3. `cadred` always owns the agent process** — including the PTY master in `pty` mode.
  This is what makes GUI→CLI input possible and is the fix for 1b.
- **I4. The normalized log has exactly one writer per mode.** In `sdk` mode, the SDK event
  stream. In `pty`/`mirror` mode, the transcript tail. PTY bytes are a display channel only
  and never enter the log.

### 2.2 Persistence, storage, and durability

**Starting point:** `cadred` persists nothing today. All state lives in the in-memory maps
in `manager.ts`, so a daemon restart loses session tracking. This layer is greenfield.

**Vendor directories stay authoritative.** Transcripts are never relocated. A user must be
able to `claude --resume` or `codex resume` a CADRE conversation *without* CADRE — a
deliberate anti-lock-in property, and one most agentic IDEs do not offer.

**Metadata lives in SQLite** under `~/.cadre/`, via `node:sqlite` — in-core on Node ≥22 (the
repo requires ≥22; verified working on v26), so **no native dependency**. SQLite is also the
portability-friendly choice: a future Rust daemon swaps the driver for `rusqlite` and reads the
same file, with no data migration (§1.2).

```sql
conversation   (id PK, project_id, title, created_at, updated_at)
artifact       (conversation_id, vendor, native_session_id UNIQUE, project_key,
                subpath, machine_id, path, seq_from, seq_to, owned)
binding        (conversation_id, vendor, mode, model, endpoint, started_at, ended_at)
live_session   (native_session_id PK, pid, cwd, started_at)   -- from the SessionStart hook
```

`artifact.native_session_id UNIQUE` makes rediscovery idempotent; `owned` prevents CADRE
from GC'ing a human's files; `binding` rows are the lineage that lets one conversation span
vendors. SQLite rather than files because: two processes touch this state (`cadre ps` /
`attach` and `cadred`); a rebind must mutate conversation + artifact + binding atomically;
discovery needs an indexed lookup rather than a directory scan (a dev machine already holds
167 transcript files in a single project dir); and Windows pays a measurable per-file cost
that a repeated discovery pass would amplify. Prisma stays at the relay — it would add
codegen and client weight to a daemon that currently ships no persistence at all.

The database holds paths and ids, never transcript content. It lives in `~/.cadre/`, never
in a worktree, and must not accumulate anything token-shaped.

#### Surviving vendor cleanup

Managed conversations must outlive the vendor's own retention — `cleanupPeriodDays` sweeps
local transcripts under `CLAUDE_CONFIG_DIR`. Three layers, in order of cost:

1. **Prevent.** Read the vendor's cleanup setting and warn — or offer to raise it — when it
   threatens a managed conversation. Zero duplication. But it is a knob the user can revert,
   so it cannot be the only defence.
2. **Copy.** Mirror owned transcripts as JSONL to `~/.cadre/transcripts/<vendor>/<nativeId>.jsonl`,
   matching the vendors' own convention so the files stay greppable.
   - In `sdk` mode use `Options.sessionStore.append()` — SDK-fed at ~100 ms batches with
     `uuid` idempotency, and documented as a *secondary* copy that does not displace the
     local write, so it composes with vendor-authoritative storage rather than fighting it.
   - In `pty` and `mirror` mode there is no `query()` to pass options to, so copy while
     tailing, reusing the existing `FileTailer` byte offsets.
   - **Exactly one writer per binding.** Never both paths at once.
3. **Restore.** If a vendor transcript is missing when a conversation is resumed,
   materialize it back into the vendor directory from CADRE's copy, then invoke native
   resume unchanged.

Layer 3 is the one worth noticing: it means plain `claude --resume` works on conversations
**older than the vendor's own retention window** — CADRE can resurrect what the vendor has
already swept. Durability stops being insurance and becomes a capability, and it strengthens
rather than compromises the anti-lock-in property.

Scope is `owned` artifacts only. A mirrored human-started session is not CADRE's to
duplicate until it has been taken over (§3.3). Pushing copies to the encrypted relay archive
is out of scope here (§10); this is local durability.

## 3. Modes

`mode ∈ sdk | pty | mirror | acp`.

| Mode | Process | Structured events | Approvals | Model switch |
|---|---|---|---|---|
| `sdk` | Agent SDK subprocess | token-granular | `canUseTool` → `PermissionPrompt` | `Query.setModel()` |
| `pty` | real vendor CLI under a daemon-owned PTY | turn-granular (tail) | inside the TUI | native `/model` |
| `mirror` | not owned — human's own CLI | turn-granular (tail) | inside the TUI | native, unobservable |
| `acp` | ACP agent subprocess | per ACP schema | per ACP schema | agent-owned |

`sdk` remains the **default**. `pty` is opt-in per conversation. `mirror` is a **staging
state, never a destination** — the daemon's goal on discovering a human-started session is
to offer takeover into an owned mode.

### 3.1 PTY mode is not a new subsystem

It is the mirror subsystem with ownership added:

- **PTY bytes** → terminal rendering
- **transcript JSONL tail** → normalized events, reusing the existing `claude-tail` /
  `codex-tail` normalizers

Because `cadred` launches the CLI itself it passes `claude --session-id <id>` (flag
verified present) instead of discovering the file, which removes the discovery race in
`mirror-discovery.ts` / `claimedNativeIds`.

The mirror adapters are therefore promoted from "degraded read-only mode" to "the
structure channel of PTY mode."

### 3.2 The liveness trade

In `pty` mode structured events are **turn-granular**; in `sdk` mode they are
**token-granular**. This is inherent and cannot be closed: `claude --help` confirms
`--output-format stream-json` works only with `--print`, which is mutually exclusive with
an interactive TUI.

Consequence: flipping a conversation to PTY mode makes every attached chat view *less*
live. The chat view must show a "turn in progress" affordance driven by PTY activity, or
side-by-side viewing reads as broken.

### 3.3 Entering an owned mode: open, take over, fork

**Most discovered sessions are dead** — the CLI exited, often early. Only a few are live.
CADRE currently treats them uniformly and forks all of them
(`forkSession: true`, `manager.ts:897-934`), which carries a documented cost:

> *"Forked sessions start without undo history (file-history snapshots are not copied)."*
> — `sdk.d.ts:670`

So **every takeover today silently discards the session's undo history**. Omitting
`forkSession` continues the session in place instead (`sdk.d.ts:1452-1455`).

Splitting on liveness yields three operations where there was one overloaded one:

| Operation | When | Mechanism | Forks? |
|---|---|---|---|
| **Open** | session is dead — the common case | `resume` in place, same native id | no |
| **Take over** | session is live — rare | end that CLI, then `resume` in place | no |
| **Fork** | user explicitly wants a branch | `forkSession` / `codex fork` | yes, by request |

Neither entry path forks. **Fork stops being a safety mechanism and becomes a feature.**
Both vendors already model it this way — `codex resume` and `codex fork` are separate
subcommands.

Opening a dead session is not "taking over" anything and must not be presented as such.

**Liveness detection — measured.** A spike tested whether file locking can identify the
process that owns a session. Findings:

- Windows Restart Manager (`rstrtmgr.dll`: `RmStartSession` / `RmRegisterResources` /
  `RmGetList`) reliably reports which processes hold a given file open, **unprivileged** —
  validated against a deliberate holder, returning its PID and application name.
- **Claude Code does not hold the transcript open.** Two live sessions were probed with
  transcripts modified less than a second earlier; both returned *no holders*. It appends
  and closes.
- **No per-session pidfile exists.** `~/.claude/ide/<port>.lock` files are *IDE*
  registrations — `pid` is the editor's process and `workspaceFolders` is the editor's
  workspace, with one editor appearing under several ports — and `daemon.lock` is a single
  global entry, not per-session.

**So file-lock detection is not viable.** The technique works; the target does not
cooperate. Independent user testing also confirmed that a second `claude --resume` against a
live session does **not** evict the first.

**Being wrong is nevertheless recoverable.** Transcript entries carry `uuid` and
`parentUuid`, so a transcript is an append-only DAG rather than a flat log — measured: 10
branch points across 2743 parents in a real 3942-entry transcript. Two concurrent writers
therefore **branch**; they do not corrupt. The SDK anticipates this explicitly: *"across
concurrent processes, order is by storage commit time, not call time."* The cost of
misjudging liveness is an incoherent merged view and an orphaned branch, not data loss.

**The registry already exists — no hook needed.** Continued spiking found
`~/.claude/sessions/<pid>.json`, one file per live session:

```json
{ "pid": 105744, "sessionId": "8bb82d88-…", "cwd": "E:\\arkive-games\\arkive",
  "startedAt": 1786178934083, "procStart": "639218045301252010",
  "version": "2.1.217", "peerProtocol": 1, "kind": "interactive",
  "entrypoint": "sdk-cli", "name": "arkive-b8", "nameSource": "derived" }
```

Measured on a dev machine: 21 entries, **21 of 21 pids alive** — an accurate live registry,
not stale residue. It supplies everything liveness detection needs: `pid` to test, `procStart`
to defeat pid reuse, `sessionId` to join to the transcript, `cwd` to associate a project, and
`kind` / `entrypoint` to tell an interactive session from a headless one.

So liveness is **read a directory and check two fields**. The `SessionStart` hook is
unnecessary for this purpose; mtime heuristics are unnecessary; and the earlier "detection is
unsolvable" conclusion was wrong — the file-lock probe was simply looking in the wrong place.

Residual risk: this is undocumented internal layout. It is plain JSON with stable-looking
fields, so reading it is low-risk, but CADRE must degrade to confirmation-on-ambiguity if the
directory is absent or unparseable, and a version check is warranted (`2.1.217` and `2.1.218`
were observed coexisting).

I1 therefore stands, but justified by **view coherence**, not data safety.

**Termination policy: ask, escalate.** Take-over posts a request and the human at that
terminal exits; `cadred` force-terminates only after a timeout or an explicit override.
Take-over is therefore not instant. The rationale is that killing a process CADRE did not
spawn, while a human sits at its terminal — possibly from a GUI on another machine — is a
hostile act, and abrupt termination can also lose the final unflushed turn.

**Identity.** Resuming in place keeps the native session id stable, so it anchors the
conversation. Discovery becomes idempotent — rescanning cannot create duplicate
conversations for one underlying session — and the native id is the dedup key for vendor
artifacts.

### 3.4 Wrapper launch makes takeover a legacy path

CADRE cannot drive a session it did not spawn: the human's CLI owns a real TTY, and a
process's stdin cannot be written by a process that does not control its terminal. This is
physical, not architectural, and it is why `send()` throws `ReadOnlySessionError`. Even if
injection worked, there would be no arbiter — the lease cannot gate a writer it does not
mediate.

But takeover exists for exactly one reason: **the human launched the CLI outside CADRE.**
A wrapper — `cadre run claude` — spawns the real CLI under a daemon-owned PTY (§3.1) and
attaches the human to it. The session is then **born writable and shared**: the human still
gets the real CLI and TUI in their own terminal, the lease works because every writer goes
through `cadred`, and there is no takeover, no new id, and no lossy transition.

This is a second, stronger justification for PTY mode: it is not only about display
fidelity, it is what makes human-initiated sessions first-class, which is what §1.1
requires.

Mirror + takeover therefore **downgrade to a legacy import path** for un-wrapped launches.
They cannot be deleted — plain `claude` still produces an unmanaged session — but they stop
being the primary workflow.

~~**The `SessionStart` hook is load-bearing, not a nice-to-have.**~~ **Superseded by §3.3**, which
was written after this paragraph: `~/.claude/sessions/<pid>.json` is already an accurate live
registry, measured 21-for-21, so no hook is needed for liveness. The rest of the paragraph's point
stands and is unaffected: liveness is *discovery*, and the stdin constraint above still denies write
access, so nothing about liveness removes the need for the wrapper.

**Two lifetimes, decided.** Both follow from I3 — `cadred` owns the PTY master — rather than from
preference:

- **The daemon's lifetime is an upper bound on the wrapped process's.** A clean shutdown kills the
  child explicitly; a hard kill closes the master and the child takes EOF/SIGHUP. This is the same
  fact that makes the lease enforceable, because an arbiter cannot outlive its own process, so a
  surviving child is *not* adopted — a PTY master cannot be inherited. `cadre run` reports the
  connection dying as its own outcome (exit 75, `EX_TEMPFAIL`: the work is unbound, not lost, and
  re-running resumes it), and `live_session` is what lets the next daemon **notice** a survivor and
  refuse to start a second writer on its transcript (invariant I1 across a restart).
- **The daemon outliving the wrapped process is ordinary; outliving the *wrapper* is the point.** The
  CLI exiting ends the binding and `cadre run` exits with its code, while the conversation, transcript
  and lineage survive as the durable half of §2. The wrapper detaching (Ctrl-`]`) ends nothing: the
  session stays live and shared, which is what makes `cadre run` "put this terminal on a session
  everyone can reach" rather than "run the CLI".

## 4. Rebind

### 4.1 Cost tiers

| Tier | Changes | Mechanism | Loss |
|---|---|---|---|
| **T0 in-place** | model | `Query.setModel()` (`sdk.d.ts:2222`) | none; no restart |
| **T1 native resume** | mode, endpoint, MCP set | `claude --resume` / `codex resume` | none — the vendor preserves its own state |
| **T2 transplant** | vendor | transcode log → target's native transcript, then native resume | tool-call ids, prompt cache; turn structure preserved |
| **T3 prose handover** | vendor, fallback | narrative summary as first user turn | turn structure; compounds on repeat |

Tiers are **surfaced in the UI**. A single flat destination list is a trap only when the
tier is invisible; labelling each destination turns the discontinuity into information.

### 4.2 Rules

- **Rebind requires idle.** Mid-turn it is blocked, or explicitly interrupts
  (`query.interrupt()`, already wired at `adapter.ts:96`) with an explicit confirmation.
- **Rebind is conversation-scoped, not tab-scoped.** Every open view is affected. One user
  flipping to PTY silently degrades everyone's chat view to turn-granular — this must be
  announced in the UI, not discovered.
- **T2 and T3 are never silent.** They are the only tiers that lose information, and the
  loss is recorded in the normalized log as a first-class event so it survives archival.

## 5. Provider switching (T2): structural transplant

The improvement over prose handover is to inject history as **real conversation turns**
rather than as one user message.

**T2 is in scope under §1.1.** Vendor change is an orchestration operation, not a session
affordance — a sibling of fork and archive, which are equally non-CLI. It is initiated from
the chat GUI: the daemon kills the current binding's CLI and launches the new vendor with
the transformed session.

**Mode may follow view demand.** A conversation with no terminal view open does not need a
PTY; it can be bound in `sdk` mode and rebound to `pty` when a terminal view is first
opened. This keeps the common case cheap. The caveat is that it makes rebinds implicit —
opening a tab would restart the agent process — so the transition must obey §4.2 (idle
required, announced to all views) rather than happening silently.

### 5.1 Claude target — write a transcript, then resume

The mechanism is: **synthesize a transcript in Claude's own format, place it where the vendor
keeps transcripts, and invoke native `--resume`.** No SDK dependency, so it ports unchanged
(§1.2), and it is the same primitive as durability layer 3 (§2.2).

That this works is not an inference. `Options.sessionStore.load()` (`sdk.d.ts:1527`, type at
`:4098`, `@alpha`) is documented as: *"Load a full session for resume. Called once, in the SDK
parent, before subprocess spawn. The result is materialized to a temporary JSONL file; **the
subprocess resumes from that file using its existing resume code**."* The SDK hook is
therefore a thin convenience over exactly this primitive — which is why CADRE implements the
primitive rather than depending on the hook.

`SessionStoreEntry` is an open shape — `{ type: string; uuid?: string; timestamp?: string;
[k: string]: unknown }` (`sdk.d.ts:4098`).

**Format discovery is self-teaching.** Implement `append()` first against real Claude
sessions, capture the entries the SDK emits, then synthesize entries of the same shape for
`load()`. The format is learned from observation rather than guessed, and a golden-file
test detects drift when the SDK updates.

**Secondary benefit:** `append()` is the same hook that provides durability against vendor
cleanup in `sdk` mode (§2.2) — the store that captures is the store that synthesizes.

### 5.2 Codex target — asymmetric

Codex exposes `codex resume` / `codex fork` (verified) reading `~/.codex/sessions/**`, but
no equivalent pluggable store is known. Claude→Codex transplant therefore requires either
writing a session file in Codex's native format (reverse-engineering, version-fragile) or
falling back to T3.

`codex remote-control start` — "[experimental] Manage the app-server daemon with remote
control enabled" — is an unexplored lead for a structured co-channel. **Unverified**: it is
not established that it can drive a *running interactive TUI*. Nothing in this design
depends on it.

**Therefore T2 ships Codex→Claude first**, with Claude→Codex on T3 until the Codex side is
either reverse-engineered or gains a supported hook. This asymmetry must be visible in the
UI rather than hidden.

### 5.3 Codex under PTY — closed, with evidence

The same asymmetry blocks the *wrapper* (§3.4), for a different reason, and this is measured
against `codex-cli 0.147.0` rather than inferred. **A wrapper needs the native session id before
the first byte**; that is the whole content of §3.1's "no discovery race". Claude gives it away
with `--session-id`. Codex has no equivalent for an interactive session, and every channel that
looks like one fails for a stated reason:

| Channel | What it does | Verdict |
|---|---|---|
| `codex [PROMPT]` (the TUI) | `codex --help` lists no `--session-id` / `--thread-id` | nothing to pin |
| the TUI's own output | launched under a PTY for 9 s: banner, model, cwd, permissions — **no id printed**, and **no rollout file created** at all | nothing to read |
| `codex resume <UUID>` | resumes **in place**: `codex exec resume <A>` reported `thread.started thread_id=A` and appended to `rollout-…-A.jsonl` (42 545 → 45 958 bytes) with the session-file count unchanged (708 → 708) | works — *if* an id exists |
| `thread/start` (app-server) | returns `{ id, sessionId, path }` — the id **and** the exact rollout path, no model call | but writes **no file** |
| `codex resume <that id>` | `Error: thread/resume failed: no rollout found for thread id … (code -32600)` | a declared thread is not resumable |
| `codex exec --json` | prints `{"type":"thread.started","thread_id":…}` | `exec` is not a TUI — the same `--print`-vs-interactive bind as §3.2 |
| `-c originator=…` | `unknown configuration field 'originator' in -c/--config override` | not a config key |
| env vars | no `CODEX_SESSION_ID`-shaped variable in the binary; the only related internal is `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, which stamps a *label*, not an id | no pin |

So the id exists only **after the first turn materializes the rollout file**. Seeding one to learn
it costs a real model call and puts a synthetic turn in the user's transcript before they have typed
anything — worse than the race it buys off. `cadre run codex` therefore refuses, naming this section.

Two routes remain open, both larger than a follow-up:

1. **`codex --remote <ws://…>`** against `codex app-server --listen` / `codex remote-control start` —
   a shared app-server the TUI joins as a client, where CADRE sees the `thread/started` notification
   and thus the id at launch, plus structured events better than a transcript tail. Codex marks it
   `[experimental]`; it needs daemon lifecycle, ws auth, and correlation of a notification to a PTY.
2. **CADRE writing the `session_meta` line itself** at the path `thread/start` already declares, then
   `codex resume <id>` — exactly the reverse-engineering §5.2 calls version-fragile.

What would remove the problem upstream, in order of preference: `codex --session-id <uuid>` for the
interactive TUI; or `thread/start` materializing its rollout immediately (which makes seed-then-resume
free and exact); or `thread/start` accepting a caller-supplied id.

## 6. ACP: what it does and does not solve

The [Agent Client Protocol](https://agentclientprotocol.com) (Zed, Apache-2.0) is the
existing "unified overlay" the design question asked about. Agents run as subprocesses
speaking JSON-RPC over stdio; adapters exist as
[`@zed-industries/claude-code-acp`](https://www.npmjs.com/package/@zed-industries/claude-code-acp)
(wraps the Claude Agent SDK) and `@zed-industries/codex-acp`. Dozens of agents participate
— Gemini CLI, OpenCode, Cline, Copilot, Goose, Qwen, Kimi — with an
[ACP Registry](https://zed.dev/blog/acp-registry) for distribution. Clients include Zed,
JetBrains, Neovim, Emacs.

**ACP solves breadth, not state.** It normalizes the *control plane* — one interface to
start and drive any agent. Conversation state remains vendor-private, so ACP does **not**
enable moving a conversation between providers. §5 is orthogonal to and unaffected by ACP.

**Two frictions.** ACP is a lowest-common-denominator interface that may not express
CADRE's multi-human presence, share roles, or permission interception. And Zed documents
that the external agent owns its own runtime, auth, and model selection — directly at odds
with CADRE binding model and endpoint per session (§2).

**Recommendation: adopt ACP as a fourth mode, not as a replacement.** Native `sdk` mode
where CADRE needs depth (`canUseTool`, `setModel`, `sessionStore`); `pty` where it needs
fidelity; `acp` for breadth across the long tail of agents. The `AgentAdapter` interface
(`packages/adapter/src/types.ts:31-36`) is already a private, weaker ACP, so an `acp`
adapter is a natural sibling rather than a rewrite.

## 7. Views, tabs, and sync

### 7.1 Tabs

No limit — but the mechanism is the **VS Code editor part**, not dockview. The dockview
cutover has landed: `packages/client/src/dock/` no longer exists and the dependency is gone.
Sessions are now editors (`packages/client/src/workbench/panes.tsx`).

Today `SessionEditorInput` carries **only** a `sessionId`, and identity is `sessionId` alone:

```ts
override matches(other: unknown): boolean {
  if (other === this) return true;
  return other instanceof SessionEditorInput && other.sessionId === this.sessionId;
}
```

`openSession` reuses any existing input for that session (`findInput` → `openEditor`), so a
second open focuses the first tab. **That is correct for two chat tabs and fatal for
chat-plus-terminal**: both would collapse into one editor.

So the change is to make the *view kind* part of editor identity — `SessionEditorInput` gains
a `kind`, and `matches()` compares `(sessionId, kind)`. Consequences to honour, all of which
the current file makes explicit:

- **`typeId` stays `cadre.sessionEditor`.** It is documented as "stable across releases: it is
  persisted inside the editor-part layout", and a per-kind typeId would need a pane and
  serializer registration each. One input type carrying a discriminant is the smaller change.
- **The serializer must migrate, not reject.** `deserialize` currently does
  `if (payload.v !== SERIALIZED_VERSION) return undefined`, so bumping to `v: 2` would
  silently drop every restored tab from an existing layout. `v: 1` must be accepted and read
  as `kind: "chat"`.
- **The pane registry is already correct.** It is keyed by pane instance, not `sessionId`,
  precisely because "the same session can legitimately be open in two groups" — so it needs no
  change to host two kinds at once.
- **Labels must disambiguate.** `getName()` falls back to the raw session id deliberately; two
  tabs for one session must not render identically.

Within `SessionPanel`, the toggle goes from `chat | diff` to `chat | terminal | diff`, with
`terminal` conditional on `mode === "pty"` exactly as `diff` is conditional on worktree +
`fileStatus` today. The toggle switches the *view*; opening a second tab of a different kind
is what puts them side by side.

Note that "switch this tab to PTY" is two operations: a **rebind** (T1, restarts the
process) and a **view switch** (free). The button does both, and because it restarts the
agent it cannot be a silent toggle.

### 7.2 Side-by-side TUI + chat

Supported, and a direct consequence of I1 + I2. Three requirements:

- **R1. Terminal leads chat.** Per §3.2. Requires a turn-in-progress affordance.
- **R2. No optimistic rendering in chat during PTY mode.** GUI input becomes bytes to the
  PTY master; the PTY echoes to the terminal view and the CLI later writes the user turn to
  the transcript. `clientMsgId` (`controller.ts:346-349`) cannot reconcile these — the
  transcript does not carry it — so the tail is the sole source of truth (I4).
- **R3. Every write is lease-gated, server-side.** `turn.acquire` / `turn.release` already
  exist (`commands.ts:95,101`). Because the terminal human attaches *through* `cadred`
  rather than owning a local TTY, their keystrokes are gated by the same lease. This closes
  the unarbitrated-second-writer hole behind `SessionPanel.tsx:215` and is what makes
  Phase 3R observer roles enforceable when the write channel is raw bytes. Enforcement is
  in `cadred`, never client-side.

### 7.3 Terminal dimensions

PTY size is a property of the **binding**, fixed when PTY mode is entered; viewers
letterbox rather than resize. The alternatives (smallest-common, lease-holder-wins) make
every viewer's screen depend on who else is watching, and cause reflow storms across N
viewers.

### 7.4 Late joiners

Byte streams are not seq-replayable like `session.attach { fromSeq }`. PTY mode needs a
server-side headless VT emulator maintaining screen state plus a bounded scrollback ring,
sending a **snapshot then deltas**. This is the largest genuinely new component in the
design.

## 8. Costs and risks

1. **`canUseTool` interception is lost in PTY mode.** Approvals render inside the TUI;
   `PermissionPrompt.tsx` goes inert and GUI users approve via keystrokes. Under CLI-first
   (§1.1) this is *not* a feature regression — the CLI's own prompt is the reference. What
   is genuinely lost is **attribution**: approval stops being a distinct, recorded act and
   becomes indistinguishable from typing, so share roles cannot gate "may approve tools"
   separately from "may type". `sdk` stays the default for that reason, not for parity.
2. **VT emulator + scrollback** (§7.4) — new work, no existing analogue in the codebase.
3. **`node-pty` on Windows** — a native module over ConPTY inside a Tauri-distributed daemon,
   and the one real packaging risk in P2. Prove it builds and ships on Windows before building
   anything on top of it. (`portable-pty` retires this at the Rust port, but that is deferred —
   §1.2.)
4. **Turn-granular regression** (§3.2) — user-visible, conversation-wide.
5. **`sessionStore` is `@alpha`** — confined to *capture* in `sdk` mode by the portability rule
   (§1.2); T2 uses the write-transcript-then-resume primitive instead, so an SDK change cannot
   break provider switching. Golden-file tests over the transcript shape still apply, since the
   transcript format is the real dependency.
6. **Transcript formats are internal** — T2 depends on shapes the vendors do not document
   as stable.
7. **The tail did not reconstruct the DAG — fixed (issue #18), independently of this design.**
   `claude-tail` reused `normalizeClaude` and contained no `uuid` / `parentUuid` handling at
   all, so it emitted entries in *file* order and a branched transcript interleaved its
   branches into one apparent conversation.

   `adapter/src/claude-tail/thread.ts` now reconstructs the thread. Measuring the graph
   across the 418 main transcripts in `~/.claude/projects` (108k+ records) corrected two
   assumptions this note made:

   - **"Walk `parentUuid` and select a leaf" is wrong**, and would have lost content. An
     assistant message with N `tool_use` blocks is written as N chained `assistant` records
     sharing one `message.id`, and each `tool_result` attaches to the record holding *its*
     call — so a linear turn forks (54 of 60 sampled files), and the leaf-to-root path
     through one drops whole tool calls. What is pruned is therefore not "every branch but
     the leaf's" but only a *fork of the conversation*: two or more `user`/`assistant`
     records sharing a parent that are neither one API message nor a tool result. Over the
     corpus that prunes 81 of 75,076 records (0.11%), every one an edited-and-re-sent human
     turn or an abandoned interrupted turn.
   - **Subagent turns are not inline.** Claude Code 2.1.x writes them to
     `<session>/subagents/agent-*.jsonl`; 0 of 418 main transcripts contain an
     `isSidechain: true` record. They are nonetheless kept in their own lane, which never
     competes with the main thread, and bracketed with `subagent_start` / `subagent_end`
     status markers — the legacy inline form is marked, never silently folded in.

   Order is resolved per *batch* rather than per line: everything the tailer has already
   produced is resolved together, so the backfill window is one batch and a reader attaching
   to a rewound conversation sees the surviving thread. A rewind that happens live cannot be
   unsent, so it is announced with a `rewound` status marker. State is bounded (4,096
   records); beyond it, and across a resume, an unknown parent reads as an orphan and is
   always emitted rather than dropped.

## 9. Testing

- **I1** — property test: concurrent rebind requests on one conversation yield exactly one
  live binding.
- **T0/T1** — round-trip a conversation through model change and mode change; assert the
  normalized log is continuous and `conversationId` is stable.
- **T2** — golden files captured from real `append()` output; assert a synthesized
  transcript round-trips through `load()` and that the resumed agent can reference a fact
  that appeared only in a *tool result* (not in prose) — the discriminating test between T2
  and T3.
- **R2** — send from the GUI in PTY mode; assert exactly one user turn in the normalized
  log.
- **R3** — non-lease-holder keystrokes are rejected by `cadred`, verified server-side with
  a hostile client.
- **§7.4** — a viewer joining mid-turn renders the same screen as one attached from the
  start.
- GUI changes verified per CLAUDE.md via `pnpm --filter @cadre/client screenshots` and
  `test:e2e`.

## 10. Non-goals

- Daemon↔daemon links (deferred with Phase 5).
- Simultaneous multi-binding "ask both providers" fan-out.
- Automatic provider selection or routing policy — rebind is always user-initiated.
- Reverse-engineering Codex's transcript format in the first increment (§5.2).

## 11. Increments

This design is too large for a single implementation plan. It decomposes into three, each
independently shippable and each leaving the system coherent:

- **P1 — the split.** Conversation/binding layering (§2), T0 and T1 rebind (§4), typed
  `model` / `env` / `mcpServers` in spawn args, `session.setModel` wired to
  `Query.setModel`, and `env` support in the codex app-server spawn
  (`codex-app-server/adapter.ts:114-118`, currently passes none). No PTY, no cross-vendor.
  Delivers per-conversation model and endpoint — including GPT-behind-Claude via a
  translating proxy — on `sdk` mode alone.
  Also closes the CLI-first parity gap (§1.1): route `/`-prefixed composer input as
  commands rather than prose, and derive the palette from `Query.supportedCommands()`,
  replacing the cached list on the mid-session push. This is the highest-leverage item in
  P1 — it brings chat to parity across the whole command surface at once, rather than one
  affordance at a time.
- **P2 — PTY mode.** `node-pty`, the VT emulator and snapshot protocol (§7.4), lease
  enforcement over byte writes (R3), the `chat | terminal | diff` toggle, and PTY-mode
  rebind as a T1 destination.
- **P3 — transplant.** Transcript capture (`sessionStore.append()` in `sdk` mode, tail-and-copy
  otherwise), golden-file format tests, a synthesized transcript resumed via native `--resume`
  (§5.1 — not via the SDK hook), and T2 Codex→Claude. `acp` mode is a separate candidate that can
  precede or follow P3 (§6).

P1 is a prerequisite for both P2 and P3; P2 and P3 are independent of each other.

## 12. Open questions

- ~~`claude --remote-control`~~ — **investigated and rejected; P2 stands.** It is not a local
  control channel. The local process makes outbound HTTPS only and polls the Anthropic API,
  which routes messages to a phone or browser client; auth is OAuth against a claude.ai
  account. Four disqualifiers: traffic is relayed through Anthropic (incompatible with CADRE's
  E2E data path), it permits **one controller at a time** with no handoff model (CADRE is
  multi-human), the protocol is reverse-engineered rather than an integration surface, and —
  most concretely — **it is disabled when `ANTHROPIC_BASE_URL` points anywhere other than
  `api.anthropic.com`** (v2.1.196+), so it is mutually exclusive with P1's per-session endpoint
  switching. Codex's `remote-control` is also documented as Unix-only daemonization, which
  rules it out on the primary platform.
- **Claude Code's local supervisor is prior art worth studying, not depending on.**
  `~/.claude/daemon/roster.json` describes worker sessions with `pid`, `procStart`, `sessionId`,
  `cwd`, and — notably — `rendezvousSock` and `ptySock` named pipes
  (`\\.\pipe\cc-daemon-<id>-pty-<sessionId>`), alongside `control.key` (32 B), `pipe.key` (16 B)
  and a `pty-pids/` directory. This is the `--bg` / `claude agents` background-agent supervisor,
  and it is essentially the architecture §3.1 proposes: a daemon owning PTYs and exposing each
  over local IPC. Reading it is undocumented internals, so CADRE should not speak that protocol,
  but it validates the approach and its overlap with CADRE's purpose should be understood before
  building a parallel supervisor. `--tmux` (with `--worktree`) is a third such surface.
- Does `codex remote-control` expose a control channel for a running interactive session?
  Determines whether Codex ever reaches parity with §5.1.
- Does query-level `mcpServers` lose to a global `.mcp.json` on name collision? Reported by
  documentation research, **unverified**; cheap to test with two sessions and one colliding
  server name. Affects whether per-conversation MCP is genuinely isolated.
- Should `acp` mode land before or after T2? ACP delivers breadth sooner; T2 delivers the
  headline capability.
