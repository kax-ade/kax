# Sampled-film parity review

G19 follow-up to #1580, stacked on core #1609 and plugin #41. Core base
`7269380c0649cf66ad55b3adca68ff0bf0479d8d`; plugin base
`9c27ebae55876b2383ae882523c09dfb4637d439`. Neither PR is to merge automatically.
G19 remains partial: there is no recording/replay artifact in this base, and all
native evidence explicitly reports replay unavailable. G09 is deferred and OAuth
is outside this work.

## Source and design

The authorized original is Gear Zero `39ae325a`: `src/main/live-film.ts`,
`src/shared/live-film.ts`, `src/renderer/panels/stage/comment-film.ts`, and
`spot-pictures.ts`. The implementation follows its 150-frame/48 MiB bounded
reel, 960-axis JPEG derivatives, adaptive 66 ms sampling ceiling and eight-frame
spaced sheet. Clock annotations read the existing optional G18 descriptor,
never a competing runtime. Missing clocks use labelled host elapsed time;
manual stale pictures retain pixels without a clock, whereas stale clocked
samples are skipped. A recording marker is not presented as a replay tape.

The [design](../superpowers/specs/2026-11-08-sampled-film-parity.md) preceded
implementation. Self-review was followed by an inline fresh Codex review because
Claude returned HTTP 503. Its seed/startId boundary concern was already handled
and received an explicit regression; the manual-versus-sampled stale-clock rule
was clarified. No source file was changed in the authorized original repository.

## Independent source review and triage

The implementer reviewed the source first. Claude source review returned HTTP
503; a later bounded retry timed out. Fresh Codex CLI sessions reviewed pasted
artifacts from outside the checkout, with tools explicitly disallowed. The first
large artifact timed out without a verdict, so smaller core/native, plugin/UI,
fixture and follow-up delta artifacts were used. These reviews ran no tests and
saw only their inline artifacts; their conclusions have that limit.

Confirmed findings and resulting fixes:

- Final unclocked comment marks must still split a clocked/aspect-changed reel.
- Sheet picked hashes, time/basis, offsets and primary-frame metadata must agree.
- Capture/select/film/history completions must check lifecycle validity before
  allocating URLs or publishing UI state.
- Close → Save must preserve a newly captured frame's kind.
- Opening unrelated saved evidence must clear capture-specific stop warnings.
- Choosing unrelated saved comparison sides must clear those warnings too.
- Failed/cancelled replacement capture must clear the released editor selection.
- Native fixture output must drain on `close`, before its marker is asserted.
- Failed history selection must preserve the previously retained primary/sheet.
- A reopened saved frame must retain frame controls and Close → Save semantics.
- Shelf replacement must acquire its pixels before committing state and render
  before releasing previous pixels; failed partial loads clean their new URLs.
- Opening a saved record must hide the previous sampled history slider.
- Partial-load cleanup must revoke local URLs even if host release rejects.
- The hanging-clock fixture must check actual native-view closure before any
  subsequent observation can mask a missing capture-timeout teardown. Its final
  elapsed check must include asynchronous view closure in the two-second bound.

Self-review additionally fixed stale refresh status after authorization changes,
clock-boundary detection when budget eviction removes the latest frame, and host
review dialogs labelling a primary/sheet pair as Before/After. Such pairs now
show Selected frame and Sampled contact sheet, including clock basis and the
explicit replay limitation.

Real-browser validation additionally exposed the legacy universal native-game
PNG check rejecting the host's new JPEG thumbnails and sheets. Sealing and
restoration now admit JPEG for those two sampled representations only; raw
native captures and send derivatives remain PNG. Four separate seal/restore
regressions failed against the old checks, while raw JPEG captures (including
JPEG bytes labelled PNG) remain rejected. The first unit fixtures used PNG
derivatives and did not exercise this codec boundary. After self-review, Claude
timed out at 45 seconds; a fresh Codex inline review found no defects in the
fix and the supplied authority, provenance, schema and storage context.

Node-side Playwright discovery also imported the browser host through an Asset
Studio fixture-name import. Its unchanged name and ID now live in a data-only
module, re-exported by the fixture for existing consumers. The affected specs
import the data module. Old discovery failed before listing a test; fixed
discovery listed all 1,134 tests across 210 files. A fresh Codex inline review
found no defects after Claude's bounded attempt timed out.

Three reviewer allegations were rejected after checking the source:

1. Releasing an uncertain still does not revive native capture: comment invalidates
   `binding.calls` permanently before stopping. Release clears the preserved still,
   while the invalidated lane continues to reject capture/sampling. A regression
   proves that no additional native capture runs.
2. The alleged save ABA race cannot occur between the two text snapshots: `save`
   and `syncDraft` read text synchronously before their first await. A deferred
   state/save test checks A → B → A against the actual stored document.
