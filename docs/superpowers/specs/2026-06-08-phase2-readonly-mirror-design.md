# Phase 2 — Read-Only Mirror of Human-Started Sessions (+ Take-Over)

> Status: Design v1 · Date: 2026-06-08 · Implements DESIGN.md §6.2, §11 (Phase 2),
> and resolves the §13 open question "Human-started injection demand".

## 1. Goal & Scope

Make human-started Claude Code / Codex sessions — ones a person launched in their own
terminal — **visible** in CADRE clients, and give the user a one-click path to **take
them over** as a writable, app-managed session.

A human-started session is read-only not by policy but by mechanism: CADRE does not own
the process and there is no reliable way to inject input into a foreign interactive TUI
(DESIGN.md §6.2, §13). We therefore **observe** it (by tailing its on-disk transcript)
and, when the user wants to steer, **fork/resume** it into a new session that the daemon
*does* own.

### In scope

- Discover human-started **Claude Code and Codex** sessions on the local machine.
- Tail each session's transcript JSONL and stream normalized events to clients,
  reusing the Phase 1 event pipeline.
- Mark such sessions `human-started` and reject writes to them.
- **Take-over:** resume a mirrored session into a new app-managed (writable) session
  using the real vendor adapters' session-resume capability.
- Client UI: read-only badge, disabled composer, "Take over" action.

### Out of scope (Phase 2)

- **PTY mirror** (VibeTunnel-style raw terminal output) — transcript tail only.
- **Coordinating / killing the original terminal process** during take-over — handled
  by user convention + a UI warning, not enforcement.
- Multi-machine discovery (Phase 5); presence/turn-locks (Phase 3); relay (Phase 0/4).
- Persisting the session registry across daemon restarts.

### Decisions locked during brainstorming

| Decision | Choice |
| --- | --- |
| Scope | Mirror **+** take-over upgrade flow |
| Vendors | Claude **and** Codex |
| Discovery set | Live + recently-modified transcripts (freshness window) |
| Raw output | Transcript tail only; PTY deferred |
| Architecture | Mirror-as-adapter (read-only `AgentSession`); reuse Phase 1 `Session` pipeline |

## 2. Architecture overview

Mirroring rides the **existing engine**. A human-started session is modeled as a new
kind of `AgentAdapter` whose `AgentSession` is read-only — its `events` iterable is fed
by tailing the transcript file, and `send()`/`respondPermission()` reject. A new
**discovery watcher** in `cadred` finds transcript files and adopts each into the same
`Session` wrapper Phase 1 uses, so buffering, seq numbering, `session.attach` replay,
`session.lifecycle`, and transport broadcast all work unchanged.

```
                ~/.claude/projects/**/*.jsonl   (+ Codex transcript root)
                              │  (file appears / grows)
                   ┌──────────▼───────────┐
                   │  MirrorDiscovery     │  cadred — globs roots (chokidar),
                   │  (freshness window)  │  freshness filter, running/ended state
                   └──────────┬───────────┘
                              │  adopt(SessionSummary{class:"human-started"})
                   ┌──────────▼───────────┐
                   │   SessionManager     │  (unchanged Phase 1 component)
                   └──────────┬───────────┘
                              │ wraps
                   ┌──────────▼───────────┐
                   │   Session (Phase 1)  │  ring buffer · seq · replay · lifecycle
                   └──────────┬───────────┘
                              │ events from
                   ┌──────────▼───────────┐
                   │ {claude,codex}-tail  │  read-only AgentSession
                   │   adapter            │  (send/respondPermission → reject)
                   └──────────┬───────────┘
                              │ uses
                   ┌──────────▼───────────┐
                   │  mirror/tail.ts      │  shared JSONL line-tailer (native fs)
                   └──────────────────────┘
```

Take-over does **not** add control machinery: it calls the existing `session.spawn`
path against the **real** Claude/Codex adapters with a resume argument.

## 3. Protocol changes (`@cadre/protocol`)

All additive; every Phase 1 path is unchanged.

- **`SessionSummary.class`:** `z.enum(["app-managed", "human-started"])`, defaulting to
  `"app-managed"` so existing spawns are unaffected. Clients branch on it.
- **`transcript_line` event kind:** already present in the schema but never emitted.
  Tail adapters normalize transcript records into the existing kinds (`assistant_text`,
  `tool_call`, `tool_result`, `status`) where the shape is recognizable, and fall back
  to `transcript_line` (carrying the raw line + parsed JSON) for anything unrecognized.
  The GUI renders mirrored sessions with the components it already has.
- **New command `session.takeover`:**
  `{ type: "session.takeover", sessionId, userId, clientMsgId }`. Daemon resolves the
  mirror → `{ vendor, cwd, resumeId }` and runs the spawn path with a resume arg.
- **Write rejection (no new schema):** `session.input` / `permission.decision` targeting
  a `human-started` session produce an `error`-kind `session.event`
  ("session is read-only; use takeover").

## 4. Tail adapters (`@cadre/adapter`)

```
packages/adapter/src/
  claude-tail/   adapter.ts  normalize.ts  locate.ts
  codex-tail/    adapter.ts  normalize.ts  locate.ts
  mirror/        tail.ts      ← shared JSONL line-tailer (native fs)
```

- **Read-only `AgentSession`:** `events` is an async-iterable backed by the shared
  tailer; `send()` and `respondPermission()` reject with a `ReadOnlySessionError`;
  `stop()` tears down the watcher. `capabilities.interactiveApprovals = false`.
- **`mirror/tail.ts` (shared):** opens the JSONL, reads existing content (backfill for
  replay), then watches for appends via Node's built-in `fs.watch` / `fs.promises`,
  emitting each complete new line. Handles partial-line buffering and file rotation.
  Native `fs` (not chokidar) because it watches specific files, not trees.
