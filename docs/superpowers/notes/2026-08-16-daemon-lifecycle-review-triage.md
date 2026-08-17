# Daemon-lifecycle review: what is a port defect and what is inherited

An independent review of `probe.rs` and `control.rs` (the stop gate, port classification, and the
probe→spawn path) returned six findings, one Critical and four High. **Three are faithful ports of
the TypeScript**, verified line by line against the original. They are recorded here rather than
fixed, because fixing them now would make the two CLIs disagree while both ship — and differential
testing against the TypeScript is the port's main safety net until PR 7.

The reviewer read the Rust as greenfield code. For a port the first question is not "is this
sound" but "does this differ from the thing it replaces". These three do not.

## Inherited — do not fix during the port

### 1. The stop gate authorises a *snapshot*, not the daemon being stopped

`can_stop_daemon` checks a nonce captured by an earlier probe and returns a reusable boolean. If
that daemon exits and another boot takes the URL (or the PID is recycled) between probe and stop,
the authorisation is still true. A sound design would carry the expected nonce in the stop request
and have the live daemon reject a mismatch atomically.

`control.ts:76-84` is the same four lines in the same order, down to the `login`/`foreground`
early return and the `observedNonces ?? [...startedHere]` fallback.

### 2. `tcp_accepting` reports every failure as "nothing is listening"

A timeout, a saturated listen backlog and a transient resolver failure are indistinguishable from
a refusal, so `probe_daemon` answers `Stopped` and the caller proceeds toward binding a port that
may well be occupied. Only an explicit refusal should establish "not listening".

`probe.ts:25-38` does exactly this: `socket.setTimeout(timeoutMs, () => settle(false))` and
`socket.once("error", () => settle(false))`.

### 3. Not a finding: `nonce_matches_lock` when no lock exists

The reviewer read `expected_nonce.is_none_or(...)` as collapsing "no authorship evidence" into
"verified". It does not. The field answers *"does a local `daemon.lock` record a different boot"*,
and with no lock there is no disagreement — which is why both implementations document it with the
same sentence and why `probe.ts:184` is `options.expectedNonce === undefined ? true : …`.
Authorship is decided by the `started_here` record in the stop gate, not by this field.

## Unverified against the original

Three findings were not traced back to the TypeScript and may be port defects or may be inherited.
They are listed so the next person does not have to rediscover them:

- **Probe→spawn has no atomic startup reservation.** Two `daemon start` calls can both see
  `Stopped`, both clear the shared `daemon.error.json`, and both spawn — with one attempt erasing
  the other's diagnostic file.
- **`Running` is checked before the child's exit status** in the start poll loop, so in a two-start
  race the loser can report success on the winner's daemon while its own child has already died,
  turning an `already-running` failure into a success purely on timing.
- **`wait_ms` is not a true deadline**: it starts after `SPAWN_SETTLE_MS`, each poll carries its own
  handshake timeout, and one further full poll runs after the deadline passes.

## When these become fixable

PR 7 deletes `packages/cli`. From that commit the Rust CLI is the only implementation, nothing has
to agree with it, and each of the above can be fixed on its merits — the stop gate by carrying the
nonce into the request, the probe by distinguishing refusal from indeterminate failure, and the
start path by taking the lock before the probe rather than after it.

Until then, a divergence here is a bug even when it is an improvement.
