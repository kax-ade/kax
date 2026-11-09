# Native build observations review

This follow-up stacks G14 execution with the external-report Builds prerequisite. It adds an
explicit native run picker, independent per-task states, exact frozen-command check facts, retained
passing versions, matching guarded landing receipts and an observed text Morning export. Reading
facts grants no execution or spending authority. Trusted judge/capture readers, current preview
identity and real phone verification remain unavailable.

The implementer inspected these actual Chromium renders: 1440×1000 dark and 430×932 light. The
fixtures are synthetic and prove rendering, not a live vendor/game result. A running camera worker
remains running beside integrated input; a failed candidate does not erase the earlier passing
reference; no landing, current playable build, score or phone result is inferred. Long identities
wrap inside the narrow view. The export test inspects the actual downloaded text.

![Wide observed Morning report](./native-build-board/morning-dark.png)

![Narrow observed Morning report](./native-build-board/morning-light.png)

Eight focused Chromium cases passed: native board in both sizes, existing external report with
actual generated PNG/WebM playback, three authoring/storage flows and two execution-editor cases.
Removing the download permission made the native export regression fail while waiting for the
actual download. Source/package manifests were restored and both native cases passed again.

Native integration uses the real durable journal, Git, argv checks and guarded landing and asserts
that `run.report` launches no new native work. Full Rust workspace: 5,350 passed, zero failed,
51 ignored with a real Go relay. Standard full client: 8,213 passed and 32 skipped across 565 files.
The complete standard browser results are recorded separately in the core PR description.

Self-review preceded independent fresh inline Codex review (Claude unavailable). Confirmed
checkpoint, latest-evidence, complete-version and frozen-definition findings were fixed and tested.
Two findings were rejected against the actual whole-library bound and measured serialized digest.
The download permission received a separate independent pass. Full triage and falsification evidence
is recorded in the [implementation plan](../plans/2026-11-08-native-build-board.md).
