# cadre CLI — Design

> Status: Approved · Date: 2026-06-08 · Component: `cli` (DESIGN.md §4.5, §11) · Phase 1a sub-project 4 of 4

## Purpose

The `cadre` CLI is the first front-end and the composition root for the engine:
it both **runs the daemon** (wires the `cadred` `SessionManager` + the three
real adapters behind a `@cadre/transport` `TransportServer`) and acts as a
**thin client** (connects over the transport, spawns a session, streams events
to stdout, pipes stdin to input, and answers permission prompts). Completing it
closes the Phase 1a de-risking loop: programmatic agent control end-to-end
(DESIGN.md §11).

This is the last of four Phase 1a sub-projects (protocol, adapter, cadred core,
and transport are done).

## Constraints & decisions

- **Two commands this slice:** `cadre up` (run the daemon) and `cadre spawn`
  (connect + spawn + stream + send + approve). `ps`, `attach <id>`, and `login`
  are deferred (the first two need protocol/relay features not built yet).
- **Line-oriented, no TUI** (DESIGN.md §4.5) — render one line per event.
- **Arg parsing via Node's built-in `util.parseArgs`** — zero dependency.
- **Permission policy flag** `--permissions allow|deny|prompt` (default
  `prompt`): `allow`/`deny` auto-respond (headless/CI); `prompt` writes the
  request to stderr and consumes the next stdin line as the y/n answer.
- **Package** `packages/cli` (`cadre`, `bin: cadre`), depending on `cadred`,
  `@cadre/transport`, `@cadre/adapter`, `@cadre/protocol`. Tooling mirrors the
  others: tsup (ESM + `.d.ts`), Vitest, root `tsconfig.base.json`, `@types/node`.
- **Default port `7878`** on `127.0.0.1`; `cadre spawn` defaults to
  `ws://127.0.0.1:7878`, both overridable.

## Components

### `host.ts` — composition root

```ts
import { SessionManager, AdapterRegistry } from "cadred";
import { ClaudeAdapter, CodexSdkAdapter, CodexAppServerAdapter } from "@cadre/adapter";

export function createSessionHost(): SessionManager;
```

Builds an `AdapterRegistry`, registers `new ClaudeAdapter()`, `new
CodexSdkAdapter()`, `new CodexAppServerAdapter()`, and returns a
`new SessionManager({ registry })`. This is the only place the real adapters are
wired.

### `daemon.ts` — `cadre up` backing

```ts
export interface DaemonHandle { port: number; stop(): Promise<void>; }
export function startDaemon(options?: { port?: number; host?: SessionHost }): Promise<DaemonHandle>;
```

Defaults `host` to `createSessionHost()` and `port` to `7878`; wraps it in a
`TransportServer`, starts it, returns the bound `port` + `stop`. The `host`
override exists so tests can inject a `FakeAdapter`-backed host.

### `session-client.ts` — `cadre spawn` backing (the attach loop)

```ts
export type PermissionPolicy = "allow" | "deny" | "prompt";

export interface RunSessionOptions {
  client: TransportClient;
  spawn: { vendor: Vendor; cwd: string; adapterId?: string };
  permissions: PermissionPolicy;
  userId: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  input: AsyncIterable<string>; // one item per stdin line
}
export function runSession(options: RunSessionOptions): Promise<void>;
```

Flow: `client.connect()` → `client.send(session.spawn)`. Subscribe via
`client.onEvent`:
- `status` with `phase: "spawned"` → capture `sessionId`.
- `assistant_text` / `tool_call` / `tool_result` / `status` → `stdout(formatEvent(...))`.
- `error` → `stderr(...)`.
- `permission_request` → resolve a decision per `permissions` policy and
  `client.send(permission.decision)`. In `prompt` mode, write the request to
  stderr and take the next `input` line as the answer (`y`/`yes` → allow, else
  deny) rather than forwarding it as session input.

Each non-consumed `input` line → `client.send(session.input { sessionId, userId,
text, clientMsgId })`, where `clientMsgId` is a per-message counter
(`"<userId>-<n>"`). Resolves when `input` ends; always `client.close()` in a
`finally`.