- **`claude-tail/normalize.ts`:** maps Claude Code transcript records → `NormalizedEvent[]`
  (well-understood format; most lines map to real kinds, unknowns → `transcript_line`).
- **`codex-tail/normalize.ts`:** the unknown (see §7). Worst case: a thin normalizer
  emitting mostly `transcript_line` until the format is learned.
- **`locate.ts` (per vendor):** given a transcript path, extract
  `{ vendor, sessionId, cwd, resumeId }` — needed by both discovery and take-over.
  Claude encodes cwd in the directory name and sessionId in the filename.

## 5. Discovery watcher (`cadred`)

A new `MirrorDiscovery` component, separate from `SessionManager` but feeding it.

- **Roots:** the known transcript dirs (`~/.claude/projects/**`, Codex's equivalent
  once located in §7).
- **Initial scan + watch:** on startup, register transcript files modified within the
  freshness window; then watch roots for new files and growth. Recursive cross-platform
  root-watching uses **chokidar** (added to the daemon only); per-file tailing stays on
  native `fs`.
- **Adoption:** for each discovered session build
  `SessionSummary{ class: "human-started", status, vendor, cwd, sessionId }` and ask
  `SessionManager` to wrap the tail adapter's `AgentSession` in the existing `Session`
  class — buffer/seq/replay/lifecycle/broadcast unchanged.
- **running vs ended:** `running` while the file grows; after an idle timeout (no
  appends) flip to `ended` via `session.lifecycle`; re-growth flips back to `running`.
- **Take-over dedup:** when a mirror is taken over, the daemon records the resume-id
  mapping so discovery does not re-mirror the now-app-managed resume target.

## 6. Take-over flow (read-only → read/write)

A handoff that spawns a new session, reusing the real adapters.

1. Client sends `session.takeover{ sessionId }` on a `human-started` session.
2. Daemon resolves the mirror's `{ vendor, cwd, resumeId }` via `locate.ts`.
3. Daemon runs the existing spawn path with a resume arg —
   `ClaudeAdapter.start({ cwd, args: { resume: resumeId } })` and the Codex equivalent.
   **Prerequisite:** add session-resume support to the two real adapters (Claude Agent
   SDK session resume; Codex `thread/resume` or equivalent in the app-server handshake).
4. A new `app-managed` `Session` is created → `session.lifecycle{ created }` broadcast;
   the client switches the user to it (writable, full event stream).
5. The original mirror is marked `ended` (handed-off); discovery dedup suppresses
   re-mirroring the resume target.

**The race (documented limitation):** the human's original terminal process is still
alive and could keep typing — two writers to one logical conversation. Phase 2 handles
this **by convention**: the client warns "take over only if the terminal session is
idle/closed." Killing or coordinating the foreign process is out of scope (same
"can't control a foreign TUI" limit that makes mirroring read-only in the first place).

## 7. Codex transcript derisk *(do first)*

The one genuine unknown — the Codex on-disk transcript location/format is not documented
in the repo. Before building `codex-tail`, run a short spike:

- Locate where Codex persists human-started session transcripts; capture a real sample.
- Document the format → drive `codex-tail/normalize.ts` and `locate.ts`.
- **Fallback if undocumented/unstable:** ship Claude mirroring fully, and a Codex
  normalizer that emits `transcript_line` (raw) so Codex sessions are still *visible*
  even if not richly normalized; enrich later. This keeps "both vendors" true without
  blocking on Codex internals.

## 8. Client UI (`@cadre/client`)

Smallest surface — mirrored sessions reuse the transcript view as-is.

- **List:** human-started sessions get a read-only badge / class indicator alongside the
  existing status badges.
- **Transcript:** renders identically (same `session.event` stream + a `transcript_line`
  fallback component).
- **Input:** the send composer is disabled for `class === "human-started"`, replaced by a
  **"Take over (resume as writable session)"** button that issues `session.takeover`
  and shows the idle-terminal warning.
- **On take-over:** client follows the new `session.lifecycle{ created }` and navigates
  to the now-writable session.

## 9. Testing

Mirrors the Phase 1 end-to-end style against a real in-process daemon.

- **Tailer unit:** write a JSONL fixture incrementally; assert appended lines emit in
  order, partial-line buffering, and rotation handling.
- **Normalizer unit:** real captured Claude (and Codex, once sampled) transcript
  fixtures → expected `NormalizedEvent[]`.
- **Discovery:** drop a fresh transcript into a temp root → assert
  `session.lifecycle{ created, class: "human-started" }`; stop appending → `ended` after
  idle; resume growth → `running`.
- **Read-only guard:** `session.input` on a mirror → `error` event, no crash.
- **Take-over e2e:** mirror a fixture session → `session.takeover` → assert a new
  `app-managed` session is created with the resume arg, the mirror is marked ended, and
  no duplicate mirror appears.

## 10. New dependencies

| Dep | Where | Why |
| --- | --- | --- |
| `chokidar` | `cadred` only | Robust cross-platform recursive watch of transcript roots |
| (none) | tail adapters | Per-file tailing uses Node built-in `fs` |

PTY mirroring (`node-pty`) is intentionally **not** added — deferred with the PTY scope.

## 11. Risks

- **Codex transcript format** (§7) — biggest unknown; mitigated by the `transcript_line`
  fallback so Codex is at least visible.
- **Take-over double-writer race** (§6) — accepted, mitigated by UI convention.
- **Transcript format drift** — Claude/Codex may change their on-disk schema across
  versions; normalizers degrade gracefully to `transcript_line` rather than crashing.
- **fs.watch reliability** across platforms for the per-file tailer — covered by tailer
  tests; chokidar absorbs the harder recursive-watch case.
