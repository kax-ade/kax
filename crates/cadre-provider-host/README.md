# cadre-provider-host

The daemon half of a supervised agent-provider worker: it spawns the worker executable, checks its
handshake, and presents it to `cadred` as an ordinary `cadre_adapter::AgentAdapter`
(`WorkerAdapter`). The wire is [`cadre-provider-ipc`](../cadre-provider-ipc/README.md).

## What the supervisor guarantees

- **Handshake.** `initialize` within 10 s; the worker must answer protocol version 1, explain every
  unsupported capability, and list only well-formed resume formats. Otherwise the spawn is refused.
- **Bounds.** Frames over the ceiling (default 4 MiB) end the session; stderr lines are truncated at
  4 KiB and only the last eight are kept, for the failure message.
- **Deadlines and backpressure.** Requests are serialized, one outstanding at a time, each under a
  deadline (30 s). A missed deadline fails the session: the worker's state is unknown. The worker's
  own outbound queue is bounded, so a host that stops reading stalls the worker's emitters rather
  than growing memory there. (The daemon's event queue is unbounded by design; see
  `cadre-adapter/src/queue.rs`.)
- **Ordering.** One task reads stdout, so queue order is wire order; event `seq` must be contiguous.
- **Failure is never completion.** stdout closing without a requested stop, an oversized or malformed
  frame, a missed deadline, or an executable replaced in place produces one `error` event whose
  `data.workerFailure` carries `cause`, `exitCode`, `turnInFlight` (`{turnId, acknowledged}` or
  null), `recovery` (`resume` / `unavailable`), `resumeHandle` and `replayed: false`. `cadred`'s
  bridge turns that event into the stream's error, so the daemon finishes the session as `error`.
  A worker cannot forge this marker; it is stripped from the worker's own events.
- **No replay.** A turn is in flight from the moment `session/send` is written. A crash keeps it
  recorded, never resends it. Recovery is explicit: spawn with `args.resume = "<format>:<token>"`
  (the session's native id). The supervisor runs `session/resume`, passes the in-flight turn's id,
  and publishes the worker's answer as `status {phase: "recovered", inFlightTurn: {turnId, fate}}`.
- **Pinning.** Each session records the executable's path and SHA-256 at start (and rechecks after
  the handshake). Before every turn the file is checked — by size and mtime, rehashed when those
  move — and a session whose executable was replaced in place refuses the turn and fails. Recovering
  a session that failed here is refused when the hash no longer matches; a new session uses the new
  bytes.

## Turning it on

Nothing is registered unless the environment asks for it:

| variable | meaning |
|---|---|
| `CADRE_PROVIDER_WORKER` | Path to the worker executable. Unset or empty: no worker. |
| `CADRE_PROVIDER_WORKER_VENDOR` | Required: `claude`, `codex` or `gemini` — see below. |
| `CADRE_PROVIDER_WORKER_ID` | Adapter id, default `provider-worker`. Built-in ids are refused. |

A spawn reaches the worker only by naming that adapter id (`adapterId`); a spawn naming none still
resolves to the vendor's built-in driver. A misconfiguration is printed at boot and the worker is
skipped. The worker gets **no** provider profile: the borrowed vendor's credentials are never
injected into third-party code.

## Known limitations (this stage)

- **A worker borrows a wire vendor.** The wire `Vendor` enum is closed (the spec's compatibility
  section forbids adding unknown providers to it), so a worker's sessions are recorded, summarised
  and advertised as the vendor it names. Its availability also counts toward that vendor's
  availability in `daemon.info`. Generic provider IDs arrive with the provider registry (stage 4).
- **Awaken and rebind route by vendor**, i.e. to the built-in driver. A worker session is recovered
  only by an explicit spawn naming the worker's adapter id with `args.resume`.
- **The pin and the in-flight turn are remembered in memory.** After a daemon restart, a recovery
  carries no in-flight turn id and no hash pin; persisting the generation reference belongs to
  provider packages.
- **No packaging.** Platform/architecture selection inside a provider package, immutable package
  generations, install disclosure, update and garbage collection are not built; this crate takes one
  executable path.
- **One process per session.** The protocol carries `sessionId` so a multiplexing worker is an
  additive change later.
