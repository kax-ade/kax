# G27 independent review and triage

The implementer reviewed the design and source before each independent pass. A Claude
probe with tools disabled timed out without usable output. Fresh inline Codex sessions
were used as the documented fallback; they received the artifacts inline and ran no tools.
Their conclusions are limited to those supplied artifacts. No reviewer claim was accepted
without checking the source.

The initial source pass reported seven findings, all confirmed:

1. Closure checked history separately from the editor mutation, racing an import start.
   Result transitions and closure now serialize together. A durable result tombstone
   precedes editor closure and prevents new imports even if the editor write fails.
   Regression coverage includes import/closure ordering and explicit crash-retry recovery.
2. Feed pagination repeatedly loaded each full retained document and rebuilt all rows.
   Availability now uses metadata. Continuations reuse one bounded metadata snapshot;
   native mutations invalidate it and page zero always refreshes filesystem metadata.
3. The studio could not close a missing result receipt. Explicit per-save inspection now
   records absence, and closure rereads and compares the exact inspected state. Missing
   evidence never asserts success. A plugin regression covers closure without deletion.
4. Successful binding had only a transient notice. Native receipt history now reconciles
   the exact Game Design journal and retains its matched history identity/outcome;
   ambiguous, missing or prepared evidence stays uncertain. It records a historical
   outcome rather than claiming the current thing still uses the asset.
5. Export inspection also authorized post-import closure. Export report review and
   outcome inspection are separate. Outcome inspection is keyed to the full receipt;
   import/binding changes invalidate it. A mutation removing that comparison made the
   host regression fail, after which the implementation was restored.
6. Losing permission aborted polling permanently. React now subscribes to exact-context
   authorization, clears the old lifetime and starts a fresh one when permission returns.
   A regression covers revoke/regain without prop changes.
7. Initial feed errors disappeared when there were no rows. The error state now renders
   independently of nonempty evidence. A regression covers initial service failure.

The follow-up source pass reported two additional findings, both confirmed:

1. The missing-metadata closure branch preceded the in-memory active import check. The
   guard now runs before that branch and also covers pending binding attempts. A native
   regression removes metadata during an import and verifies closure/cleanup stay blocked.
2. The native receipt fingerprint omitted the imported integrity added by history. The
   same inspection-view helper now computes history and closure fingerprints, including
   current imported integrity. A regression deletes an imported asset after inspection
   and verifies closure requires another explicit inspection.

The implementer's follow-up also identified the interval between import completion and
`model.replace` completion. A durable boot/intent/phase record plus exact binding-end
acknowledgement now protects that interval, including cleanup and lost acknowledgements.
Native recovery and host ordering regressions cover this contract.

Local full review inputs/outputs and mutation evidence are retained under
`/tmp/cadre-blender-save-cards-*`. Final validation and final independent-pass outcome
are recorded separately before draft publication. No merge or production publication is
part of this slice.

A further independent pass reported five findings. Four were confirmed and fixed:

1. A history-visible intent alone could acknowledge a binding from another tab. Settlement
   now requires an independently random, ephemeral token plus the original authenticated
   scope and generation. The token is returned only to that host attempt, never persisted
   in the receipt/history or sent to a plugin frame. Original chat custody remains required.
2. Matching only paths/digests could attribute an earlier binding to a later identical
   export. Game Design now retains the exact native result and binding-intent UUID pair
   in its prepared/applied journal, and native reconciliation requires both to match.
3. The independent pending-binding map did not cover all cleanup/retention paths. It now
   participates in the shared binding-active predicate used throughout those guards,
   including readable pre-intent metadata restored while an attempt remains pending.
4. Studio editor history still read full documents despite the save-feed fix. History now
   uses the same document metadata availability check; export still verifies actual bytes.

The fifth finding claimed recovery required a valid Blender executable. It was rejected
against `BlenderPrograms`: `ready` means initial discovery settled, becomes true on both
success and failure, and remains true when a remembered executable is missing/changed.
`programs.busy` only serializes current discovery/selection. A plugin counterexample uses
an unavailable remembered executable and verifies discovery, exact missing-receipt inspection
and closure work without any Blender probe/export. No source change was needed for that claim.

The final focused independent pass received the concrete acknowledgement-token/scope,
exact journal UUID correlation, shared inspection fingerprints, independent pending guards
and metadata-history fixes, plus surrounding source. It returned `[]` (no specific defect
visible in the supplied artifacts). Input/output are
`/tmp/cadre-blender-save-cards-settlement-review-input.txt` and
`/tmp/cadre-blender-save-cards-settlement-review.txt`. This is a text review, not evidence
that any test, browser interaction or Blender process succeeded.

After draft publication, a fresh inline Codex pass reviewed the compatibility fixture adjustment.
It identified two concrete issues: the fixture had registered the read-only `blender.editor.saves`
method with `requiresWrite: true`, and its one-row response ignored cursor input. Both were
confirmed and fixed: saves are now read-authorized, and the fixture validates generation/offset,
returning the row only on page zero. TypeScript typecheck passed after the correction. The review
was limited to this fixture hunk and did not replace the broader source review.
