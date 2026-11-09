# Independent review and triage

The implementer reviewed the source and diff first. Claude did not respond during a bounded availability probe; its owned probe process was stopped. A fresh Codex CLI session reviewed the inline artifact without tools or filesystem access. Transcript trailing whitespace was normalized for repository hygiene. Full supplied material and findings are in [independent-review.txt](./independent-review.txt) and [independent-followup.txt](./independent-followup.txt). These reviews establish only what is visible in the supplied text.

Initial findings:

1. Partially rejected: an animation callback cannot run between synchronous `act()` render and the synchronous handler pause, because JavaScript runs the handler to completion. Confirmed secondary clock issue fixed by aligning elapsed time when marking; correction fields are copied before await. Busy controls cannot navigate or mutate the submitted context.
2. Confirmed: move navigation discarded unsent notes/marks. Per-move drafts now retain notes, selected frame and marks; busy tiles are disabled and guarded.
3. Confirmed: sparse bounds missed brief moves and part swaps. Shared conservative hierarchy discs cover every key interpolation interval, rotation and possible part, with bounded key work. Their deliberately looser fit is the tradeoff. Part stretch does not propagate to child joints.
4. Confirmed: aggregate dial products were unbounded. Combined factors must stay within ±16; hierarchy and picture coordinates stay within ±100 million. Service validation runs on loaded, proposed-save and correction-preview values, and browser candidates share the envelope checks.
5. Confirmed: image decode cancellation could still request the next picture. Generation checks now precede every resource/chunk request and immediately follow decode; temporary images are released on decode cancellation and Blob URLs are revoked.
6. Confirmed: invalid previews could be committed before all bounds completed. Candidate values and every canvas bound are validated before an atomic local commit; rejected values revert their inputs.
7. Confirmed: short terminal frame seconds disagreed with the evaluated pose. A one-shot terminal frame reports its exact held endpoint; a loop terminal frame reports zero. Service correction time and browser drawing/counter use the same helper.

Six new regressions failed before these fixes and then passed. The initial clock-race rejection was independently accepted in follow-up review.

Follow-up findings, all confirmed:

1. A 25th accumulated change exceeded the service limit: the browser now refuses it before draft mutation. Returning a dial to its loaded value removes that change, and prior changes remain savable.
2. Playback could retain a mark on a later frame: Play clears the prior mark. The guard was falsified with a removed-invalidation mutant.
3. Stored marks could outlive changed tuning/fit: accepted tuning changes and resets invalidate current and inactive marks while preserving correction notes.
4. A save could mutate disk before discovering an oversized response: the service now validates the full prospective snapshot size before atomic replacement. A 48 KiB boundary regression checks that refusal leaves original bytes unchanged.

The latter four cases were verified red/green (the Play regression required a corrected DOM fixture locator and then an explicit failing mutant). No finding was silently dropped.

Further exact-source inspection found a compatibility defect the earlier fixture and reviews missed: the original things file and named moves use keyed objects. The parser now reads those directly alongside Cadre arrays/wrappers, and the procedural fixture uses the original keyed shape. A regression failed before the correction and passed afterward; array compatibility and conflicting IDs are also checked. A fresh independent inline pass found no specific defects in this correction; [full transcript](./independent-keyed-format.txt). No source rewrite or conversion is required before playback. Named starts allow the source contract’s 200 characters.
