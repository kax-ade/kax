# Git Review test summary readiness

The Workbench Git-row tests sometimes queried `summary.isVisible()` before the Show summary control mounted. A false immediate answer skipped opening the deliberately closed fixture panel; the following row click then waited 30 seconds. Failure snapshots show the closed summary with its Show button visible. This was reproduced in both the full G28 browser run and an isolated one-worker run with the original test.

The fix waits for that exact control to become visible, then clicks it. The existing commit/change Review assertions remain intact for both Claude and Codex. No product source or timeout changes.

Self-review checked both intentionally closed Workbench fixtures and the failure snapshot. Claude CLI review had already timed out during this work; a fresh ephemeral Codex session reviewed the complete inline test file and concrete failure context, with no files/tools/tests available to it. It returned no findings. No findings were rejected.

Validation used the identical two-line patch in the G28 verification checkout based on the same G30 head, with its freshly built CLI and complete existing plugin packages. The original complete file reproduced 13 passes, one failure and three subsequent serial cases not run. With the fix, the entire file passed all 17 cases, including those three; the separately run dependent roster timing project passed its case (10.6 ms per title frame, 30 ms ceiling). The original full browser run remains recorded as 1,122 passed, one failed, five skipped and four not run; it is not described as green. The G28 draft includes the same test fix so its verification is reproducible. Native product behavior is unchanged by this test-only draft.

## First round marker readiness follow-up

The first-round navigation assertion has the same asynchronous-readiness problem: after scrolling to zero it waits for one active marker, which already exists at the old position, then immediately reads that marker's ID. In the G32 lifecycle checkout the original assertion twice expected `session-claude:1:0` and received `session-claude:21:0`: once in the broad run (1,117 passed, three failed, five skipped, three not run), and again in the complete affected-file rerun (32 passed, one failed across Git, start-page and transcript files). The source test file was byte-identical to this worktree before the follow-up.

The follow-up polls for the exact first-round ID, matching the existing fourth-round assertion and preserving the navigation behavior, input, timeout budgets and expected ID. The entire transcript file then passed 12/12. Git passed 17/17 with the existing summary-control fix, start-page passed 4/4, and the separate roster timing case passed at 10.1 ms per title frame against its 30 ms limit. The original broad result remains red; neither the historical start-page timeout nor the broad suite is claimed fixed by this test-only change.

Self-review checked the stale-marker snapshot and both scroll assertions. A new Claude inline review timed out after 45 seconds with no review result; a fresh ephemeral Codex session then reviewed the exact diff, complete test file and repeated failure evidence inline, without tools/files/tests. It reported no specific defects; there were no findings to reject. No transcript product source changed.
