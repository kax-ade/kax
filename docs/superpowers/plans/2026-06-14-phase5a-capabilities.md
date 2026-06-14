# Phase 5a — Capability advertisement: implementation plan

> Spec: `docs/superpowers/specs/2026-06-14-phase5a-capabilities-design.md`.
> TS-first monorepo (pnpm workspaces). Run `pnpm -r build` / `pnpm -r test` from repo root.
> Conventional Commits; scope per touched component. No AI co-author trailers.

## Task 1 — protocol: add `capabilities`

File `packages/protocol/src/relay.ts`:
- `MachineInfo`: add `capabilities: z.array(Vendor).default([])` (import `Vendor` from
  `./primitives.js`).
- `UplinkHello`: add `capabilities: z.array(Vendor).default([])`.

Tests `packages/protocol/src/relay.test.ts` (or the relevant existing test file): parse a
`MachineInfo` and an `UplinkHello` both **with** capabilities and **without** (asserting the
default `[]`).

## Task 2 — daemon: `AdapterRegistry.availableVendors()`

File `packages/daemon/src/registry.ts`:
```ts
availableVendors(): Vendor[] {
  return [...new Set([...this.byId.values()].map((a) => a.vendor))].sort();
}
```
Test `packages/daemon/src/registry.test.ts`: a registry with the Claude + a Codex adapter
returns `["claude","codex"]`; empty registry returns `[]`; duplicate vendors deduped.

## Task 3 — daemon: forwarder reports capabilities

File `packages/daemon/src/forwarder.ts`:
- `RelayForwarderOptions`: add `capabilities?: () => Vendor[]`.
- In the `socket.on("connect")` handler, change the hello emit to include
  `capabilities: this.options.capabilities?.() ?? []`.

Test `packages/daemon/src/forwarder.test.ts`: assert the emitted `uplink.hello` carries the
capabilities returned by the thunk.

## Task 4 — relay: shared capability map + surfacing

File `packages/relay/src/server.ts`: construct `const capabilities = new Map<string, Vendor[]>()`
and pass it into both `buildApp({ ..., capabilities })` and `attachLive(io, { ..., capabilities })`.

File `packages/relay/src/app.ts`:
- `AppDeps`: add `capabilities: Map<string, import("@cadre/protocol").Vendor[]>`.
- `GET /machines`: include `capabilities: deps.capabilities.get(machine.id) ?? []` in each
  returned object.

File `packages/relay/src/live.ts`:
- `LiveDeps`: add `capabilities: Map<string, Vendor[]>`.
- `toMachineInfo`: take/read the caps map → include `capabilities`. (Make `toMachineInfo`
  read `deps.capabilities` — move it inside `attachLive` or pass the map.)
- `uplink.hello` case: `deps.capabilities.set(machineId, parsed.data.capabilities)` first,
  then upsert sessions, then re-broadcast `registry.machine.online` with the refreshed
  `toMachineInfo(machine)` (look up the machine row via `deps.store.listMachines()` /
  `findMachine`).

Tests:
- `packages/relay/src/app.test.ts`: `GET /machines` returns `capabilities` from the map
  (seed the map; empty → `[]`).
- a live/integration test (`packages/relay/src/live*.test.ts` or `forwarding.test.ts`
  style): an `uplink.hello` carrying capabilities populates the map and the re-broadcast
  `registry.machine.online` carries them; a hello without capabilities → `[]`.

## Task 5 — composition root: source capabilities

File `packages/cli/src/host.ts`: `SessionHostHandle` gains `availableVendors: () => Vendor[]`;
`createSessionHostHandle` sets it from the `AdapterRegistry` it builds (`registry.availableVendors()`).
(Keep the registry reference; today it's created inline in `createAdapterRegistry()` then
passed to `new SessionManager`. Capture it.)

File `packages/cli/src/daemon.ts`: when constructing `RelayForwarder`, pass
`capabilities: () => handle.availableVendors()` (thread the handle's accessor; for the
`options.host` branch where there's no handle, pass `() => []` or omit).

Tests: `packages/cli/src/daemon.test.ts` / `daemon.relay.test.ts` — assert the forwarder is
constructed with a capabilities thunk that yields the registry's vendors (or extend an
existing relay-daemon test).

## Verification
- `pnpm -r build` clean.
- `pnpm -r test` green (existing relay/forwarder/registry suites unaffected except the
  added assertions).

## Report format (for the implementer)
Report: files changed, new tests added + how they're run, any deviation from this plan with
rationale, and confirmation `pnpm -r build` + `pnpm -r test` pass.
