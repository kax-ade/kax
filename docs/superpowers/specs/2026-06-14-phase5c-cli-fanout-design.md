# Phase 5c — CLI multi-machine surface

> Status: Designed · Date: 2026-06-14 · DESIGN.md §4.5 · Part of Phase 5
> (`2026-06-14-phase5-multimachine-overview.md`). Depends on 5a (capabilities) + 5b
> (`MultiMachineTransport`).

Gives the thin CLI client parity with the GUI's fan-out: list sessions across **all**
accessible machines, and attach to an **existing** session on whichever machine owns it.
DESIGN §4.5 names `cadre ps` and `cadre attach <session>` as enduring CLI jobs — 5c lands
them.

## 1. `cadre ps` — fan-out roster

```
cadre ps [--url <relay-url>]
```

Requires `cadre login`. Flow:
1. `readUserConfig`; `relayAuthenticate` → token.
2. `GET /machines` → the machine roster (machineId, name, online, capabilities).
3. Build a `MultiMachineTransport` (relay identity from config; no peerFactory needed — the
   socket floor is enough for a one-shot list, keeping `ps` cheap and WebRTC-free).
   `connect()`, then `addMachine` for every **online** machine.
4. Collect `session.list.result` summaries (each summary carries `machineId`) over a short
   grace window (~1.5s; a CLI listing command, not a stream). An online machine with zero
   sessions simply contributes nothing — that is fine, it still prints from the roster.
5. Print grouped by machine, then `close()` and exit 0:
   ```
   <name>  <machineId>  ●online  caps=claude,codex
     <sessionId>  <vendor>  <status>  <cwd>  [read-only]
     (no sessions)
   <name>  <machineId>  ○offline
   ```
   Offline machines print without attempting a connection.

`ps` is read-only and one-shot — it does not stream.

## 2. `cadre attach <sessionId>` — attach to an existing session

```
cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]
```

Requires `cadre login`. Flow:
1. `readUserConfig`; `relayAuthenticate` → token.
2. **Resolve the owning machine:** `GET /machines`; for each (prefer online), `GET
   /machines/:id/sessions` (returns `RegistrySession[]`, whose `sessionId`/`machineId` are
   plaintext routing fields) and find the one whose `sessionId` matches. Error out clearly
   if not found ("session <id> not found on any accessible machine").
3. Build a single `RelayTransportClient` for that machineId (with the node peer factory like
   `spawn --machine`, honoring `--relay-only`).
4. Run an **attach** interaction loop (stream events to stdout, pipe stdin → `session.input`,
   answer permission prompts) — the same loop as `spawn`, but it `session.attach`es an
   existing session instead of spawning, so `sessionId` is known up front.

## 3. `runSession` refactor: spawn vs attach

`packages/cli/src/session-client.ts` currently always spawns and learns `sessionId` from the
`status/spawned` event. Generalize without duplicating the interaction loop:

- Change the entry option from `spawn: {...}` to a discriminated `start`:
  `{ mode: "spawn"; vendor; cwd; adapterId? } | { mode: "attach"; sessionId }`.
- spawn mode: unchanged behavior (send `session.spawn`, learn `sessionId` on `spawned`).
- attach mode: set `sessionId = start.sessionId` immediately, send `client.hello` then
  `session.attach { sessionId, fromSeq: 0 }`; flush buffered/typed input straight away (no
  wait for `spawned`); `--lock` acquires the turn on the resolved session.
- The permission/turn/print/input logic stays shared.

Update the existing `spawn` call site in `cli.ts` to pass `start: { mode: "spawn", ... }`.

## 4. CLI plumbing

`packages/cli/src/cli.ts`:
- `ParsedCommand` gains `{ cmd: "ps"; url? }` and
  `{ cmd: "attach"; sessionId; url; permissions; relayOnly; name? }`.
- `parseCliArgs`: parse `ps` (optional `--url`) and `attach <sessionId>` (positional +
  `--url`/`--permissions`/`--relay-only`/`--name`).
- `USAGE`: add both.
- `main`: handle `ps` (section 1) and `attach` (section 2). Both require login (reuse the
  `readUserConfig` + "not logged in" guard already used by `users`/`share`).

Factor the relay-roster fetch (`GET /machines`) and the machine-resolution helper so `ps`
and `attach` share them (small helpers in a new `packages/cli/src/fanout.ts` or inline in
`cli.ts`).

## 5. Tests

- `session-client.test.ts`: attach mode sends `client.hello` + `session.attach` (not
  `session.spawn`), streams events for the given sessionId, routes typed input to
  `session.input`, and answers a permission prompt — using a fake `SessionTransport`.
- `cli.test.ts`: `parseCliArgs` for `ps` and `attach` (incl. error when `attach` has no
  sessionId; `--relay-only`/`--permissions` parsing).
- a `ps`/`attach` integration test built on the in-process relay harness (reuse the 5b /
  `relay-e2e` setup): `ps` lists sessions from two machines; `attach <sessionId>` resolves
  the owning machine and round-trips an input to it. (May live in
  `packages/cli/src/multi-machine.e2e.test.ts` or a sibling.)

## 6. Out of scope (5c)

A full-screen TUI (DESIGN §4.5 keeps the CLI line-oriented) · `cadre ps --watch`/streaming ·
spawning from `ps` · daemon-control niceties beyond list/attach.