3. A failed Close → Save did not arm a later ordinary Save to close: the old action
   reset its flag before every ordinary Save. The exact failure/Keep editing/Save
   test passes against the prior implementation too. Close intent is now an
   explicit save parameter as a simplification, not a claimed reproduced fix.

## Verification

Evidence tests: all 88 passed in the final full client run. Game Preview plugin:
29 passed. Fixed native
clock script VM cases: 6 passed. Full client TypeScript, full ESLint and doc-link
checks passed before native/browser validation; re-run after any later edits.
Go lint passed. Other TypeScript packages passed: crypto 95, adapter 160,
Claude host 89 with 6 existing skips, transport 388 with 11 existing skips,
web 160. Protocol TypeScript passed 594 tests and its Go conformance run passed.
All plugin packages built successfully; the latest Game Preview package was
rebuilt after source freeze. The production client build passed (19.8 seconds).
Final partial-load cleanup review found no remaining defects in its supplied
delta. Plugin implementation commit: `1c1135f6`.
The full Go suite also passed against real Postgres at the task-local trust
database (port 15440). Archive S3 integration was not configured or enabled.
Fresh CLI and native probe binaries were built from this worktree. All five
actual WebKit modes passed: baseline, cooperative clock, hanging clock, daemon
loss and window close. The clock fixture checked available/paused values,
monotonic clock age and game-only PNG pixels; its green PNG was inspected.
The hanging-clock probe checks actual view disappearance within two seconds
before a subsequent observation could hide missing capture-timeout teardown.
The full Rust workspace passed 5,242 tests with 50 existing ignored cases,
using a real Go relay built from this worktree. Tauri passed all 149 tests.
Formatting passed for both Rust workspaces.
Both all-target/all-feature Clippy runs passed with warnings denied. Removing
the actual timeout cleanup made the real hanging-clock probe fail specifically
because its native WebView remained attached. Restoring the exact source and
rebuilding returned that probe to green; the rebuilt probe hash matched the
initial validated binary. All temporarily held dependency links were restored.
After the codec and fixture fixes, full client TypeScript, full ESLint and the
production client build passed again. The final full client suite passed 8,229
tests with 32 existing skips across all 570 files in 233.32 seconds, using the
fresh copied CLI and two worker processes.
The unchanged Git browser fixture had the same one-shot visibility check that
the phone worker's broad run proved can skip its required summary click. At the
coordinator's direction, this branch reuses the exact previously reviewed
wait/click patch from `29d58d16b84f2591c291163a07f935d256f40df3`.
Its whole file passed all 17 focused browser cases; no Git product behavior
changed.

Meaningful falsification retained the actual failing assertions for the old
24-frame retention rule, missing 90 ms sheet spacing, absent 30-second failure
backoff, and bypassed clock data-accessor guard. Later mutations fail for final
clock boundary, budget-evicted boundary, selected sheet hash/time, late URL
allocation, frame Close → Save kind, stop warning, refresh epoch, historical
comparison warning, failed replacement, failed history selection and reopened
frame kind. Restoring each fix returns its suite to green. The prior source also
fails the new shelf-load and stale-slider regressions; it passes the rejected
sticky-close allegation's test. A separate cleanup mutation fails the partial
URL-release regression.

An early pnpm auto-install failure and a nonexistent Vitest configuration were
harness failures, not successful regression evidence. An ineffective first
accessor mutation still left its guard active and passed; only the subsequent
actual guard bypass is counted as falsification.
The first browser attempt after discovery repair hit Vite filesystem admission
errors for dependency symlinks into another checkout. A task-local server
wrapper allows this worktree and that exact dependency directory; no production
server policy changed. The corrected run cleared those errors and exposed the
independent JPEG defect above. Both failing logs and browser traces were retained.
One ad hoc unit command omitted the copied-CLI environment and accidentally
triggered an isolated default-target CLI rebuild. It did not write the shared
target; subsequent commands explicitly reuse the validated immutable CLI.

Focused browser validation passed all 22 cases: the whole 17-case Git file and
five evidence flows, including actual browser JPEG encoding, saving/reopening
both selected frame and contact sheet, and preparing both as an unsent draft.
The rendered eight-frame sheet screenshot was inspected; fixture pixels and
daemon/native doubles remain explicitly labelled.
The final complete GUI run passed 1,129 tests with five existing skips in
19.5 minutes. This includes all five evidence flows and the isolated timing
project: 11.6 ms per title frame against its 30 ms ceiling. No Vite filesystem
admission errors occurred in the corrected run. Browser/native probe processes
finished, the task's browser port was absent, and the browser lease was handed
to the next worker. The shared interactive development pair was left untouched.
