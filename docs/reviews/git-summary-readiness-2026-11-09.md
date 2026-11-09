# Git summary readiness review

PR #1663 replaces an immediate visibility probe with the existing
`openSummaryCard` helper in the four serial Git row navigation cases. The
helper waits for the toggle, expands only when needed, then waits for the
summary card. Row actionability and Review assertions remain unchanged.

Self-review and a fresh inline Codex review found no concrete defect in the
diff, helper and caller. Claude was unavailable; the reviewer received source
inline and ran no tools. The author's timing baseline was not reproduced in
this review, so these results do not establish a new before/after failure.

## Validation before preview integration

Tested on main d6ff8675 with the author change. Frozen install, prerequisites,
fresh plugin packages, own CLI, production build, typecheck and all three lint
floors passed. Native workspace: 5,267 passed, zero failed, 59 ignored, using
the real Go relay. Client: 8,395 passed, 32 skipped; the macOS helper parser
suite failed on Windows. Other package commands: 24 passed, six failed (five
platform plugin suites and Go). Go ran against isolated real Postgres: the
load-generator zero-median case and a registry socket-exhaustion case failed;
the exact registry case passed an isolated rerun. Notices passed. The docs
checker reported 152 unresolved anchors; that aggregate remains red.

All 17 focused Git panel browser cases passed. The complete browser run had
1,002 passes, three failures, one intentional CSP skip and 210 unrun cases,
plus global run/teardown timeouts and two out-of-test errors. Mapping the 213
failed/unrun IDs to 29 files produced explicit completion runs: 218 cases
passed across 28 files with four workers; the roster timing file passed alone
with one worker (17.8 ms per title frame against a 30 ms ceiling). This is
completion evidence, not a green complete-suite run. An accidental duplicate
broad run caused by the timing project's dependencies was stopped; the final
runs used `--no-deps`. Desktop light and 390px dark Git captures were inspected.

No provider calls or user chats were used. Latest-main integration and its
focused checks are recorded below when complete.
