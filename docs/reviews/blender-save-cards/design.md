# Blender save events in their original chat

## Source and gap

Reference source is Gear Zero desktop `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`.
`src/main/core/toolbox-plugins/program-window.ts` watches the retained document,
settles changes for two seconds and watches for twelve hours, including resumed
windows. `service.ts` appends `blender_saved` to `threadForGame(project)`.
`chat-entries.ts` retains the events and supersedes an older waiting card for
the same document. `BlenderJobCard.tsx` offers explicit Put back and Not now.
The new Cadre save cards retain bounded historical `.blend` bytes for explicit
review; the source app itself only records the save event and path.

The exact Cadre base is core `68040724ff4bbae4101b12ebeda42571602fea3c`
(draft #1664), plugin `3168a9896fe342d614b4890f27243255df059503` (#82),
including retained editing #1661. Native polling currently advances one latest
revision and the studio shows that latest state. It has no durable per-save
chat record or original-chat custody. The daemon's session-event ring is
bounded and does not replace durable vendor history; save evidence must have
its own persisted records rather than be forged into an agent transcript.

## Behavior

1. A settled native save atomically updates the editor revision and appends an
   immutable event identity, revision, digest and timestamp to its native
   receipt. Status and explicit reviewed-result/outcome references are mutable.
   It never runs Blender, exports, changes a game, or sends agent input.
2. A newer waiting event supersedes the previous waiting event of that editor.
   Dismissed and completed events remain evidence. Keep the latest 256 events
   per editor, with an explicit retained-event count/older-event count. Evict
   only terminal or superseded events; active export/recovery references are
   pinned. Refuse further review operations when their bounded slots are full.
   This is bounded evidence retention, not an unlimited chat archive.
3. Creation atomically binds the initiating authenticated session in native
   editor metadata. The frame cannot provide a different chat ID. Reopening
   elsewhere preserves that binding. Existing and project-only editors remain
   unbound until an explicit action from an authorized same-root/game session.
   Binding is a native compare-and-swap from null, with one concurrent winner;
   a loser reads the established binding. Reopening cannot implicitly bind an
   existing project-only editor. Binding does not follow the active chat.
4. An owner-authorized, paged native save feed reloads after app/daemon restart.
   The host renders its cards inside the original session's transcript scroll
   area, with time, revision, thing and original source. These are local editor
   evidence cards, outside the vendor conversation and agent input. Project-only
   evidence remains in the studio until explicitly bound or reviewed there.
5. Review explicitly resolves the selected save event and checks its exact
   editor/game/thing/original model custody. New events retain an owner-only
   `.blend` snapshot with exact size and SHA-256; export reads and verifies that
   snapshot, even after the live document moves. Legacy events without bytes are
   still readable and dismissible, but an older legacy event is refused rather
   than mapped to a newer document. A fresh confirmed export uses the existing
   native private-copy conversion and immutable export receipt. The reviewed
   digest and geometry report are shown before a separate Put reviewed edits back
   action.
6. Put back uses the existing reviewed export, actual import integrity,
   original-source check, non-Final thing and values/version CAS. A successful
   binding is shown on the matching save/export record; explicitly closing the inspected
   review releases its bounded slot and records the authoritative result state. Closing
   does not assert game binding succeeded. A committed import
   followed by binding failure remains explicit recovery evidence. A newer
   waiting save is not settled by an older export. Not now dismisses only the
   selected event. Neither action types or sends a prompt.

## Implementation boundaries

- Extend retained-editor native receipts and scene-assets routing. Preserve
  existing owner-only local Mac authorization, stable root identity, plugin
  enablement, lifecycle cleanup and twelve-hour watch behavior.
- Use existing plugin RPC envelopes; no new generic vendor-transcript event or
  arbitrary chat writer. Derive chat IDs from authorized call context.
- Add narrowly typed host save-feed/action code and transcript card rendering.
  Confirmed calls recheck identity and permission after awaits and cancel when
  their original chat/context is replaced. No active-selection fallback.
- Let 3D Asset Studio retain session anchors when opened from a chat, while
  preserving project-only entry points. Version 0.8.0 is reserved for this slice;
  the separate program-picker successor uses 0.7.0.
- The studio adds explicit unbound-event/chat binding and retained event views.
  Root owns installer/picker files; this slice does not change those workflows.

## Verification

Native regressions cover atomic event/revision recording, duplicate settling,
restart, bounded retention, superseding, exact session/root/game/model custody,
explicit unbound binding, dismissal and older-export/newer-save separation.
Host/component regressions cover no active-chat fallback, no agent Send,
confirmation, current-document labeling and navigation/permission changes.
Meaningful guards are removed to demonstrate failures before restoration.

Use actual official Blender for save/export evidence when the coordinated
native lease is granted. Render normal and narrow chat/studio cases, preserve
production captures before source-harness sweeps, and inspect the PNGs. Complete
repository local floors under coordinated Cargo/browser/Postgres leases, with
an immutable exact CLI and native input manifest. Review supplied artifacts in
a fresh independent session; triage each finding and retain validation limits.

G09 is deferred and G30 OAuth is excluded. No merge, automerge, registry
publication, provider/account write, or automatic agent Send is authorized.

## State, recovery and lifetime contracts

- Each event is waiting, superseded, dismissed, reviewing, reviewed or completed.
  Only waiting can begin review or be dismissed. Beginning review freezes the
  selected event ID and the current settled document digest; a subsequent save
  creates a distinct waiting event and cannot be completed by this review.
  Superseded/dismissed/completed observations are read-only. Reviewed exports
  keep their immutable correlation even if newer saves arrive.
- Native `Results.begin` precedes export execution; the save event retains that
  result ID before conversion. Successful finish stores the same save ID in the
  immutable export report. A failed or interrupted conversion stays explicit;
  no automatic rerun occurs. Existing `importing` attempt IDs, `imported`
  integrity receipts and `bindIntent` ordering remain the import/reconciliation
  authority. A lost acknowledgement remains uncertain and must be inspected,
  never represented as a safe failed import or automatically repeated.
- Watch expiration only stops observations; it deletes neither document nor
  metadata. Explicit Forget editor deletes its private document and event
  metadata together, after wording that explains the local chat cards disappear.
  Export/import recovery receipts remain in their existing separate store.
  Missing documents render an unavailable state with export disabled.
- Feed pages are a full native snapshot with a generation fingerprint and stable
  editor/event IDs. The client fetches all bounded pages each refresh; if the
  generation changes between pages it discards the partial snapshot and starts
  again. This carries dismissals/completion as well as appends and retention gaps.

- The event retains `reviewedVersion` when review begins, even if conversion fails before
  publishing a report. This records the captured current-document digest separately from
  the observed save digest. Failed/interrupted reviews remain pinned until explicit
  inspection/closure. Native closure reads the correlated durable result state and refuses
  running exports/imports. A missing/forgotten result is labeled as missing, never success.
- `Results.fail` changes only a running receipt from the current boot. A failure publishing
  the second store's acknowledgement after `Results.finish` cannot delete a ready payload.

## Independent design review and triage

A fresh inline Codex session reviewed the design before implementation. All six findings
were confirmed: atomic origin binding versus reopening, durable cross-store export/import
correlation, cleanup versus evidence lifetime, recovery retention pins, selected-event versus
current-document state, and paging invalidation on mutable statuses. The contracts above
address each. Input and full output are retained locally in
`/tmp/cadre-blender-save-cards-design-review-input.txt` and
`/tmp/cadre-blender-save-cards-design-review.txt`. This review was limited to supplied text.

## Closure and binding reconciliation refinements

Result transitions and save-review closure share the native result mutex. Closing first
publishes a durable `reviewClosure` tombstone, then updates the editor event. The tombstone
refuses further restores/import starts even if the editor write fails; explicit inspection
and retry can finish the editor update. Closure compares a native fingerprint of the current
inspection view, including imported asset integrity and binding acknowledgement state.
An actually missing receipt has an explicit inspection value; damaged metadata is an error.
In-memory imports and binding attempts remain protected even when their metadata disappears.

Put back retains a boot-scoped binding intent until an exact acknowledgement arrives after
the host's binding attempt settles. Settlement requires its original authenticated scope and
generation plus an ephemeral random token returned only to that host; it is never in
receipt history. Current attempts block closure and cleanup. A lost host
or acknowledgement requires daemon restart and explicit recovery inspection; restart never
replays the attempt. Native history reconciles imported results against the bounded, fixed
Game Design journal, matching the exact result/intent UUID pair, game, thing, original path/version, imported
path/digest and output path/digest. One matching applied/prepared/rolled-back journal entry becomes durable
historical outcome evidence. Missing, ambiguous, unreadable or conflicting evidence remains
uncertain. This is a retained game-history outcome, not a claim about the thing's current
binding. It never trusts a frame-provided success flag.

Each feed's first page constructs a fresh bounded metadata snapshot. Continuation pages
reuse one bounded cache, keyed by authenticated root/chat and filters. Native editor
mutations and cleanup invalidate the cache; replacing it with another query is detected by
the generation check. Availability uses document metadata, never document contents. This
avoids rebuilding and hashing all retained rows, or reading large Blender documents, for
every continuation page.
