# cadre-provider-ipc

The wire between `cadred` and a supervised **agent-provider worker**, and the Rust SDK a worker
serves it with. Stage 6 of
[the plugin composition and agent providers design](../../docs/superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md)
("Driver execution"). The daemon half is [`cadre-provider-host`](../cadre-provider-host/README.md).

A worker is a native executable. The daemon never loads third-party code into its own process; it
spawns the worker and speaks to it over the worker's **private stdin/stdout**. stdout carries
protocol frames and nothing else; **stderr is logs**, forwarded to the daemon's stderr and never
parsed.

## Frame

```text
u32 big-endian length | that many bytes of UTF-8 JSON
```

One JSON-RPC 2.0 message per frame. The declared length is checked against the ceiling **before**
anything is allocated (default 4 MiB, hard ceiling 64 MiB, the supervisor may choose lower). A
frame over the ceiling ends the connection: a peer that sent one is not a peer whose next frame
boundary is known. An end of stream inside a frame is an error, not an end.

## Protocol version 1

The host sends requests; the worker answers each with exactly one response and emits conversation
output only as `session/event` notifications. **A response to `session/send` acknowledges that the
turn was accepted — it is never assistant output.**

| method | params | result |
|---|---|---|
| `initialize` | `{protocolVersion, host:{name,version}}` | `{protocolVersion, worker:{name,version}, capabilities, resumeFormats}` |
| `session/start` | `{sessionId, cwd, model?, permissionMode?, args, mcpServers?}` | `{resumeHandle?:{format,token}}` |
| `session/resume` | start params + `{resume:{format,token}, inFlightTurn?}` | `{resumeHandle?, inFlightTurn?:{turnId, fate}}` |
| `session/send` | `{sessionId, turnId, text}` | `{turnId}` (the ack) |
| `session/interrupt` | `{sessionId}` | `{outcome: "confirmed" \| "alreadyIdle"}` |
| `session/respondPermission` | `{sessionId, requestId, allow, scope: "once"\|"session", by?}` | `null` |
| `session/answerQuestion` | `{sessionId, requestId, answered, answers[], notes?}` | `null` |
| `session/setModel` | `{sessionId, model}` | `null` |
| `session/setPermissionMode` | `{sessionId, mode}` | `null` |
| `session/stop` | `{sessionId}` | `null`; the worker exits when stdin closes |
| `session/event` (worker → host) | `{sessionId, seq, event:{kind, data, occurredAt?}}` | — |

- **Version.** The host refuses any `initialize` answer that is not its version; the SDK refuses an
  `initialize` naming a version it does not speak (code `-32001`) and exits. Additive optional fields
  do not bump the version.
- **Capabilities.** `interrupt`, `respondPermission`, `answerQuestion`, `setModel`,
  `setPermissionMode` are each `{supported, reason?}`; an omitted one reads as unsupported. An
  unsupported capability **must** carry a reason — the host refuses a handshake that omits one —
  and the reason is what a caller is told. Start, send and stop are mandatory.
  `sessionScopedApprovals: bool` says whether `scope: "session"` means anything.
- **Events.** `seq` starts at 0 and is contiguous; the host fails the session on a gap or repeat.
  `kind` is a CADRE `EventKind` wire name; an unknown kind is dropped by the host, not fatal. A turn
  ends with `status {phase: "result"}` (or `"turn/completed"`).
- **Resume.** A resume handle is `{format, token}`; its format must be one the worker lists in
  `resumeFormats`. The host records it as the session's native id, `format:token`. On recovery the
  host passes the id of the turn that was in flight and **never** its text; the worker reports the
  turn's fate (`completed`, `incomplete`, `notReceived`, `unknown`) from the vendor's own record and
  must not resubmit it.
- **Errors.** Standard JSON-RPC codes, plus `-32001` version unsupported, `-32002` not initialized,
  `-32003` capability unsupported (`data: {capability, reason}`), `-32004` resume format
  unsupported, `-32005` session state.

## Writing a worker

```rust
use cadre_provider_ipc::sdk::{serve, Driver, Emitter};

struct MyDriver { /* vendor state */ }

#[async_trait::async_trait]
impl Driver for MyDriver {
    fn worker(&self) -> Peer { /* name, version */ }
    fn capabilities(&self) -> WorkerCapabilities { /* supported, or unsupported + reason */ }
    async fn start(&self, params: StartParams, events: Emitter) -> Result<StartResult, RpcError> { /* keep `events` */ }
    async fn send(&self, params: SendParams) -> Result<(), RpcError> { /* accept, spawn the turn, return */ }
    async fn stop(&self) -> Result<(), RpcError> { /* ... */ }
}

#[tokio::main]
async fn main() -> std::io::Result<()> { serve(MyDriver { /* ... */ }).await }
```

The SDK handles framing, the version check, ordering (`initialize` first, a session before any
session operation), capability refusals with the declared reason, and contiguous event numbering.
Requests are handled one at a time, so `send` must **accept and return** and run the turn on a task;
emit output through the `Emitter`. Never write to stdout yourself. The worked example is
[`cadre-echo-worker`](../cadre-provider-host/src/bin/cadre-echo-worker.rs).