### `format.ts`

```ts
export function formatEvent(event: DaemonEventMsg): string;
```

`assistant_text` → the text; `tool_call` → `⚙ <name>`; `tool_result` →
`✓ <toolCallId>`; `status` → `· <phase>`; `permission_request` → `? <tool>`;
`error` → `✖ <message>`. Pure, unit-tested.

### `cli.ts` + bin entry

```ts
export interface CliIo { stdout(line: string): void; stderr(line: string): void; input: AsyncIterable<string>; }
export function main(argv: string[], io: CliIo): Promise<number>; // returns exit code
```

`util.parseArgs` parses the subcommand + flags and dispatches to `startDaemon`
(for `up`; keep running until SIGINT) or `runSession` (for `spawn`). Unknown
command / bad flags → usage to stderr, exit code 2. The `bin` file
(`src/bin.ts`, shebang `#!/usr/bin/env node`) builds a real `CliIo` over
`process.stdout`/`stderr` and a `readline` line iterator over `process.stdin`,
calls `main`, and sets `process.exitCode`.

## Data flow

```
cadre up:    createSessionHost() → TransportServer(host) → listen 127.0.0.1:7878
cadre spawn: TransportClient → connect → send(session.spawn{vendor,cwd,args:{adapterId?}})
   ← spawned status → capture sessionId
   ← assistant_text/tool_call/tool_result/status → stdout(formatEvent)
   ← error → stderr
   ← permission_request → policy → send(permission.decision)
   stdin line → send(session.input{sessionId,userId,text,clientMsgId})
```

## Error handling

- Connection failure in `spawn` → stderr message, exit code 1.
- Input arriving before the `spawned` status → buffer until `sessionId` is known
  (the `runSession` loop holds lines until then), so no input is lost or sent
  with an empty `sessionId`.
- Unknown subcommand / invalid flags → usage + exit code 2.
- SIGINT → `up` calls `stop()`; `spawn` closes the client. Both exit cleanly.
- Malformed frames are already dropped by the transport codec.

## Testing

- **Unit (deterministic, no vendors):**
  - `createSessionHost()` registers and resolves `claude` / `codex-sdk` /
    `codex-app-server` with the expected `capabilities`.
  - `formatEvent` renders each `EventKind`.
  - `main` arg parsing: `up`/`spawn` flag combinations → correct dispatch;
    unknown command → exit 2.
  - `runSession` policies: with an injected fake `TransportClient` and string
    streams, assert `allow`/`deny` auto-respond, `prompt` consumes a stdin line,
    and input lines become `session.input` with the captured `sessionId`.
- **End-to-end (deterministic):** `startDaemon({ host: fakeHostWithFakeAdapter })`
  + a real `TransportClient`; feed scripted stdin; assert a scripted
  `assistant_text` reaches stdout, an input line reaches the fake adapter's
  `sent`, and a `permission_request` under `--permissions allow` reaches its
  `decisions`.
- **Opt-in live (not CI):** real `cadre up` then `cadre spawn --vendor claude`,
  gated behind an env flag.

## Package layout

```
packages/cli/
  src/
    host.ts            # createSessionHost
    daemon.ts          # startDaemon
    session-client.ts  # runSession (attach loop)
    format.ts          # formatEvent
    cli.ts             # main(argv, io) + parseArgs dispatch
    bin.ts             # shebang entry → main over real process streams
    index.ts           # public exports (createSessionHost, startDaemon, runSession, main)
  tsconfig.json
  tsup.config.ts
  package.json         # bin: { cadre: ./dist/bin.js }; deps: cadred, @cadre/transport, @cadre/adapter, @cadre/protocol
```

## Out of scope

- `ps`, `attach <sessionId>`, `login`; per-session event targeting/filtering.
- Relay, auth, machine UUID/registry, multi-machine, presence, roles, turn-lock.
- Rich/full-screen TUI; reconnect/resume.
- Real-vendor execution in CI (opt-in only).
