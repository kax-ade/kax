# U6: Project Checkouts + Desktop Org Management — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans`. **In autonomous mode** each coding task is dispatched to **Codex** (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root); Claude does the two-stage review.

**Goal:** Land §8B of `docs/superpowers/specs/2026-06-25-user-system-design.md`. End state:
- The relay knows where each project is checked out via a `ProjectCheckout {projectId, machineId, path, daemonProjectId}` model.
- `GET /org`, `POST /projects/:id/checkouts`, `DELETE /checkouts/:id` REST routes deliver and mutate the user's workspace → project → checkout tree.
- The relay pushes `org` events to the user's `user:<id>` room when the tree changes, so the user's other devices refetch.
- The desktop client has a `relay/org.ts` wrapper, an org store slice, a redesigned sidebar (`New project` / `Add checkout` / `Ungrouped`), and the existing `SpawnFlow` adapted to spawn-within-checkout.
- A one-shot localStorage → relay migration converts legacy client-side workspaces to the new server model.

**Defaults (§12):**
- `DELETE /checkouts/:id` ALSO issues a daemon `project.remove` (no orphan daemon-side registrations).
- `"local"` machineId is just the direct-connect local daemon; under relay fan-out it is not offered.
- `SpawnFlow` lists existing checkouts AND offers a "browse new path…" action that auto-creates a checkout, then spawns.

**Out of scope:** Re-binding a session to a different checkout; native OS file dialog (PathPicker is daemon-backed); cross-workspace checkouts.

---

## File map

**Create**
- `packages/relay/src/org.routes.test.ts`
- `packages/client/src/relay/org.ts`
- `packages/client/src/relay/org.test.ts`

**Modify**
- `packages/protocol/src/relay.ts` — `OrgTree`, `OrgWorkspaceNode`, `OrgProjectNode`, `OrgCheckoutInfo`, `CheckoutCreateRequest`, `OrgEvent` (with `change: "checkout.created"|"checkout.removed"|"project.created"|"project.removed"|"workspace.created"|"workspace.removed"|"member.changed"`)
- `packages/relay/prisma/schema.prisma` — `ProjectCheckout`
- `packages/relay/src/store.ts`, `store-prisma.ts`, `store.test.ts` — new methods
- `packages/relay/src/app.ts` — `GET /org`, `POST /projects/:id/checkouts`, `DELETE /checkouts/:id`; emit `org` events on workspace/project/checkout mutations
- `packages/relay/src/live.ts` — relay `org` events to `user:<id>` rooms
- `packages/client/src/store/store.ts` — new org slice (`orgWorkspaces`, `orgProjects`, `orgCheckouts`, `setOrgTree`, etc.); migration step (drains the legacy `workspaces` localStorage map into relay calls on first connect with a non-empty legacy state)
- `packages/client/src/components/WorkspaceSidebar.tsx` — redesign: workspace `<Select>` + `New workspace` + per-project blocks with `Add checkout` + Ungrouped bucket
- `packages/client/src/components/SpawnFlow.tsx` — spawn-within-checkout + "browse new path…" branch
- `packages/client/src/scenarios/registry.tsx` — add scenarios for the redesigned sidebar + spawn

---

### Task 1: Protocol — org tree + checkout schemas

Append to `packages/protocol/src/relay.ts`:

```ts
// ---- org tree + checkouts (U6) ----
export const OrgCheckoutInfo = z.object({
  checkoutId: z.string(),
  projectId: z.string(),
  machineId: MachineId,
  path: z.string(),
  daemonProjectId: z.string().nullable(),
  createdAt: Timestamp,
});
export type OrgCheckoutInfo = z.infer<typeof OrgCheckoutInfo>;

export const OrgProjectNode = z.object({
  projectId: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  createdAt: Timestamp,
  checkouts: z.array(OrgCheckoutInfo),
});
export type OrgProjectNode = z.infer<typeof OrgProjectNode>;

export const OrgWorkspaceNode = z.object({
  workspaceId: z.string(),
  name: z.string(),
  role: WorkspaceRole,
  createdAt: Timestamp,
  projects: z.array(OrgProjectNode),
});
export type OrgWorkspaceNode = z.infer<typeof OrgWorkspaceNode>;

export const OrgTree = z.object({
  workspaces: z.array(OrgWorkspaceNode),
});
export type OrgTree = z.infer<typeof OrgTree>;

export const CheckoutCreateRequest = z.object({
  machineId: MachineId,
  path: z.string().min(1),
  daemonProjectId: z.string().min(1).optional(),
});
export type CheckoutCreateRequest = z.infer<typeof CheckoutCreateRequest>;

export const OrgEvent = z.object({
  type: z.literal("org"),
  change: z.enum([
    "workspace.created", "workspace.removed",
    "project.created", "project.removed",
    "checkout.created", "checkout.removed",
    "member.changed",
  ]),
  workspaceId: z.string(),
  projectId: z.string().optional(),
  checkoutId: z.string().optional(),
});
export type OrgEvent = z.infer<typeof OrgEvent>;
```

