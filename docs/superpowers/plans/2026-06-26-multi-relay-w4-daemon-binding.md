# W4 — Flexible Daemon Binding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. Coding dispatched to Codex (`gpt-5.5`) with two-stage Claude review. Steps use `- [ ]`.

**Goal:** Generalize `cadred` from one relay binding to N. One `SessionManager` (engine) drives multiple `RelayForwarder`s — one per binding `{relayUrl, machineId, keypair, workspaceId}`. Sessions are tagged with their owning binding and advertised only on that binding's uplink. Mirror discovery is scoped per binding's checkout paths so the same human-started session is never double-mirrored. Topologies: one daemon↔many relays, many daemons↔one relay, one↔one.

**Architecture:** Binding config moves from a single `~/.cadre/relay.json` to a list (`~/.cadre/bindings/*.json`, with the legacy file read as one binding for back-compat). The daemon composition root loops the bindings, building one forwarder each over the shared manager. The manager gains a `sessionId → bindingId` map; spawns/adopts record a bindingId; each forwarder advertises only its binding's sessions via a filtered list callback. Mirror discovery runs per binding, scoped to the checkout paths the relay reports for that binding's machine.

**Tech stack:** TypeScript/Node, vitest. Packages: `cadred` (`packages/daemon`), `cadre` CLI (`packages/cli`), `@cadre/protocol`.

---

## Current single-binding anchors (from code map)
- Config: `packages/cli/src/pair.ts:7-13,24-26,43-45,55-83` — one `RelayConfig` at `~/.cadre/relay.json`; `runEnrollMachine` overwrites it.
- Composition: `packages/cli/src/daemon.ts:50-126` (esp. 93-114) — one `readRelayConfig` → one `RelayForwarder`.
- Manager: `packages/daemon/src/manager.ts:24-76,180-227,268-291` — flat `sessions` map, no binding tag; `spawn`/`adopt`.
- Forwarder: `packages/daemon/src/forwarder.ts:15-44,138-144` — one instance; `uplink.hello` advertises ALL `listSessions()`.
- Mirror: `packages/daemon/src/mirror-discovery.ts:48-66,141-160` — one global scan, `claimedPaths` global.
- CLI: `packages/cli/src/cli.ts:257-268` (`login-key`), `223-229` (`up`).
- Tests: `forwarder.test.ts:74-128` `makeHarness()` (reusable for N fake relays); `pair.test.ts` (config I/O with tmp dirs).

---

## File structure
- Modify `packages/cli/src/pair.ts` — binding list config (`readBindings()`, `appendBinding()`, legacy migration), keep `RelayConfig` shape + add `workspaceId`, `bindingId`.
- Modify `packages/cli/src/daemon.ts` — loop bindings → `RelayForwarder[]`; one manager + per-binding mirror discovery.
- Modify `packages/daemon/src/manager.ts` — `sessionId → bindingId` map; `spawn`/`adopt` accept `bindingId`; `listSessionSummariesFor(bindingId)`.
- Modify `packages/daemon/src/forwarder.ts` — accept a `bindingId` + a filtered `listSessions` (its binding only); tag inbound command context with bindingId.
- Modify `packages/daemon/src/mirror-discovery.ts` — per-binding instance scoped to checkout roots; `bindingId` on adopt.
- Modify `packages/cli/src/cli.ts` — `cadre login --key` appends; add `cadre bindings`, `cadre logout`.
- Tests alongside each.

Conventions: ASCII, `.js` suffixes, vitest. `bindingId` stays daemon-internal (NOT added to the `@cadre/protocol` wire `SessionSummary`; the map map confirms protocol carries no relay affinity by design).

---

## Task 1: Binding config (list + legacy migration)

**Files:** `packages/cli/src/pair.ts` (+ `pair.test.ts`).

- [ ] **Step 1 (failing test):** `readBindings(dir)` returns `[]` for an empty dir; after `appendBinding(dir, b1)` + `appendBinding(dir, b2)` returns both (stable order); a legacy `relay.json` present (and no `bindings/`) is read as a single binding with a synthesized `bindingId` and `workspaceId` (empty string if the legacy file lacks it). Each binding file is mode 0o600.

- [ ] **Step 2:** `pnpm --filter cadre test -- pair` → FAIL.

- [ ] **Step 3 (implement):** extend `RelayConfig` to `Binding = { bindingId, relayUrl, machineId, publicKey, secretKey, workspaceId }`. Store one JSON per binding under `~/.cadre/bindings/<bindingId>.json`. `readBindings(dir)`: read `bindings/*.json`; if none and a legacy `relay.json` exists, return `[{ ...legacy, bindingId: hash(relayUrl+machineId), workspaceId: legacy.workspaceId ?? "" }]`. `appendBinding(dir, b)`: write `bindings/<bindingId>.json`. `removeBinding(dir, bindingId)`. `bindingId` = stable id (e.g. first 12 hex of sha256 of `relayUrl|machineId`).

- [ ] **Step 4:** test PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(cli): store daemon relay bindings as a list with legacy migration`

---

## Task 2: Manager — per-session binding tagging

**Files:** `packages/daemon/src/manager.ts` (+ tests).

- [ ] **Step 1 (failing test):** spawn a managed session with `bindingId:"b1"`; `listSessionSummariesFor("b1")` includes it and `listSessionSummariesFor("b2")` does not. `adopt(..., { bindingId:"b2" })` tags a mirror to b2. A session spawned with no bindingId is tagged to a provided default binding (or undefined → not advertised).

- [ ] **Step 2:** run → FAIL.

- [ ] **Step 3 (implement):** add `private bindings = new Map<string, string>()` (sessionId→bindingId). `spawn(command, ctx)` and `adopt(...)` accept an optional `bindingId` (thread from the caller; for spawn, from the forwarder command context). `register()` records it. Add `listSessionSummariesFor(bindingId: string): SessionSummary[]` filtering by the map. Keep `listSessionSummaries()` (all) for non-relay/local use.

- [ ] **Step 4:** tests PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(daemon): tag sessions with their owning binding`

