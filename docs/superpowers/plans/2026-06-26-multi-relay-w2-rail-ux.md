# W2 — Workspace Rail + Switch UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. Coding dispatched to Codex (`gpt-5.5`) with two-stage Claude review. Steps use `- [ ]`.

**Goal:** Replace the in-sidebar workspace dropdown with a Slack-style **workspace rail** (grouped by relay), wire switching through `controller.switchContext`, and add the add/join/pin flow + per-relay account menu. Builds on W1 (`contexts`, `active`, `pinnedWorkspaces`, `relayAccounts`, `switchContext`, `selectActiveRelayAccount`).

**Architecture:** A new `WorkspaceRail` column sits left of the existing `WorkspaceSidebar`. It lists a Local entry (always, for now — W3 gates by platform), then per relay account a labeled group of its pinned workspace icons resolved from that context's org tree, an active highlight, a `+` add/join/pin dialog, and a bottom account menu. Clicking an icon calls `controller.switchContext({ contextId, workspaceId })`. `OrgWorkspaceContents` drops its dropdown and renders the active workspace node selected by the rail.

**Tech stack:** React + TS, zustand, shadcn ui primitives already in `components/ui`, lucide icons, vitest + Playwright (GUI dev framework).

---

## File structure

- Create `packages/client/src/components/WorkspaceRail.tsx` — the rail column + grouping.
- Create `packages/client/src/components/WorkspaceRail.test.tsx`.
- Create `packages/client/src/components/AddWorkspaceDialog.tsx` — connect-relay / pin / create / join.
- Create `packages/client/src/components/AddWorkspaceDialog.test.tsx`.
- Create `packages/client/src/components/AccountMenu.tsx` — per-relay accounts, sign out, open dashboard.
- Modify `packages/client/src/components/WorkspaceSidebar.tsx` — `OrgWorkspaceContents` drops the workspace `<Select>` dropdown; renders the active workspace node chosen by `active.workspaceId`; keep project/checkout/session rendering.
- Modify `packages/client/src/components/AppShell.tsx` — render `<WorkspaceRail/>` before `<WorkspaceSidebar/>`.
- Modify `packages/client/src/store/controller.ts` — ensure `switchContext` covers relay→relay and local; add `connectContext(contextId)` if not already (W1 added `switchContext`).
- Modify `packages/client/src/scenarios/registry.tsx` — a rail scenario (two relays, several pins) for screenshot/e2e.
- Possibly reuse the existing login component (found under `components/` — grep `login`) inside `AddWorkspaceDialog` for the add-new-relay path.

Conventions: ASCII-only, `.js` suffixes, shadcn `Button`/`Dialog`/`Select`/`DropdownMenu`, lucide icons, `aria-label`s for testability.

---

## Task 1: WorkspaceRail (render + switch)

**Files:** Create `WorkspaceRail.tsx` + `WorkspaceRail.test.tsx`.

- [ ] **Step 1 (failing test):** render `WorkspaceRail` with a store seeded with two relay accounts (`wss://a`, `wss://b`), each context holding an org tree with named workspaces, and `pinnedWorkspaces` pinning one workspace from each. Assert: a "Local" button is present; a relay group label for each relay (e.g. by host); a button labeled with each pinned workspace's name; clicking a workspace button calls `controller.switchContext({ contextId, workspaceId })` (spy the controller); the active workspace button has `aria-current="true"`.

- [ ] **Step 2:** run `pnpm --filter @cadre/client test -- WorkspaceRail` → FAIL.

- [ ] **Step 3 (implement):** `WorkspaceRail` reads `relayAccounts`, `pinnedWorkspaces`, `contexts`, `active` from the store and `useController()`. Layout: fixed ~60px column, `flex flex-col items-center`. Render order:
  1. **Local** icon button (lucide `Home`/`Monitor`), `aria-label="local workspace"`, active when `active.contextId === "local"`, onClick `controller.switchContext({ contextId: "local" })`.
  2. A thin divider.
  3. For each `relayAccount` (stable order by insertion): a small uppercase relay label (host from `new URL(relayUrl).host`), then for each pinned `{relayUrl, workspaceId}` matching this account, resolve the workspace name from `contexts.get(relayUrl)?.org?.workspaces.find(...)?.name` (fallback to the workspaceId); render a round icon button with the name's initials, `aria-label={name}`, `aria-current={active.contextId===relayUrl && active.workspaceId===workspaceId}`, left active-bar when current, onClick `controller.switchContext({ contextId: relayUrl, workspaceId })`.
  4. `+` button `aria-label="add workspace"` opening `AddWorkspaceDialog` (Task 3) via local state.
  5. spacer (`mt-auto`) then `<AccountMenu/>` (Task 4).
  Provide an `initials(name)` helper (first letters of up to two words, uppercase).

