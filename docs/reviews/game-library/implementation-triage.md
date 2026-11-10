# Independent implementation review triage

Claude was unavailable during the earlier design review (503/no available accounts). A fresh
Codex CLI reviewed the implementation inline without filesystem/tools, including the full
plan, plugin model, host actions/store, native scanner/root resolution and runtime diff.
Review output: `/tmp/zero-library-implementation-review.txt`.

1. **Final metadata failure journal: confirmed and fixed.** The file-write catch excluded
   final library persistence. The catch now spans writes and finalization. Operation IDs
   fence failure recording; a fresh revision read preserves unrelated metadata and refuses
   to replace another operation. Permanent storage failure can only retain the previously
   durable writing/path record, which the UI already describes as interrupted or running.
   Regression observed `writing` instead of `failed` before the fix, then passes afterward.
2. **Registration may finish after cancellation: rejected as a rollback requirement.**
   Open explicitly authorizes non-destructive project registration. The native command
   cannot be unsent after dispatch, and rolling it back could remove a registration shared
   with another window/session. Host checks immediately before registration and after its
   reply fence draft mutation; no inference starts. Existing G11 handover uses this same
   boundary. Clarified design and user limitations that an authorized in-flight registration
   can remain after closing the frame or changing connection. This is not transactional
   cancellation of a command already sent to the daemon.
3. **Immediate-child metadata error aborts scan: confirmed and fixed.** Both discovery
   passes now mark incomplete and continue on file-type errors. Ancestor configuration
   stat errors also mark incomplete. A deterministic injected permission failure checks
   that other recognized candidates are retained. All four native scanner cases passed;
   removing the first-pass incomplete flag makes this case fail at its assertion.
4. **Invalid preview kind defaults to adoption: confirmed and fixed.** Only explicit
   `starter`, `adopt` and `open` are accepted, before native inspection. Regressions for
   missing, unknown and non-string kinds all failed before the fix.

A second fresh inline Codex pass reviewed the corrections, model, view, styles and all
four original starter templates (`/tmp/zero-library-ui-corrections-review.txt`):

5. **Another creation erases the recovery record: confirmed and fixed.** Creation/adoption
   that would write into another path now refuses while an unresolved record exists. The
   retained folder can be inspected and explicitly adopted/restored first; other library
   edits/opening remain available. Its path is never silently replaced. Regression failed
   before the guard and passes afterward.
6. **Cover response metadata mismatch: rejected against the bridge boundary.**
   `pluginBridge.ts` documents the frame-facing format at line527 and returns
   `{ ...result.metadata, bytes: copy.buffer }` at line572. Host unit assertions inspect
   the internal result; the real frame correctly reads the flattened MIME field.
7. **Prototype-property game ID loses covers: confirmed and fixed.** Accepted IDs are
   preserved, with own-property lookups and computed object properties for cover storage.
   This retains `__proto__` as data through structured clone/IndexedDB rather than invoking
   an inherited setter. Regression failed first on inherited absent-cover lookup.

Full Go registry validation also caught invalid initial manifest icon vocabulary
(`folder`/`blue`). Corrected it to the protocol's existing `library`/`sky` and rebuilt
plugin packages; this was a confirmed suite failure, not a new schema extension.

A final fresh inline correction review returned no further visible defects
(`/tmp/zero-library-final-corrections-review.txt`). It covered the recovery guard,
CAS/token failure recording, own-property cover map, and corrected manifest icon.

Self-review of the recovery guard found that an externally removed/moved folder could
otherwise leave creation blocked. Added an explicit metadata-only **Dismiss notice and
keep files** action, fenced by revision plus operation ID/path. It never touches files;
the notice/path is forgotten only at the user's explicit request. A targeted mutation
checks that omitting this action fails its real-filesystem regression.

Fresh inline review of the final dismissal action found no visible defects
(`/tmp/zero-library-dismiss-review.txt`). Dismissal also consumes its old review token
and clears the displayed review/trust selection, so retry requires a fresh inspection.

A fresh final inline native review covered the regenerated Rust additions, protocol
definitions, host wiring, scanner and extracted registry-root resolution
(`/tmp/zero-library-native-review.txt`). It found no further visible defects. Native
owner-gate and scanner mutations both failed at the expected assertions, with source
restored before the green rerun and CLI build. The reviewer ran no commands or tests.
