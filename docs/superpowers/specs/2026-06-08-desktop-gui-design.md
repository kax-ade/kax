# Desktop GUI — Design

> Status: Approved · Date: 2026-06-08 · Component: `desktop` / `client` (DESIGN.md §4.4, §11) · Phase 1b

## Purpose

Phase 1b delivers the **Tauri 2 desktop GUI** as a second consumer of the exact
same engine the `cadre` CLI already drives: it connects over `@cadre/transport`,
speaks `@cadre/protocol`, and renders/sends the same messages. Its job is to
prove the "one engine, thin clients" thesis (DESIGN.md §4) — the GUI holds zero
business logic; everything lives in `cadred`.

The CLI can spawn and view a single session but cannot **list** existing
sessions or **attach** to one it did not spawn. To make a session list useful,
this phase adds the smallest engine surface needed for that: a `session.list`
query, live `session.lifecycle` events, and `session.attach` with bounded
in-memory replay. Multi-human presence is explicitly out of scope (Phase 3).

## Constraints & decisions

- **Thin client, zero business logic** — the React app only connects, sends
  commands, and renders events. All session logic stays in `cadred`.
- **Connect to a running daemon** — the GUI is a pure webview WebSocket client
  to a configurable URL (default `ws://127.0.0.1:7878`). The user starts the
  daemon separately (`cadre up`). The Tauri Rust shell stays minimal (window +
  config only); no bundled/sidecar daemon, no Rust transport glue (DESIGN.md
  §4.4: "client side of the P2P data path is free and pure-TS").
- **Reuse `TransportClient` verbatim** — the webview's native `WebSocket`
  satisfies the transport's `ClientSocket` structural interface, so the GUI
  constructs `new TransportClient(url, { socketFactory: (u) => new WebSocket(u) })`.
  No new transport client code. *Implementation check:* importing
  `@cadre/transport` must not eagerly load the Node-only `ws` package in a
  browser bundle; if it does, expose a browser-safe entry or inline a tiny
  frame-only client (documented fallback, option 2 from brainstorming).
- **Layout A** (sidebar + transcript, Claude Desktop / clay style): persistent
  left rail listing sessions grouped by machine; selected session's transcript
  on the right; input box at the bottom; permission prompts inline.
- **Bounded replay buffer** — last N `session.event`s per session (default
  1000, tunable), oldest dropped. Earlier history is left for the Phase 2 disk
  reader to backfill; it is **not** recoverable in 1b once dropped.
- **Live events stay broadcast-to-all** connected clients (single-user 1b);
  per-attachment filtering is a Phase 3 presence concern.
- **Reconnect = re-attach from `fromSeq: 0`** and rebuild via `seq`-dedupe; no
  per-session high-water-mark resume in 1b.
- **Identity** — `userId` is a persisted local setting (default a generated
  `gui-<short>`), sent on `session.input` and `permission.decision`.
- **Package** `packages/client` (`@cadre/client`), React + TypeScript + Vite in
  a Tauri 2 shell; depends on `@cadre/protocol` and `@cadre/transport`. Vitest +
  React Testing Library for tests.

## Engine additions (the only changes to existing Phase 1a code)

### `@cadre/protocol`

New **commands** (added to the `ClientCommandMsg` union):

```ts
// request the current session list
{ type: "session.list" }

// subscribe to a session and replay buffered events from fromSeq (default 0)
{ type: "session.attach", sessionId: SessionId, fromSeq?: number }
```

New **events** (added to the `DaemonEventMsg` union):

```ts
interface SessionSummary {
  sessionId: SessionId;
  machineId: MachineId;
  vendor: Vendor;
  cwd: string;
  status: "running" | "ended" | "error";
  startedAt: Timestamp;
  lastSeq: number;
}

{ type: "session.list.result", sessions: SessionSummary[] }

{ type: "session.lifecycle", sessionId: SessionId,
  change: "created" | "ended" | "error", summary: SessionSummary }
```

