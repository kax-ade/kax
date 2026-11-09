# Review triage

Fresh inline Codex design review: no visible defects. Claude was unavailable (timed out in contemporaneous independent review); fresh Codex sessions are the documented fallback.

Implementation self-review preceded fresh independent inline Codex review. Both findings confirmed against source and reproduced before fixes:

- P1, late custody: the prior before/after predicate permitted access to leave and return while the dialog remained open. Production now subscribes to the store and permanently cancels this request on any observed loss of local context or write access. Native dialog cleanup remains separately latched. Two new tests fail before the fix and pass after it.
- P2, early controls: querying chooser availability before the frame bridge handshake could leave it disabled. The query now awaits initialization and checks disposal/open state. New regression fails before the fix and passes after it.

No findings were discarded. Three earlier regression mutants (late predicate, bundle conversion, panel assignment) were killed; all guards restored. Native physical dialog selection is not automated; the browser scenario explicitly injects a dialog double into the actual host handler.

Fresh independent follow-up on the actual optional-subscription type seam found no remaining visible defects. The production guard requires synchronous subscription support; hosts with getState alone stay manual-only. All reported findings were confirmed and fixed; none rejected.

The final browser-evidence review requested proof for plugin freshness because the pasted browser logs showed only package reuse. The earlier successful in-worktree package-build log and its sequential runner establish the build before final production/client checks; tracked plugin sources remain identical to the pinned commit and predate that build. The documentation now states this provenance and explicitly says reuse checks completeness only. This was a confirmed evidence-context omission, with no product-code correction required. The completed browser and isolated timing totals matched the raw logs.
