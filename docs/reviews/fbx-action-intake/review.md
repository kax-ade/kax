# FBX intake implementation review

Recorded 2026-11-09. The implementation now covers bounded binary-FBX intake,
isolated conversion, checked texture snapshots, independent output validation,
immutable GLB publication and retained-source history. This record preserves
the design review and subsequent implementation findings. Final validation
is recorded separately in [validation.md](./validation.md).

## Review route and scope

The implementer reviewed first. Claude was unavailable during earlier
design/code review attempts in this session (45-second timeouts), so fresh
Codex sessions reviewed inline artifacts. Reviewers received pasted material,
were instructed not to use tools or read files, and ran no tests. Their clean
results apply only to that supplied text, not uninspected callers, fixture
bytes, browser behavior or the repository as a whole.

The first default-effort design attempt timed out after 120 seconds without
findings. A fresh low-effort retry returned `[]`. The scanner review also had
an approximately six-minute high-effort attempt with no verdict before a
successful fresh low-effort review and focused follow-ups. These timeouts are
not counted as successful reviews. Detailed scanner findings, rejected
attrName claim, finite limits, source hashes and mutation evidence are in
[preflight-review.md](./preflight-review.md).

## Implementation findings and triage

The exact returned implementation findings are preserved byte-for-byte:
[initial code review](./code-review.txt),
[correction review](./correction-review.txt),
[retained-byte hash review](./hash-review.txt), and
[canonical-path correction review](./canonical-review.txt).

| Finding | Triage and resulting behavior |
| --- | --- |
| Code review, P1: implicit zero-filled integer GLB accessors bypass decoded allocation budgets. | **Confirmed and fixed.** `outputModel` in [model-fbx.mjs](../../../plugins/game-design/model-fbx.mjs) independently caps aggregate accessor materialization and repeated mesh/clip references at 8 MiB, including integer and implicit accessors. |
| Code review, P1: repeated texture requests can start unbounded concurrent decodes. | **Confirmed and fixed.** [fbx-images.mjs](../../../plugins/3d-previewer/fbx-images.mjs) shares pending decodes by checked Blob identity and reserves count/byte/pixel budgets before invoking the decoder; the [worker](../../../plugins/3d-previewer/fbx-converter.worker.mjs) uses that helper. |
| Code review, P1: geometry/skin/animation budgets apply only after expensive loader expansion. | **Confirmed and fixed.** `inspectFbx`/`preflight` now validate graph multiplicity, indices, per-corner expansion, skin influences and animation interpolation before FBXLoader runs. See the [scanner review](./preflight-review.md) for exact limits and falsified regressions. Post-conversion output checks remain additional checks. |
| Code review, P2: receipts imply conversion provenance without proving derivation. | **Limitation confirmed; disclosure accepted.** The receipt now explicitly records an unverified source association. A requirement to prove trusted derivation was **rejected as outside this design and architecture**; trusted provenance is intentionally not implemented. Details below. |
| Code review, P2: navigation can discard successful import acknowledgement. | **Confirmed and fixed through recovery.** [model-fbx.mjs](../../../plugins/game-design/model-fbx.mjs) retains content-addressed receipts and exposes read-only source history. [model-actions.ts](../../../plugins/3d-previewer/model-actions.ts) reloads that history when the source is selected, so a committed result can be recovered after navigation while invalidated tickets suppress stale UI updates. |
| Correction review, P2: retained opening does not enforce the recorded output version after history inspection. | **Confirmed and fixed at the actual byte read.** `verifyImportedModelBytes` in [threeDPreviewerBridge.ts](../../../packages/client/src/plugins/threeDPreviewerBridge.ts) hashes transferred retained-model bytes and compares them with the content-addressed filename. Replacement between history inspection and opening is refused. |
| Correction review, P2: negative animation-time assertion also passes when the attribute is absent. | **Confirmed and fixed in the assertion.** [plugin-fbx-intake.spec.ts](../../../packages/client/e2e/plugin-fbx-intake.spec.ts) requires a numeric time attribute, checks a finite initial value and polls for a later value greater than it. This correction alone is not evidence of a completed browser run. |
| Hash review, P2: a leading-slash alias skips retained-byte hashing. | **Confirmed and fixed.** The host passes the canonical fenced path relative to the workspace into verification, so accepted aliases of the same retained file receive the hash check. The subsequent canonical-path review returned `[]`. |

All seven actionable implementation/correction findings above were confirmed
and addressed. The receipt finding was addressed by explicit disclosure, not
by implementing trusted conversion provenance. The scanner's separate rejected
attrName claim remains documented with its exact Three.js ordering evidence in
the [preflight review](./preflight-review.md); it is not silently dropped.

