# Scope selection memory, and the account the rail keeps while you are on Local

Status: design
Date: 2026-08-20
Scope: `packages/client` only
Adapts: PR #73 (`per-user-project-layouts`), which cannot be merged as written — it targets
`packages/relay`, a TypeScript service that has since been deleted (the relay is Go, in
`services/api`), and a `packages/client` whose sidebar, rail and server corner have all been
rebuilt since. This design keeps three of its behaviours and drops the rest; §2 says which.
Relates to: `2026-06-26-multi-relay-workspaces-design.md` (workspaces, org projects, pins),
`2026-08-08-workbench-views-assistant-ui-design.md` (the editor part that is deliberately
**not** in scope here)

## 1. Problem

The window's scope is a three-level path — **server → workspace → project → session** — and
the client remembers exactly one level of it. `lastContextId` restores the server, and pins
restore its workspace. Below that, `activeProjectKey` is a single global string and
`activeSessionId` is a single global id, so:

- **Switching workspace carries the previous workspace's selection into the new one.** The
  chat list in the left column is filtered by workspace, so a project key belonging to the
  workspace you just left resolves to nothing and `buildChatListModel` silently falls back to
  `entries[0]` (`components/session-list.ts:672`) — while `activeProjectKey` in the store still
  names the old workspace's project. The left column therefore shows neither what you chose
  here (there is no record of it) nor a clean slate (the store is still holding a foreign key),
  and which of the two you appear to get depends on whether the stale key happens to resolve.

  **That fallback is also what hides the defect from a casual look**, and it is worth stating
  because it decides what a test has to do to catch it: switch away and back *once* and the
  fallback lands on the same project a clean workspace would, so the bug is invisible. It
  surfaces only when a second workspace has a choice of its own to carry back — which is why
  `e2e/scope-memory.spec.ts` drives two workspaces with two projects each, and why the
  single-switch case there is documented as non-falsifying.
- **Nothing remembers which session you were reading in a project.** Selecting a project
  leaves `activeSessionId` pointing at the previous project's session, and the only thing that
  ever moves it is an explicit click or a spawn.
- **Switching to Local deselects the account.** `selectActiveServer` answers `undefined` for a
  non-relay context by construction, so the corner falls back to `@`, its radio group has no
  checked row, and `WorkspaceRail` hard-codes `localActive ? [] : …` — the entire workspace
  stack disappears. The one machine-local place in the app is reached at the cost of losing
  sight of the server you are a member of, and the way back is a two-step trip through a menu.

## 2. What is kept from PR #73, and what is dropped

PR #73's thesis — *a scope and the thing you were looking at in it belong together, and a scope
you have never opened starts clean* — is kept. Its mechanism is not.

| PR #73 | here | why |
|---|---|---|
| the *editor area* (tabs, splits, sizes, maximize) swaps per project | **dropped** | the requested behaviour is the **left column**, and the editor half is the 5,000-line half: a serialized VS Code grid, a latent-tab lifecycle, and a rewrite of the e2e test that pins "tabs survive a project switch". None of that is needed to stop the sidebar showing another workspace's project. |
| snapshots roam cross-device, sealed with `deriveSubkey(usk, …)`, via two relay endpoints and a `LayoutBlob` table | **dropped** | the endpoints were written for a TypeScript relay that no longer exists; roaming was never asked for here, and a Go port of a table plus a crypto envelope is a larger change than the feature it would carry. Selection memory stays in `localStorage`, beside `activeProjectKey`, which is where the state it replaces already lives. |
| a never-opened scope starts as a **clean** workspace, never as a copy of the last one | **kept** | this is the actual complaint, one level up. |
| selection is per (scope, user) and restored on return | **kept**, per workspace and per project | |
| conflict resolution by lineage, upload gates, 409s | **not applicable** | single-writer `localStorage`; no second writer to lose to. |

The account fix is not from PR #73 at all; it is a bug the same surfaces expose, and fixing it
separately would mean touching `WorkspaceRail` twice.

## 3. The model

Two flat maps, keyed by a **scope key**, held in one persisted object:

```ts
interface SelectionMemory {
  /** scopeKey → the `ProjectEntry.key` that workspace was last left on. */
  projects: Record<string, string>;
  /** scopeKey + projectKey → the `sessionId` that project was last left on. */
  sessions: Record<string, string>;
}
```

- `scopeKey({contextId, workspaceId})` is `` `${contextId}\n${workspaceId ?? ""}` ``. `\n` cannot
  occur in a `serverId` (a url plus `#` plus a user id) or a workspace id, and the key is never
  parsed back apart. Local is the ordinary case `"local\n"`, not a special one.
