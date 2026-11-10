# Spot comments and visible comparisons

Design for #1580 G19, dated 2026-11-06. This document does not describe a shipped
feature. G04's optional file restoration is separate work in #1603.

The reference is the documented Live/asset comment behavior in Gear Zero Desktop
at `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`; no reference implementation is copied.
This design builds on native preview custody (#1600), the pending G17 native
player and controls plugin
([plugin #37](https://github.com/Gear-for-games/gear-cadre-plugins/pull/37)), and
Cadre's existing image/model viewers.
Runtime integration waits for G17's published, reviewed head. The current working
G17 source was examined read-only; it is not imported into this branch.

## Product flow

In a running Game Preview, **Comment on a spot** captures the game surface shown
in that tab. The person chooses a point or rectangle on the still, writes a
comment, reviews the destination and evidence, and chooses **Prepare comment**.
The host places an unsent comment in the chosen chat's composer. Ordinary **Send**
is the only action that starts or queues an agent turn. Cancel, Escape and closing
the annotation retain already-saved drafts; they never send or silently replace
another composer draft. Unsaved edits prompt Save, Discard or Keep editing before
closing; Escape cannot silently discard them.

Before capturing or stopping, a host dialog explains that commenting will stop
this run, discard its live game state and require a fresh Play. Cancel leaves
the run alive. After confirmation, the initial implementation takes its still
and stops the native game before opening the annotation layer. It must confirm
teardown, or show stopping/failure instead of claiming the game is paused.
Generic game pause and exact resume require G18 engine support; a frozen picture
is not proof of paused game state. Capture failure leaves the run alive. Stop failure retains the valid still
in memory, reports uncertainty and offers Retry stop, Save still or Discard; no
annotation layer claims a successful freeze. Returning to play requires confirmed
live status. **Play again** explicitly starts a new capture/run and may reset game
state. It does not silently revive a stopped run or relabel old evidence.

**Keep recent frames** is explicit, off by default, and shows a recording indicator.
While enabled and the tab is visible, it samples only that native game surface.
Comment freezes this bounded ring together with a new still. A slider selects an
actually captured earlier frame; gaps and monotonic elapsed times remain visible.
This is a sampled frame history, not video, deterministic replay or a complete
record of inputs. With recording off or no valid history, the UI offers the
current still and says earlier frames are unavailable. Leaving, stopping,
reloading, changing context or losing authority stops sampling immediately.

**Save comment**, **Save frame** and **Save comparison** persist their exact
selected evidence and show Saved only after the durable transaction commits.
**Saved evidence** reopens authorized stills, comments and comparisons without a
running game. The comparison picker selects from this shelf or explicitly saves
a selected recent frame first. Delete removes the selected saved record after
review; referenced evidence remains until its last saved reference is deleted.

The existing image/model viewers offer the same point/rectangle/comment flow.
An image annotation refers to the authorized image bytes. A model annotation
refers to a frozen rendered view, its model/resource revision and supported
camera/animation settings. Resource hashes describe the exact authorized files
read for that view, with no claim of an atomic multi-file filesystem snapshot.
Coordinates are on that image, not invented mesh IDs or guaranteed world
positions. No DOM/scene hit-test result is required; any
future game-supplied object name or state is visibly untrusted supplementary data.

**Compare** takes two explicitly selected, retained receipts. It shows Before and
After side by side or with a wipe, with separate revision, capture time and view
labels. The person can reverse the labels. Different cameras, runs, sizes or asset
revisions remain explicit; the app never manufactures missing earlier bytes,
claims matching play state or marks a comparison as judged improvement. Aspect
ratios are preserved and normalized marks map to each image's content rectangle,
excluding letterboxing, scrolling and device-pixel scaling.

## Capture custody

A host-minted receipt binds immutable image bytes and their SHA-256 to the
validated viewer/account scope, machine/connection identity, project or session
context, plugin/contribution/frame generation and exact source:

- Native Live: owned run ID, daemon-returned captured revision and entry,
  native game-only capture kind, pixel dimensions, wall-clock display time and
  monotonic elapsed capture time. Host timestamps bound capture completion;
  they are not an atomic observation of game JavaScript state.
- Image: authorized workspace-relative source, exact bytes/revision and decoded
  dimensions. Hashing follows the authorized read, never an arbitrary URL.
- Model view: authorized model/resource revision plus the renderer's image and
  available camera/animation values. The existing plugin owns its renderer and
  loads; a host can verify the authorized resource reads and seal received pixels,
  but cannot verify that these pixels depict those resources or settings. That
  association is explicitly labelled viewer-supplied and unverified. It is never
  promoted to native-capture provenance or proof that the game uses the model.

The plugin receives opaque evidence IDs and transferable pixels. It cannot
choose receipt authority, rewrite revision/context metadata, turn uploaded pixels
into a native capture, or supply the desktop/window/URL/script being captured.
The host extends the owned G17 frame/run binding to record the daemon's captured
revision. G17's existing `game.capture` binary metadata alone is not this receipt.
The host checks the exact frame/run generation both before and after capture;
reload, source replacement, disconnect, close or revocation discards a late result.
Source-stale hints do not rewrite the captured revision.

Only the owning local Mac preview can produce native Live receipts initially,
matching G17's capability. Browser/remote/Windows views show an unavailable
reason rather than a desktop capture fallback. Existing image/model capability
remains independently available where its viewer works. No new bearer URL,
arbitrary evaluation API, OS capture permission or LAN exposure is introduced.

## Annotation and routing boundary

Annotation data is bounded typed text and normalized finite coordinates in [0,1],
with one point or rectangle per comment. The host derives marked stills, optional
close-ups and comparison sheets from sealed source images, retaining the unmarked
original. Overlay graphics and captions are separately identified. Untrusted game
text, model metadata and comments never become executable markup or instructions
in the host. Preparing a prompt clearly separates the person's request from
quoted source observations and provenance.

A narrow host **prepare evidence draft** action accepts evidence IDs, annotation,
text and a host-selected destination. It does not call `host.sendAgent`,
`host.sendImage`, `sendInput`, spawn, queue or steer: those existing APIs send.
The host review names the real plugin, target chat/workspace and exact text and
images, following Cadre's delegation rules. No plugin-rendered confirmation or
remembered unrelated send grant substitutes for that review.

A session-scoped source offers its verified bound session first. A project-scoped
source uses a host picker restricted to writable sessions registered to the same
machine/project (including verified worktree relationships). Without a verified
relationship it refuses that target; matching basename or most recently active
chat is insufficient. Until G10 supplies authoritative thread/coordinator
routing, the person explicitly chooses an eligible thread. If none exists, the
host may offer an unsent new chat bound to the exact source workspace; it never
creates a running session merely to deliver feedback.

Viewer, machine, canonical project/checkout, target role, composer revision and
all selected receipts are rechecked after every asynchronous read, staging or
confirmation. Another draft is never overwritten. A busy or disconnected target
keeps the prepared payload pending with a visible destination and retry/copy/
discard controls; it does not redirect to whichever chat is active later.
Insertion has one synchronous host-store action which validates the current
local destination binding, write authority, composer revision and operation ID
and changes the composer together, without an await between check and mutation.
Remote role changes arriving later are enforced by ordinary Send; this is not an
atomic transaction with a remote daemon. A durable outbox intent precedes
insertion, and the composer persists the operation ID with its payload. Send is
disabled until composer persistence and the outbox inserted marker both commit.
After a crash, that ID reconciles a committed composer with an incomplete outbox;
an inserted operation cannot be inserted again after its composer is sent or
cleared. Unknown outcomes remain visible for inspection, without automatic
reinsertion or agent Send.

## Bounds, persistence and lifecycle

G19 owns a host coordinator per G17 frame. All native observation, capture and
input calls use it. There is one active call and at most one explicit user-call
waiter; a second user call reports busy instead of creating an unbounded queue.
Sampling has no waiter and skips if any call or user waiter exists. User calls
get the next available slot. A running snapshot cannot be preempted without
teardown: input may wait up to G17's three-second snapshot deadline. Stop/reload/
close bypass the queue, invalidate its generation and tear down the surface;
in-flight sample completion is discarded and no replacement sample starts.

Sampling runs at most twice per second with no catch-up. It keeps at most 24
frames spanning 12 seconds. Thumbnail derivatives are at most 512 pixels on
either axis and 512 KiB; an over-budget or failed frame is skipped with its gap
recorded. The host enforces a 32 MiB global in-memory
history budget across all surfaces, including pinned copies. It never evicts an
image currently referenced by an unsaved annotation; if pins consume the budget,
new capture refuses visibly. At most 32 recording surfaces and 128 outstanding
pins bound bookkeeping even when encoded frames are tiny. History retains only
the sealed downsampled frame,
its derivative hash and the original capture hash; original full-resolution
history pixels are discarded. Selecting an earlier frame pins and sends those
actual thumbnail bytes with its resolution label, never a reconstructed original.
The separately captured current still can retain its full native PNG. Capture
size/deadline limits remain G17's limits.

Each saved comment holds at most four image attachments and 16 MiB total,
subject also to the composer's smaller existing limits. Native originals and send
derivatives are at most G17's 4 MiB/2,048-pixel limit. An image source is admitted
before annotation only if it is a supported PNG/JPEG/WebP, at most 16 MiB, no
axis above 8,192 pixels and no more than 16 million pixels. Its exact original
bytes are retained when saved; its bounded unmarked send derivative has its own
hash, dimensions and resize label. A model retains the unmarked rendered still
and resource hashes, not a promise to retain its full model/resource bundle.
Source format/byte/pixel admission and bounded derivative encoding are validated
before annotation. Later storage failures retain the in-memory draft; browser
quota or disk availability cannot be guaranteed by an earlier capacity check.
Comment text is at most 8,192 code units, metadata 128 KiB and optional quoted
observations 16 KiB. Before decoding an image, the host validates supported
format headers and pixel bounds; the
decoded bitmap must match, and re-encoded derivatives obey the same byte caps.
Frame history is not persisted wholesale. Only explicitly retained frames,
originals, annotations and comparison selection enter the host-origin,
viewer/connection-scoped IndexedDB
store, with CAS revisions and a 64 MiB total quota. One IndexedDB transaction
commits each saved document, its immutable blobs, reference counts and quota
reservation together; abort cannot leave a Saved document with missing evidence.
Quota failure preserves the in-memory draft and shows unsaved status; it never
reports durable success.

A saved receipt is historical evidence, not ongoing permission to read its old
workspace or access its old game. Recovery, display and insertion require the
same verified viewer/machine-identity scope and current authorization, not an
ephemeral socket ID. Reconnect recovery requires proof of the same stable machine
identity pin and viewer scope plus fresh workspace authorization. A changed or
unprovable viewer/machine identity gets no access, even after confirmation; old
records remain hidden and retained for their original scope. Identity migration
is separate work. A new frame generation can recover that same scope's historical
receipts only through a host review; it cannot inherit another scope's records.
Logout/account or connection-identity changes hide that scope's records and clear
in-memory pixels. Deleting saved comments releases their unreferenced blobs. Deleting a conversation
or restarting a daemon does not claim that a sent attachment was remotely erased.
No sync, upload, game asset import or project-file write happens when annotating.
Any ordinary attachment staging occurs only after explicit host review and uses
the existing authorized staging path; abandoned staged files are disclosed and
handled by its existing cleanup rules.

## Implementation sequence and evidence

1. After G17 publishes, add immutable host receipts and scoped bounded storage,
   run/revision binding, the shared native-call coordinator, and late-result
   revocation tests. Keep rendering controls and annotations in the plugin
   repository; version/pin changes get separate PRs.
2. Add still selection, coordinates, explicit frame sampling and comparisons as
   pure plugin components, then wire game-only capture and stop/freeze lifecycle.
3. Add the narrow unsent-draft host action with host-owned target selection,
   disclosure, CAS insertion and recovery. Connect image/model viewers using the
   distinct provenance kinds; do not widen generic send APIs.
4. Falsify revision/context binding, capture scope, record bounds, target routing,
   draft preservation, post-await authorization and no-auto-send regressions,
   then restore and run affected suites. Add missing-before/after, changed asset,
   transformed canvas, storage failure and reconnect cases.
5. Verify actual game-only native pixels and capture/stop/reload races on macOS;
   real image and model viewers at narrow/wide sizes; recording gaps, scrubbed
   frame selection and before/after pixels in Chromium. Inspect screenshots.
   Mocked native results do not certify native capture or paused game behavior.
6. Run repository lint, relevant native/TS/Go and complete GUI checks, review the
   finished artifacts independently and triage every finding before either PR.
   Update current user docs only when behavior exists. Report unsupported engine,
   platform and routing gaps explicitly; keep G19 open until all required flows
   have implementation and evidence.

## Implementation custody addendum — 2026-11-06

The reviewed integration uses explicitly labelled local profile custody, scoped
to the authenticated local viewer, local machine identifier and exact workspace.
It does not implement relay identity verification or machine public-key pinning.
A localStorage UUID is retained and checked; blocked/corrupt storage is unavailable,
and profile loss/change fences old records instead of rebinding them. This is the
bounded first implementation approved for G19; the stronger custody described
above remains a future extension.

The assistant-ui public composer state does not expose upload lifetime. A text
clear conservatively retains an immutable outgoing candidate; only its exact
onNew callback or explicit reviewed discard releases the fence. Identical text
restoration is not treated as proof that an upload failed. Recovery is inspection,
copy/download and explicit discard, never automatic reinsertion.
