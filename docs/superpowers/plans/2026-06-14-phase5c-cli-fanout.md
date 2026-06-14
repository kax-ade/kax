# Phase 5c — CLI multi-machine surface: implementation plan

> Spec: `docs/superpowers/specs/2026-06-14-phase5c-cli-fanout-design.md`. Depends on 5a+5b.
> TS-first pnpm monorepo. `pnpm -r build` / `pnpm -r test` from repo root. Conventional
> Commits; no AI co-author trailers.

## Task 1 — `runSession` spawn/attach refactor

File `packages/cli/src/session-client.ts`:
- Replace the `spawn: { vendor; cwd; adapterId? }` option with
  `start: { mode: "spawn"; vendor: Vendor; cwd: string; adapterId?: string } | { mode: "attach"; sessionId: string }`.
- spawn mode: behaviour exactly as today (emit `session.spawn` with `machineId: "cli"`, learn
  `sessionId` from the `status`/`spawned` event, flush buffered input then).
- attach mode: set `sessionId = start.sessionId` up front; after `connect()` send
  `client.hello` then `{ type: "session.attach", sessionId, fromSeq: 0 }`; flush buffered and
  subsequent input immediately; `--lock` acquires the turn on that sessionId.
- Keep the permission/turn/print/input handling shared (one `onEvent` handler).

Update the caller in `packages/cli/src/cli.ts` (the `spawn` command) to pass
`start: { mode: "spawn", vendor, cwd, adapterId }`.

Test `packages/cli/src/session-client.test.ts`: add an attach-mode test (fake transport):
asserts `client.hello` + `session.attach` are sent (no `session.spawn`), input → `session.input`
for the given sessionId, and a permission prompt is answered. Keep/adjust existing spawn tests.

## Task 2 — fan-out helpers

New `packages/cli/src/fanout.ts` (or exported helpers in cli.ts):
- `fetchMachines(relayUrl, token, fetchImpl?)`: `GET /machines` → typed
  `MachineInfo[]` (parse with the protocol schema; tolerate missing `capabilities`).
- `resolveSessionMachine(relayUrl, token, sessionId, fetchImpl?)`: iterate machines
  (online first), `GET /machines/:id/sessions`, return the owning machineId or null.

Tests in a new `packages/cli/src/fanout.test.ts` with a stub fetch.

## Task 3 — `cadre ps`

`packages/cli/src/cli.ts`:
- `ParsedCommand` += `{ cmd: "ps"; url?: string }`. Parse `ps` (optional `--url`). Add to USAGE.
- `main`: handle `ps`. Require login (reuse the `readUserConfig` guard). Authenticate;
  `fetchMachines`; build a `MultiMachineTransport` (relay identity from config; NO
  peerFactory; pass `clientHello` from the user config); `connect()`; `addMachine` each online
  machine; collect `session.list.result` summaries via `transport.onEvent` for a ~1500ms grace
  window; print grouped by machine per spec §1; `close()`; return 0.

## Task 4 — `cadre attach <sessionId>`

`packages/cli/src/cli.ts`:
- `ParsedCommand` += `{ cmd: "attach"; sessionId; url; permissions; relayOnly; name? }`. Parse
  `attach <sessionId>` (positional + `--url`/`--permissions`/`--relay-only`/`--name`); error
  if no sessionId. Add to USAGE.
- `main`: handle `attach`. Require login. Authenticate; `resolveSessionMachine`; if null,
  stderr "session <id> not found on any accessible machine" + return 1. Else build a
  `RelayTransportClient` for that machine (node peer factory like `spawn --machine`,
  `relayOnly`), and call `runSession({ client, start: { mode: "attach", sessionId }, ... })`
  with the same io wiring `spawn` uses.

## Task 5 — integration coverage

Extend `packages/cli/src/multi-machine.e2e.test.ts` (or a sibling) using the in-process relay
harness: after spawning sessions on machines A and B, assert a `ps`-style fan-out collection
lists both machines' sessions, and an `attach`-style flow resolves a B session to machine B
and round-trips an input. (You may exercise the helpers / `runSession` attach mode directly
rather than spawning a subprocess.)

## Verification
- `pnpm -r build` clean; `pnpm -r test` green. Fix any call-site breakage from the
  `spawn`→`start` option rename.

## Report format
Files changed, new tests + how to run, deviations + rationale, confirmation `pnpm -r build`
+ `pnpm -r test` pass.