- Session slots are keyed by scope **and** project, not by project alone. Project keys are not
  globally unique: `cwd:d:/repo` is minted from a session's cwd in *any* context
  (`components/session-list.ts`), so a project-keyed map would hand a relay workspace the
  session id of a local project that happens to share a checkout path.
- `projectKey` is allowed to be absent in a session slot, and reads as `""`. That is not a
  degenerate case: with no explicit choice the chat list shows `entries[0]`, so "the default
  project of this scope" is a real place to have been, and it gets its own slot.

**Absent means clean.** Remembering `undefined` *deletes* the entry rather than storing a
tombstone, so "never been here" and "left here with nothing selected" are one state with one
behaviour. This is the §2 row above expressed in the data: a scope with no entry restores
nothing, and the fallbacks that already exist (`entries[0]` for a project, no session) apply
untouched.

**Bounded, and least-recently-used.** Both maps are capped (64 scopes, 256 session slots).
Every write deletes the key before setting it, so JS string-key insertion order *is* recency,
and trimming from the front evicts the least recently used scope. Without the cap this is a
`localStorage` value that only ever grows — every `cwd:` project ever inferred from a session,
kept forever, in the same blob as the theme and the keybindings.

**Forgotten with the server.** Signing out drops the membership, its pins and its context;
its selection entries go with them (`forgetContext`). Otherwise the one action a user takes to
remove a server from this client leaves that server's project keys in `localStorage` for good.

## 4. When it is written and read

`setActiveScope` is the single funnel for a context or workspace change (`switchContext` and
boot both go through it), and `setActiveProjectKey` for a project change. So:

| transition | remembered | restored |
|---|---|---|
| scope → different scope | the old scope's project, and that project's session | the new scope's project (or nothing); session cleared |
| scope → **same** scope | nothing | nothing — a redundant `setActiveScope` must not disturb a selection |
| project → different project | the old project's session | the new project's session, if the roster already holds it |
| session selected or deselected | that (scope, project)'s session | — |

Clearing the session on a scope switch, rather than restoring it there, is deliberate: a
workspace switch tears the connection down and redials (`controller.switchContext`), so at the
moment the scope changes the target context's roster is usually empty and any id restored then
would name a session that does not exist. The restore is therefore **deferred** to a hook
(§5), which is also the only reason the session half of this design needs anything outside the
store.

## 5. Restoring a session you cannot see yet

`useRememberedSession`, mounted in `AppShell`:

> While nothing is selected, if this (scope, project) remembers a session **and the roster now
> holds it**, open it.

Three properties worth stating, because each is load-bearing:

- **It is self-limiting.** It runs only when `activeSessionId` is `undefined`, and selecting a
  session makes that false — so it cannot loop, and it cannot fight a user who selected
  something else.
- **It cannot fight a *deselection* either.** Deselecting writes `undefined` into the slot,
  which deletes it (§3), so there is nothing left for the hook to restore.
- **It calls `setActiveSession` — the same action the store's synchronous path calls.** One
  mechanism restores a selection, not two that could drift. Attaching is deliberately not its
  job: `SessionPanel` attaches on mount and detaches on unmount, and that paired source of truth
  is what keeps the daemon's attach count from drifting up. (`controller.openSession` was the
  first attempt, on the theory that a restore should be indistinguishable from a click; the test
  that pinned it showed the *store* had already restored the session synchronously by the time
  the hook ran, which is what exposed the duplicate mechanism.)

The hook never invents a session. An id whose session is absent — a machine that is offline, a
session that was archived — stays in the map and is retried on the next roster, which costs
nothing and is what makes a restore survive a machine coming back late.

## 6. The account the rail is showing

Separate the server you are **on** from the server the rail is **showing**:

```ts
selectRailServer(state) =
  selectActiveServer(state)                                  // a relay context: itself
  ?? servers.find(s => s.serverId === state.lastServerId)     // otherwise, the last one you were on
  ?? servers[0];                                              // otherwise, any membership at all
```

`lastServerId` is persisted beside `lastContextId` and is written by `setActiveScope` whenever
the target scope names a **membership** — `servers.some(...)`, not "the context is a relay",
because `switchContext` calls `setActiveScope` *before* `ensureContextForServer`, so at that
moment the context may not exist yet. It is cleared when that server is signed out.

With that, in a local context:

- the corner shows the rail server's initial and keeps its row checked, instead of `@` and
  nothing;
- the rail lists that server's workspaces, with **none** of them marked current — Local carries
  the active marker, which is what says where you are;
