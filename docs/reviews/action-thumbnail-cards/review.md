# Review and validation record

The source audit is behavioral only: Gear Zero39ae325a's action library shows
an expressive-frame body figure and offers individual model playback. This
implementation uses Cadre's existing CC0 binary tracks and independently
written numerical projection/SVG; it copies no proprietary implementation.

Author review preceded independent inline review. Claude timed out after45s
for design and implementation; fresh ephemeral Codex sessions reviewed the
supplied artifacts. They ran no tests and inspected no callers beyond the
inline material. Their findings are hypotheses triaged against this tree.

Design findings: exact numeric payload was underspecified (confirmed, now
documented); arbitrary animation translations/scales and sampling timelines
were concerns narrowed by the actual52-world-quaternion/root-position,30Hz
format; unqualified silhouette distinctness was invalid (confirmed, replaced
by a named backflip/idle pair). See [design](./design.md).

Four implementation findings were confirmed and reproduced before fixes:

1. Checkbox selection removed the focused control: restore the same card's
   checkbox focus after render; browser and unit regressions assert it.
2. Synchronous invalid joint-map JSON escaped the callback's catch: invoke
   callbacks inside an immediately executing async boundary, preserving
   invocation order and presenting the error without a bridge request.
3. Failed/stale inventory refresh retained old actionable controls: invalidate
   inventory/selection on an active failure, and clear old errors on success.
4. Rejecting a25th action never rendered its explanation: render the status
   while preserving focus and the24 chosen actions.

Both correction pairs had red regressions before their fixes. All22 panel
tests pass after correction. The final independent correction review returned
`[]`. No finding was silently dropped; arbitrary-format concerns were narrowed
with the fixed binary-format evidence above. Reviewer text is retained beside
this record.

Initial behavioral red: three pose tests failed because thumbnails were
absent; two initial card tests failed against the text-only renderer. Green:
all252 paged poses are bounded/finite, quaternion signs are equivalent,
finger-only motion cannot select the frame, endpoints are sampled, and FK
matches a rigid-quarter-turn geometric oracle. Full Game Design153 tests
passed before the final UI-only corrections. Final package/integration
results are recorded below.

Retained setup attempts: initial plugin build, viewer-reload test and top-level
typecheck failed because the fresh worktree had no protocol build artifacts.
Building protocol/crypto/transport/adapter in dependency order restored those
checks. No product source was changed to conceal that setup failure.

Focused browser checks passed2/2 (17.0s); the initial full-list locator
screenshot captured content below the clipped iframe as blank. A reviewed
viewport crop corrected the evidence helper; complete affected file passed
2/2 again (13.1s). Dark/light renders, actual skinned two-clip playback and
retained output were inspected. The crop reviewer found no concrete defect;
its conditional horizontal/ancestor-clip concern is absent in these measured
renders. This focused run used a temporary host-only Playwright config with
daemon globalSetup omitted, because the scenario explicitly doubles the host
and consumes real Node-service-produced poses/GLBs. It proves browser rendering
and interaction, not native custody. Standard complete browser/daemon-backed
validation is recorded separately below.

Exact rebuilt immutable test CLI:
SHA256 `071685c74ca02176c051e2f72218f8a8bc0971de7c4d0fdd8f2f859bfb7db85f`;
Rust source-set SHA256 `30f727d2d78fbb685af27962ac2cbd4cea05e0fdd99b997594e755802c154b09`
(sorted relative paths + NUL + file bytes + NUL). Built from product commit
`c1db6ad1823e99bcf67230bb4003570d13579090`, plugin
`05e3160ed6c63e330ebb8fae2b97b91a8139efe3`. No Rust source changed from
the exact #1647 base. A recency comparison found no Rust source newer than
the copied binary before reuse.

The first native build found incompatible other-worktree cached protocol
types (`agent_skills`) and a missing staged Blender helper. Narrowly cleaning
`cadred` and `cadre-protocol` artifacts then rebuilding restored the build in
35.11s. No source fix was needed. The running interactive daemon/desktop/Vite
pair was reused and remains untouched.

Final package suites: Game Design153/153 and3D Asset Studio48/48. Full
non-client TypeScript package tests plus uncached real-Postgres Go passed
(`GOFLAGS=-count=1`); object-store opt-in tests retain their explicit skips.
Typechecking, ESLint, Go lint, exact-base package-version checks, documentation
links, third-party notices, generated fixture check and production build passed.
Production was rebuilt after final product corrections, before later
test/evidence-only edits. The fixture is629467 bytes, including genuine
single- and two-action preview GLBs; the two-action GLB stays194116 bytes,
SHA256 `67f994e45bf233c105888a5abdac65226fb1f3ae0d68b75f30866b09dd7efc8a`.

Full daemon-backed client suite passed:567 files,8240 tests passed and32
explicit skips (413.40s), using the immutable CLI above and two test forks.
The standard complete browser suite passed1148 cases with5 explicit skips
and0 failures in13.7min. Its separate timing project measured11.2ms per
roster title frame against a30ms ceiling. The full Rust workspace suite passed
5233 tests with0 failures and51 explicit ignores across171 test/doc suites,
using a Go relay freshly built from this tree. Both workspace and Tauri
format checks and both all-target/all-feature Clippy checks passed. The Tauri
check retains the expected warning that its empty development sidecar placeholder
is unsuitable for packaging; this validation used the separately rebuilt real
CLI above and makes no packaged-installer claim. The shared native target was
narrowly cleaned for `cadred` and `cadre-protocol` before this final batch; no
product source was changed to accommodate cross-worktree cached artifacts.

The final test/evidence follow-up received a fresh ephemeral inline Codex
review, which returned `[]`. It reviewed the supplied screenshot helper and
evidence edits, with actual client counts and PNG dimensions; it did not
run tests or inspect images. The first launch refused the untrusted temporary
working directory before review; the corrected fresh invocation explicitly
skipped the repository check and retained tool restrictions. Author review
triaged no further findings. Full transcript remains in the task-local log;
the returned result is retained in [final evidence review](./final-evidence-review.txt).
