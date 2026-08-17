# PR 4 credential review: six findings, and why the deletion decision changes them

An independent review of the credential half of PR 4 (`pair.rs` and the `cadred::paths` writers)
returned six findings — two High on secret handling, one High on durability.

**Every one of them is inherited.** They describe `pair.ts` as faithfully as they describe the port,
which is what the port was for. The relevant checks:

- **File mode is only applied at creation, and only on Unix.** `write_private_json` sets
  `options.mode(0o600)` under `#[cfg(unix)]`. Node's `fs.writeFileSync(path, data, { mode })` has the
  same two limits — the mode applies at creation, and Windows ignores it — so re-writing an existing
  `0644` `user.json` leaves it `0644` in *both* CLIs, and neither restricts the file on Windows.
- **Truncate-then-write is not atomic.** No temp file, no rename, so an interrupted write can leave
  `user.json` empty with the previous credential already gone. `fs.writeFileSync` is the same
  truncate-then-write.
- **A successful enrolment can be lost before it is persisted.** The relay accepts the public key,
  then the process dies before `append_binding`; the secret existed only in memory, and a one-shot
  auth key may not be redeemable again. Identical in the TypeScript — it is a property of doing the
  remote call before the local write, not of either implementation.
- **Concurrent logins race the same unlocked path.** Two `cadre login` runs can interleave writes to
  `user.json`. No locking in either CLI.
- **Two divergences where the Rust is stricter**: a 2xx enrolment missing `machineId` makes the port
  refuse where the TypeScript interpolates the string `"undefined"` into a filename; and the port
  reads device-flow fields with `as_str`/`as_f64` where JavaScript coerces (`"5"` as an interval
  becomes 5 s in Node and 0 in Rust — a busy-poll). Both need a relay violating its own schema.

## Why this list is now actionable

Until now the rule was: do not fix an inherited flaw while both CLIs ship, because a divergence is a
defect even when it is an improvement (see `2026-08-16-daemon-lifecycle-review-triage.md`). The user
has decided to delete the TypeScript CLI. From the commit that lands, nothing has to agree with the
Rust any more, and each of these can be fixed on its merits:

1. **Atomic writes** — write to a temp file in the same directory, `fsync`, rename over the target.
   Fixes the truncation window and the concurrent-write corruption together, and is the single
   highest-value change here because it protects a credential that cannot be regenerated locally.
2. **Restrict the file on every path** — set the mode on an *existing* file too, not just at
   creation, and give Windows a real ACL rather than inheriting the directory's.
3. **Persist before announcing** — write the binding before treating enrolment as complete, so a
   crash leaves a usable local credential rather than an orphaned remote machine.
4. **The strictness divergences can simply stay.** Refusing a malformed `machineId` instead of
   writing a file called `undefined.json` is the better behaviour, and once there is one CLI it is
   no longer a divergence at all.

Items 1-3 are **not yet done**. They are recorded here so the deletion does not quietly become the
moment they were forgotten.
