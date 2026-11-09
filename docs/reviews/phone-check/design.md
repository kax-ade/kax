# G20 Phone Check

Gear Zero reference: read-only commit `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2d`,
`src/shared/phone-check.ts`, `src/main/core/phone-checks.ts`,
`src/substrate/phone-check.ts`. Its local phone check uses a hidden desktop Chromium window,
phone viewport and 4× CPU slowdown; physical-phone links are separate. Cadre's existing
Game Preview is a visible WKWebView and has no CPU-throttle/Performance CDP seam.

The new `cadre.phone-check` Node plugin therefore owns an isolated headless Chrome lifetime,
using existing `playwright-core` packaging. No new native API, listener or LAN service is needed.
Only daemon-authorized workspace/write facts select the filesystem root. Capture reads a bounded,
allowlisted public export into memory and hashes the exact bytes. Browser routing fulfils only the
synthetic captured origin; CSP and initial API isolation block off-origin requests, workers, frames,
popups and WebRTC. The plugin does not sandbox the owner against hostile concurrent filesystem
mutations; protected workspaces (G09) remain deferred.

The page probe wraps game-requested animation callbacks without creating a loop of its own.
Missing callbacks stay unknown; observed zero-frame stretches count as stalls. Host CDP reads
TaskDuration and Runtime.getHeapUsage. These and console/context-loss evidence remain untrusted
measurements from a desktop simulation. The report lists provisional bands and all material limits.
The persistent last report uses bounded/schema-checked JSON and atomic replacement; stopped or failed
checks preserve the previous report. Admission is one per workspace/two per service process, not a
cross-daemon machine quota. Background work is bounded to the chosen duration plus 45 seconds.

The editor is a regular sandboxed plugin frame. A host-only Ask action re-reads the report by ID,
fences late responses against runtime/role/teardown changes, and uses the existing confirmed
sendInput path. Project readers can copy the generated request. No fix is sent on completion.

G20 remains partial versus the full reference: engine-specific starts and touch layouts, game-state
seeding, long-play memory accounting outside the JS heap, and automatic post-build checks remain
open. Physical-phone testing belongs to G21 and is never implied by this feature.

Self-review corrected missing/zero-frame distinction, a poll/start ordering race, bounded export
reads, hidden/link refusal, malformed saved reports, report provenance during Ask, and explicit
heuristic/measurement labels. Validation and independent findings are recorded separately.
