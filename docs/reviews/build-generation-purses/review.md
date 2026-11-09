# Native build purse review and validation

## Independent review

Design self-review completed. Claude review was attempted and failed with HTTP 503;
a fresh Codex session reviewed the inline design and returned no defects. This is a
text-only independent pass, not execution evidence.

A second fresh Codex session reviewed the native implementation and host boundary.
Its ranked findings were triaged against source:

1. **Confirmed P1 — canonical build session shadowed.** `GenerationScope.session`
   referred to the invoking chat, shadowing the durable purse session. Added an exact
   `build:<run>` quote assertion, observed it fail (`chat-one` versus `build:<uuid>`)
   in `native_build_workers_share_one_finite_non_text_purse_and_never_take_chat_funds`,
   then renamed that context field to `invoking_session`. Response fields now resolve
   to the durable purse session. The red run compiled successfully and ran one test,
   which failed specifically at the new assertion. The focused funding checks passed 2/2 and generation checks passed 15/15 after restoration. A subsequent fresh Codex pass reviewed the corrected scope field and found no additional defect in that change.
2. **Rejected P2 — alleged relay generation regression.** The pre-existing
   `gear_zero_assets.rs::answer_with_phase` rejects relay connections and non-macOS
   platforms at entry with `LOCAL_MAC_REQUIRED`, before the new scope adapter runs.
   Ordinary relay allowances, revocation and job polling were already unsupported;
   adding native build membership does not remove a supported relay path. This does
   not claim a broader hostile-host or remote security boundary.

The finished dependency-conflict resolutions, host/plugin UI and corrected scope code
received another fresh Codex inline review. It reported only the same relay claim;
a context follow-up supplied the existing entry guard from both parents and the
reviewer explicitly retracted it. No other concrete defect was reported. Self-review
also removed a duplicate Game Ideas entry introduced while combining scenario
rosters. Both parent plugin/features remain in the union; the actual generated schema
contains 632 definitions.

## Verification status

Only completed checks will be reported as passed. Fake HTTP and synthetic native
turns avoid paid inference. Preserve the interactive desktop/daemon pair.

- Legacy chat journal key/uncertain-hold compatibility: one test passed.
- Host allowance descriptor validation: six tests passed.
- Native canonical-build-session assertion: intentionally red before P1 fix.
- Earlier harness failures were caused by mutating a `/var` root after its filesystem
  authorizer captured it; the mutation was removed. Actual funding uses canonical
  roots. A missing-session error ordering regression was restored before P1 rerun.
- An initial host Vitest invocation accidentally used default global setup and began
  an own-target Cargo build; only that owned process tree was stopped and its
  regenerable target removed. Subsequent host-only runs explicitly disable setup.
- A deleted experimental component test mixed React versions across package contexts.
  Render behavior is verified through the actual plugin iframe browser flow instead.

- Host + plugin-roster focused tests: 10 passed.
- Whole-workspace typecheck: passed.
- ESLint: passed.
- Go gofmt + staticcheck: passed.
- Documentation links: all 390 Markdown files checked, no broken local links.
- Fresh plugin package build: passed.
- Actual plugin iframe browser checks: 2 passed at light 1440px and dark 430px;
  build target/mandatory quote, selector freeze, generation, separate second-build
  and chat balances, revoke, retained receipt and narrow overflow asserted.
  Confirmation and panel PNGs were visually inspected. The generic confirmation
  description was then corrected to name the generation budget instead of only chat.
  Initial temporary runner setup failures (CJS import and /tmp cwd) were corrected;
  those did not execute product cases or native processes.

- Production client build: passed, including all bundled plugin packages.
- All non-client TypeScript/plugin suites: passed (`pnpm -r` excluding client/API).
- Full Go suite against real local Postgres: passed with `GOFLAGS=-count=1`.
  Object-store round trips were not opted into.
- Host machine-identity quote guard falsification: removing it produced one failed
  target-swap case (five others passed); restored source passed all six cases.
- Shared Cargo cache initially reused APIs/generated artifacts from another tree.
  Cleaning only affected local workspace packages rebuilt the correct source; this
  was a cache failure, not a source workaround. Native funding tests passed 2/2;
  all 15 generation tests passed, including canonical build session, two workers
  racing the last ten coins, no chat fallback, original-purse refund once and
  stop/disable during a paused price read.

## Published draft plugin

Plugin draft: Gear-for-games/gear-cadre-plugins#74, head
`9828688d33f4923f83fc43a33d70f26bceac03c4`, base `feat/toolbox-execution`.
This merge commit contains both explicit reviewed plugin parents, #72 and #73,
and the 0.3.0 Gear Zero Assets change. No registry publication or paid request.

## Broad client follow-up

The complete client run at source `8d6d259c` finished 8,431 passed, 33 skipped and
one failed assertion: `PluginConfirmDialog.test.tsx` still expected the old chat-only
heading. Updated that assertion to the intentional generic generation heading and
added an exact named-budget/account description check. No product code changed.
The focused confirmation/host/roster rerun passed 25/25. A fresh Codex inline pass reviewed this exact test/evidence correction with the component and translation context and returned no defects. The complete client repeat follows.

