# Foundation review and triage

Self-review preceded independent review of concrete inline source and tests. Claude's
tools-disabled review did not complete within 45 seconds and was terminated. A fresh Codex
session reviewed the supplied artifacts without filesystem or tool access.

Confirmed P1: completion and withdrawal identified a steer only by its queue entry ID. A
late response could settle or unmark a newer attempt at that same entry. The correction
captures a native delivery UUID before submission and compares the exact attempt on every
completion and successful withdrawal, before modifying queue state. Queue removal also
rechecks each currently steering attempt rather than carrying a stale withdrawn boolean.
Pending attempts retain their original immutable identity even without an installed observer.

A second fresh Codex inline pass reviewed the corrected source, context and deterministic
late-withdrawal regression and returned None. There were no rejected or untriaged findings.
This is a text review only; no reviewer ran tests.

The first native compilation succeeded and focused tests passed 12/13. The delayed
withdrawal fixture assumed eight scheduler yields meant the synthetic assistant
turn was already processed on a two-thread runtime; its fake adapter had not yet
received a steer. The fixture now waits for the actual assistant event before
submitting busy input. The corrected focused suite passed all 13 cases. No product
code changed for that fixture correction. All three guard mutations then compiled and
failed their targeted assertions: exact seal words, actual adapter success, and the
outer immutable-attempt check before queue unmarking. Restored focused tests passed
13/13. The first broad Rust workspace run passed; lint then found module ordering
that rustfmt corrected.

Self-review also separated failed/uncertain adapter results from proven non-consumption.
Only NoTurn or successful unsteer reports a refusal. An uncertain reviewed steer remains
retained and is not flushed again automatically; a native consumed event may still settle it.

This foundation does not yet wire a production observer or authorize message funds. The
financial controller, exact receipt persistence, expiry/account/credential checks, admission
fence and native host spending reviews are the subsequent implementation described in the
design. No end-to-end allowance behavior is claimed.

A further independent fixture review confirmed P2: other injected events still used
only eight scheduler yields. That could race native exit or consumption, miss the
second duplicate consumption, or test a flush while still busy. Every remaining
settle in this focused suite now uses a unique lifecycle-neutral status marker.
The pump awaits each earlier event's due flushes before reading that marker, so
observing it also proves the result/duplicate notification was handled. Exit waits
for Dead through the same manager state lock as invalidation. A fresh independent
Codex inline review of the correction and pump/lifecycle context returned None.
The final fixtures again compiled and falsified all three guards, then restored
13/13. Exact final broad native/lint checks passed: 5,539 Rust tests, zero failures, 53 ignored,
173 suites; workspace and Tauri formatting/Clippy passed. The fresh current CLI has an
immutable artifact and source digest. The full client suite passed all 579 files
(8,432 passed, 33 skipped), as did all 11 native preview Node cases. Focused
real-daemon browser checks passed 6/6; full Chromium passed 1,189
with five skipped and zero failures; quiet timing passed at 10.9ms/title frame
against the 30ms ceiling. See validation.md.

After implementer self-review, a final fresh inline Codex pass reviewed the complete
changed/new native source, tests and all foundation/design/evidence documents. It
returned None and explicitly distinguished the delivered foundation from future
financial routes and pending browser checks. No reviewer ran commands, read caller
files outside the supplied artifacts or executed tests. The review adds no runtime
claim beyond the recorded checks, and no findings remain untriaged.

The final runtime checks subsequently completed without source changes. The final
full browser run and separate quiet timing run used the audited immutable foundation
CLI. Current generated dark desktop and narrow light native-build screenshots were
visually inspected; this foundation has no GUI source changes. The interactive
user daemon, Vite server and desktop client were preserved throughout.