Tests + commit `feat(protocol): add U6 org tree + checkout schemas`.

---

### Task 2: Prisma schema + migration

```prisma
model ProjectCheckout {
  id              String   @id @default(cuid())
  projectId       String
  project         WorkspaceProject @relation(fields: [projectId], references: [id])
  machineId       String
  machine         Machine  @relation(fields: [machineId], references: [id])
  path            String
  daemonProjectId String?
  createdAt       DateTime @default(now())

  @@index([projectId])
  @@index([machineId])
}
```

Add back-relations `checkouts ProjectCheckout[]` to `WorkspaceProject` and `Machine`.

Also extend `Session` with `checkoutId String?` (the spec calls this out; nullable for legacy sessions). Don't forget the index and back-relation.

Apply via diff+deploy fallback. Commit standalone with the "typecheck red" note.

---

### Task 3: Store layer — ProjectCheckout

Add `WorkspaceProjectCheckoutRow`; methods:

```ts
createCheckout(input: { projectId: string; machineId: string; path: string; daemonProjectId?: string }): Promise<WorkspaceProjectCheckoutRow>;
findCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null>;
listCheckoutsForProject(projectId: string): Promise<WorkspaceProjectCheckoutRow[]>;
listCheckoutsForUser(userId: string): Promise<{ checkout: WorkspaceProjectCheckoutRow; projectName: string; workspaceId: string }[]>;
deleteCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null>;
setCheckoutDaemonProjectId(checkoutId: string, daemonProjectId: string): Promise<WorkspaceProjectCheckoutRow | null>;
```

Implement on both stores; extend `runStoreSuite`. Verify (both, in-memory + DB). Commit.

---

### Task 4: REST — `GET /org` + checkout CRUD

In `packages/relay/src/app.ts`:

- `GET /org` (bearer, `kind:"user"`):
  - List all workspaces the caller is a member of.
  - For each, list projects, and for each project, its checkouts.
  - Reply `OrgTree` matching the protocol shape (timestamps ISO).

- `POST /projects/:id/checkouts { machineId, path, daemonProjectId? }`:
  - Bearer user; require `canWrite` at the project (use `effectiveRole`).
  - Require the user to have access to `machineId` (resolver, any non-null role).
  - Reject if `machine.workspaceId !== project.workspaceId` (cross-workspace checkouts are out of scope per the spec).
  - `createCheckout({ projectId, machineId, path, daemonProjectId })`. Reply `OrgCheckoutInfo`.
  - Emit `org { type:"org", change:"checkout.created", workspaceId, projectId, checkoutId }` to `user:<userId>` room for every workspace member (Task 5 wires the live push).

- `DELETE /checkouts/:id`:
  - Bearer user; resolve the checkout → its project → `canWrite`.
  - Capture the `daemonProjectId` + `machineId` before deletion.
  - `deleteCheckout(id)`.
  - **Default §12 behavior:** if a `daemonProjectId` is present, also send a `project.remove` command to the daemon. The cleanest place is the live layer — emit a "daemon command" event on a new emitter, or **simpler**: rely on the client to issue the `project.remove` after the DELETE returns success (the spec is OK with this — the client is what holds the daemon transport; the relay can't reach a daemon directly via that channel anyway since the daemon's command path is over the relay socket frames).
  - Reply `{ ok: true }`.
  - Emit `org { change:"checkout.removed", workspaceId, projectId, checkoutId }`.

Tests in `packages/relay/src/org.routes.test.ts` cover the happy paths + non-member 401 + cross-workspace machine 400.

Commit `feat(relay): add GET /org + checkout CRUD`.

---

### Task 5: Live push of `org` events

In `packages/relay/src/app.ts`, replace direct `shareEvents`-style emits for `org` events with an emitter `orgEvents`. Pass it through `AppDeps`. Each `POST /workspaces`, `PATCH`, `DELETE`, `POST /workspaces/:id/projects`, etc. emits an `OrgEvent` keyed by `userId` of each affected workspace member. Format: `orgEvents.emit("org", { event, userIds: string[] })`.

In `packages/relay/src/live.ts`, on attach: `deps.orgEvents.on("org", ({ event, userIds }) => { for (const u of userIds) io.to(\`user:${u}\`).emit("org", event); })`.

In `packages/relay/src/server.ts`: construct `orgEvents = new EventEmitter()`; pass to both `buildApp` and `attachLive`.

Tests: a fake socket asserts the `org` event is received after a checkout is created.

Commit `feat(relay): emit live org events to user rooms`.

---