## Receipt meaning

`importFbx` checks the current permitted source/resource snapshots and
independently validates the browser-supplied self-contained GLB. It records
their identities, converter label and output hash. Its receipt says:

```text
unverified source association; browser-supplied GLB independently validated
```

This is explicitly an **unverified source association**, not trusted derivation
or cryptographic proof that the output came from the selected FBX. An unrelated
valid GLB can satisfy independent output validation. Content-addressed receipts
and read-time hashing protect recorded identities and retained bytes; they do
not establish conversion provenance. This limitation is deliberate in the
[design](./design.md), rather than a promise deferred to an unrecorded check.

## Validation status at this checkpoint

The focused parser suite completed with 19/19 passes, including both authored
FBX fixtures; direct ESLint on the two parser files exited zero. Meaningful
guard mutants failed before restoration and the final focused suite passed;
the [preflight record](./preflight-review.md) identifies those logs and hashes.

The parent completed the production rebuild, full client suite (8,267 passing,
33 skipped, 569 files), repository ESLint and the six actual built-CSP cases
(Chromium 3/3 and WebKit 3/3) after the final case-alias and worker corrections.
Full Chromium regression and quiet timing were still running/pending at the
final inline evidence review; their results are recorded in
[validation.md](./validation.md), without treating earlier checkpoints as passes.

## Preserved design review

At the design-only checkpoint, the author self-reviewed and corrected four
omissions: exact sidecar texture version custody through import; explicit
ImageBitmap/OffscreenCanvas worker handling; bounded compressed decoder pushes
before output callbacks; and independent service validation of output image
budgets. The aggregate source/sidecar snapshot also fit the existing 4 MiB
transfer budget. The low-effort independent design retry returned `[]`; no
design finding was rejected or silently dropped. The exact returned result
remains [design-review.txt](./design-review.txt).

That historical review established no runtime implementation or passing
converter tests. Implementation, falsified regressions and actual
conversion/browser verification were still required at that point. The later
implementation and scanner reviews above preserve how those code-level gaps
were examined without rewriting the original result.

## Permanent result identities

These are the SHA-256 values of the four copied result files, matching their
task-local `/tmp/cadre-fbx-{code,correction,hash,canonical}-review-result.txt`
sources exactly:

```text
0f95980c5b0d2dfd455c5ece9a7c7a57af06167cf1fe95f5a8e727b079eb1e4b  code-review.txt
6ed9cdbb4e85cf6d1c82ab6aa2b6d38d3a51444d927c7e516ea678153b3bbfd8  correction-review.txt
70a88d1cfa606f311c1d1989548f87736a9d08163c321fcee0b02b80e9c7a259  hash-review.txt
4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945  canonical-review.txt
```

## Final worker/test/evidence correction review

After the author reread the final worker, packaging, scenario and browser test, a
fresh inline Codex pass reviewed those files and the current validation checkpoint.
It returned two documentation defects in [final correction review](./final-correction-review.txt):
the claim of no preview before confirmation was wrong because preview is intentionally
read-only and happens first; the claim that viewport layouts were asserted exceeded
the test's actual viewport runs/screenshots. Both were confirmed against the test.
Validation now says only import is confirmation-gated, theme is asserted, and layout
requires visual inspection. No product behavior changed. This review also remained
limited to supplied artifacts and did not run tests.

## Case aliases, worker lifetime and final evidence review

The later case-insensitive-filesystem bypass was confirmed and fixed, with six
observed-red real-bridge cases and a host filesystem premise check. See
[case-alias-review.md](./case-alias-review.md) for exact scope and rejected
unsupported platform claims.

Actual built WebKit conversion failed because the generated classic wrapper
revoked its Blob URL too early. Retaining the actual built worker URL through
termination isolated the cause; the product correction now owns that lifetime
and bundles source through Vite's public API. Eighteen focused cases, an
observed-red early-revocation mutant, self-review and a separate fresh inline
Codex review are recorded in [worker-lifetime-review.md](./worker-lifetime-review.md).

After self-review of the final converter, receiver, source helper, browser test
and evidence documents, another fresh inline Codex session returned `[]`,
preserved in [final-evidence-review.txt](./final-evidence-review.txt). It received
the completed build/client/lint/actual-built results and explicitly pending
full Chromium/timing status. It inspected only supplied text, ran no tests and
saw no screenshots. No findings were silently dropped; no code changed after
this pass. Later final-suite counts and publication metadata are factual
evidence updates rather than newly reviewed implementation behavior.
