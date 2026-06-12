# Phase 3R GUI — owner-side machine sharing in the desktop client

> Status: Designed · Date: 2026-06-12 · Closes the 3R deferred item "Owner-side GUI
> sharing (machine picker affordance) and sharee-facing share visibility polish"
> (`2026-06-11-phase3r-machine-sharing-design.md` §7). Relay/daemon/CLI sharing (3R) is
> built; this adds the desktop surface over the existing REST endpoints — no relay,
> daemon, or protocol changes.

## 1. Goal and scope

Give the desktop client what `cadre users` + `cadre share` give the CLI: an owner can
share a machine with an enrolled user at a role (`collaborator` | `observer`), see and
adjust existing shares (re-share = role change, upsert semantics, applies live), and a
non-owner opening the same surface learns gracefully that only the owner can manage
shares. Sharee *connect* already works — `GET /machines` lists all machines to any
enrolled user and the picker connects via the 3R key-grant path — so this is purely the
management surface.

**Out of scope** (unchanged 3R/Phase-6 deferrals): share revocation (irrevocable until
per-user keys), frame signatures, registry visibility filtering (owned+shared-only
machine lists), per-session role grants UI (3d's session-level roles already work via
the session surface).

## 2. Approaches considered

- **A (chosen): inline share panel in the existing `RelayControls` dropdown.** Each
  machine row gets a small "share" affordance that expands a per-machine panel inside
  the dropdown. One surface, no new routing/modal machinery, follows the established
  pattern (the dropdown already owns relay onboarding, the relay-only toggle, and the
  machine list).
- **B: a modal dialog.** More chrome and a new modal pattern for a form with three
  controls — no benefit at this scale.
- **C: a dedicated settings/sharing page.** The GUI has no settings routing today;
  overkill for one form.

## 3. Components

### 3.1 `packages/client/src/relay/shares.ts` — REST client (new)

Browser-safe, stateless functions mirroring `relay/registry.ts` conventions
(`fetchImpl` seam, `relayAuthenticate` from `@cadre/transport/client` for the bearer
token — a fresh challenge per call group is fine at this scale):

```ts
export interface RelayUserInfo { userId: string; displayName: string; online: boolean }
export interface ShareInfo { machineId: string; userId: string; role: "collaborator" | "observer"; displayName: string }

listUsers(relayUrl, identity, fetchImpl?): Promise<RelayUserInfo[]>          // GET /users
listShares(relayUrl, identity, machineId, fetchImpl?): Promise<ShareInfo[]>  // GET /machines/:id/shares
createShare(relayUrl, identity, machineId, userId, role, fetchImpl?): Promise<void> // POST /machines/:id/shares
```

`listShares` throws a typed `NotOwnerError` on 401 (the relay returns a uniform 401 for
"not the owner" — the GUI renders it as "only this machine's owner can manage shares").
Other non-OK responses throw plain errors with the status.

### 3.2 `packages/client/src/components/SharePanel.tsx` (new)

Props: `{ machineId: string; fetchImpl?: typeof fetch }`. Reads `relayUser` from the
store. On mount loads shares + users in parallel:

- **Owner view:** current shares as `displayName — role` rows; below, a form: user
  `<select>` (enrolled users minus self, online dot in the label), role `<select>`
  (`collaborator` default | `observer`), "Share" button → `createShare` → reload shares.
  Re-selecting an existing sharee with a different role updates the row after reload
  (upsert). Errors render inline (`text-destructive`, matching RelayControls).
- **Non-owner view:** the `NotOwnerError` message ("only this machine's owner can manage
  shares") — the sharee-facing visibility polish.
- Loading state: a muted "loading…" line.

### 3.3 `RelayControls.tsx` (modify)

Each machine row gains a `share` text-button on the right; clicking toggles
`sharingMachineId` state (one panel open at a time, re-click closes). The panel renders
directly under that machine's row inside the dropdown. The dropdown stays `w-72`.

## 4. Data flow and trust

All calls are user-bearer REST against the relay the user enrolled with; the relay
enforces owner-only share creation (uniform 401, no enumeration) exactly as for the CLI.
Live propagation needs nothing from the GUI: the relay pushes the `share` uplink event
to the daemon, which admits the sharee and publishes key grants (3R). The GUI just
refreshes its share list after a successful POST.

## 5. Error handling

- 401 on `listShares`/`createShare` → not-owner message (also covers a stale identity).
- Network/other failures → inline error text with the failed action and status.
- Empty users list (single-user relay) → the form is replaced by "no other enrolled
  users to share with".

## 6. Testing

Component tests (vitest + testing-library, matching `RelayControls.test.tsx` patterns)
with a fake `fetchImpl` — no real relay (signing is pure-JS tweetnacl; the fake fetch
accepts any signature):

1. Owner flow: panel lists existing shares; selecting a user + role and submitting POSTs
   the right body and refreshes the list.
2. Non-owner: 401 from `GET shares` renders the not-owner message and no form.
3. Self-exclusion + empty-users message.
4. `shares.ts` unit tests: URL/body shapes, bearer header, `NotOwnerError` on 401.
