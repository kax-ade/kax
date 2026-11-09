# Rewind file checkpoints integration, November 9, 2026

Author43cdc23 was integrated onto mainee817dd8 in an isolated worktree.
Conflicts preserve existing rewind uncertainty, delivery attribution, context
fencing and recovery. Schema artifacts were regenerated from Zod; the measured
initial census was650 definitions and710 Rust types, including the Go embedded
copy. Japanese catalog keys were added. Current-main integration is recorded below.

Self-review preceded fresh inline Codex CLI native and client reviews because
Claude was unavailable. Each finding was checked against the actual source.
The reviewers ran no tools/tests or inspected other callers; their clean
followups mean only that no defect remained visible in the supplied artifacts.

Eight UI findings were confirmed and fixed: stale actionable previews after
failed refresh; changed selections reused under a lost-reply operation ID;
confirmation leaking across identities; uncertain results claiming files were
kept; suspended-source reconciliation refusal; old dialogs closing replacement
dialogs; access revoked during persistence still dispatching; and late discard
mutating a replacement draft/workspace. The dialog is keyed, saved selection and
version remain frozen, confirmation is identity-bound, and dispatch/completion
recheck their original scope. Initial regressions failed4 cases with34 passing;
followup2 failed with38 passing; access/discard4 failed with40 passing. The
corrected combined UI/controller suite passed59 again on the current tree.
The last UI reviewer found no concrete remaining defect. Retry-token hydration
was not ledger corruption: owner/source/operation lookup intentionally precedes
argument validation. Tokens are nevertheless retained now.

Native findings and their corrections were verified in actual Linux containers,
not inferred from Unix-only source compiling on Windows:

- Deterministic partial staging resumes only an exact desired-byte prefix;
  unrelated staging bytes are retained. Complete read-only stages sync through
  read-only descriptors rather than requiring new write access.
- Fingerprints include ordinary modes, owner and group. Staging begins0600,
  retains ownership and ordinary permissions, and refuses unsupported ACLs,
  extended attributes and special bits. Missing parent directories now disable
  restoration instead of recreating unknown access settings.
- Synced staging, parent directory entries, displaced originals and journal
  completion establish the implemented durability order. Recovery after rename
  also syncs the backup and directory. Store/blob directory creation now syncs
  ancestry; the earlier stronger claim that a completed snapshot could lose its
  blobs was not established, because final metadata saving already synced store.
- Parent/root identity and access are rechecked around mutations and completion.
  Same-user relocation between the final check and syscall remains documented.
  Configured daemon state-directory ancestry is trusted administrative input;
  it is not supplied by a project. Foreign-owned storage is refused before chmod.
- Serialized transaction threads keep synchronous filesystem calls off Tokio
  workers and retain serialization/admission after caller cancellation. Nested
  Tokio block_on and nested filesystem-pool starvation were both found during
  correction and fixed. Synchronous walk authorization uses futures::executor.
- Stored metadata/blobs use bounded nofollow/nonblocking regular-file reads.
  Oversized history writes preserve the prior readable document. Before any
  project mutation, a completed journal is checked against both the8MiB document
  and64MiB aggregate metadata bounds so completion growth cannot strand a restore.
- Writer alias canonicalization runs outside the manager state lock; the writer
  snapshot is revalidated after it. Admission retains its actual root guard.
  Managed launches wait and new chat input is briefly refused globally, including
  other folders, while restoration runs; current user documentation states this.

Regression evidence is retained, including failed intermediate corrections.
The first Linux additions failed3 cases with25 passing, then28 passed. Subsequent
durability/custody/ACL tests failed4 with29 passing, then33 passed. Ownership and
single-worker additions failed2 with33 passing. A first correction exposed a
nested Tokio runtime panic:1 passed and34 failed. The dedicated-thread correction
then passed33 with2 backup-sync assertions failing; fixing those passed35.
Storage/FIFO/missing-parent/special-bit regressions failed4 with35 passing, then39
passed. Read-only retry and oversized-history tests each failed as UID65534.
The corrected tree passed41 tests as root and39 as UID65534, with2 CAP_CHOWN cases
explicitly skipped only in that unprivileged run. The completion-capacity case
then failed at the observed first-file mutation and passed after preflight;
the latest root checkpoint suite passed42 and the final UID65534 run passed40
with the same2 privileged skips. Aggregate64MiB completion exhaustion
is checked by the shared helper but has no separate capacity regression.
Linux admission passed4, including a real symlink alias. The global-input guard
was falsified with1 failure/2 passing on Windows and restored3 passing.

Latest exact-source macOS target Clippy passed using real filesystem/protocol
dependencies and composition stubs. This caught and corrected Darwin mode-width
differences. No macOS runtime validation is claimed. The final Linux Clippy passed,
as did the latest Windows admission3 cases and Linux admission4. The final
independent journal correction and report reviews found no concrete defect.
Pure UI tests omit native global setup and do not establish native integration.
No paid inference, actual provider chats, registry publication or credentials
were used.

Current maindb40b9eb integrated with only3 schema census conflicts; regeneration
measured658 definitions and718 Rust types. The merged plugin checkout is dbe264cc.
Workspace typecheck, ESLint, Go lint, and production build passed. Exacl's notice
was regenerated after the notices check correctly refused stale output. Go with
the review Postgres failed only the recurring loadgen zero-median assertion;
the aggregate stays red. Native checkpoint/backend and dialog source were
unchanged by this merge. The integration review's single Unicode hypothesis was
rejected: pinned Zod4.6 measures code points, and the existing provider-account
supplementary-character test plus divergence suite passed all8 cases. A custom
scalar refinement would have added needless schema drift.

Final current-main verification:

- Full native workspace with the real relay:5261 passed,1 uninstall-purge
  failure,59 ignored. The failure reported that the stopped daemon PID was still
  running when purge checked it. The unchanged direct uninstall executable then
  passed9 cases; this is a rerun, not a correction or a green aggregate.
- Fresh own CLI build and both workspace/Tauri Rust lint floors passed. All
  three lint commands, workspace typecheck, production build and notices passed.
- Other workspace commands:23 passed and5 failed in UI Studio, Asset Studio,
  Gear Zero Sync, Godot Play and Perforce. Go/Postgres failed the loadgen
  zero-median assertion. Documentation links reported149 anchor failures.
- Client:8379 passed,32 skipped; the macOS icon helper parser failed on Windows,
  and main.test.ts emitted8 teardown errors. The aggregate remains red.
- Focused rewind browser:8 passed. All8 fresh390/1280 PNGs were actually
  inspected; file selection, uncertain delivery, drafts and storage errors fit.
- Full browser:1195 passed,10 plugin-related timeouts,1 intentional CSP skip,
  2 not run. All20 cases in the five affected plugin spec files passed with one
  worker, including the blocked serial restore case. The unrun timing case
  separately passed with one worker at19.1ms/title-frame against30ms. The original aggregate
  remains red; every failed and unrun case has explicit rerun coverage.
- The development desktop and daemon were restarted from
  review/rewind-file-checkpoints after the old daemon reported0 active sessions.
  The new daemon also reported0 and the desktop launched from this checkout.
  The existing unavailable local API remains a separate runtime limitation.

Final report review found no numerical contradictions. Its timing-worker
hypothesis was rejected against the actual log (1 test using1 worker).
Failure-provenance wording was narrowed to observed package names/counts rather
than relying on baseline history not included in that review's inline material.
