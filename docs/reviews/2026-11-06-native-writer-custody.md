# Native writer custody (G10)

The daemon retains a read lease over each managed writer's canonical cwd from admission until
observed native process exit. Git coordinators take an exclusive lease across mutation and
custody publication. Parent/child folders and symlink aliases overlap; a nonexistent destination
can be reserved before `git worktree add` creates it. Unique coordinator admission atomically
excludes ordinary writers and is inherited by a T1 replacement of the same session.

EOF, accepted kill requests, failed stop, cancelled start and failed start without a returned
handle do not establish exit. Unknown fences remain inspectable through
`native_writer_fences()` and known reapers can be retried through
`retry_native_writer_exit(id)`. A missing roster row does not make checked stop succeed while a
fence remains. There is no force clear. The caller still owns durable coordinator uncertainty:
these leases cover one daemon's managed writers, not external editors, other daemons, arbitrary
tool/background descendants or G09 workspace isolation.

The Claude SDK host observes actual Claude child `exit` events through the SDK's documented
`spawnClaudeCodeProcess` hook, seals subsequent spawn admission after query completion/close,
and publishes the writer receipt. Host exit without that receipt remains unknown. Codex stdio
children retain an independent child reaper; PTY sessions reject synthetic wait outcomes.

## Verification

- 838 adapter library tests passed; 2 ignored.
- 15 writer custody, 58 lifecycle and 49 rebind tests passed.
- Claude host: 95 passed, 6 skipped (live credentials/platform cases).
- `cargo clippy -p cadre-daemon -p cadre-adapter -p cadred --all-targets --locked -- -D warnings`,
  rustfmt, full ESLint, Go gofmt/staticcheck and documentation links passed.
- Falsification: bypassing the native observed-exit check made the real-child accepted-kill/EOF
  test fail. Bypassing the host tracker made all three new child-exit tests fail. Sources restored
  and relevant suites rerun green.
- Broad workspace/TS/Playwright testing belongs to the assembled coordinator stack; it was not
  rerun for this isolated seam. No GUI rendering changed.

## Independent review and triage

Self-review preceded an attempted inline Claude review, which exceeded its 35-second bound.
The fallback was fresh ephemeral Codex sessions receiving inline artifacts, without file access.

1. Missing Rust module declaration: rejected. The first pasted artifact omitted `src/lib.rs`;
   the declaration exists and the focused build passed.
2. Recovery left `uncertain_stops` sticky after a later actual exit: confirmed and fixed. The
   last observed writer exit clears the marker; a real-child regression retries checked stop.
3. T1 replacement of a unique writer refused itself: confirmed and fixed. The same session can
   reserve a replacement that inherits uniqueness; other sessions remain excluded.
4. Stop error racing actual outgoing exit and replacement cancellation could leave uncertainty
   sticky: confirmed and fixed. Record the failed stop before cancelling the never-launched
   reservation, and settle that reservation through the same last-writer path. A real-child
   regression covers the race.

The final independent fix review reported no specific defects. That result is limited to the
pasted material; it does not establish behavior outside the tests and scope above.

## Assembled workspace follow-up

The coordinator's assembled workspace run found eight failures in the older shared fake PTY:
its default `wait_for_exit` correctly failed closed, so simulated stops and rebinds retained
custody. Added an explicit fake exit receipt through `EventQueue::wait_for_exit` and forwarded
it from the fake PTY session. Queue closure represents process exit only for these doubles;
production still requires its independent native reaper. The affected durability (23) and
PTY (50) cases pass in `/tmp/cadre-g10-native-fix-tests.log`.

Moved the two Unix-only child-lifetime tests to `child_lifetime_tests.rs`, so the existing
Windows console source scan recognizes them as test code. The shipped module spawns no child.
Self-review and a fresh ephemeral Codex inline review found no specific defects; Claude's
previously attempted route was unavailable. Review output:
`/tmp/cadre-g10-doubles-review.log`.
The two moved child-lifetime regressions and both console-scan cases pass on the assembled
coordinator stack (`/tmp/cadre-g10-child-exit-final.log`, `/tmp/cadre-g10-console-final.log`).
