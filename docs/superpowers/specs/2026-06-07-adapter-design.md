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

- **Native drive via official SDKs, not CLI-scraping** (DESIGN.md §4.2): both
  vendors are driven through their official TypeScript SDKs, which exchange
  structured JSON rather than scraping a TUI:
  - **Claude** → `@anthropic-ai/claude-agent-sdk` (verified locally: 0.3.168).
  - **Codex** → `@openai/codex-sdk` (verified locally: 0.137.0).
- **Codex interactive approvals are deferred.** Research finding: the
  `@openai/codex-sdk` wrapper exposes only a *static* approval/sandbox policy set
  at thread start — it has no interactive per-tool allow/deny callback. Live
  per-action approval for Codex requires the raw `codex app-server` JSON-RPC
  protocol (server→client `execCommandApproval` / `applyPatchApproval` /
  `item/*/requestApproval` requests, ~70 message types). For this first slice,
  Codex runs under a fixed approval policy and does **not** emit
  `permission_request`; interactive Codex approvals become a later sub-project
  that adopts the app-server protocol. Claude has full interactive approvals now.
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
- **Both vendors now**, behind one interface — with the Codex approval caveat
  above.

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
opens the real SDK stream and returns an `AgentSession` whose `events`
iterable is the vendor stream piped through that vendor's `normalize`. They are
thin: connection setup, input/permission plumbing, teardown — no mapping logic
(that's in `normalize`).

**ClaudeAdapter (`@anthropic-ai/claude-agent-sdk`):**
- `start()` calls `query({ prompt, options })` with `options.cwd`,
  `permissionMode: "default"`, and a `canUseTool` callback; holds the returned
  `Query`.
- `events` iterates the `Query` async generator; each `SDKMessage` → `normalize`.
- `send(text)` pushes an `SDKUserMessage` via the streaming-input channel
  (`Query.streamInput` / an async input queue).
- `respondPermission(...)` resolves the pending `canUseTool` promise with
  `{ behavior: "allow" }` or `{ behavior: "deny", message }`.
- `stop()` calls `Query.interrupt()` then `Query.close()`.

**CodexAdapter (`@openai/codex-sdk`):**
- `start()` constructs `new Codex(...)`, calls `startThread({ workingDirectory })`
  with a fixed approval/sandbox policy, and holds the `Thread`.
- `events` iterates `thread.runStreamed(prompt).events`; each `ThreadEvent`
  (`item.started/completed`, `turn.completed/failed`, deltas) → `normalize`.
- `send(text)` runs the next turn on the same `Thread`.
- `respondPermission(...)` is a **no-op** this slice (Codex never emits
  `permission_request` under a static policy). Documented as a known gap until
  the app-server-based slice lands.
- `stop()` tears down the thread/child process.

### Vendor event mapping

| Our `EventKind` | Claude (`SDKMessage`) | Codex (`ThreadEvent`/item) |
| --- | --- | --- |
| `assistant_text` | assistant message `text` block | `item.completed` `agent_message` (+ `agentMessage` deltas) |
| `tool_call` | assistant `tool_use` block | command-execution / tool item `started` |
| `tool_result` | user `tool_result` block | command-execution / tool item `completed` |
| `permission_request` | `canUseTool` invocation | *(none this slice)* |
| `status` | `system` (init), `result` success | `thread.started`, `turn.completed` |
| `error` | `result` error subtypes | `turn.failed`, `error` item |
| `transcript_line` | *(n/a — app-managed)* | *(n/a)* |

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

## Verified API references

- **Claude:** `@anthropic-ai/claude-agent-sdk` 0.3.168. `query({ prompt, options })`
  → `Query extends AsyncGenerator<SDKMessage>`; `SDKMessage` union =
  `SDKAssistantMessage` | `SDKUserMessage` | `SDKResultMessage` |
  `SDKSystemMessage` (+ partial/status variants). Permissions via
  `canUseTool(toolName, input, opts) => Promise<PermissionResult>` where
  `PermissionResult` is `{ behavior: "allow", updatedInput? }` |
  `{ behavior: "deny", message }`. Resume via `options.resume` / `continue`.
- **Codex:** `@openai/codex-sdk` 0.137.0. `new Codex()` → `startThread(options?)`
  / `resumeThread(threadId)` → `Thread`; `thread.runStreamed(prompt)` →
  `{ events: AsyncGenerator<ThreadEvent> }`; events `item.started` /
  `item.completed` / `turn.completed` / `turn.failed`; items include
  `agent_message`, command execution, file change, `error`.
- **Fixtures:** capture real sample `SDKMessage`s and `ThreadEvent`s by running
  each SDK once against a trivial prompt, then check sanitized samples into
  `__fixtures__/`. (For the future app-server slice, version-exact protocol
  types are available via `codex app-server generate-ts --out <dir>`.)

## Out of scope

- Daemon/session registry, multi-session supervision, `seq` assignment
  (next sub-project: daemon session core).
- Transport / networking (later sub-project).
- Reconnect / session resume (later slice).
- Interactive Codex approvals via the raw `codex app-server` protocol
  (later sub-project; this slice uses a static Codex approval policy).
- The `cadre` CLI (later sub-project).
- `presence` / `turn.*` protocol messages.
