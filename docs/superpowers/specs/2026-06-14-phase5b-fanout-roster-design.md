# Phase 5b — Cross-machine fan-out roster + GUI

> Status: Designed · Date: 2026-06-14 · DESIGN.md §3, §4.4 · Part of Phase 5
> (`2026-06-14-phase5-multimachine-overview.md`). Depends on 5a (capabilities).

The core of Phase 5: one client **sees and drives sessions across many machines at once**.
A new multiplexing transport pools per-machine `RelayTransportClient`s; the store merges
sessions across machines; spawn targets a chosen machine; the GUI shows the union and a
machine+vendor spawn picker.

## 1. `MultiMachineTransport` (`@cadre/transport`)

A `SessionTransport` that fans out over a pool of per-machine `RelayTransportClient`s. It
reuses each pooled client's E2E crypto / WebRTC / 3R attribution **unchanged** — it is only
a router + merger. Lives in `packages/transport/src/multi-machine.ts`, exported from the
browser-safe `@cadre/transport/client` entry (alongside `RelayTransportClient`).

```ts
interface MultiMachineTransportOptions {
  relayUrl: string;
  identity: RelayIdentity;
  peerFactory?: PeerFactory;
  relayOnly?: boolean;
  // test seams mirroring RelayTransportClient: fetchImpl, ioFactory, dataPathRetry, log
  clientFactory?: (machineId: string) => RelayTransportClient; // default: new RelayTransportClient(...)
}

class MultiMachineTransport implements SessionTransport {
  connect(): Promise<void>;          // no-op; machines are added dynamically
  send(command: ClientCommandMsg): void;
  onEvent(handler): () => void;
  close(): Promise<void>;            // closes every pooled client

  // beyond SessionTransport — the controller drives these from the machine roster:
  addMachine(machineId: string): Promise<void>;   // connect a client, hello + list; idempotent
  removeMachine(machineId: string): void;         // close + drop + prune routing
  connectedMachines(): string[];
}
```

**State:** `clients: Map<machineId, RelayTransportClient>`, `sessionMachine: Map<sessionId,
machineId>`, `handlers: Set<...>`.

**`addMachine(machineId)`** (idempotent — return if already present): construct a
`RelayTransportClient` for that machine (via `clientFactory`), subscribe its `onEvent` with
the machine tagged in closure (records `sessionMachine` + forwards to `handlers`), then
`await client.connect()`. On success send `client.hello` and `session.list` **to that
client**. On connect failure (machine.join denied / no key grant — i.e. the user has no
access), swallow the error and drop the half-added client (the machine stays visible in the
roster but contributes no sessions). Connect failures must not reject `addMachine` in a way
that breaks the reconcile loop.

**`removeMachine(machineId)`**: close the client, delete it, and delete every
`sessionMachine` entry pointing at it.

**Event tagging** (subscription closure): for any event carrying a `sessionId`, set
`sessionMachine[sessionId] = machineId`; for `session.list.result`, set it for every
summary's `sessionId` (summaries also carry `machineId`). Then forward the event to
`handlers` verbatim.

**`send(command)` routing:**
- `session.spawn` → `clients.get(command.machineId)` (the target machine).
- `client.hello`, `session.list` (machine-scope, no machineId) → broadcast to all clients.
  (Normally sent per-client inside `addMachine`; broadcast covers an explicit re-list.)