- clicking one of them switches to `{contextId: railServer, workspaceId}`. Today the rail
  builds that scope from `active.contextId`, so even if the entries were rendered the click
  would dispatch `{contextId: "local", workspaceId}` — a local context with a relay workspace
  id, which nothing can connect to;
- `WorkspaceDialog` (the rail's `+`) targets the same server, so "create a workspace" acts on
  the server whose workspaces are on screen rather than reporting that there is no server.

`switchTo` in the corner still compares against `active.contextId`, never against the checked
row: on Local with server S checked, clicking S must switch to S, and Radix fires
`onValueChange` for an already-checked row (which is why that guard exists at all).

What deliberately does **not** change: `selectActiveServer` keeps its meaning and its callers —
identity, the registry socket, `selectViewerUserId`, the auth gate. A rail server is a thing to
*show*; using it where the code means "who am I connected as" would sign requests as a server
this window is not talking to.

## 7. Non-goals

- The editor area. Tabs, splits and sizes still survive every switch, and
  `e2e/workbench.spec.ts`'s assertion to that effect is untouched.
- **Cross-device roaming of any of this — deferred to #346, not abandoned.** It needs a per-user
  store the client can reach from a relay context, and the only such store is the relay, which is
  being kept deliberately small. That issue carries the constraints PR #73 had already worked out
  (zero-trust envelope, lineage instead of clocks, the upload gate) so the analysis is not lost.
  `selectionMemory.ts` is a pure module behind a `load`/persist seam, which is what keeps the
  storage swap a one-file change.
- Remembering a *scroll position*, a composer draft, or which sidebar view was open.
- Remembering the **effective** project (the `entries[0]` fallback) rather than the chosen one.
  The store does not know the effective project — it is derived in `buildChatListModel` from a
  roster the store publishes — and pushing it back into the store would make the fallback
  self-perpetuating: the first project a workspace ever showed you would become the one it
  remembers forever, whether or not you ever chose it.

  **The cost of that, stated:** while `activeProjectKey` names a project that no longer resolves
  in this workspace (its org project was deleted, its checkout removed), the chat list shows
  `entries[0]` and the store still says the stale key — so a session selected in that state is
  filed under the stale project rather than the visible one. It is then not restored for the
  project the user was actually in, and could be restored later under the stale one if that key
  ever resolves again. Accepted rather than fixed: the state is self-healing (choosing any project
  makes the two agree), the worst outcome is one forgotten slot, and the alternative is either
  re-deriving `buildChatListModel` inside the store or a component→store write-back — the two
  things this section exists to refuse. It is also not new; a single global `activeProjectKey`
  could always be stale, with a single global `activeSessionId` on top of it.

## 8. Review triage

One independent Codex pass over the implementation returned six findings. Three were confirmed
and fixed, each with a test that fails without the fix; three were rejected.

| # | finding | verdict |
|---|---|---|
| 1 | a session selected while `activeProjectKey` is stale-and-unresolvable is filed under the stale project | **confirmed, not fixed** — recorded in §7 above with the reasoning |
| 2a | the `activeProjectKey === key` early return can skip restoring a session on re-selecting the current project | **rejected** — the hook in §5 covers exactly that state (nothing selected, roster holds it), so the early return costs nothing |
| 2b | …and it means an unchanged project never refreshes its LRU entry, so a heavily-used scope can be evicted by scopes opened once | **confirmed, fixed** — `setActiveScope` now rewrites the entry on the way *in*, making eviction least-recently-**used** |
| 3 | the migration gated on the `selectionMemory` field being *absent*, so a present-but-unreadable value dropped the legacy key without writing back — losing the selection on every boot rather than once | **confirmed, fixed** — the gate is now "did the stored memory yield any entries" |
| 4 | the migration's first-matching-pin lookup may file the key under a workspace boot never visits | **rejected** — it is character-for-character `selectScopeForServer`'s own rule, which is what boot resolves its scope by, so the two cannot disagree. A comment now states the coupling |
| 5 | `selectRailServer` lets `Sign out` act on a membership other than the active relay context's | **rejected** — reachable only when the active relay context has *no* membership, where there is nothing to sign out of; and every item in that menu names the row it acts on, which is the invariant that matters. Note the auth overlay does **not** cover the rail, so "it is behind a gate" would have been the wrong reason |
| 6 | `setActiveSession` writes `localStorage` on every session selection | **confirmed, fixed** — made idempotent, which matters because the editor-to-session mirror re-selects the already-active tab. The 256-slot cap is left alone; the blob is ~15 KB at the cap and selections are human-paced |
