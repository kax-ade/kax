# Codex-to-Godot end-to-end validation

A real local Cadre daemon spawned Codex into an empty `neon-odyssey` directory with
interactive approvals. Codex produced a complete 2D action game, original audio,
localized UI, a custom loader, and Web/macOS exports. The run exposed CLI approval
and desktop onboarding issues fixed by this change.

## Reproductions and fixes

- The initial provider read had not answered, but the home page claimed that no
  agent was configured and recommended installing one. Wait for the snapshot;
  an initial failure has an explicit Retry action. Background polling preserves
  the error instead of flashing a checking state every five seconds.
- Codex sent three command approvals concurrently. A single parked request id
  overwrote the earlier requests; later `y` answers became chat messages. Queue
  complete prompts in arrival order, display the actual command and justification,
  and issue once-scoped decisions. Duplicate requests do not duplicate prompts.
- A withdrawn or externally resolved front can leave a stale `y` in stdin. The
  replacement requires `y "requestId"`; this guard survives an empty queue. A
  stale bare approval with no pending command is consumed, not sent as chat.
- Local daemon broadcasts included other sessions' transcripts and approval ids.
  After adoption, render and decide only this session's events.
- Terminal approval text now escapes control characters and bidi direction
  controls in names and JSON input, while preserving readable multilingual text.
- macOS did not synthesize the machine-row context menu from Shift+F10. Handle
  the keys explicitly, preserve return focus, and ignore a duplicate contextmenu
  event. Browser tests use ControlOrMeta for platform-specific editor shortcuts.

## Review and triage

Codex self-review was followed by independent Claude Fable 5.1 CLI reviews, with
source and diffs supplied inline, plus a separate Codex agent reviewing actual
source and tests. Reviewers did not implement the changes. Claude's initial long
attempt was stopped without a verdict; subsequent streamed reviews completed.

Confirmed and fixed: initial read failure lacked recovery, tool-name escaping,
bidi escaping, a displaced test comment, background error flapping, duplicate
context-menu handling and focus coverage, stale approvals after external
retirement, and notification/prompt ordering. A final fresh-agent pass also caught bare
denials rearming stale approval input and explicit stale answers entering chat;
both were fixed and each regression was independently falsified before rerunning
the complete CLI library suite.

Rejected with source evidence: truncating approval input would hide command
content; the probe does not write the provider snapshot; existing resolved-empty
snapshot tests cover the positive warning path; formatter callers accept multiline
text. JSON input already escapes literal backslashes, so its escaped control
representation is distinguishable from literal text. The exact claimed Windows
keyboard sequence was not reproduced here; duplicate-event handling and focus
restoration are explicitly tested regardless of platform.

The final independent game review found no new P1/P2 source defects, but correctly
required re-exporting and testing the actual macOS bundle after loader/shutdown
changes. Source-only headless smoke is not packaged-native evidence.

## Evidence

Regressions were observed failing before the fixes. Final CLI library run: 367
passed, including concurrent requests, foreign-session events, external
withdrawal/resolution, the empty-queue interval, and terminal escaping. A real
Codex session requested three concurrent harmless `printf` commands: only one
prompt was shown at a time, all three were approved and completed successfully,
and no answer was forwarded as chat.

The full TypeScript/Go run passed (client: 4,860 passed, 29 skipped). The full Rust
workspace run used a real Go relay; two port-collision failures passed on serial
rerun (11 daemon-lifecycle cases and 10 forwarder live-relay cases). These were
not reported as an initially green full run. Updated desktop components passed
55 cases; typecheck and production build passed. Rendered screenshots cover the
pending, failed-read/retry, and configured-provider states. Browser regressions
were rerun after the production build and macOS shortcut corrections; 93 tests
across the affected specs passed.

Game evidence lives with the generated project in `artifacts/` and `reviews/`:
6,450 gameplay assertions, three full normal-rule victories, real keyboard and
touch input, seven screens in six languages at four sizes, actual throttled
loading and localized network-failure/retry. This is local Web/macOS validation,
not online Gear Zero publication or acceptance.
