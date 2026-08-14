# Per-user, per-project workspace layouts, with cross-device roaming

Status: design, revised once — an independent Codex pass returned eight findings, seven
confirmed; §12 records the triage. Amended 2026-08-14 with corrections recorded from the
implementation (marked inline): maximize-capture mechanics and derived nesting orientation
(§3), prefetch re-arming (§6.1), two further v1 limits (§6.2), the file-tab degradation row
split (§7), and no-eviction for local buckets (§8)
Date: 2026-08-13
Scope: `packages/client`, `packages/relay` (two REST endpoints + one table), `packages/protocol` (blob route types only)
Relates to: `2026-08-08-workbench-views-assistant-ui-design.md` (the editor part this serializes),
`2026-06-25-user-system-design.md` (identity and roles), `2026-06-26-multi-relay-workspaces-design.md`
(org projects, the roaming key), `2026-08-12-session-liveness-model-design.md` (what a restored
session tab degrades into)

## 1. Problem

Two facts about the client today, both deliberate at the time:

- **Switching the active project does not touch the editor area.** The only consumer of
  `activeProjectKey` (`store.ts:147`) outside the sidebar is the Explorer root reconcile
  (`workbench/services.ts:302-418`). Tabs, splits and sizes persist across the switch, and an
  e2e test pins exactly that (`e2e/workbench.spec.ts:406-432`, "tabs still restore after a
  project switch").
- **Layout storage has a single, hardcoded identity.** The VS Code editor part's memento lives
  in `StorageScope.WORKSPACE`, scoped to the constant `WORKSPACE_CONFIG_URI =
  vscode-userdata:/User/Files.code-workspace` (`workbench/services.ts:212-215`), with a
  documented warning that the constant must never change because the scope names the IndexedDB
  database.

The user wants the opposite of the first fact: a project's folder and its editor layout belong
together. Switching projects should swap the whole editor area to that project's layout; a
project you have never opened — including one somebody shared with you — starts as a clean
workspace; and the same user opening the same project on another device should find the layout
they left, which makes layout a per-(user, project) object that roams.

## 2. The decision this overturns, and why it is safe to overturn

"Tabs survive a project switch" was never a product decision about switching — it was collateral
from a storage decision. An earlier cutover keyed the *storage identity* on the first local
session's cwd; layouts were orphaned wholesale ("the app opened with no tabs") and the fix was to
freeze the identity into a constant and pin the behaviour with a test.

This design does not touch the storage identity. The constant stays; the memento stays; the
IndexedDB database never moves. Project layouts are a **snapshot layer above** the single
identity: serialized by CADRE, in a format CADRE owns, into buckets CADRE keys. The failure mode
that caused the rollback — the scope of VS Code's own storage moving under the user — cannot
recur, because nothing about VS Code's storage changes.

The pinned e2e test is rewritten to assert the new semantics, and this section is the record of
why the old assertion was right then and is wrong now.

## 3. Snapshot model

One versioned JSON object per (context, project) bucket. CADRE owns the format; the VS Code
memento is never shipped anywhere — its internals are not a stable contract, and roaming needs a
wire format that survives library upgrades.

```jsonc
// LayoutSnapshot, v1
{
  "v": 1,
  "savedAt": "2026-08-13T07:12:00.000Z",   // device clock, display/diagnostics only — never compared
  "viewport": { "w": 2560, "h": 1315 },    // editor-part size at capture, diagnostics only
  "geometry": {                             // recursive split tree, leaves are groups
    "orientation": "horizontal",            // root only — nesting alternates implicitly
    "nodes": [
      { "fraction": 0.62 },
      { "fraction": 0.38,
        "nodes": [ { "fraction": 0.5 }, { "fraction": 0.5 } ] }
    ]
  },
  "maximizedGroup": null,                   // group index by the leaf order below, or null
  "groups": [                               // one entry per geometry leaf, depth-first
    { "tabs": [
        { "kind": "file", "machineId": "m-1", "path": "/repo/src/a.ts", "pinned": false },
        { "kind": "session", "sessionId": "s-1", "view": "chat" } ],
      "active": 0 },
    { "tabs": [ { "kind": "file", "machineId": "m-1", "path": "/repo/src/b.ts", "pinned": false } ],
      "active": 0 },
    { "tabs": [ { "kind": "session", "sessionId": "s-2", "view": "chat" } ],
      "active": 0 }
  ],
  "activeGroup": 0,
  "latent": []                              // tabs preserved across unavailability — §7
}
```

Decisions embodied in the shape:

- **Leaves map to groups by depth-first order.** The `geometry` tree's leaves, visited
  depth-first, correspond one-to-one with the `groups` array (the example has three leaves and
  three groups); `activeGroup` and `maximizedGroup` index into that order. On restore, the same
  order is recovered from the live part by enumerating groups in grid-appearance order
  (`IEditorGroupsService.getGroups(GroupsOrder.GRID_APPEARANCE)`), which is the DFS order of the
  applied tree. A snapshot whose leaf count differs from its group count is malformed and
  treated as no snapshot.
- **Fractions, not pixels — normalized among siblings of one parent.** `getLayout()` reports
  pixel sizes; capture divides each node's size by the sum of **its own parent's children** (not
  "its depth level" — nodes under different parents share no denominator), so each sibling set
  sums to 1. Restore multiplies fractions by the parent box's current pixel extent, recursively
  from the editor-part size down, before `applyLayout()`. Validation on read: every fraction
  finite and > 0, every sibling set summing to 1 within tolerance — anything else is malformed,
  treated as no snapshot. A 62/38 split is 62/38 on every display; `viewport` never participates
  in the computation.
- **Only the root stores an orientation.** VS Code's grid alternates orientation at every
  nesting level by construction, so a nested node's orientation is *derived* — it alternates
  from the root — and storing it would only create a way for the snapshot to contradict the
  grid it describes. The reader still accepts an `orientation` field on nested nodes for
  forward compatibility; the writer no longer emits one. *(Amended 2026-08-14: the original
  example showed a stored nested orientation.)*
- **Maximize is state, not geometry.** A maximized group hides its siblings without changing
  the underlying grid sizes, so capture records the underlying fractions plus `maximizedGroup`,
  and restore applies the geometry first and re-maximizes last. Capture **does** toggle the
  maximize off to read the underlying sizes — `getLayout()` cannot see through a maximized
  group — and records `maximizedGroup` from what it un-maximized. The momentary toggle is
  invisible because capture runs immediately before the area is torn down (§6 step 2); only a
  *failed* capture restores the maximize state it disturbed. *(Amended 2026-08-14: the
  original claim that capture never needs to un-maximize was wrong about `getLayout()`.)*
- **Session tabs use the existing serializer contract** (`sessionEditorInput.ts:64-124`): a
  versioned record per tab; an unrecognized record is preserved, not parsed (§7), and never
  fails the snapshot.
- **Out of scope, recorded so the boundary is deliberate:** window size/position (OS/Tauri),
  font/zoom (global settings), sidebar width and terminal-panel state (not persisted today;
  adding them later is a `v: 2` extension). A snapshot whose top-level `v` is newer than the
  client understands is handled by §7's foreign-version rule, not treated as absent.

## 4. Storage, and the revision scheme that replaces clock comparison

Two tiers, same object — plus a base revision that makes them comparable.

**Local buckets — every project, every mode.** A new localStorage key `cadre.layouts` holding
`bucketKey → { snapshot, baseUpdatedAt, noUpload? }`. The bucket key is `(contextId,
projectKey)` using the existing project-key namespace (`session-list.ts:198-204`):
`org:<projectId>` for org projects, `cwd:<path>` for inferred local projects, and the no-project
key as its own bucket. Not folded into `cadre.settings`: snapshots are written on every switch
and their lifecycle differs from settings.

**`baseUpdatedAt` — the lineage marker.** Device clocks and the relay clock are incomparable, so
freshness is never decided by comparing `savedAt` to `updatedAt`. Instead every local bucket
records the relay `updatedAt` of the snapshot it was **derived from**: set on every successful
fetch and on every acknowledged `PUT`. Resolution is lineage, not time:

- cache `updatedAt` > bucket `baseUpdatedAt` → another device wrote since this bucket's base →
  **remote wins**, local bucket is discarded (LWW, no merge);
- otherwise the local bucket descends from the newest relay revision → **local wins**.

**Optimistic concurrency on write.** `PUT` carries the bucket's `baseUpdatedAt`; the relay
refuses with 409 when the stored row's `updatedAt` differs. On 409 the client refetches, the
remote wins, and the local bucket is replaced — an offline device coming back cannot clobber a
newer layout with a stale one, however long it was away and whatever its clock said.

**Relay table and endpoints:**

```
LayoutBlob(userId, workspaceId, projectId, ciphertext, updatedAt)   // PK (userId, workspaceId, projectId)

GET /workspaces/:wid/projects/:pid/layout   → { ciphertext, updatedAt } | 404
PUT /workspaces/:wid/projects/:pid/layout   body { ciphertext, baseUpdatedAt: string | null }
                                            → { updatedAt } | 409 { updatedAt } | 404 | 413
```

- `userId` comes from the authenticated JWT, never from the request body or path — a client can
  neither read nor write another user's layout by construction.
- **`pid ∈ wid` is validated**: the project must exist in that workspace and the JWT user must
  be a member of the workspace (any role — an observer arranges read-only tabs too). Without
  this check any member could mint unbounded rows for arbitrary project ids; with it, rows are
  bounded by real projects × members, and a per-user byte quota per workspace backstops even
  that.
- `updatedAt` is stamped by the relay on write; `baseUpdatedAt: null` means "creating" and
  conflicts if a row already exists.
- Size cap 64 KB per blob (a snapshot is a few KB; the cap is a backstop → 413), rate-limited
  like the other authenticated writes.
- The roaming key is `org:<projectId>` — stable across machines and devices, which is exactly
  why the org key rather than any path is the identity.
- Local-mode projects (`cwd:` keys) do not roam — there is no relay to roam through. The local
  tier still gives them per-project switching on one device; a project later attached to an org
  project starts roaming under its org key.

## 5. Encryption, and what the relay still sees

The list of open files is sensitive metadata (paths reveal repo structure and names). The relay
stores **ciphertext only**, same posture as session metadata blobs (Phase 0a) — it holds no key
it can open:

- The client encrypts the snapshot JSON with a key derived from the user's own account material
  (the account's `usk`), via the `@cadre/crypto` secretbox helpers. The key never leaves the
  client; the exact derivation (context-tagged KDF from `usk`) is fixed at implementation-plan
  time and unit-tested for round-trip and for cross-user non-decryptability.
- Because the key is per-user, blobs are unreadable to other members, other devices' users, and
  the relay alike; the same user's other devices hold the same `usk` and can decrypt — that is
  the roaming path.
- **Stated plainly, because zero-trust claims must name their residue:** the relay still learns
  that user U keeps a layout for project P in workspace W, the blob's size, and when it changes.
  That is routing-grade metadata, the same class the relay already holds for sessions and
  machines (registry rows, presence, frame routing), and it is the accepted cost of server-side
  roaming. What it never learns is any path, file name, session id or geometry. One further
  accepted residue: a malicious relay can replay an *old* blob of the correct scope under a
  fresh `updatedAt` — freshness is relay-asserted, the same trust posture recorded for 3R's
  relay-stamped identity, and it is not fixable client-side without a trusted time source.
- The relay-side integration test asserts the stored bytes contain no plaintext path or session
  id from the snapshot.

## 6. Switch flow

**All switches run through one serialized queue.** A switch is capture → close → restore; a
second switch requested mid-flight queues behind it, and a queued-but-not-started switch is
superseded by a newer one (A→B→C collapses to A→…→C, with B's restore skipped but **B's capture
step never skipped when B's restore actually ran**). Capture is suppressed while a restore is
in flight — a half-restored editor area must never be captured into any bucket. The store's
`activeProjectKey` is updated only after the outgoing capture has completed, so a crash
mid-switch leaves the old key with its intact bucket.

On `setActiveProjectKey(B)` while A is active:

1. **Dirty check.** Unsaved file editors block the switch behind a prompt: save all, or cancel.
   No silent discard, no carrying dirty tabs across projects.
2. **Capture A.** Serialize geometry + groups, merge A's latent entries (§7) → write local
   bucket A. If A is an org project in a relay context **and the upload gate (§6.1) is open**:
   encrypt and `PUT` with `baseUpdatedAt` in the background — fire-and-forget with retry; a push
   failure or 409 never blocks or reverts the switch (a 409 refetches and lets the remote win).
3. **Close all editors.** Through `IEditorGroupsService`, no per-tab prompts (step 1 cleared
   dirt).
4. **Resolve B's snapshot by lineage (§4).** For an org project whose first fetch of this
   session is still in flight, the resolve awaits it up to a short bound (~2 s), because
   restoring a guessed layout only to learn better moments later is worse than a brief wait; on
   timeout it proceeds with the local bucket and leaves the upload gate closed. Neither local
   bucket nor cache entry → clean workspace, which is the "first time anywhere" experience by
   construction.
5. **Apply.** `applyLayout(fractions × current editor-part size)`, open each group's tabs in
   grid-appearance order, then active states, then `maximizedGroup`. Degradation per §7. If
   `applyLayout` itself fails (a pathological tree on a tiny viewport), fall back to a single
   group holding every tab flat, and count the event in the restore notice — a degraded shape,
   never a failed switch.

### 6.1 The upload gate — no blind writes

A device must not overwrite roaming state it has never seen. Per (workspace, project) and
session: **`PUT` is allowed only after this session's first authoritative answer from the relay
for that key** — a successful `GET` (fetch or prefetch, hit or 404). Until then the bucket is
marked `noUpload`; captures keep landing locally, and the gate opens retroactively (the next
switch or a background reconcile pushes the local state through the normal lineage rules). An
offline device therefore keeps full local per-project switching and uploads nothing — it cannot
replace a colleague device's rich layout with the empty workspace it restored while blind.

Roaming blobs for the active workspace are prefetched at context connect and the cache refreshed
after each acknowledged `PUT`; the switch path never waits on the network beyond step 4's
bounded first-fetch await. That bound is only short in practice when a prefetch has actually
been *started* for the key: `awaitFirstFetch` on a key nothing ever fetched pays its **full**
~2 s budget on every switch, with the gate still closed at the end of it. The wiring therefore
re-arms prefetch on every relay (re)connect **and** after each org-tree refresh — not once at
context activation — so a key whose first prefetch failed, or that only came into existence
with a fresh org tree (a new project, a workspace resolved late), gets a real first fetch
before the user switches to it. *(Amended 2026-08-14, from implementation: `layoutWiring.ts`
`refreshRoaming`.)*

### 6.2 Boot

Startup keeps its single restore source: the VS Code memento restores the last session's tabs,
which by construction equals the active project's latest local snapshot. Roaming updates from
other devices reach a running device on its next switch (or restart), not live — recorded as a
v1 limit. One documented edge: the memento (IndexedDB) and `cadre.settings` (localStorage) can
in principle be cleared independently; if only one survives, the first capture after boot may
file the restored tabs under a stale `activeProjectKey`. This is detectable only heuristically,
is bounded to one bucket, and is accepted for v1.

Two further v1 known limits, recorded from the implementation (2026-08-14):

- **Legacy scope writes bypass the layout wiring.** Two pre-existing paths still call
  `setActiveScope` directly instead of `controller.switchContext` — `RelayControls`' join
  button and `LoginPanel.completeLogin` — so they change the active context without rebuilding
  the per-context layout wiring. Nothing corrupts: the previous context's switcher stays
  installed and its buckets stay keyed to its own context id; what is missed is roaming for the
  *new* context, which picks up at the next real context switch (or restart). Routing those two
  paths through `switchContext` is the eventual fix.
- **A context switch does not cancel an in-flight project switch.** The old wiring's switcher
  can complete its current capture/restore milliseconds after the context has moved on,
  desynchronizing the switcher's live-key ledger from the store key it no longer owns for that
  moment. The window is millisecond-scale, the writes land in the old context's own buckets,
  and the next capture in either context heals the ledger; accepted for v1 rather than
  plumbing cancellation through the queue.

## 7. Restore degradation — display-time only, never data loss

The rule behind the table: **a tab that cannot be shown right now is latent, not deleted.**
Restore materializes what it can; everything it cannot show moves to the bucket's `latent` list,
and every subsequent capture merges `latent` back into the snapshot. A tab leaves `latent` only
by restoring successfully somewhere. A transiently offline machine therefore costs a tab its
visibility, never its existence — on any device.

| Condition | Behaviour |
|---|---|
| Session tab, session ended | Open normally — the existing read-only replay surface; under the liveness model this is a dead conversation and later awakenable |
| Session tab, session unknown to this device's roster | Latent; counted in the notice |
| File tab, machine offline or unreachable (roster says offline, or this client's own dials into it keep failing) | Latent; counted in the notice — answerable from the store, so the tab never even tries to open |
| File tab, path gone on a **reachable** machine | Opens onto the provider's not-found surface — reachability is only knowable by dialing, and the surface tells the user *what* is missing where silence would not; closing it is the user's deliberate act, so still never silent loss *(amended 2026-08-14: originally folded into the offline row)* |
| Tab record of unknown `kind` or serializer version | Preserved opaquely in `latent` (it may be a newer build's tab); never parsed, never dropped |
| Snapshot top-level `v` newer than this client | Restore a clean workspace **and mark the bucket `noUpload` for as long as the foreign blob remains the newest revision** — an old client may look at a newer layout's project, but never overwrite it (§12 F7) |
| Snapshot malformed (leaf/group mismatch, bad fractions) | Treat as no snapshot |
| `applyLayout` failure | Flat single-group fallback (§6 step 5) |
| Failure mid-restore | Keep what restored; buckets are untouched, so switching back to A remains safe |

One summary notice after restore when anything was latent or degraded ("N tabs could not be
restored"), never one toast per tab.

File tabs restore by `machineId + path` as captured. The dominant topology — several devices
driving the *same* remote machine — resolves these URIs unchanged. Re-mapping paths across
*different* checkouts of the same org project is a recorded non-goal for v1.

## 8. What this deliberately does not do

- **No live sync / merge.** Concurrent edits from two devices resolve by lineage + LWW (§4):
  the later acknowledged write wins, the loser refetches. Layouts are cheap to rebuild; a merge
  engine is not.
- **No daemon involvement.** Layouts are client/relay objects; `cadred` is untouched.
- **No per-role layout semantics.** Any member role may store and roam its own layouts.
- **The `dockLayout` settings field is removed.** Vestigial since the views-mode cutover kept it
  one release as rollback insurance (`2026-08-08` spec §"retain"), and that release has shipped.
  Removal is safe because the field is optional in `PersistedSettings` and `cadre.settings`
  never leaves the device — there is no cross-version sync to ping-pong with (§12 F7, rejected
  half).
- **Local buckets are never evicted in v1.** `cadre.layouts` only grows: a bucket for a removed
  project, a renamed `cwd:` directory or a departed workspace stays until the user clears site
  data. Snapshots are a few KB and localStorage holds megabytes, so an eviction policy would be
  complexity spent before the problem exists; if quota pressure ever appears it surfaces as the
  `saveBucket` failure path the switch flow already contains (the switch aborts coherently).
  *(Recorded 2026-08-14.)*

## 9. Testing

Unit:
- Snapshot round-trip: capture → JSON → restore plan; sibling fractions sum to 1 per parent;
  pixel→fraction→pixel is identity up to rounding; leaf/group count mismatch and non-finite or
  non-positive fractions are malformed.
- Version handling: unknown top-level `v` → clean restore + `noUpload`; unknown tab kind →
  latent, preserved byte-for-byte through a capture cycle.
- Lineage: remote-newer-than-base wins; local-descends-from-base wins; device clocks never
  consulted (test with absurd skews both ways).
- Crypto: round-trip; a second user's derived key fails to decrypt; ciphertext contains no
  plaintext path fragments.

Client e2e (driven from the shipping entry, per the repo rule that scenario-only green is not
green):
- Arrange tabs in A → switch to B → clean workspace → arrange in B → switch back to A → A's
  layout, including split fractions, active tab and a maximized group.
- First open of a never-seen project is clean.
- Rapid A→B→C switching lands on C with C's layout and both A and B captured correctly
  (serialized queue; no half-restored capture).
- Dirty file blocks the switch behind save/cancel; cancel leaves A intact.
- Restore with a dead session tab shows replay; with an unknown session it goes latent, shows
  one summary notice, and **survives a switch-away-and-back plus a capture cycle**.
- A large-viewport snapshot restored into a small viewport degrades via grid clamping — no
  crash; a forced `applyLayout` failure falls back to the flat single group.
- The rewritten project-switch test replaces `workbench.spec.ts:406-432`.

Relay integration (in-process, like the other relay suites):
- PUT then GET round-trips per (user, workspace, project); a second user GETs 404 for the first
  user's key and cannot decrypt the first user's blob even with the ciphertext in hand.
- `updatedAt` is server-stamped; PUT with a stale `baseUpdatedAt` → 409, and the client-side
  handler refetches and adopts the remote.
- `pid ∈ wid` and membership are enforced; `userId` is taken from the JWT even when the body
  lies; the 64 KB cap → 413; the per-user byte quota refuses.
- Offline device: captures locally with the gate closed, PUTs nothing; after its first GET the
  gate opens and lineage rules apply.
- Two-device LWW: device 1 PUTs, device 2 PUTs later with the fresher base, device 1's next
  resolve picks device 2's.

## 10. Rollout

Client-first: the snapshot layer and local buckets work with no relay deployed (local-mode
projects, or an org context against an old relay whose layout routes 404 — the upload gate then
simply never opens and everything stays local). The relay table + endpoints deploy independently;
old clients ignore them. No protocol version bump: the routes are REST, typed in
`@cadre/protocol`'s relay route definitions like the other REST payloads.

## 11. Implementation seams (for the plan, verified to exist)

- Capture/restore: `IEditorGroupsService` via the `getService` pattern already used at
  `panes.tsx:349, 654` and `markdownPane.tsx:398-402`; `SIDE_GROUP`-style openEditor plumbing at
  `markdownPane.tsx:857-882`.
- Session-tab (de)serialization: `sessionEditorInput.ts:64-124`.
- Switch hook: `setActiveProjectKey` (`store.ts:861`) and its single UI caller
  (`ProjectSwitcher.tsx:127`).
- Flush shim (ordering reference for §6's queue): `persistWorkbenchStateOnHide`
  (`workbench/services.ts:791-826`).
- Relay: sibling of the existing authenticated REST routes; Prisma model beside `Share` /
  registry models; quotas via the existing rate-limit plumbing.

## 12. Codex review triage (2026-08-13)

Eight findings from an independent Codex pass (`gpt-5.6-sol`, spec-only prompt); seven confirmed
and absorbed, one half-rejected:

| # | Finding | Verdict → change |
|---|---|---|
| F1 | No serialization across capture/close/restore; rapid switches capture half-restored state | **Confirmed** → §6's single queue, supersede rule, capture suppression |
| F2 | "Startup unchanged" false: pre-prefetch or cold-boot restores stale/clean state and later uploads it over newer roaming state | **Confirmed** → §6.1 upload gate (no PUT before first authoritative GET), §6 step 4 bounded await, §6.2 boot edge recorded |
| F3 | "Normalize by depth level" mathematically wrong for nested splits | **Confirmed** → §3 sibling-per-parent normalization + finite/positive/sum validation |
| F4 | Example leaf/group mismatch; unmaximize, leaf↔group mapping after apply, small-viewport fallback undefined | **Confirmed** → §3 example fixed, grid-appearance order rule, maximize-as-state rule; §6 step 5 flat fallback |
| F5 | Local `savedAt` vs relay `updatedAt` are incomparable clocks; offline retries clobber newer layouts | **Confirmed** → §4 `baseUpdatedAt` lineage + 409 optimistic concurrency; clocks demoted to diagnostics |
| F6 | No `pid ∈ wid` validation (unbounded row minting); metadata visibility unstated | **Confirmed** → §4 validation + per-user quota; §5 explicit residue statement |
| F7 | Old client treats newer snapshot as clean and overwrites it; `dockLayout` removal risks parse/sync issues | **Half-confirmed**: version-skew overwrite is real → §7 foreign-version `noUpload` rule. `dockLayout` half **rejected**: the field is optional and `cadre.settings` never syncs across devices, so there is nothing to ping-pong with — removal stands (§8) |
| F8 | Transient unavailability (offline machine) becomes permanent cross-device tab loss at the next capture | **Confirmed** → §7 latent-tab mechanism: display-time degradation, capture merges latent back, loss requires successful restore elsewhere |

## 13. Final whole-diff Codex triage (2026-08-14)

Twelve findings from an independent Codex pass over the complete feature diff
(`gpt-5.6-sol`, diff-only prompt, cross-module seams as the stated hunt). Five confirmed and
fixed (commits `d9d5afe`, `8f53f93`); seven rejected, each with the reason recorded — a
finding discarded without explanation is indistinguishable from a missed bug:

| # | Finding | Verdict |
|---|---|---|
| C1 | Legacy `setActiveScope` paths leave the old switcher installed; captures file under the old context | **Rejected**: already recorded as a §6.2 v1 limit; on both legacy paths the `contextId` does not change (only the workspace scope), so buckets never cross contexts, and a stale roaming push is refused server-side by pid∈wid |
| C2 | Same-key pushes race: the older capture can commit and the 409 refetch crowns it over the newer | **Confirmed** → per-project push chains, one 409 retry against the refreshed base, monotonic cache writes (`8f53f93`) |
| C3 | Restore never iterates `latent` — a latent-only tab is stranded forever | **Confirmed** → every restore retries latent-only entries into the active group; success is materialized out of latent by the next capture (`d9d5afe`) |
| C4 | `toCadreUri` applies the viewing host's path semantics to restored Windows paths | **Rejected**: capture stores `resource.path`, which is already URI-form (`/c:/…`, slash-leading); `toUriPath` passes slash-leading paths through unchanged under POSIX semantics, so the round-trip is identity on every host. The raw-`C:/` failure exists only for scenario fixtures, which the harness-only platform pin addresses |
| C5 | Capture failure is indistinguishable from "nothing to capture"; the switcher tears down an unsaved arrangement | **Confirmed** → capture returns `"empty"` \| `"failed"`; the switcher aborts on `"failed"` before the key moves (`d9d5afe`) |
| C6 | An unknown session `view` is coerced to chat and the next capture makes the loss permanent | **Confirmed** → unknown views go latent opaquely, like unknown kinds (`d9d5afe`) |
| C7 | Same key for every blob; no scope binding → a malicious relay can swap a user's own projects' ciphertexts, or replay an old blob under a fresh `updatedAt` | **Confirmed (scope half)** → sealed envelope `{v, scope, snapshot}`, mismatch opens as foreign (`8f53f93`). **Accepted (replay half)**: freshness is relay-asserted; recorded in §5 as residue, same posture as 3R identity |
| C8 | Ledger seeded `NO_PROJECT_KEY` while the UI model falls back to the first project | **Rejected as new**: a variant of the already-recorded §6.2 boot edge (settings/IndexedDB divergence); on a genuinely fresh install the editor area is empty, so the sentinel bucket captures nothing of value |
| C9 | `relayUrl` may be `wss://` and fetch would fail | **Rejected**: `relayUrl` is the HTTP base by codebase-wide invariant — every sibling REST module (`org.ts`, `archive-settings.ts`, ice-servers) appends to it verbatim and works; a `wss://` value would break all of them, not just layouts |
| C10 | Quota check is a non-atomic find+sum+write; concurrent creates can exceed it | **Rejected**: adjudicated at review time — overshoot is bounded by concurrency × 64 KB under the global rate limit, within the spec's explicit "backstop" framing |
| C11 | Byte caps use UTF-16 length, not UTF-8 bytes (≈3× for an adversary) | **Rejected**: adjudicated at review time — ciphertext is base64/ASCII from the real client; an adversarial 3× on a backstop quota does not change its nature |
| C12 | The flat fallback never flattens: `closeAllEditors` preserves group geometry | **Rejected**: premise false — the editor part removes a group when its last editor closes (verified during the Task 6/7 reviews), so post-close the area is already a single group and the fallback is genuinely flat |