All new types are Zod schemas with matching `decode*` coverage, mirroring the
existing envelope/frame validation. The existing `session.event`,
`session.input`, `permission.decision`, and `session.spawn` shapes are
unchanged.

### `cadred` (daemon)

- `SessionManager` keeps a `SessionSummary` per session and emits a
  `session.lifecycle` event on create / end / error.
- Each `Session` keeps a **bounded** in-memory ring of its emitted
  `session.event`s (with original `seq`), capped at N (default 1000). On
  `session.attach`, the retained events replay in `seq` order **to the
  requesting client only**.
- `session.list` is answered (to the requesting client only) with a
  `session.list.result` snapshot.

### `@cadre/transport`

The one non-trivial existing-code change. Today `TransportServer` broadcasts
every daemon event to every connected socket via a single `SessionHost.onEvent`
handler. `session.list.result` and attach-replay must reach only the requesting
client. Minimal extension: give `handle` a per-request reply channel.

```ts
interface SessionHost {
  handle(command: ClientCommandMsg, ctx: { reply(event: DaemonEventMsg): void }): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void; // unchanged broadcast
}
```

`ctx.reply(event)` sends to the originating connection only; live
`session.event`s continue to flow through the existing broadcast `onEvent`. The
frame format is otherwise unchanged.

## GUI components (`packages/client`)

### `engine/` — non-React seam to the daemon

A thin wrapper around `TransportClient`. Plain TS, no DOM/Tauri deps, so it is
unit-testable headless (the way the CLI proves the engine).

```ts
export interface Engine {
  connect(url: string): Promise<void>;
  disconnect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  status(): "disconnected" | "connecting" | "connected" | "reconnecting";
}
export function createEngine(): Engine; // wraps TransportClient w/ browser WebSocket factory
```

### `store/` — single small state container (Zustand)

Holds: connection status; daemon URL + `userId` settings; `Map<sessionId,
SessionSummary>`; `Map<sessionId, SessionEvent[]>` (transcript appended in `seq`
order, deduped on `seq`); `activeSessionId`. Fed by `engine.onEvent`; components
only read from it. Pure TS, headless-testable.

### `components/` (React, layout A)

- `ConnectionBar` — daemon URL input, connect/disconnect, status dot, Retry.
- `SessionSidebar` — sessions grouped by machine, live via `session.lifecycle`;
  "+ Spawn" (vendor + cwd → `session.spawn`); selecting fires `session.attach`.
- `TranscriptView` — renders the active session's events by `kind`
  (`assistant_text`, `tool_call`, `tool_result`, `status`, `error`).
- `PermissionPrompt` — inline Allow/Deny on a `permission_request` →
  `permission.decision { scope: "once" }`.
- `MessageInput` — text box → `session.input` with a generated `clientMsgId`.

### Tauri shell

Minimal Rust: a single window loading the Vite app, plus persisted settings
(daemon URL, `userId`). No custom Rust commands for transport.

## Data flow

```
connect:  read settings → engine.connect(url) → on open → send(session.list)
          ← session.list.result (targeted) → populate sidebar
live:     ← session.lifecycle (broadcast) → add/update/remove sidebar entries
open:     select session → set activeSessionId → send(session.attach{sessionId,fromSeq:0})
          ← buffered session.event* (targeted, seq order) → append+dedupe by seq
          ← live session.event* (broadcast) → routed by sessionId into transcripts
spawn:    "+ Spawn" → send(session.spawn{machineId:"gui",vendor,cwd,args})
          ← session.lifecycle:created → auto-select + attach
input:    send(session.input{sessionId,userId,text,clientMsgId})
approve:  permission_request event → PermissionPrompt → send(permission.decision)
```

Transcripts are keyed by `sessionId` and ordered/deduped by `seq`, so
replay-then-live and reconnect replay converge to the same correct transcript.

## Error handling

- **Daemon unreachable / connect fails** — `connect()` rejects; `ConnectionBar`
  shows "can't reach daemon at `<url>`" with Retry. No infinite spinner.
