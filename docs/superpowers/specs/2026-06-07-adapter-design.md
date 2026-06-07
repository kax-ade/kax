# @cadre/adapter — Design

> Status: Approved · Date: 2026-06-07 · Component: `adapter` (DESIGN.md §4.2, §8) · Phase 1a sub-project 1 of 4

## Purpose

`@cadre/adapter` drives a single coding-agent session natively — Claude via
the Claude Agent SDK's streaming API, Codex via its app-server protocol — and
normalizes both vendors into the vendor-agnostic `@cadre/protocol` event/command
vocabulary (DESIGN.md §8). It is the highest-risk unknown in Phase 1a
(DESIGN.md §13: "does the agent SDK expose the streaming I/O we need"), so it is
built and tested first, standalone, before any daemon or transport exists.

This is the first of four Phase 1a sub-projects. The others — daemon session
core, local transport, and the CLI — each get their own spec/plan/build cycle
and are **out of scope** here.

## Constraints & decisions

- **Native drive, not CLI-wrapping** (DESIGN.md §4.2): Claude via the Agent
  SDK's programmatic streaming query; Codex via its app-server protocol.
- **Separate package** `packages/adapter` (`@cadre/adapter`), depending on
  `@cadre/protocol`. DESIGN.md §4 places the adapter "in the daemon"; packaging
  it separately keeps it independently testable behind a clean interface.
  `cadred` will consume it later.
- **Output boundary:** the adapter emits the *inner* normalized event
  (`{ kind, data }`) plus input/permission operations. `cadred` later assigns
  `sessionId`/`seq`/`ts` and builds the full protocol `session.event`. Keeps
  `seq` ownership in one place (DESIGN.md §8).
- **Single-session scope:** the adapter owns one agent session's lifecycle. It
  knows nothing about transport, networking, `seq`, or other sessions.
- **Both vendors now**, behind one interface. Codex's app-server is treated as
  available in this environment; if it proves inaccessible at implementation
  time, its live integration is stubbed but its normalization core is still
  fully fixture-tested.

## The shared interface (the core contract)

```ts
import type { Vendor, EventKind } from "@cadre/protocol";

export type NormalizedEvent = { kind: EventKind; data: unknown };
// NormalizedEvent === the inner `event` object of a protocol session.event

export interface SpawnOptions {
  cwd: string;
  args?: Record<string, unknown>; // vendor-specific spawn args
}

export interface AgentSession {
  readonly events: AsyncIterable<NormalizedEvent>; // stream out
  send(text: string): Promise<void>;               // user input in
  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
  ): Promise<void>;
  stop(): Promise<void>;                            // always tears down
}

export interface AgentAdapter {
  readonly vendor: Vendor; // "claude" | "codex"
  start(opts: SpawnOptions): Promise<AgentSession>;
}
```

`EventKind` and `Vendor` are imported from `@cadre/protocol` (no redefinition).

## Components

### Pure normalization core (per vendor)

`normalize(raw: unknown): NormalizedEvent | null` — a pure function, **zero
I/O**, that maps one raw vendor message to one normalized event, or `null` to
drop it (noise/unrecognized). All mapping logic lives here so it can be
exhaustively fixture-tested without credentials or processes.

Mapping targets the `EventKind` union: `assistant_text`, `tool_call`,
`tool_result`, `permission_request`, `status`, `error`, `transcript_line`.

### Live session wrappers (per vendor)

`ClaudeAdapter` / `CodexAdapter` implement `AgentAdapter`. Each `start()`
opens the real SDK/protocol stream and returns an `AgentSession` whose `events`
iterable is the vendor stream piped through that vendor's `normalize`. They are
thin: connection setup, input/permission plumbing, teardown — no mapping logic
(that's in `normalize`).

**Permission bridging:** when the underlying SDK/protocol requests tool
permission, the session emits a `permission_request` `NormalizedEvent` (its
`data` carries a `requestId`); the consumer later calls `respondPermission` with
that `requestId`, which the wrapper feeds back to the SDK/protocol.

### FakeAdapter (test double)

`testing/fake.ts` exports an in-memory, scriptable `AgentAdapter`/`AgentSession`
that emits a programmed sequence of `NormalizedEvent`s and records `send` /
`respondPermission` calls. Lets future consumers (cadred, CLI) test against the
contract with no vendor dependency.

## Data flow

```
raw SDK/protocol message
   → vendor normalize(raw)            (pure)
   → NormalizedEvent {kind, data}
   → AgentSession.events (async iterable)
   → [later: cadred wraps with sessionId/seq/ts → protocol session.event]

consumer → AgentSession.send(text)            → SDK/protocol input
consumer → AgentSession.respondPermission(..) → SDK/protocol permission reply
```

## Error handling

- SDK/process failure surfaces as an `error`-kind `NormalizedEvent`, not a
  thrown exception — the consumer sees a normal event in the stream.
- Malformed/unrecognized raw payloads → `normalize` returns `null` (never
  throws).
- `stop()` always tears down the underlying process/stream and ends the
  `events` iterable, even if called mid-stream.

## Testing

- **Unit (CI, deterministic, no creds):**
  - Each vendor's `normalize` against checked-in recorded fixtures
    (`__fixtures__/`): every `EventKind` maps correctly; noise → `null`.
  - `FakeAdapter` conformance: verifies the `AgentSession` contract (events
    iterate, `send`/`respondPermission`/`stop` behave) without any vendor.
- **Opt-in live integration (skipped by default):** gated behind an env flag
  (e.g. `CADRE_LIVE_ADAPTER=claude|codex`). Starts a real session, sends a
  trivial prompt, asserts a normalized `assistant_text` event arrives. Excluded
  from the default `test` run so CI stays fast and offline.

## Package layout

```
packages/adapter/
  src/
    types.ts            # AgentAdapter, AgentSession, SpawnOptions, NormalizedEvent
    claude/normalize.ts # pure mapper
    claude/adapter.ts   # ClaudeAdapter + live session
    codex/normalize.ts  # pure mapper
    codex/adapter.ts    # CodexAdapter + live session
    testing/fake.ts     # FakeAdapter
    index.ts            # public exports
    __fixtures__/       # recorded vendor payloads (json)
  tsconfig.json
  tsup.config.ts
  package.json          # depends on @cadre/protocol; vendor SDK deps
```

Tooling mirrors `@cadre/protocol`: tsup (ESM + `.d.ts`), Vitest, extends the
root `tsconfig.base.json`.

## Open items to resolve when writing the plan

- Exact Claude Agent SDK package name and streaming-query API surface
  (verify against current SDK; use the claude-api skill).
- Exact Codex app-server protocol entry point and message shapes.
- Concrete fixture payloads — capture real sample messages from each vendor.

## Out of scope

- Daemon/session registry, multi-session supervision, `seq` assignment
  (next sub-project: daemon session core).
- Transport / networking (later sub-project).
- Reconnect / session resume (later slice).
- The `cadre` CLI (later sub-project).
- `presence` / `turn.*` protocol messages.
