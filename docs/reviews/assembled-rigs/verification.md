# Verification evidence

Node 22.23.4; at most two Vitest forks / Playwright workers. The isolated worktree remaps workspace dependency links to its own source; unchanged package build output was reused only after comparing complete source/config inputs. No extra Cargo target was created.

- Game Design: 213/213 Node tests, including real child service IPC and filesystem CAS. Added geometric coverage checks actual transformed picture corners through compound rotations and negative stretch against conservative bounds.
- Host correction: 8/8 mocked Vitest tests with native global setup explicitly disabled; these exercise host authority/context/cancellation, not a native daemon.
- Full client TypeScript build check and repository ESLint passed.
- All plugin packages built, then the actual production client bundle built.
- Production bundle served with the unchanged shipped CSP. Chromium and WebKit: 6/6 focused tests, at 1920/1280. Tests draw actual decoded PNG parts, verify nonempty/changing pixels, seek/play/tune, keep original bytes before confirmation, save via actual packaged service IPC, prepare checked correction text, and refuse read-only/stale writes. Native authenticated workspace/write authority is explicitly doubled by the scenario seam; no native write-approval-dialog coverage is claimed. The first browser run incorrectly expected a native approval dialog across that doubled seam; the assertion was corrected, then the complete six-case suite passed twice.
- [1920 preview](./preview-1920.png) and [1280 preview](./preview-1280.png) were opened and visually inspected. The narrow product layout stacks the tool above chat; scrolling shows all controls.

Initial six mutant guards failed with authority/CAS/Final/image-path/turn-midpoint/composition-budget checks disabled, then focused tests passed after restoration. Six independent-review regressions and four follow-up regressions failed before fixes and passed afterward. The Play-mark fixture locator was corrected before a removed-invalidation mutant established that guard's failure.

Full transcripts and findings/triage are retained in [review.md](./review.md). The keyed-format compatibility correction has passing service tests, a fresh independent inline review and a final six-case production rerun. The complete current client suite passed: 569 files, 8,271 tests passed, 33 skipped (194.34 seconds). The current union's broader browser suite remains pending its coordinated resource slot; prior FBX browser evidence is not claimed as coverage of this union. G26 remains open for the separate native code-only move-filming and visual-correction workflow. No real provider/account call, paid asset, registry publication, merge or automerge was used.

Exact native union: `cargo test --workspace --locked --no-fail-fast` passed
5,233 tests, zero failures, 51 ignored, using the freshly built Go relay and
`TMPDIR=/private/tmp`. The first two compilation attempts exposed stale shared
target artifacts: a protocol RLIB from another worktree required a field absent
from this branch, then a stale cadred build-script output omitted its helper.
Targeted `cargo clean -p cadre-protocol` and `cargo clean -p cadred` rebuilt exact
current sources; no unrelated source changes or extra targets were introduced.

The Go and non-client package source trees are byte-identical to reviewed FBX
base `46a7e0940da06be35ca498d003dec6620fd016bb` (`git diff --quiet` checked both
HEAD and worktree). Its completed actual-Postgres Go suite and Go lint evidence
are reused; the optional S3 round trips were not enabled. No current Postgres
lease or fresh Go-server run is claimed here.

Workspace clippy and rustfmt passed. Tauri passed 143 tests plus clippy and rustfmt. The exact immutable CLI reports `cadre 0.2.25 (commit d9f580b34, protocol 0.1.1, macos native)`; SHA-256 `843fb5c568e8c6fe0fe9832021e26359b30aed60b573bef3aa699880c4940c80`. The following evidence-only commit does not change native sources.
