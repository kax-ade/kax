# GUI ↔ feature alignment — design

**Date:** 2026-06-16
**Status:** approved (autonomous /goal run — user directed "make the current gui aligned with all features developed", no review gate)
**Scope:** `@cadre/client` desktop GUI, with a minimal additive change to `@cadre/transport`.

## Problem

The backend has shipped Phases 1a–5, but the desktop GUI under-surfaces several
features whose data already reaches the client store. Concretely, four verified
misalignments:

1. **Tool calls/results render as one-liners.** `TranscriptView.tsx` renders
   `tool_call` as `⚙ {name}` and `tool_result` as `✓ {toolCallId}`, discarding the
   tool **input args** and **result content** that `session.event` already carries
   (the seed fixture even provides `input: { file_path }` and `content: "…"`).
2. **Turn lease + verified presence under-surfaced.** The `turns` store carries
   `expiresAt`, never shown; `PresenceViewer.verified` (relay-authenticated, Phase 0c)
   exists but has no badge.
3. **No `cadre ps` parity.** The store holds `machines` (online/offline +
   capabilities) and `sessions`, but no view lists sessions grouped by machine the
   way the `cadre ps` CLI does.
4. **No Phase-4 transport indicator.** P2P-vs-relay data-path and relay-only privacy
   mode have zero GUI surface. `RelayTransportClient` already exposes
   `get dataPathOpen()` and a `relayOnly` option; nothing plumbs it to the UI.

All four are additive surfaces; none change protocol semantics.

## Approach

Four independently testable work items, each shipping component code + a scenario in
`registry.tsx` + a vitest unit test + a Playwright e2e assertion. Seed only through the
store's real actions (per the GUI dev framework doc) so fixtures can't drift.

### T1 — Rich tool call / result rendering
- New `ToolEventView` rendered by `TranscriptView` for `tool_call` / `tool_result`.
- Show tool **name**, a collapsible formatted **input** (JSON, pretty-printed), and for
  results the **content/output** (string or JSON), collapsible. Default collapsed for
  long bodies; a short body may show inline.
- Pair a `tool_result` to its `tool_call` by `toolCallId === tool_call.data.id` for a
  combined "Read → result" affordance where both are present; unpaired events still
  render standalone.
- Keep non-tool event rendering (`assistant_text`, `status`, etc.) unchanged.
- Scenario `tool-calls`; unit test for line/blocks + pairing; e2e asserts input
  (`file_path`) and result content are reachable (expand if needed).

### T2 — SessionPanel header polish (verified badge + turn lease)
- In the presence bar, add a `verified` indicator (e.g. `✓` with title) for viewers
  whose `verified === true`.
- In the turn bar, when `holder` and `expiresAt` are set, show a deterministic lease
  label derived from `expiresAt` (format the timestamp, e.g. `lease until 09:35` — no
  live ticking timer, to keep tests font/clock-stable). A pure helper
  `formatLease(expiresAt)` is unit-tested.
- Update `multi-human-presence` scenario seed to include a verified viewer + lease;
  unit + e2e assertions.

### T3 — Multi-machine session overview (cadre ps parity)
- New `MachineOverview` component: for each machine in the store (online first), show
  name, an online/offline dot, capability chips, and its sessions (vendor, status dot,
  short cwd, `human-started` badge). Clicking a session calls
  `controller.openSession(sessionId)`. Sessions whose `machineId` matches no known
  machine fall under an "Unknown machine" group so nothing is dropped.
- A pure `groupSessionsByMachine(machines, sessions)` helper is unit-tested.
- Scenario `machine-overview`; e2e asserts an offline machine renders and a session
  click selects it.
- Surfaced in `AppShell` (e.g. an overview affordance / panel); placement must not
  regress existing layout — follow existing sidebar patterns.

### T4 — Transport data-path / privacy indicator (Phase 4 surface)
- `@cadre/transport`: extend `SessionTransport` with an **optional**
  `transportInfo?(): TransportInfo` where
  `TransportInfo = { mode: "direct" | "relay" | "p2p"; relayOnly?: boolean }`.
  - `TransportClient` → `{ mode: "direct" }`.
  - `RelayTransportClient` → `{ mode: this.dataPathOpen ? "p2p" : "relay", relayOnly: !!options.relayOnly }`.
  - `MultiMachineTransport` → aggregate: `p2p` only if every connected client is `p2p`,
    else `relay`; `relayOnly` if the option is set; `direct` if no machines. Expose
    enough for a count (e.g. include `{ peers, p2pPeers }`) if cheap, else just the mode.
- `Engine` gains `transportInfo(): TransportInfo | undefined` (passthrough to the
  underlying transport; `undefined` when disconnected or unsupported).
- Store gains `transportMode?: TransportInfo` + `setTransportMode`. The controller
  refreshes it on connect and on a light interval (or on each event) while connected.
- `ConnectionBar` renders a small chip: `Direct` / `P2P` / `Relay`, with a
  `relay-only` qualifier when set. Unknown/disconnected → no chip.
- Scenario exercising the chip (mock transport returning a `transportInfo`); unit test
  for engine passthrough + aggregation; component/e2e assertion for the chip text.
- **Fallback:** if wiring `dataPathOpen` through cleanly proves infeasible, degrade to a
  `relay` vs `direct` chip keyed off whether a relay user is configured, and note it.

## Non-goals

- No protocol/message changes. No live-ticking timers (determinism). No pixel-diff
  visual regression in the gate. No new daemon/relay endpoints.

## Testing & verification

Per task: vitest unit test(s) colocated, a scenario, and a Playwright DOM assertion in
`e2e/scenarios.spec.ts` (or `interactions.spec.ts`). Final gate:
`pnpm --filter @cadre/client test`, `pnpm --filter @cadre/client test:e2e`,
`pnpm --filter @cadre/transport test` (for T4), and `… screenshots` read to confirm each
new surface renders.

## Implementation note

Per CLAUDE.md, coding tasks dispatch to Codex (`mcp__codex__codex`, `gpt-5.5`,
`danger-full-access`, `never` approvals, cwd = repo root); each Codex diff gets the
two-stage Claude review (spec-compliance + code-quality) before the task is marked done.
