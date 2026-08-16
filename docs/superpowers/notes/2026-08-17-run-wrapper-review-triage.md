# `run_wrapper` review: one real race, four resting on a false premise

An independent review of `crates/cadre-cli/src/verbs/run_wrapper.rs` (implementation only) returned
six findings, two Critical. **One was real and is fixed.** The rest are recorded here with the
evidence that settled them, so the next person does not re-litigate them from the same intuition.

## The premise four findings shared

Findings 1, 3, 4 and 5 all assumed daemon event callbacks can **run concurrently** — that `spawned`
could overtake `created`, that two `paint()` calls could interleave, that an exit callback could
settle the wrapper mid-write. That is a reasonable thing to suspect in tokio code, and it is false
here:

- `EventHandler` is `Arc<dyn Fn(&DaemonEvent) + Send + Sync>` (`cadre-transport/src/host.rs:240`) —
  **synchronous**, taking a *borrowed* event. It cannot be `tokio::spawn`ed; the borrow forbids it.
- `TransportClient::on_text` iterates handlers and calls them inline (`client.rs:562-563`).
- `on_text`/`on_binary` are called from exactly one place: the single `pump` task spawned at
  `client.rs:492`, which reads frames in a `select!` loop and dispatches each one before reading the
  next.

So callbacks execute **serially, in frame-arrival order, from one task** — the same guarantee Node's
event loop gives. Reordering and interleaving of *callbacks against each other* cannot occur.

## The finding that was real (fixed)

**`adopt` published `session_id` before its sends.** The race is not callback-vs-callback; it is the
dispatch task against the **input task**, which are genuinely concurrent here and were not in the
original. `adopt` assigned `state.session_id`, dropped the guard, then sent `turn.acquire` and
`pty.attach` — while the input task gates on `session_id()` and sends `pty.input` as soon as it
answers `Some`. A keystroke landing in that window became input for a session this client had not
attached to.

Fixed by holding the state guard across both sends, which reproduces the indivisibility Node gets
for free. Safe because `send` only touches `self.client` and never re-enters `state`.

The general lesson: for this port, ask *which two things are concurrent here that were not in
Node*. Callback-vs-callback is not the answer; callback-vs-input-task is.

## Rejected, with reasons

- **Unwind or cancellation skips terminal restore.** The damaging half is already guarded:
  `ProcessSink` has `impl Drop` calling `set_raw(false)` (`terminal.rs:97-101`), so a panic cannot
  leave the user's shell in raw mode. `run_wrapped` is awaited from `main` and never externally
  aborted, so the cancellation half has no trigger. Remaining teardown (`turn.release`,
  `pty.detach`) is a socket close away from being handled by the daemon on an abort.
- **Output writes need serialisation.** Same premise as above: paints come from the one dispatch
  task, in order.
- **Callbacks may run after subscriptions drop.** Bounded by the same seriality; a callback already
  entered runs to completion inside the pump task before the next frame is read.

## Divergence recorded rather than fixed

`{"exitCode": 1.5}` in an `exited` event: TypeScript keeps `1.5`, and assigning it to Node's
`process.exitCode` throws `ERR_OUT_OF_RANGE`; the Rust casts to `1` and exits cleanly. This is a
real behavioural divergence in which the Rust is **better**, and reproducing a Node crash would be
absurd. It requires a malformed daemon event to reach at all. Left as is, noted here so it is not
mistaken later for an accident.