- **Connection drops mid-session** — manual recovery is available now: the
  `ConnectionBar` Connect button reconnects and re-sends `session.list`, and
  reopening a session re-`attach`es it from `fromSeq: 0`, so the transcript
  rebuilds via `seq`-dedupe. *Automatic* drop-detection + backoff retry +
  auto-re-attach (with the `reconnecting` status) is a **known follow-up, not
  implemented in the initial Phase 1b build** — see "Deferred / known
  follow-ups" below. The `EngineStatus`/`ConnectionState` `"reconnecting"`
  literal is reserved for it.
- **`error`-kind events** — rendered inline (red), never discarded.
- **Malformed frames** — already dropped by the transport Zod codec; the GUI
  logs and ignores, never crashes the view.
- **Spawn failure** — surfaced as `session.lifecycle: error` (or an `error`
  event) → dismissible banner; sidebar entry shows error status.
- **Permission prompt for an ended session** — disabled with a note (the
  decision can no longer apply).

## Testing

- **Engine-additions unit tests** (`@cadre/protocol`, `@cadre/transport`,
  `cadred`): new schema round-trips and `decode*` coverage; buffer caps at N and
  replays in `seq` order; `ctx.reply` reaches only the requesting client while
  live events still broadcast to all.
- **GUI data-layer tests** (headless, no DOM): drive `engine/` + `store/` with a
  fake socket via the transport's `socketFactory` seam — connect → list → attach
  → replay → input → permission — asserting store state. The bulk of the value.
- **Component tests** (React Testing Library): `TranscriptView` renders each
  event kind; `PermissionPrompt` emits the correct `permission.decision`;
  `MessageInput` emits `session.input` with a `clientMsgId`.
- **One end-to-end test**: start a real in-process `cadred` (real
  `TransportServer`) with a stub adapter; drive it through the GUI `engine`
  layer; assert the full spawn → stream → send → approve loop — the GUI analogue
  of the CLI e2e.
- **Manual verification**: `pnpm tauri dev` against a real `cadre up`, spawn a
  Claude session, confirm transcript / input / approve work in the actual
  window. Reported with observations; no UI success claimed without running it.

## Package layout

```
packages/client/
  src/
    engine/        # createEngine over TransportClient + browser WebSocket factory
    store/         # Zustand store (connection, sessions, transcripts, settings)
    components/     # ConnectionBar, SessionSidebar, TranscriptView,
                    # PermissionPrompt, MessageInput
    App.tsx
    main.tsx
  src-tauri/        # minimal Rust shell + settings persistence
  index.html
  vite.config.ts
  tsconfig.json
  package.json      # deps: @cadre/protocol, @cadre/transport (+ react, zustand, tauri)
```

## Deferred / known follow-ups

These were described in this spec but are **not** in the initial Phase 1b build;
they are tracked here as the next increments on the desktop client:

- **Automatic reconnect** — drop-detection on the engine socket, exponential
  backoff retry, the `"reconnecting"` status, and automatic re-`session.list` +
  re-`attach` of the active session. Manual reconnect (Connect button +
  reopening a session) works today; the `"reconnecting"` literal is reserved.
  Most natural to land alongside the Phase 4 transport work.
- **Sidebar grouping by machine** — sessions currently render as a flat list;
  grouping by `machineId` becomes meaningful once multi-machine (Phase 5) lands.
- **Dismissible spawn-failure banner** — spawn errors currently surface inline in
  the transcript and as the sidebar entry's error status, without a dedicated
  dismissible banner.

## Out of scope

- Multi-human presence, attribution, turn-lock, role enforcement (Phase 3).
- Read-only mirror of human-started sessions / disk-backed history backfill
  (Phase 2).
- Relay, auth, machine UUID/registry, multi-machine discovery (Phases 0/5).
- P2P/WebRTC transport — local WebSocket only (Phase 4).
- Bundled/sidecar daemon, daemon lifecycle control from the GUI.
- Rich theming/design polish beyond a clean functional layout A.
- Per-session high-water-mark resume; per-attachment live-event filtering.