- [ ] **Step 4:** run the test → PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(desktop): add workspace rail with relay-grouped pins and switch`

---

## Task 2: OrgWorkspaceContents drops the dropdown; rail drives selection

**Files:** Modify `WorkspaceSidebar.tsx`; update `WorkspaceSidebar` tests if any assert the dropdown.

- [ ] **Step 1 (failing test):** assert that `OrgWorkspaceContents` (or `WorkspaceSidebar` with an org) no longer renders a `combobox`/`Select` labeled "active workspace", and that it renders the workspace whose id is `active.workspaceId` (seed two workspaces, set active to the second, assert the second's projects show).

- [ ] **Step 2:** run → FAIL (dropdown still present).

- [ ] **Step 3 (implement):** remove the `<Select ... aria-label="active workspace">` block and its handlers from `OrgWorkspaceContents`; compute `activeWorkspace = org.workspaces.find(w => w.workspaceId === activeScope.workspaceId) ?? org.workspaces[0]` (already present); render its projects/checkouts as today. If `active.workspaceId` is undefined and workspaces exist, leave selection to the rail (do not auto-switch here). Keep the "+ Project"/"Add checkout" actions.

- [ ] **Step 4:** run tests → PASS; `typecheck`.

- [ ] **Step 5 (commit):** `refactor(desktop): drive workspace selection from the rail, drop sidebar dropdown`

---

## Task 3: AddWorkspaceDialog (connect relay / pin / create / join)

**Files:** Create `AddWorkspaceDialog.tsx` + test. Reuse the existing login component for the add-new-relay path (grep `components` for the login/enroll UI; reuse it rather than rebuilding auth).

- [ ] **Step 1 (failing test):** with one connected relay account whose org has 3 workspaces (2 unpinned), render the dialog; assert it lists the unpinned workspaces with checkboxes; selecting two and clicking "Pin" calls `store.pinWorkspace` for each; a "Create workspace" input + button calls `controller.createWorkspace(name)`; a "Join via invite" input + button calls the invite-consume path (controller method or relay/org wrapper — add `controller.joinWorkspace(code)` that POSTs `/invites/workspace/consume` via the active account and refetches org).

- [ ] **Step 2:** run → FAIL.

- [ ] **Step 3 (implement):**
  - Sections in a shadcn `Dialog`:
    1. **Relay**: a `Select` of connected `relayAccounts` (by host) + an "Add a relay..." item that reveals the existing login component (URL + login). On successful login, `store.addRelayAccount` + `controller.connectContext` (or `switchContext`) so its org is fetched.
    2. **Pin workspaces**: list the chosen relay context's `org.workspaces` not already pinned, each a checkbox; "Pin selected" calls `store.pinWorkspace({relayUrl, workspaceId})` for each and closes.
    3. **Create**: text input + "Create" → `controller.createWorkspace(name)`; on success auto-pin the returned workspaceId.
    4. **Join**: invite-code input + "Join" → `controller.joinWorkspace(code)`; on success refetch org and auto-pin the joined workspace.
  - Add `joinWorkspace(code: string): Promise<void>` to the Controller (POST `/invites/workspace/consume` via the active account using a `relay/org.ts` helper `consumeWorkspaceInvite`; then `refreshOrgTree`). Add that wrapper to `relay/org.ts` mirroring the existing ones.

- [ ] **Step 4:** run tests → PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(desktop): add-workspace dialog for connect/pin/create/join`

---

## Task 4: AccountMenu (per-relay identity)

**Files:** Create `AccountMenu.tsx` (+ fold a test into WorkspaceRail.test or its own).

- [ ] **Step 1 (failing test):** with two relay accounts, render `AccountMenu`; opening it lists both by displayName/host; clicking "Sign out" for one calls `controller.disconnectContext(relayUrl)` (or `store.removeRelayAccount` + disconnect) and removes that account; an "Open web dashboard" item calls `platform.openExternal` (W3) — for W2 use `window.open` directly with the relay URL (replace with platform in W3).

- [ ] **Step 2:** run → FAIL.

- [ ] **Step 3 (implement):** a `DropdownMenu` triggered by the bottom `@` avatar. Lists each relay account (displayName + host); per-account "Sign out" (removeRelayAccount + disconnect that context + if it was active, `switchContext({contextId:"local"})`); "Open web dashboard" → `window.open(relayUrl, "_blank")`. Add `controller.disconnectContext(contextId)` if missing (stop that context's transport/registry; `removeContext`).

- [ ] **Step 4:** run → PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(desktop): per-relay account menu with sign-out and dashboard link`

---

## Task 5: AppShell integration + scenario + screenshots/e2e

**Files:** Modify `AppShell.tsx`, `scenarios/registry.tsx`.

- [ ] **Step 1:** render `<WorkspaceRail/>` as the first child of the main flex row in `AppShell` (left of `WorkspaceSidebar`).
- [ ] **Step 2:** add a scenario `workspace-rail` seeding two relay accounts + contexts with org trees + several pins + an active workspace; reuse `activateRelayAccount` patterns.
- [ ] **Step 3:** `pnpm --filter @cadre/client screenshots`; Read the rail PNG; confirm grouped-by-relay icons, Local entry, active highlight, `+`, account avatar.
- [ ] **Step 4:** add an e2e in `e2e/scenarios.spec.ts`: load `workspace-rail`, assert Local + a workspace icon visible, click another workspace icon, assert the sidebar shows that workspace's projects.
- [ ] **Step 5:** `pnpm --filter @cadre/client test:e2e` PASS; `pnpm --filter @cadre/client test` PASS.
- [ ] **Step 6 (commit):** `feat(desktop): mount workspace rail in app shell + rail scenario/e2e`

---

## Self-review notes
- **Spec coverage (W2 / §4):** rail grouped-by-relay (T1), switch via `switchContext` (T1), drop dropdown (T2), add/pin/create/join flow incl. multi-pin point-4 (T3), account menu point + sign-out (T4), Local entry (T1; platform-gated in W3), shell mount + verification (T5).
- **Type consistency:** `switchContext({contextId, workspaceId})`, `pinWorkspace`/`unpinWorkspace`, `selectActiveRelayAccount`, `relayAccounts`, `contexts` all from W1 (verified on disk). New controller methods: `joinWorkspace`, `disconnectContext`, `connectContext` (add if absent).
- **Deferred to W3:** `platform.openExternal` for the dashboard link (W2 uses `window.open`); platform-gating the Local entry.
