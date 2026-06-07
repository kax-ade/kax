# cadred session core — Design

> Status: Approved · Date: 2026-06-08 · Component: `cadred` (DESIGN.md §4.1, §6, §8) · Phase 1a sub-project 2 of 4

## Purpose

The `cadred` session core is the in-process engine that turns vendor-agnostic
`@cadre/protocol` `ClientCommand`s into agent operations (via `@cadre/adapter`)
and adapter output into protocol `DaemonEvent`s. It owns session lifecycle,
assigns `sessionId`/`seq`/`ts`, and routes input and permission decisions.

This is the second of four Phase 1a sub-projects (adapter is done). Transport
(sockets/process daemon), relay/registry, presence, and the CLI each get their
own spec/plan/build cycle and are **out of scope** here. The core is testable
standalone with the `FakeAdapter` from `@cadre/adapter`.

## Constraints & decisions

- **Session core only** — a programmatic `SessionManager`; no sockets, no
  runnable daemon process. The transport sub-project wraps this.
- **Package** `packages/daemon` (`cadred`), depending on `@cadre/adapter` and
  `@cadre/protocol`. Tooling mirrors the other packages: tsup (ESM + `.d.ts`),
  Vitest, extends root `tsconfig.base.json`, `@types/node`.
- **cadred owns `seq`/`sessionId`/`ts`** (DESIGN.md §8). The adapter emits inner
  `NormalizedEvent`s (`{kind, data}`); the core wraps them into full
  `session.event` messages.
- **Adapter selection via an injected registry** keyed by adapter `id`
  (`claude`, `codex-sdk`, `codex-app-server`), with a per-vendor default.
- **Event output via `onEvent` subscription**; commands referencing an
  unknown/closed session emit an `error` event rather than throwing.
- **Determinism seams:** injected id generator and clock so event wrapping is
  unit-testable with stable values.

## Components

### `AdapterRegistry`

Holds `AgentAdapter`s by their `id`. `resolve(vendor, adapterId?)` returns an
adapter:
- If `adapterId` is given and registered → that adapter.
- Else the per-vendor default: `claude` → the `claude` adapter; `codex` → the
  `codex-app-server` adapter.
- If nothing resolves → returns `undefined` (the manager turns this into an
  `error` event).

```ts
class AdapterRegistry {
  register(adapter: AgentAdapter): void;          // keyed by adapter.id
  resolve(vendor: Vendor, adapterId?: string): AgentAdapter | undefined;
}
```

The registry is injected into the manager, so tests register a `FakeAdapter`.

### `Session`

Wraps one `AgentSession`. Owns its `sessionId` and a monotonic `seq` starting at
`0`. On construction it begins pumping the adapter session's `events`: for each
`NormalizedEvent` it builds a protocol `session.event`:

```ts
{ type: "session.event", sessionId, seq: next++, ts: clock(),
  event: { kind, data } }
```

and pushes it to the manager-provided sink. Exposes `send(text)`,
`respondPermission(requestId, decision, scope)`, and `stop()` — each delegating
to the underlying `AgentSession`. `stop()` ends the adapter session (tearing
down its process/stream) and the pump.

### `SessionManager`

The public entry point.

```ts
type DaemonEventHandler = (event: DaemonEventMsg) => void;

class SessionManager {
  constructor(deps: {
    registry: AdapterRegistry;
    newId?: () => string;     // default randomUUID
    now?: () => string;       // default () => new Date().toISOString()
  });

  onEvent(handler: DaemonEventHandler): () => void; // returns unsubscribe
  handle(command: ClientCommandMsg): void;          // uniform command entry
  listSessions(): string[];
  stop(sessionId: string): Promise<void>;
  stopAll(): Promise<void>;
}
```

`handle` dispatches by `command.type`:
- **`session.spawn`** — `registry.resolve(vendor, args.adapterId)`. If
  unresolved, emit an `error` event (with a freshly minted `sessionId`) and stop.
  Otherwise `adapter.start({ cwd, args })`, mint `sessionId`, construct and
  register a `Session`, and emit a `status` event `{ phase: "spawned" }` so the
  client learns the `sessionId`.
- **`session.input`** — look up by `sessionId`; `session.send(text)`. Unknown →
  `error` event.
- **`permission.decision`** — look up; `session.respondPermission(requestId,
  decision, scope)`. Unknown → `error` event.

All emitted events go through every `onEvent` handler.

## Data flow

```
ClientCommand → manager.handle → registry.resolve → adapter.start / send / respondPermission
adapter NormalizedEvent {kind,data}
   → Session wraps → { type:"session.event", sessionId, seq++, ts, event:{kind,data} }
   → onEvent handlers  (the future transport fans these out to clients)
```

## Error handling

- Adapter/process failures already arrive as `error` `NormalizedEvent`s and are
  wrapped into normal `session.event`s — no special path.
- Commands for an unknown/closed `sessionId` → an `error` `session.event` echoing
  that `sessionId` (no throw).
- Failed adapter resolution on spawn → an `error` `session.event` with a freshly
  minted `sessionId`; no session is registered.
- `stop`/`stopAll` always tear down the underlying adapter session(s).

## Testing

All deterministic, no real vendors — register a `FakeAdapter` (from
`@cadre/adapter`) in the registry and inject fixed `newId`/`now`:

- **Wrapping:** spawn → emitted `session.event`s carry the expected `sessionId`,
  monotonic `seq` (0,1,2,…), injected `ts`, and the fake's scripted
  `{kind,data}`; a `spawned` status is emitted first.
- **Input routing:** `session.input` reaches `FakeAdapter.sent`.
- **Permission routing:** `permission.decision` reaches `FakeAdapter.decisions`.
- **Adapter selection:** `resolve` honors explicit `adapterId` and per-vendor
  defaults; unknown vendor/id → `error` event on spawn.
- **Unknown session:** `input`/`decision` for a bad `sessionId` → `error` event.
- **Isolation:** two concurrent sessions keep independent `seq` counters.
- **Teardown:** `stop`/`stopAll` end sessions (assert via a fake that records
  stop).
- **Subscription:** `onEvent` handlers receive events; unsubscribe stops delivery.

## Package layout

```
packages/daemon/
  src/
    registry.ts   # AdapterRegistry
    session.ts    # Session (seq/ts/sessionId wrapping over an AgentSession)
    manager.ts    # SessionManager (handle, onEvent, lifecycle)
    index.ts      # public exports
  tsconfig.json
  tsup.config.ts
  package.json    # deps: @cadre/adapter, @cadre/protocol; dev: @types/node, tsup, vitest, typescript
```

## Out of scope

- Transport / sockets / runnable `cadred` process (next sub-project).
- Relay, machine UUID/registry, capability advertisement, multi-machine.
- Presence, attribution, turn-lock (`turn.*`), shared-queue ordering.
- Read-only mirroring of human-started sessions (DESIGN.md §6.2).
- Reconnect / session resume; spawn→sessionId correlation beyond the emitted
  `spawned` status (a transport/protocol concern).
