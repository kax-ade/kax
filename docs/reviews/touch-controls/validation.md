# G29 validation receipt

Implementation tested: core `751e4316f8271e431e5e2185e421ed5fd3a964ea`,
plugin `7024caa142517d6d0b0b80e5d4531cb3a293fadd`.
The core is stacked exactly on #1637 (`c49c687c0ca6a24608c9fe139dc8b5fe8b1bcf35`);
the plugin is stacked exactly on #57 (`e48d6ac51544e95723a8061d2eae36da9a320084`).
This evidence follow-up changes documentation and ignores generated native-browser
test results. Runtime and test sources are unchanged.

## Native and language checks

- Unfiltered Rust workspace: 5,318 passed, zero failed, 51 ignored. The run used
  a freshly built real Go relay and four test threads; no live-relay skip was set.
- Focused native touch controls: all 23 cases passed, including the actual export
  review/chunk route with and without slimming, exact ZIP size/SHA and unchanged
  project bytes, and native HTTP preview bytes equal to ZIP members.
- Both Rust workspaces (root and Tauri) passed formatting and all-target/all-feature
  Clippy with warnings denied. Third-party notices passed.
- Complete client unit suite: 572 files, 8,231 passed and 32 skipped.
- Complete nonclient TypeScript/plugin suite passed. The Go suite ran uncached
  (`go test -count=1 ./...`) against an actual PostgreSQL database, then released
  the shared database lease. Optional object-store integration was not enabled.
- Production client build, monorepo typecheck (including Go vet), ESLint, Go lint,
  documentation links and public-source scrub passed.
- Root script suite: 62 passed, including all seven touch DOM regressions. Plugin
  disclosure tests: five passed.

The initial unfiltered Rust run reported 5,316 passed, two failed and 51 ignored.
The failures were an existing daemon lifecycle lock-removal assertion and a noisy
stderr diagnostic length assertion. Both passed focused reruns without source
changes (18 lifecycle cases and the diagnostic case). The full unfiltered retry
then produced the 5,318/zero/51 result above. The initial failures are retained in
local logs; the final count is not a claim that the first run passed.

Six independent runtime mutations broke shared-key ownership, blur cleanup,
coarse-pointer gating, localization, reentrant reconciliation and document capture
loss. Each produced a failing DOM test, and restored source passed seven/seven.
A disclosure copy mutation failed the plugin test and restoration passed five/five.
A grouped native mutation run failed all six intended guard classes (11 assertion
failures); the complete native suite passed after restoring implementation source.

## Binary and browser provenance

The immutable CLI used by daemon-backed tests was built from the implementation
above, with no newer Rust source at creation:

- Local binary: `/tmp/cadre-touch-controls-tests`.
- SHA-256: `db2ad891532f23399cb7c472e4095b3dafd36168164eafe2de85235d71fa5c4a`.

Own plugin packages were rebuilt before reuse. The explicit native browser fixture
checks all eight producer-source fingerprints and every generated file digest.
Its native producer compares actual preview HTTP bytes with reviewed ZIP members;
Chromium then serves precisely those verified bytes through an isolated test HTTP
listener and fetches the generated external JavaScript asset.

The full Chromium suite passed 1,134 cases with five skipped, zero failed and zero
flaky cases (1,139 total, 212 files; 19.7 minutes). Four skips require classic
scrollbars while this macOS environment uses overlay scrollbars. The fifth is the
separate web-target CSP check because `build:web` was not run. The production
client entry and the remaining CSP cases passed in the broad run; no redundant
focused rerun was used to substitute for that result.

The explicit native-artifact browser test passed separately. It verified the
source/output fingerprints above, fetched `cadre-touch-controls.js`, tapped the
Chinese Jump button and observed one canvas `keydown`/`keyup` pair. This static
fixture listener is not a claim that Playwright drove the native desktop player.
The separate timing project passed at 11.5 ms per title frame against a 30 ms
ceiling, with no parallel browser suite running beside it.

All five generated screenshots were opened and visually inspected: the ordinary
runtime fixture at 844x390 and 390x844, the native-produced fixture at the same
sizes, and the 1280x800 export review. Controls and Chinese labels were readable
and separated without visible clipping. The export review identifies adapted HTML
and the generated runtime as Included files and shows the source-preservation and
compatibility disclosure. Generated PNGs live under `packages/client/screenshots/`
with names `touch-controls-{wide,narrow,export-review,native-wide,native-narrow}.png`;
they are local test outputs, not tracked repository image assets.

The browser wrapper exited successfully and its own port 3298 listener exited.
The shared browser lease was explicitly released to the next lane before this
documentation follow-up. The interactive development client/daemon pair was left
running throughout.

## Review and proof limits

Self-review preceded four fresh inline Codex CLI review sessions, used after Claude
was unavailable. All twelve specific findings were confirmed against source and
fixed; none was silently dropped or rejected. See [review.md](review.md).
The evidence follow-up received a fifth fresh inline review, which found no
concrete visible defects. Timestamp freshness is only the recency check; build
provenance also relies on the recorded implementation build and binary SHA.

This validates declarative controls in static preview/export only. Chromium through
an isolated fixture listener does not certify macOS WebKit, physical phones or LAN
reachability. Godot engine/PCK integration, cloud-build layout copying, iOS tap
compatibility, high-refresh budgets and durable saves remain deferred. G29 remains
partial. OAuth is handled elsewhere and protected-workspace isolation is deferred.
Both PRs remain draft, unmerged, without auto-merge.
