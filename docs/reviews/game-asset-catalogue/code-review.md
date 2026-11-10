# G22 independent code review and triage

The implementer reviewed the completed storage, service, host and view changes first. Claude
review was attempted but returned HTTP 503 “No available accounts”. A fresh Codex session was
used as the documented fallback, with concrete source pasted inline and explicit instructions
not to access files or run commands. A large high-effort pass did not complete and was stopped;
two smaller low-effort passes produced the findings below. These passes establish only what was
visible in the pasted artifacts; the reviewer ran no tests and did not inspect unseen callers.

## Storage and host pass

Artifact: catalogue service/storage, source-preserving DesignStore boundary, service dispatch,
host bridge and relevant tests. Output retained locally in `/tmp/zero-catalogue-review-low.txt`.
All five findings were confirmed against source; none were discarded.

1. **P1, catalogue.mjs/importChunk: undersized parts could exhaust the receipt.** Require exactly
   min(24 KiB, remaining) and reject before writing when the 256-part bound is reached. Added
   small-chunk refusal and maximum 4 MiB round-trip regressions.
2. **P2, catalogue.mjs/importFinish: accepted parts lacked durable integrity.** Persist size and
   SHA-256 per accepted chunk, validate receipt shape, and recheck every part before publication.
   Added same-size tampering regression; existing hardlink and interrupted-part cases remain.
   Receipt allowance increased to 32 KiB so all parts of a 4 MiB import fit; quota accounting follows.
3. **P2, catalogue.mjs/scan: ordinary relative and glTF references were missed.** Recognize literal
   ./ and source-relative ../ paths, plus glTF resources. Added concrete source and model fixtures. Self-review additionally caught missing public asset
   browser URL aliases; a new red/green regression covers bare, dot-relative and root URL forms.
4. **P2, catalogue.mjs/edit: equivalent direct/look bindings could not update.** Update both when
   an adopted row declares both equivalently, preserving unrelated look fields. Added regression.
5. **P2, catalogue.mjs/request: references beyond the shelf escaped freshness checks.** Capture
   each requirement reference independently, cache bounded reads (128 / 64 MiB), and revalidate
   every selected reference. Added changed 33rd-reference regression and visible error warnings.

## View pass

Artifact: catalogue view/model/browser, view tests, host bridge and service contract explanation.
Output retained locally in `/tmp/zero-catalogue-ui-review-result.txt`. The reviewer noted that
unseen host support implementations could not be established from this material; the host unit
and daemon/browser tests cover them separately. All four findings were confirmed and fixed.

1. **P1, catalogue-view.ts/Open folder: failed loads discarded work.** Fully load the candidate
   game before committing the switch or clearing drafts/selection/request/import. Regression
   confirms a refused candidate preserves current draft, selection, request and subsequent scope.
2. **P1, renderDraft/Use latest baseline: rebase crossed game identity.** Refuse replacement IDs
   while keeping the original draft and CAS identity. Regression checks retained original values.
3. **P2, reload/renderFile: stale preview URLs survived refresh/switch.** Revoke and clear cached
   previews after successful snapshot load and folder switch; dispose still revokes. Regression
   opens the same path again and confirms old previews disappear.
4. **P2, showPreview: metadata changed between chunks.** Require safe integral bounded offsets
   and totals, requested/stable version, stable total/MIME, supported image MIME and bounded
   base64. Regressions reject version/total/MIME changes and NaN/fractional totals.

The four view guards were independently removed temporarily and their named regressions failed;
the original code was restored before verification. Prior storage CAS, Final exclusion, chunk
ordering and collision guards were likewise falsified. Final verification is recorded separately.

## Additional implementer review

Clearing an adopted `state: final` or `state: placeholder` had assigned `state: made` even for a
missing file. The save now removes the superseded state declaration and retains the explicit
false flag, without inventing availability. A regression for both original states failed before
the correction and passes afterwards, preserving unknown row fields. A final independent inline
pass was requested over all view corrections and these scanner/state changes. It stalled on API
reconnection for over five minutes and was stopped; it produced no findings and is not counted as
a completed review. The two earlier completed passes above remain the independent review.
