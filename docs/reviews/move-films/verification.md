# Verification evidence

This successor is based on assembled-data core `b5874c2c0644` and plugin
`064e9243`. Game Design 0.9.0 adds native code-only named-move filming; portable
data-rig playback remains separate. Native capture currently requires a Mac
daemon because its owned process groups provide the tested process-tree cleanup.
G26 remains open for cross-platform capture and further Gear Zero parity.

Node 22.23.4, at most two Vitest forks / Playwright workers, and the coordinated
shared Cargo target were used. The existing desktop/daemon development pair was
preserved. No OAuth or protected-workspace feature was added.

- Game Design passed 231/231 Node tests, including values compare-and-swap,
  cancellation, cache UI invalidation, image handling and worker checks.
- The host bridge passed 10/10 mocked tests with native global setup explicitly
  disabled. These cover confirmation, bound context and cancellation; they do
  not prove actual native chat/composer authority.
- Full client TypeScript checking and repository ESLint passed. Documentation
  links passed across 360 Markdown files, including this evidence file, using
  the existing Node binary directly while the pnpm executable was blocked.
- Native focused tests passed 23/23. The initial full native run passed 5,256
  tests, zero failures, 51 ignored. An exact final-source rerun then passed
  5,255 with one failure in the unchanged relay-grantee test
  `a_withdrawal_is_seen_even_when_the_owner_lookup_is_concealed`: its grant
  count advanced from three to four during the outage assertion. Inspection
  shows it waits for the initial machine grant before taking a baseline that
  also counts other initial grants. The complete relay-grantee target passed
  12/12 on rerun without a source change. A final complete rerun made no test
  failures before a zero-test harness became blocked before main in
  `_dyld_start`. Root independently reproduced the loader stall and observed
  `com.apple.security.syspolicy` repeatedly exiting with SIGSEGV. Only this
  agent's stalled test/probe processes were terminated; no system or trust
  settings were changed. The incomplete run is not claimed as a pass. Final
  native rerun after recovery passed 5,256 tests, zero failures and 51 ignored
  across 171 target summaries. Its harnesses launched normally, including the
  previously blocked zero-test target. The initial failure and incomplete run
  remain preserved alongside the complete recovered result.
- The fixed CLI artifact reports `cadre 0.2.25 (commit 673c9aabb,
  protocol 0.1.1, macos native)` and SHA-256
  `7ba1d12fe57d0e95fb606c2fd16625a8629e8a4c2cbec3186ca3a5f198c31ee0`.
  All current Rust sources predate the built binary. Browser and client checks
  use this copy, allowing the next worktree to reuse the shared Cargo target.
- Workspace clippy, workspace rustfmt, Tauri clippy and Tauri rustfmt passed.
  Tauri tests passed 143/143. The packaging build warned that its empty sidecar
  placeholder is not a packaged CLI; no production desktop packaging is claimed.

The Go and non-client package trees are byte-identical to reviewed FBX base
`46a7e0940da06be35ca498d003dec6620fd016bb`; `git diff --quiet` checked the trees.
Its completed actual-Postgres Go, non-client and Go lint evidence is reused.
No fresh Postgres run or optional S3 round trip is claimed here.

All current plugin packages and the production client bundle built. Six focused
production tests passed in 25.7 seconds with the unchanged shipped CSP: actual
native Chrome captures rendered in Chromium and WebKit, at 1920/1280, with
nonempty/changing pixels, seek/mark/speed controls, preview-only tuning,
confirmation before capture, confirmation before the checked correction request,
native PNG/contact-sheet and JSON receipt attachments, unsent composer insertion,
explicit numeric save/CAS, cancellation, missing starts and stale-source refusals.
The [1920 preview](./preview-1920.png) and [1280 preview](./preview-1280.png) were
opened and visually inspected. The narrow layout stacks the tool above chat;
its pane scrolls to reach correction and tuning controls.

The [review record](./review.md) retains the independent findings and triage.
Removed owner/CAS/review guards produced specific failures before restoration.
A constant-time procedural game mutant failed the actual painted-pixel motion
comparison; the fixture was restored byte for byte, then all six focused
production tests passed again in 25.3 seconds. The complete current client suite
passed 569 files, 8,274 tests, with 33 skipped (185.15 seconds), using two forks
and the fixed CLI artifact. The canonical source-harness Chromium sweep passed
1,160 tests, zero failures, five skipped in 20.1 minutes, including the three
actual native filming cases. The separate quiet timing project passed 1/1 in
23.0 seconds: 11.2 ms per title frame against the 30 ms ceiling and 0.32 ms
per row. Other agents confirmed their heavy jobs were idle. Broad browser
checks use the repository Vite harness because some tests dynamically import source modules;
the focused production suite separately proves behavior under the shipped CSP.
The browser fixture uses a real isolated authenticated Rust daemon for project
grants and plugin calls; the surrounding rendered chat and composer are the
deterministic scenario seam. No complete native session/composer authority is
claimed from that seam.

The assembled parent run exposed an observed Git-row test readiness race.
An unchanged focused rerun reproduced it. Separate reviewed core draft
[#1663](https://github.com/DASHUIBOJI/gear-cadre/pull/1663) waits for the existing
summary helper; its exact test-only patch is cherry-picked into this branch
before the full-client and canonical browser runs. All 17 corrected Git-panel
cases passed on the assembled parent. The initial parent run's one failure is
retained and is not described as a green complete run. No native source changed;
all 598 recorded native inputs and fixed CLI bytes still match their build
manifest after the cherry-pick.

No provider/account call, paid asset, registry publication or pull-request
merge was used; automerge was not enabled. The final merge from the assembled parent adds only its already
reviewed evidence documents; its identical Git test fix was already present
before the complete current client and Chromium runs. All 598 recorded native
inputs and the fixed CLI SHA-256 still match their build manifest after that
merge. No physical-phone or complete native session/composer run is claimed.
The pair is prepared for draft publication only, with no merge or automerge.

The [final evidence review](./final-evidence-review.md) confirmed and corrected
one wording ambiguity between a local parent merge and a pull-request merge.
No other concrete defect was found in the supplied final evidence or draft
descriptions. The reviewer ran no tools or tests.