### Task 6: Client `relay/org.ts` wrapper

In `packages/client/src/relay/org.ts`:

```ts
export async function fetchOrgTree(relayUser, fetchImpl?: typeof fetch): Promise<OrgTree> { ... }
export async function createCheckout(relayUser, projectId, body: CheckoutCreateRequest, fetchImpl?: typeof fetch): Promise<OrgCheckoutInfo> { ... }
export async function deleteCheckout(relayUser, checkoutId: string, fetchImpl?: typeof fetch): Promise<void> { ... }
// also: createWorkspace, createOrgProject, addWorkspaceMember (thin wrappers around the U2 REST routes)
```

Each uses the existing `relayAuthenticate(relayUrl, publicKey, secretKey, doFetch)` helper to obtain a token and sends the request. Tests with `fetchImpl` mock the relay responses.

Commit `feat(desktop): add relay/org client wrapper`.

---

### Task 7: Client org store slice

Add to `packages/client/src/store/store.ts`:

```ts
export interface OrgState {
  org: OrgTree | undefined;
  setOrgTree(tree: OrgTree | undefined): void;
  applyOrgEvent(event: OrgEvent): void;  // triggers a refetch
}
```

When `setOrgTree(undefined)`, the redesigned sidebar shows a "loading…" state. `applyOrgEvent` invalidates the tree and triggers a refetch (the controller subscribes and refetches when the local copy goes stale).

Adapt the controller (`packages/client/src/store/controller.ts`):
- After `connectRelayFanout` / `connectRelay`, fetch `GET /org` once.
- On the `org` socket event, refetch.
- Expose `controller.createCheckout(projectId, { machineId, path, daemonProjectId? })` and `controller.deleteCheckout(id)` — these go through `relay/org.ts` then locally refetch the tree.

Tests for the store slice; mock the controller.

Commit `feat(desktop): add org store slice + controller checkout APIs`.

---

### Task 8: Sidebar redesign

Replace `AddProjectRow` (legacy machine+path form) in `WorkspaceSidebar.tsx`. New shape:
- Workspace `<Select>` populated from `orgWorkspaces` (with the `role` shown as a small badge). `New workspace…` button opens a `Dialog` with a name field → `controller.createWorkspace`.
- Per workspace, render projects. Each project shows:
  - Project name + a `New project…` button (only for `canWrite`).
  - `Add checkout…` button → opens a `Dialog` with a machine `<Select>` (workspace machines) + `Browse…` that opens `PathPicker(machineId, "directory")`. On confirm, calls `controller.addDaemonProject(machineId, path)` (from U5) for `daemonProjectId`, then `controller.createCheckout(projectId, { machineId, path, daemonProjectId })`.
- For each checkout, render a checkout card (machine badge + path) → existing `ProjectBlock` for worktrees/sessions, joined from daemon `WorktreeInfo` / `SessionSummary` by `(machineId, daemonProjectId)`.
- A user-level **Ungrouped** bucket shows sessions whose `(machineId, projectId)` doesn't match any checkout (and `projectId`-less human-started sessions).

Update tests for `WorkspaceSidebar` accordingly. Add a scenario `org-sidebar` to `registry.tsx` that seeds a mock org tree.

Commit `feat(desktop): redesign WorkspaceSidebar around org tree + checkouts`.

---

### Task 9: Spawn-within-checkout

In `SpawnFlow.tsx`:
- Replace the "select project" step with "select checkout":
  - List the project's checkouts via the org store slice.
  - Below them, a "Browse new path…" item that opens `PathPicker(machineId, "directory")` to add a new checkout, then continues the spawn against it.
- Pass the spawn-target the resolved `daemonProjectId` (so the daemon spawns under the right cwd).
- Pass `checkoutId` and `projectId` into `session.spawn` so the relay can stamp `Session.projectId` + `Session.checkoutId`.

Tests + scenario update.

Commit `feat(desktop): spawn within a checkout`.

---

### Task 10: localStorage → relay migration

On first relay connect, if the client's localStorage contains a non-empty legacy `workspaces` array (the old client-local model), convert each entry into relay workspaces / projects / checkouts, then clear the local copy. One-shot; idempotent (subsequent connects skip if the migration flag is set).

Tests: pre-seeded localStorage → expected POSTs against the relay → cleared after success.

Commit `feat(desktop): one-shot localStorage->relay org migration`.

---

### Task 11: Close-out

- [ ] `pnpm -r typecheck` green.
- [ ] All relay+cli+client tests green; DB-backed relay tests green.
- [ ] `pnpm --filter @cadre/client screenshots` produces a fresh `org-sidebar.png`; READ it to confirm it renders.
- [ ] `pnpm --filter @cadre/client test:e2e` green.
- [ ] Two-stage self-review against §8B.

U6 done. Full suite green ⇒ User System complete.
