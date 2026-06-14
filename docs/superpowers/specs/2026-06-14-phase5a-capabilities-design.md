# Phase 5a — Capability advertisement

> Status: Designed · Date: 2026-06-14 · DESIGN.md §4.1 · Part of Phase 5
> (`2026-06-14-phase5-multimachine-overview.md`).

Machines advertise **which agent vendors they can spawn** so a fan-out client offers only
supported vendors per machine (Multica's runtime-advertisement model). Additive, control
plane only — no client behavior changes in 5a.

## 1. Capability model

A machine's capability is the set of **vendors it has an available adapter for**, sourced
from the daemon's `AdapterRegistry`. `AgentAdapter` already exposes `readonly vendor`, so:

```ts
// AdapterRegistry (packages/daemon/src/registry.ts)
availableVendors(): Vendor[] {
  return [...new Set([...this.byId.values()].map((a) => a.vendor))].sort();
}
```

The standard registry (`createAdapterRegistry`) registers Claude + Codex adapters →
`["claude", "codex"]`. We treat "has a registered adapter" as the capability signal;
binary-on-PATH detection (`locateClaude`/`locateCodex`) is a possible later refinement and
is **not** in 5a (recorded so the simpler choice is deliberate).

## 2. Protocol

- `MachineInfo` (`packages/protocol/src/relay.ts`) gains
  `capabilities: z.array(Vendor).default([])`. The `.default([])` keeps a newer client
  tolerant of an older relay that omits the field.
- `UplinkHello` gains `capabilities: z.array(Vendor).default([])` — the daemon reports its
  vendors alongside the session snapshot. Optional/defaulted so an older daemon (no field)
  parses as `[]`.

## 3. Relay: in-memory capability map (no DB migration)

Capabilities are only meaningful while a machine is **online** (you spawn on a connected
machine), and the daemon re-sends `uplink.hello` on every (re)connect — so there is no need
to persist them. Mirror exactly how `deps.online: Set<string>` is shared today:

- `server.ts` constructs `const capabilities = new Map<string, Vendor[]>()` and passes it
  to **both** `buildApp` and `attachLive` (sibling to `online`).
- `live.ts` `uplink.hello` handler: `deps.capabilities.set(machineId, msg.capabilities)`
  **before** upserting sessions, then **re-broadcasts** `registry.machine.online` with the
  refreshed `MachineInfo` (so clients that already saw the caps-less connect event get the
  caps). On `disconnect`, leave the last-known entry (harmless; cleared on next connect).
- Both `MachineInfo` construction sites include caps:
  - `live.ts` `toMachineInfo(machine)` → `capabilities: deps.capabilities.get(machine.id) ?? []`.
  - `app.ts` `GET /machines` → `capabilities: deps.capabilities.get(machine.id) ?? []`.

`toMachineInfo` needs the caps map in scope; pass it in or read `deps.capabilities`.

### Double-online-event note

`registry.machine.online` already fires on socket connect (caps unknown → `[]`), then
again after `uplink.hello` (caps populated). The client store upserts machines
idempotently, so the second event simply wins. This is intended, not a bug.

## 4. Daemon: report capabilities

- `RelayForwarderOptions` gains `capabilities?: () => Vendor[]` (a thunk so it reflects the
  live registry). `RelayForwarder` includes `capabilities: this.options.capabilities?.() ?? []`
  in the `uplink.hello` emit (the `socket.on("connect")` block).
- Composition root `packages/cli/src/daemon.ts`: pass
  `capabilities: () => registry.availableVendors()`. The registry is created inside
  `createSessionHostHandle` today; expose it so `daemon.ts` can read `availableVendors()`
  — either return the registry from the host handle or add a manager accessor. Prefer
  threading the registry's `availableVendors` through `createSessionHostHandle` /
  `SessionHostHandle` (smallest surface: add `availableVendors: () => Vendor[]` to the
  handle).

## 5. Tests

- protocol: `MachineInfo` / `UplinkHello` parse with and without `capabilities` (default []).
- daemon: `AdapterRegistry.availableVendors()` returns sorted distinct vendors; the standard
  registry yields `["claude","codex"]`.
- relay: `uplink.hello` with capabilities populates the shared map; `GET /machines` and the
  re-broadcast `registry.machine.online` carry them; an older hello (no caps) → `[]`.
- forwarder: `uplink.hello` emit includes `capabilities` from the thunk.

## 6. Out of scope (5a)

Client consumption of capabilities (5b spawn picker) · binary-on-PATH capability detection ·
persisting capabilities to Postgres · capability-based work routing (`cadre-api`, §4.6).