Two initial client runner attempts were stopped after detecting incorrect worker
configuration: pnpm appended flags to the trailing Node command, then Vitest's
configured fork pool overrode maxWorkers. Only owned process descendants were stopped.
The final command explicitly uses `--poolOptions.forks.maxForks=2` and
`--poolOptions.forks.minForks=1`; actual process inspection confirmed two worker
children. These aborted attempts are not reported as completed suites.
The separate native-preview Node suite passed 11/11.

## Completed full client and browser runs

The complete repeat at `5cbfba845bcc90cccad27602e7a8fe2745d4b8b0` passed all
579 test files: 8,432 tests passed and 33 skipped (417.03 seconds). It used the
immutable CLI `/tmp/cadre-g28-exact-8d6d259c`, built from product source
`8d6d259ce34868c8d80e4683e95cf1f03ffb3cd2`; the later commit changed only the
confirmation assertion and review evidence. Rust source recency was checked before
these runs. Binary SHA-256: `b9ca184d9311b60c52e00c9b59a66b44ad3ab9241703ee548c9e139e78ce8782`.

A later source-blob audit compared that exact commit with the final worktree:
`build_execution/funding.rs`, `gear_zero_allowance.rs` and
`gear_zero_generation.rs` are byte-identical. The CLI therefore already included
both native checkout-identity and post-lease stop-admission guards. Every later
tracked change is a test or review-evidence correction; product source and the
plugin gitlink are unchanged. This comparison supplements the recency check made
before the client/browser runs.

The complete Chromium project at that same source passed 1,189 tests, with five
skipped and zero failed (13.7 minutes). The separate timing project passed its one
case (22.6 seconds); title frames measured 10.9ms against the existing 30ms ceiling.
Client/browser runs were idle during timing; another worktree's native workspace
run was still active. The measured timing case passed without a repeat.

All four final renders were visually inspected after the complete browser run:
[wide confirmation](./allowance-confirm-light.png),
[narrow confirmation](./allowance-confirm-dark.png),
[wide allowance panel](./allowance-panel-light.png), and
[narrow allowance panel](./allowance-panel-dark.png). The host confirmation names
the generation budget/account and identifies the exact native build/project/owner/
machine. The narrow panel wraps long identities and controls without horizontal
page overflow. All service requests in these fixtures use fake accounts and HTTP.

## Native guard falsification

A further native regression replaces a worker checkout directory while retaining
its original inode elsewhere. Read-only funding rejects the replacement and admits
the restored original. All three funding cases passed before mutation.

Each mutation was compiled and produced its intended test failure before the
source was restored: omitting the worker-directory inode check admitted a replaced
checkout; omitting the post-lease admission check crossed the stop fence; omitting
the finite remaining-balance check allowed two workers to spend the last ten coins.
These were assertion failures in running tests, not compiler failures. After all
mutations were removed, funding passed 3/3 and generation passed 15/15. The exact
canonical build-session and host machine-target guards were separately falsified
as recorded above. A fresh inline Codex review of the added checkout regression,
fixture and evidence returned no concrete defect.

The first complete workspace run executed 172 suites: 5,525 passed, one failed and
53 ignored. Its sole failure was the bundled-plugin test's expected sorted roster:
`cadre.game-build` was placed after `cadre.game-library`, although the loader sorts
it before `cadre.game-design`. The expected order was corrected without changing
the loader or plugin set. The corrected focused case passed 1/1. A fresh inline
Codex review of the exact correction, surrounding loader test and evidence returned
None; no finding was rejected or left untriaged.

The second complete native run again had 5,525 passed, one failed and 53 ignored.
The corrected plugin roster passed; this run instead timed out at the inherited
manual-landing test's three-second barrier wait. The same exact compiled test
passed in isolation in 60.73 seconds. The full cadred target took 145.97 seconds
in the loaded repeat versus 95.61 seconds in the initial run. That fixture left
only one second before starting landing, but its third-status barrier is reached
after the first elapsed guard, so a correct early refusal could prevent the
barrier being reached under load.

The fixture now leaves ten seconds before admission, waits at most fifteen seconds
for its actual status barrier, then holds the barrier for 10.1 seconds to exhaust
that budget. Its assertions now distinguish rejection after preview from rejection
at the final Git mutation boundary. Product clock, guards and budgets are unchanged.
The corrected five-case fixture passed in 84.01 seconds. A fresh inline Codex
review of the exact fixture, production guard context and evidence returned None.
Each elapsed guard was then removed independently, with the fixture narrowed to
its corresponding ceiling/status case. Both variants compiled, reached their
actual barriers and failed the intended assertion. Omitting the post-preview
comparison moved rejection to the final mutation boundary and failed the precise
location assertion. Omitting the final mutation comparison allowed a synthetic
landing and failed `unwrap_err` on the unexpected success. Neither timeout nor
compilation failure was accepted as falsification. Product and fixture bytes were
restored after each variant. The full restored five-case test passed in 58.24
seconds.

The final complete native workspace passed all 172 suites: 5,526 tests passed,
zero failed and 53 were ignored (248.08 seconds, four test threads). It used the
fresh locally built Go relay; `CADRE_LIVE_RELAY` was unset, so the live-relay suites
were exercised. Relay binary SHA-256:
`162b5d803ea5684b6fe3aaacf26c51e3a699f7aee4148274229f5851b7fa7329`.
Workspace and Tauri formatting and all-target/all-feature Clippy passed through
`pnpm lint:rust` (52.70 seconds). Final documentation links and whitespace checks
also passed. No production source changed in this validation follow-up.