- everything else (carries `sessionId`) → `clients.get(sessionMachine.get(sessionId))`.
- unknown route (no client) → drop silently (the daemon never saw it; consistent with
  today's single-client `emitFrame` no-key drop).

## 2. Store: merge sessions across machines

`packages/client/src/store/store.ts`. Sessions stay keyed by `sessionId` (daemon UUIDs are
globally unique) and `SessionSummary.machineId` records ownership.

- `session.list.result` handler: **merge (upsert) each summary** into the existing map
  instead of replacing it (today it builds a fresh Map). This is the only correctness
  change needed for the union — multiple machines each emit their own list.
- Add `removeMachineSessions(machineId: string)`: drop every session whose
  `summary.machineId === machineId` (called by the controller on machine offline / remove).
  Also prune their transcripts/presence/turns entries.

## 3. Controller: fan-out connect driven by the machine roster

`packages/client/src/store/controller.ts`. Add `connectRelayFanout()` and keep the existing
single-machine `connectRelay(machineId)` (still used by the CLI / direct connect).

`connectRelayFanout()`:
1. require `relayUser`; `setConnection("connecting")`.
2. create a `MultiMachineTransport` (relay identity, `peerFactory` = browser peer when
   `RTCPeerConnection` exists, `relayOnly`); `engine.connectWith(transport)`; keep a ref.
3. `setConnection("connected")`.
4. **Reconcile to the store's `machines` map**: an initial pass adds every `online` machine,
   and a `store.subscribe` reconciler diffs on every `machines` change — `addMachine` for
   newly-online machines not yet in `transport.connectedMachines()`, `removeMachine` +
   `store.removeMachineSessions` for machines that went offline or disappeared. The store's
   `machines` map is populated by the existing `createRelayRegistry` (AppShell) — that stays
   the single registry/socket; the transport merely reconciles to it.

`disconnect()`: tear down the reconciler subscription in addition to `engine.disconnect()`.

The `machines` map lists **all** machines (the relay's `GET /machines` is unfiltered); the
transport attempts every online one and silently skips those the user can't access. (A
"machines I can access" endpoint is a possible later refinement; not needed — denied joins
fail cheaply.)

## 4. Spawn targeting

- `Controller.spawn` signature becomes `spawn(machineId: string, vendor: Vendor, cwd: string)`
  and sends `session.spawn` with the real `machineId` (no more `"gui"` placeholder). The
  `MultiMachineTransport` routes by `machineId`. For the local daemon path (`TransportClient`)
  the daemon ignores `machineId`, so a sentinel like the local machine id is fine.
- `selectOnNextCreate` follow-behavior is unchanged.

## 5. GUI

- **Fan-out connect:** `RelayControls` gains a "Connect" action that calls
  `controller.connectRelayFanout()`. The per-machine rows no longer each "connect to one
  machine"; they show online status + capability chips + the existing share affordance.
  (Keep the single-machine `connectRelay` path available but not the default.)
- **Session list (`SessionSidebar`):** each row also shows the owning **machine name**
  (look up `machines.get(s.machineId)?.name`), so the union is legible across machines.
- **Spawn picker:** replace the bare `+ claude` / `+ codex` buttons with a small picker:
  choose a machine (online, accessible) then a vendor **filtered to that machine's
  `capabilities`**; calls `controller.spawn(machineId, vendor, cwd)`. Keep it minimal — a
  machine `<select>` + per-capable-vendor buttons is enough. The local-daemon view (no
  relay) keeps the simple two-button spawn against the local machine id.

## 6. Tests

- transport: `multi-machine.test.ts` with fake `RelayTransportClient`s (via `clientFactory`)
  — `addMachine`/`removeMachine` lifecycle; routing (`session.spawn` to the named machine,
  `session.input`/`session.attach` to the session's machine, `session.list` broadcast);
  event tagging builds `sessionMachine`; a failing `connect()` is swallowed and leaves the
  pool consistent; `close()` closes all.
- store: `session.list.result` merges across two machines; `removeMachineSessions` prunes
  only that machine.
- controller/GUI: reconciler adds/removes machines as the store's `machines` map changes;
  `spawn(machineId, …)` emits the right `machineId`; capability-filtered spawn picker renders
  only supported vendors.
- **two-machine e2e** (build on the existing in-process relay e2e, e.g.
  `packages/cli/src/relay-e2e.test.ts` or a new `multi-machine.e2e.test.ts`): one relay, two
  `SessionManager`+`RelayForwarder` daemons (machine A, machine B), one client driving a
  `MultiMachineTransport`. Assert: the client's roster shows sessions spawned on **both**
  machines; spawning on A vs B lands on the right daemon; `session.input` to a B session is
  handled by B; removing a machine prunes its sessions.

## 7. Out of scope (5b)

CLI surface (5c) · single-socket multiplex (Phase 6) · per-machine WebRTC laziness tuning
(eager is fine for v1) · fleet bulk actions.
