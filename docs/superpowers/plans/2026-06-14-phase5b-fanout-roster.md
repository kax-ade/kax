# Phase 5b — Cross-machine fan-out roster + GUI: implementation plan

> Spec: `docs/superpowers/specs/2026-06-14-phase5b-fanout-roster-design.md`. Depends on 5a.
> TS-first pnpm monorepo. `pnpm -r build` / `pnpm -r test` from repo root. Conventional
> Commits; no AI co-author trailers.

## Task 1 — `MultiMachineTransport` (`@cadre/transport`)

New file `packages/transport/src/multi-machine.ts`. Implements `SessionTransport` plus
`addMachine`/`removeMachine`/`connectedMachines`. Construction options per spec §1 incl. a
`clientFactory?: (machineId) => RelayTransportClient` test seam defaulting to
`new RelayTransportClient({ relayUrl, machineId, identity, peerFactory, relayOnly,
fetchImpl, ioFactory, dataPathRetry, log })` (thread the same optional seams through).

Behavior per spec §1:
- `addMachine` idempotent; subscribes the client's `onEvent` in a closure that tags
  `sessionMachine` (any `sessionId`; every `session.list.result` summary) then forwards to
  `handlers`; `await client.connect()`; on success send `client.hello` (carry the identity's
  userId + a display name — accept a `clientHello: { userId; name }` in options, or send
  `{ type: "client.hello", userId: identity.userId, name: identity.userId }`) then
  `session.list`. On connect rejection, swallow, drop the client, leave the pool consistent.
- `removeMachine` closes + deletes the client and prunes its `sessionMachine` entries.
- `send` routing: `session.spawn`→`command.machineId`; `client.hello`/`session.list`→all;
  else→`sessionMachine.get(sessionId)`; unknown→drop.
- `close` closes all clients, clears maps.

Export from BOTH `packages/transport/src/client-entry.ts` and `index.ts`:
`export { MultiMachineTransport, type MultiMachineTransportOptions } from "./multi-machine.js";`

Test `packages/transport/src/multi-machine.test.ts` with a fake `RelayTransportClient`
(implement `SessionTransport` + capture sent commands + a manual event emitter, injected via
`clientFactory`): lifecycle, routing matrix, event tagging → routing, swallowed connect
failure, broadcast of `session.list`, `close` closes all.

## Task 2 — store: merge + prune

File `packages/client/src/store/store.ts`:
- `applyEvent` `session.list.result` case: upsert each summary into a COPY of the existing
  `sessions` map (merge), not a fresh empty map.
- Add `removeMachineSessions(machineId: string)` to `SessionState` (interface + impl): drop
  sessions where `machineId` matches, and prune matching `transcripts`/`presence`/`turns`
  keys (by the dropped sessionIds). Update `SessionState` type.

Tests in `packages/client/src/store/store.test.ts`: two machines' list results merge;
`removeMachineSessions` prunes only the target machine's sessions + their transcripts.

## Task 3 — controller: fan-out connect

File `packages/client/src/store/controller.ts`:
- Change `spawn` to `spawn(machineId: string, vendor: Vendor, cwd: string)` → `session.spawn`
  with the real `machineId`. Update the `Controller` interface.
- Add `connectRelayFanout(): Promise<void>` per spec §3: create `MultiMachineTransport`,
  `engine.connectWith`, keep a module-local ref, `setConnection("connected")`, then reconcile
  against `store.getState().machines` immediately and via `store.subscribe`. Reconcile:
  online machine not in `transport.connectedMachines()` → `void transport.addMachine(id)`;
  a previously-added machine now offline/absent → `transport.removeMachine(id)` +
  `store.getState().removeMachineSessions(id)`. Guard against overlapping async adds.
- `disconnect()`: unsubscribe the reconciler before `engine.disconnect()`.
- Keep `connectRelay(machineId)` as-is (single-machine / direct).

Note: `MultiMachineTransport.addMachine` itself sends `client.hello` + `session.list` per
machine, so `connectRelayFanout` does NOT send a global hello/list.

Tests `packages/client/src/store/controller.test.ts`: with a fake engine/transport, adding a
machine to the store triggers `addMachine`; taking it offline triggers `removeMachine` +
prune; `spawn(machineId,…)` emits the right machineId.

## Task 4 — GUI

- `packages/client/src/components/RelayControls.tsx`: add a "Connect" button →
  `controller.connectRelayFanout()`. Per-machine rows: keep online dot + name + share; add
  capability chips (`machine.capabilities`). (Per-machine click no longer the connect path;
  either remove the click-to-connect or make the row non-connecting.)
- `packages/client/src/components/SessionSidebar.tsx` and `WorkspaceSidebar.tsx`: show the
  owning machine name per session row (`machines.get(s.machineId)?.name`); replace the bare
  spawn buttons with a machine `<select>` (online machines) + vendor buttons filtered to the
  selected machine's `capabilities`; call `controller.spawn(machineId, vendor, ".")`. For the
  local (no relayUser) view, keep the simple two-button spawn using the local machine id
  sentinel.

Tests: extend `RelayControls.test.tsx` (capability chips + Connect calls fanout) and
`components.test.tsx` / `SessionPanel`/sidebar tests as appropriate (machine label;
capability-filtered spawn). Fix any existing tests that call `controller.spawn(vendor, cwd)`
with the new signature.

## Task 5 — two-machine e2e

New `packages/cli/src/multi-machine.e2e.test.ts` (or under client) building on the existing
in-process relay e2e harness (`relay-e2e.test.ts` / `share-e2e.test.ts` for setup of relay +
forwarder + identities). Stand up: one in-process relay, two `SessionManager`+`RelayForwarder`
daemons (machine A and B, both owned by the test user), one `MultiMachineTransport` client.
Assert: addMachine(A)+addMachine(B); spawn on A and on B; the merged roster (via the store or
collected `session.list.result`/`lifecycle` events) shows both; `session.input` to a B
session is handled by B (observe a resulting event); `removeMachine(A)` stops A's events.
Reuse fake adapters already used by other daemon/cli e2e tests (look at how `relay-e2e` /
`webrtc-e2e` build a daemon + forwarder).

## Verification
- `pnpm -r build` clean; `pnpm -r test` green. Fix all call-site breakages from the `spawn`
  signature change and the store merge change.

## Report format
Files changed, new tests + how to run, deviations + rationale, and confirmation
`pnpm -r build` + `pnpm -r test` pass.