---

## Task 3: Forwarder — advertise only its binding + N-forwarder composition

**Files:** `packages/daemon/src/forwarder.ts`, `packages/cli/src/daemon.ts` (+ tests using `makeHarness`).

- [ ] **Step 1 (failing test):** with two forwarders (b1,b2) over one manager, after a session tagged b1 is created, only b1's `uplink.hello`/advertise includes it; b2's does not. Reuse `makeHarness()` to build two fake relays.

- [ ] **Step 2:** run → FAIL.

- [ ] **Step 3 (implement):** `RelayForwarder` options gain `bindingId` and its `listSessions` callback returns `manager.listSessionSummariesFor(bindingId)`. Inbound frames/commands set `ctx.bindingId = this.options.bindingId` so spawns route to the right binding. In `daemon.ts`, replace the single `readRelayConfig`→one-forwarder block with `for (const binding of readBindings(dir)) forwarders.push(new RelayForwarder({ ...binding, bindingId, listSessions: () => manager.listSessionSummariesFor(binding.bindingId), ... }))`; store `forwarders: RelayForwarder[]` on the handle; start/stop all.

- [ ] **Step 4:** tests PASS; full daemon suite `pnpm --filter cadred test` PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(daemon): one engine, one forwarder per binding`

---

## Task 4: Per-binding mirror scoping (double-mirror fix)

**Files:** `packages/daemon/src/mirror-discovery.ts`, `daemon.ts` (+ tests).

- [ ] **Step 1 (failing test):** two bindings whose checkout path sets are disjoint; a human-started session whose cwd is under binding b1's checkout path is adopted with bindingId b1 only (not b2). A cwd under no binding's checkouts is not adopted by any binding.

- [ ] **Step 2:** run → FAIL.

- [ ] **Step 3 (implement):** `MirrorDiscovery` options gain `bindingId` and `pathRoots: string[]` (the binding's checkout paths). `scanOnce` only adopts files whose resolved cwd is under one of `pathRoots`; `adopt` passes `bindingId` to `manager.adopt`. In `daemon.ts`, create one `MirrorDiscovery` per binding, seeded with that binding's checkout paths. SOURCE of checkout paths: the daemon fetches them from the relay per binding — add a small client call (GET the binding's machine checkouts, e.g. via the existing org/registry REST using the binding identity) producing `string[]`; if the relay call fails, fall back to no mirror scoping for that binding (log a warning) to avoid blocking. Overlapping paths across bindings → deterministic first-match by binding order + a logged warning.

- [ ] **Step 4:** tests PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(daemon): scope mirror discovery to each binding's checkout paths`

---

## Task 5: CLI — append/list/remove bindings

**Files:** `packages/cli/src/cli.ts`, `pair.ts` (+ tests).

- [ ] **Step 1 (failing test):** `cadre login --key <k>` enrolls and APPENDS a binding (existing bindings preserved); `cadre bindings` lists them (relayUrl + workspaceId + machineId); `cadre logout --relay <url> [--workspace <id>]` removes the matching binding(s).

- [ ] **Step 2:** run → FAIL.

- [ ] **Step 3 (implement):** `runEnrollMachine` writes via `appendBinding` (not overwrite); accept the enroll response's `workspaceId` into the binding. Add `cadre bindings` (prints `readBindings`) and `cadre logout` (removeBinding by relay/workspace match). `cadre up` already starts the daemon; it now picks up all bindings via Task 3.

- [ ] **Step 4:** `pnpm --filter cadre test` + `typecheck` PASS.

- [ ] **Step 5 (commit):** `feat(cli): login --key appends bindings; add bindings/logout commands`

---

## Task 6: Multi-binding in-process e2e

**Files:** a daemon e2e test (mirror existing harness).

- [ ] **Step 1:** build a manager + two forwarders against two fake/in-process relays; spawn one session per binding; assert each relay sees only its own session; tear down one binding and assert its sessions stop advertising while the other binding is unaffected. Run + commit `test(daemon): multi-binding fan-out e2e`.

---

## Self-review notes
- **Mirror routing (deferred):** Human-started mirrors are currently tagged to the primary binding so they advertise exactly once. True per-checkout routing awaits a relay machine-scoped checkouts endpoint.
- **Spec coverage (W4 / §6):** bindings list + legacy migration (T1), per-session binding tag (T2), one-engine/N-forwarders (T3), per-checkout mirror scoping / double-mirror fix (T4), CLI append/list/remove (T5), e2e (T6). Many-daemons-one-machine = unchanged (separate processes; documented).
- **Type consistency:** `Binding`/`bindingId` defined in T1, consumed T2–T5; `listSessionSummariesFor(bindingId)` defined T2, used T3.
- **Risk/open detail:** T4 needs the daemon to learn its checkout paths per binding from the relay — confirm the exact REST (org tree filtered to the binding's machine) during T4 Step 1; fall back to unscoped + warning if unavailable. Backward compat: a single legacy `relay.json` yields one binding and behaves like today.
