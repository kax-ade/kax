# @cadre/adapter — Design

> Status: Approved · Date: 2026-06-07 · Component: `adapter` (DESIGN.md §4.2, §8) · Phase 1a sub-project 1 of 4

## Purpose

`@cadre/adapter` drives a single coding-agent session natively and normalizes
its output into the vendor-agnostic `@cadre/protocol` event/command vocabulary
(DESIGN.md §8). It ships **three** adapters behind one shared interface:

1. **Claude** via `@anthropic-ai/claude-agent-sdk` — full interactive approvals.
2. **Codex (SDK)** via `@openai/codex-sdk` — clean, but static approval policy
   only (no live per-tool approval).
3. **Codex (app-server)** via the raw `codex app-server` JSON-RPC protocol —
   full interactive approvals, at the cost of a larger protocol client.

The adapter is the highest-risk unknown in Phase 1a (DESIGN.md §13: "does the
agent SDK expose the streaming I/O we need"), so it is built and tested first,
standalone, before any daemon or transport exists.

This is the first of four Phase 1a sub-projects. The others — daemon session
core, local transport, and the CLI — each get their own spec/plan/build cycle
and are **out of scope** here.

## Constraints & decisions

- **Native drive, not CLI-scraping** (DESIGN.md §4.2). The two SDK adapters
  speak structured JSON via official TypeScript SDKs; the app-server adapter
  speaks the documented JSON-RPC protocol. None scrape a TUI.
  - Claude → `@anthropic-ai/claude-agent-sdk` (verified locally: 0.3.168).
  - Codex SDK → `@openai/codex-sdk` (verified locally: 0.137.0).
  - Codex app-server → `codex app-server` subprocess (verified locally:
    codex-cli 0.133.0; version-exact bindings via `codex app-server generate-ts`).
- **Two Codex adapters coexist.** Both report `vendor: "codex"` (the only Codex
  value in the protocol), so each adapter also carries a distinct `id`
  (`"claude"` | `"codex-sdk"` | `"codex-app-server"`). Choosing which Codex
  adapter to use is a consumer/factory concern, not a protocol concern.
- **Approval capability differs by adapter** and is advertised, not hidden:
  - Claude and Codex-app-server emit `permission_request` and honor
    `respondPermission`.
  - Codex-SDK runs under a fixed approval/sandbox policy, emits no
    `permission_request`; its `respondPermission` is a no-op. This gap is
    explicit (see `capabilities` below), so consumers can detect it rather than
    silently lose approvals.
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

## The shared interface (the core contract)

```ts
import type { Vendor, EventKind } from "@cadre/protocol";

export type NormalizedEvent = { kind: EventKind; data: unknown };
// NormalizedEvent === the inner `event` object of a protocol session.event

export interface AdapterCapabilities {
  interactiveApprovals: boolean; // does it emit permission_request / honor respondPermission?
}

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
  readonly id: string;                  // "claude" | "codex-sdk" | "codex-app-server"
  readonly vendor: Vendor;              // "claude" | "codex"
  readonly capabilities: AdapterCapabilities;
  start(opts: SpawnOptions): Promise<AgentSession>;
}
```

`EventKind` and `Vendor` are imported from `@cadre/protocol` (no redefinition).

## Components

### Pure normalization core (per adapter)

`normalize(raw: unknown): NormalizedEvent | null` — a pure function, **zero
I/O**, that maps one raw vendor message to one normalized event, or `null` to
drop it (noise/unrecognized). All mapping logic lives here so it can be
exhaustively fixture-tested without credentials or processes. Each of the three
adapters has its own `normalize` (the two Codex adapters consume different raw
shapes, so they do **not** share one).

Mapping targets the `EventKind` union: `assistant_text`, `tool_call`,
`tool_result`, `permission_request`, `status`, `error`, `transcript_line`.

### Live session wrappers (per adapter)

Each `start()` opens the real stream and returns an `AgentSession` whose
`events` iterable is the vendor stream piped through that adapter's `normalize`.
Wrappers are thin: connection setup, input/permission plumbing, teardown — no
mapping logic.

**ClaudeAdapter (`@anthropic-ai/claude-agent-sdk`)** — `capabilities.interactiveApprovals = true`
- `start()` calls `query({ prompt, options })` with `options.cwd`,
  `permissionMode: "default"`, and a `canUseTool` callback; holds the `Query`.
- `events` iterates the `Query` async generator; each `SDKMessage` → `normalize`.
- `send(text)` pushes an `SDKUserMessage` via the streaming-input channel.
- `respondPermission(...)` resolves the pending `canUseTool` promise with
  `{ behavior: "allow" }` or `{ behavior: "deny", message }`.
- `stop()` calls `Query.interrupt()` then `Query.close()`.

**CodexSdkAdapter (`@openai/codex-sdk`)** — `capabilities.interactiveApprovals = false`
- `start()` constructs `new Codex(...)`, `startThread({ workingDirectory })`
  with a fixed approval/sandbox policy; holds the `Thread`.
- `events` iterates `thread.runStreamed(prompt).events`; each `ThreadEvent` →
  `normalize`.
- `send(text)` runs the next turn on the same `Thread`.
- `respondPermission(...)` is a no-op (never emits `permission_request`).
- `stop()` tears down the thread/child process.

**CodexAppServerAdapter (raw `codex app-server`)** — `capabilities.interactiveApprovals = true`
- Backed by a `CodexAppServerClient` unit: spawns `codex app-server`, frames
  JSON-RPC 2.0 over stdio (newline-delimited), correlates request/response ids,
  and dispatches server **notifications** (events) and server **requests**
  (approvals) to handlers.
- `start()` performs the `initialize` handshake, then starts a thread and turn.
- `events` are the server notifications/items piped through `normalize`.
- Approval server-requests (`execCommandApproval`, `applyPatchApproval`,
  `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/permissions/requestApproval`) are surfaced as `permission_request`
  events whose `data` carries the originating JSON-RPC request `id` as
  `requestId`; `respondPermission(...)` sends the correlated approval response.
- `send(text)` issues the next turn; `stop()` shuts down the child process.

### Vendor event mapping

| `EventKind` | Claude (`SDKMessage`) | Codex SDK (`ThreadEvent`) | Codex app-server (JSON-RPC) |
| --- | --- | --- | --- |
| `assistant_text` | assistant `text` block | `item.completed` `agent_message` | `item/agentMessage/delta`, `item.completed` agent message |
| `tool_call` | assistant `tool_use` block | command/tool item `started` | `item/started` (command execution) |
| `tool_result` | user `tool_result` block | command/tool item `completed` | `item/commandExecution/completed` (+ `outputDelta`) |
| `permission_request` | `canUseTool` invocation | *(none)* | `execCommandApproval` / `applyPatchApproval` / `item/*/requestApproval` server-requests |
| `status` | `system` init, `result` success | `thread.started`, `turn.completed` | `thread/started`, `turn/started`, `turn/completed` |
| `error` | `result` error subtypes | `turn.failed`, `error` item | `error` notification, `turn/failed` |
| `transcript_line` | *(n/a — app-managed)* | *(n/a)* | *(n/a)* |

### FakeAdapter (test double)

`testing/fake.ts` exports an in-memory, scriptable `AgentAdapter`/`AgentSession`
that emits a programmed sequence of `NormalizedEvent`s and records `send` /
`respondPermission` calls. Lets future consumers (cadred, CLI) test against the
contract with no vendor dependency.

## Data flow

```
raw SDK / JSON-RPC message
   → adapter normalize(raw)           (pure)
   → NormalizedEvent {kind, data}
   → AgentSession.events (async iterable)
   → [later: cadred wraps with sessionId/seq/ts → protocol session.event]

consumer → AgentSession.send(text)            → SDK/protocol input
consumer → AgentSession.respondPermission(..) → SDK/protocol approval reply
```

## Error handling

- SDK/process failure surfaces as an `error`-kind `NormalizedEvent`, not a
  thrown exception — the consumer sees a normal event in the stream.
- Malformed/unrecognized raw payloads → `normalize` returns `null` (never
  throws).
- For the app-server client: a child-process exit or unparseable line ends the
  `events` iterable after emitting a final `error` event; pending approval
  requests are abandoned cleanly.
- `stop()` always tears down the underlying process/stream and ends the
  `events` iterable, even if called mid-stream.

## Testing

- **Unit (CI, deterministic, no creds):**
  - Each adapter's `normalize` against checked-in recorded fixtures
    (`__fixtures__/<id>/`): every `EventKind` maps correctly; noise → `null`;
    for app-server, approval server-requests map to `permission_request` with the
    correct `requestId`.
  - `CodexAppServerClient` framing tested against a fake stdio pair (scripted
    JSON-RPC lines) — handshake, request/response correlation, notification and
    server-request dispatch — no real `codex` process.
  - `FakeAdapter` conformance: verifies the `AgentSession` contract and
    `capabilities` without any vendor.
- **Opt-in live integration (skipped by default):** gated behind an env flag
  `CADRE_LIVE_ADAPTER=claude|codex-sdk|codex-app-server`. Starts a real session,
  sends a trivial prompt, asserts a normalized `assistant_text` event arrives.
  Excluded from the default `test` run so CI stays fast and offline.

## Package layout

```
packages/adapter/
  src/
    types.ts                      # AgentAdapter, AgentSession, capabilities, NormalizedEvent
    claude/normalize.ts
    claude/adapter.ts
    codex-sdk/normalize.ts
    codex-sdk/adapter.ts
    codex-app-server/normalize.ts
    codex-app-server/client.ts    # JSON-RPC-over-stdio child-process client
    codex-app-server/protocol.ts  # vendored subset of generated app-server types
    codex-app-server/adapter.ts
    testing/fake.ts
    index.ts
    __fixtures__/{claude,codex-sdk,codex-app-server}/  # recorded payloads (json)
  tsconfig.json
  tsup.config.ts
  package.json                    # deps: @cadre/protocol, claude-agent-sdk, codex-sdk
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
- **Codex SDK:** `@openai/codex-sdk` 0.137.0. `new Codex()` →
  `startThread(options?)` / `resumeThread(threadId)` → `Thread`;
  `thread.runStreamed(prompt)` → `{ events: AsyncGenerator<ThreadEvent> }`;
  events `item.started` / `item.completed` / `turn.completed` / `turn.failed`;
  items include `agent_message`, command execution, file change, `error`.
- **Codex app-server:** `codex app-server` (codex-cli 0.133.0). JSON-RPC 2.0 over
  stdio. `ServerNotification` carries the event stream (`thread/started`,
  `turn/started`, `turn/completed`, `item/started`, `item/completed`,
  `item/agentMessage/delta`, `item/commandExecution/outputDelta`, `error`, …).
  `ServerRequest` carries approvals requiring a reply (`execCommandApproval`,
  `applyPatchApproval`, `item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`, `item/permissions/requestApproval`).
  Version-exact bindings: `codex app-server generate-ts --out <dir>` (and
  `generate-json-schema`); the plan vendors the needed subset into
  `codex-app-server/protocol.ts`.

## Out of scope

- Daemon/session registry, multi-session supervision, `seq` assignment
  (next sub-project: daemon session core).
- Transport / networking (later sub-project).
- Reconnect / session resume (later slice).
- The `cadre` CLI (later sub-project).
- `presence` / `turn.*` protocol messages.
