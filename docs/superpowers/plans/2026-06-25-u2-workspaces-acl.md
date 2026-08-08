# U2: Workspaces / Projects / 4-layer ACL — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans`. **In autonomous mode** each coding task is dispatched to **Codex** (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root); Claude does the two-stage review.

**Goal:** Land §3, §5, and §8 of `docs/superpowers/specs/2026-06-25-user-system-design.md`: workspace + project models (and their many-to-many memberships), a `Machine.workspaceId` + `Session.projectId` link, a workspace-scoped invite, the 4-layer `effectiveRole` resolver (session → machine → project → workspace, most-specific-wins), REST CRUD for workspaces / projects / members / invites, the socket room-join check (`session.join` / `machine.join`) wired to the resolver, daemon enforcement fed through the existing `forwarder.setDefaultRole` channel, and the §8 data backfill migration.

**Out of U2 scope:** `ProjectCheckout` (lands in U6); `Session.checkoutId` (U6); per-session granular sharing; cross-workspace machine sharing. `User.publicKey` is finally retired in this phase's §8 migration.

**Architecture:** All relay-side; daemon side only gets a new mapping in the forwarder. The resolver is a pure function (`effectiveRole(store, userId, scope)`) that walks layers in order and returns one of `owner | admin | member | viewer | null` (the 4-tier `WorkspaceRole`). A small mapping function turns the 4-tier into the daemon's existing 3-tier `Role` (`owner | collaborator | observer`) so the existing daemon enforcement (`manager.effectiveRole`, `setDefaultRole`) keeps working without changes. Per §11.1, every new store method is added to the interface and both the in-memory and Prisma implementations, with the shared `runStoreSuite` covering both.

**Tech Stack:** unchanged from U1.

**Defaults (§12):** Most-specific-wins; `WorkspaceMember.role` defaults to `viewer` when omitted (registration creates `owner`). Workspace `Invite` carries a `role` field (default `member`).

**Self-review (after writing):** Every U2 bullet in §9 of the spec maps to a task:
- "Workspace/WorkspaceMember/Project/ProjectMember models" → T2 (schema) + T3 (store layer).
- "machine.workspaceId / session.projectId" → T2.
- "workspace-scoped Invite" → T2 (schema) + T7 (REST).
- "effectiveRole resolver" → T4.
- "REST CRUD" → T5, T6.
- "relay + daemon enforcement wired to the resolver" → T8 (relay) + T9 (daemon plumbing).
- "the §8 migration" → T10.
- "Tests" → covered per task; T11 wraps with workspace-wide green gates.

No placeholders. Type names consistent: `WorkspaceRow`, `WorkspaceMemberRow`, `WorkspaceProjectRow` (avoids collision with the existing daemon-side `ProjectInfo`), `WorkspaceRole`, `OrgProjectInfo` (in protocol — distinct from the daemon-side VCS `ProjectInfo`).

---

## File map

**Create**
- `packages/relay/src/effective-role.ts` — pure resolver
- `packages/relay/src/effective-role.test.ts` — unit cases over a fake store
- `packages/relay/src/migrations/<ts>_u2_workspaces/migration.sql` — schema + backfill, produced by `prisma migrate dev`

**Modify**
- `packages/protocol/src/relay.ts` — `WorkspaceRole`, `WorkspaceInfo`, `OrgProjectInfo`, `WorkspaceCreateRequest`, `WorkspaceUpdateRequest`, `WorkspaceMemberRequest`, `WorkspaceInviteRequest`, `WorkspaceInviteConsumeRequest`, `OrgProjectCreateRequest`, `OrgProjectMemberRequest`. Also extend `InviteCreateRequest` to carry an optional `workspaceId` + `role` (or replace it; see Task 7).
- `packages/relay/prisma/schema.prisma` — see §3 of spec; nullable additions
- `packages/relay/src/store.ts` — new row types + interface methods + in-memory impls
- `packages/relay/src/store-prisma.ts` — matching Prisma impls
- `packages/relay/src/store.test.ts` — add to `runStoreSuite` (runs against both stores)
- `packages/relay/src/app.ts` — new REST routes + tweaks to invite + share
- `packages/relay/src/live.ts` — socket room-join uses the resolver instead of inline `ownerUserId`/`findShare`
- `packages/relay/src/server.ts` — no functional change (no new env vars in U2)

---

### Task 1: Protocol — workspace/project/invite schemas

**Files:**
- Modify: `packages/protocol/src/relay.ts`
- Modify: `packages/protocol/src/relay.test.ts`

- [ ] **Step 1: Append (under a `// ---- workspaces / projects (U2) ----` heading):**

```ts
export const WorkspaceRole = z.enum(["owner", "admin", "member", "viewer"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

export const WorkspaceInfo = z.object({
  workspaceId: z.string(),
  name: z.string(),
  createdAt: Timestamp,
  role: WorkspaceRole, // the caller's effective role in this workspace
});
export type WorkspaceInfo = z.infer<typeof WorkspaceInfo>;

export const WorkspaceMemberInfo = z.object({
  userId: UserId,
  displayName: z.string(),
  role: WorkspaceRole,
  createdAt: Timestamp,
});
export type WorkspaceMemberInfo = z.infer<typeof WorkspaceMemberInfo>;

export const OrgProjectInfo = z.object({
  projectId: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  createdAt: Timestamp,
});
export type OrgProjectInfo = z.infer<typeof OrgProjectInfo>;

export const WorkspaceCreateRequest = z.object({ name: z.string().min(1) });
export type WorkspaceCreateRequest = z.infer<typeof WorkspaceCreateRequest>;

export const WorkspaceUpdateRequest = z.object({ name: z.string().min(1) });
export type WorkspaceUpdateRequest = z.infer<typeof WorkspaceUpdateRequest>;

export const WorkspaceMemberRequest = z.object({
  userId: UserId,
  role: WorkspaceRole,
});
export type WorkspaceMemberRequest = z.infer<typeof WorkspaceMemberRequest>;

export const WorkspaceInviteRequest = z.object({
  role: WorkspaceRole.default("member"),
});
export type WorkspaceInviteRequest = z.infer<typeof WorkspaceInviteRequest>;

export const WorkspaceInviteResponse = z.object({
  code: z.string(),
  workspaceId: z.string(),
  role: WorkspaceRole,
  expiresAt: Timestamp,
});
export type WorkspaceInviteResponse = z.infer<typeof WorkspaceInviteResponse>;

export const WorkspaceInviteConsumeRequest = z.object({ code: z.string().min(1) });
export type WorkspaceInviteConsumeRequest = z.infer<typeof WorkspaceInviteConsumeRequest>;

export const OrgProjectCreateRequest = z.object({ name: z.string().min(1) });
export type OrgProjectCreateRequest = z.infer<typeof OrgProjectCreateRequest>;

export const OrgProjectMemberRequest = z.object({
  userId: UserId,
  role: WorkspaceRole,
});
export type OrgProjectMemberRequest = z.infer<typeof OrgProjectMemberRequest>;
```

- [ ] **Step 2: Round-trip tests** in `relay.test.ts`. One `describe("U2 workspace schemas", …)` block with `WorkspaceCreateRequest`, `WorkspaceMemberRequest`, `OrgProjectInfo`, `WorkspaceInviteRequest.parse({})` (defaults to `role:"member"`).

- [ ] **Step 3: Verify**

```
pnpm --filter @cadre/protocol test
pnpm --filter @cadre/protocol typecheck
```

- [ ] **Step 4: Commit**

```
git add packages/protocol/src/relay.ts packages/protocol/src/relay.test.ts
git commit -m "feat(protocol): add U2 workspace/project/invite schemas"
```

---

### Task 2: Prisma schema + migration (additive; no backfill yet)

**Files:**
- Modify: `packages/relay/prisma/schema.prisma`
- Created (by Prisma): `packages/relay/prisma/migrations/<ts>_u2_workspaces/migration.sql`

- [ ] **Step 1: Add the new models** at the bottom of `schema.prisma`:

```prisma
model Workspace {
  id        String            @id @default(cuid())
  name      String
  createdAt DateTime          @default(now())
  members   WorkspaceMember[]
  projects  WorkspaceProject[]
  invites   WorkspaceInvite[]
  machines  Machine[]
}

model WorkspaceMember {
  workspaceId String
  workspace   Workspace @relation(fields: [workspaceId], references: [id])
  userId      String
  user        User      @relation(fields: [userId], references: [id])
  role        String   // "owner" | "admin" | "member" | "viewer"
  createdAt   DateTime  @default(now())

  @@id([workspaceId, userId])
  @@index([userId])
}

model WorkspaceProject {
  id          String   @id @default(cuid())
  workspaceId String
  workspace   Workspace @relation(fields: [workspaceId], references: [id])
  name        String
  createdAt   DateTime @default(now())
  members     WorkspaceProjectMember[]
  sessions    Session[]

  @@index([workspaceId])
}

model WorkspaceProjectMember {
  projectId String
  project   WorkspaceProject @relation(fields: [projectId], references: [id])
  userId    String
  user      User             @relation(fields: [userId], references: [id])
  role      String   // "owner" | "admin" | "member" | "viewer"

  @@id([projectId, userId])
  @@index([userId])
}

model WorkspaceInvite {
  code            String   @id
  workspaceId     String
  workspace       Workspace @relation(fields: [workspaceId], references: [id])
  role            String   // "owner" | "admin" | "member" | "viewer"
  createdByUserId String
  expiresAt       DateTime
  usedByUserId    String?
  createdAt       DateTime @default(now())

  @@index([workspaceId])
}
```

- [ ] **Step 2: Modify `Machine`** — add an *optional* `workspaceId` (backfilled in T10):

```prisma
model Machine {
  id          String    @id @default(cuid())
  publicKey   String    @unique
  name        String
  ownerUserId String
  owner       User      @relation(fields: [ownerUserId], references: [id])
  workspaceId String?
  workspace   Workspace? @relation(fields: [workspaceId], references: [id])
  createdAt   DateTime  @default(now())
  lastSeenAt  DateTime  @default(now())
  sessions    Session[]

  @@index([workspaceId])
}
```

- [ ] **Step 3: Modify `Session`** — add optional `projectId`:

```prisma
model Session {
  id            String   @id
  machineId     String
  machine       Machine  @relation(fields: [machineId], references: [id])
  projectId     String?
  project       WorkspaceProject? @relation(fields: [projectId], references: [id])
  class         String
  status        String
  encryptedMeta String
  updatedAt     DateTime

  @@index([machineId])
  @@index([projectId])
}
```

- [ ] **Step 4: Modify `KeyGrant`** — add `granteeDeviceId String @default("")` and include it in `@@id`:

```prisma
model KeyGrant {
  machineId        String
  scope            String
  sessionId        String @default("")
  granteeUserId    String
  granteeDeviceId  String @default("")
  boxedKey         String
  nonce            String
  senderPublicKey  String

  @@id([machineId, scope, sessionId, granteeUserId, granteeDeviceId])
  @@index([machineId, granteeUserId])
}
```

(Existing rows will get `""` from the default — that's the "legacy / all devices" sentinel called out in spec §8.)

- [ ] **Step 5: Leave the existing `User` and `Invite` models alone for now.** Task 10 (the §8 data migration) is what rewires legacy user data and drops `User.publicKey`; Task 7 reuses the existing `Invite` table by adding a `workspaceId` + `role` column there *or* by introducing `WorkspaceInvite` (preferred — done here as a separate model so the legacy `Invite` rows survive).

- [ ] **Step 6: Generate + apply the migration**

```bash
export DATABASE_URL="postgres://cadre:cadre@localhost:55432/cadre"
cd packages/relay
npx prisma migrate dev --name u2_workspaces
# if migrate dev refuses noninteractive, fall back to:
#   npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script > migrations/<ts>_u2_workspaces/migration.sql
#   npx prisma migrate deploy
npx prisma generate
cd -
```

- [ ] **Step 7: Verify**

```
pnpm --filter cadre-relay typecheck
```

Will fail because store methods still don't exist; Task 3 fixes that. Don't commit this on its own — bundle the schema migration with Task 3's commit. Skip ahead to Task 3 and commit them together to keep `main` green.

Actually — **separate commits are easier to revert**. The cleaner pattern: commit the schema migration with a deliberate `# typecheck=red, fixed in next commit` note in the body. Choose whichever the operator (Codex) prefers; the **gate** is at the end of Task 3, not here.

```
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations/
git commit -m "feat(relay): U2 schema: Workspace/Project/Invite + Machine.workspaceId" -m "Typecheck stays red until Task 3 lands the store impls."
```

---

### Task 3: Store layer (row types + interface + in-memory + Prisma + suite)

**Files:**
- Modify: `packages/relay/src/store.ts`, `packages/relay/src/store-prisma.ts`, `packages/relay/src/store.test.ts`

- [ ] **Step 1: New row types** in `store.ts`:

```ts
export type WorkspaceRole = "owner" | "admin" | "member" | "viewer";

export type WorkspaceRow = {
  id: string;
  name: string;
  createdAt: number;
};

export type WorkspaceMemberRow = {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: number;
};

export type WorkspaceProjectRow = {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: number;
};

export type WorkspaceProjectMemberRow = {
  projectId: string;
  userId: string;
  role: WorkspaceRole;
};

export type WorkspaceInviteRow = {
  code: string;
  workspaceId: string;
  role: WorkspaceRole;
  createdByUserId: string;
  expiresAt: number;
  usedByUserId?: string;
  createdAt: number;
};
```

- [ ] **Step 2: Extend `MachineRow`** with `workspaceId?: string` (still optional — backfilled in T10). Extend the existing `RelayStore.createMachine` signature to accept an optional `workspaceId`; default to undefined.

- [ ] **Step 3: Extend `RelayStore` with new methods:**

```ts
createWorkspace(input: { name: string; ownerUserId: string }): Promise<WorkspaceRow>;
findWorkspace(workspaceId: string): Promise<WorkspaceRow | null>;
listWorkspacesForUser(userId: string): Promise<{ workspace: WorkspaceRow; role: WorkspaceRole }[]>;
renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRow | null>;
deleteWorkspace(workspaceId: string): Promise<boolean>;

upsertWorkspaceMember(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow>;
findWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null>;
listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRow[]>;
removeWorkspaceMember(workspaceId: string, userId: string): Promise<boolean>;

createWorkspaceProject(input: { workspaceId: string; name: string }): Promise<WorkspaceProjectRow>;
findWorkspaceProject(projectId: string): Promise<WorkspaceProjectRow | null>;
listWorkspaceProjects(workspaceId: string): Promise<WorkspaceProjectRow[]>;
deleteWorkspaceProject(projectId: string): Promise<boolean>;

upsertProjectMember(input: { projectId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceProjectMemberRow>;
findProjectMember(projectId: string, userId: string): Promise<WorkspaceProjectMemberRow | null>;
listProjectMembers(projectId: string): Promise<WorkspaceProjectMemberRow[]>;
removeProjectMember(projectId: string, userId: string): Promise<boolean>;

createWorkspaceInvite(input: { workspaceId: string; role: WorkspaceRole; createdByUserId: string; expiresAt: number }): Promise<WorkspaceInviteRow>;
consumeWorkspaceInvite(code: string, userId: string, now: number): Promise<WorkspaceInviteRow | null>;

setMachineWorkspace(machineId: string, workspaceId: string): Promise<MachineRow | null>;
listMachinesInWorkspace(workspaceId: string): Promise<MachineRow[]>;
```

- [ ] **Step 4: Implement all of these on `InMemoryRelayStore` and `PrismaRelayStore`.**

`createWorkspace(ownerUserId)` MUST also insert a `WorkspaceMemberRow` with role `"owner"` for that user, atomically (Prisma side: `prisma.$transaction([...])`).

For `listWorkspacesForUser`, join `WorkspaceMember` to `Workspace`; return one entry per membership row, with the caller's `role`.

`consumeWorkspaceInvite` does the "consume once" pattern: in Prisma use `$transaction` with the conditional update; in-memory check `usedByUserId === undefined && expiresAt > now` then set the field. On success, **also** insert/upsert a `WorkspaceMember` row for the consuming user at the invite's role. Return the invite row.

- [ ] **Step 5: Extend `runStoreSuite`** with cases for each new method (use the same explicit-`expect` pattern as U1). Cover:
  - Create workspace → owner membership exists; `listWorkspacesForUser` includes it with role "owner".
  - Add a member at role "member"; `findWorkspaceMember` returns it; `removeWorkspaceMember` succeeds.
  - Project create + member upsert + list + remove round-trip.
  - Workspace invite create + consume → membership created with the invite's role; second consume → null; expired consume → null.
  - `setMachineWorkspace` updates the row; `listMachinesInWorkspace` returns it.

Run the suite with **and** without `DATABASE_URL`:
- `pnpm --filter cadre-relay test`
- `DATABASE_URL=postgres://cadre:cadre@localhost:55432/cadre pnpm --filter cadre-relay test`

Both green.

- [ ] **Step 6: Typecheck**

```
pnpm --filter cadre-relay typecheck
```

Green.

- [ ] **Step 7: Commit**

```
git add packages/relay/src/store.ts packages/relay/src/store-prisma.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): U2 store interface + in-memory + Prisma impls"
```

---

### Task 4: `effectiveRole` resolver

**Files:**
- Create: `packages/relay/src/effective-role.ts`
- Create: `packages/relay/src/effective-role.test.ts`

- [ ] **Step 1: Define the resolver signature:**

```ts
import type { RelayStore, WorkspaceRole } from "./store.js";
import type { ShareRow } from "./store.js";

export interface RoleScope {
  workspaceId?: string;
  projectId?: string;
  machineId?: string;
  sessionId?: string;
}

/** Most-specific-wins. Returns null when no layer grants. */
export async function effectiveRole(store: RelayStore, userId: string, scope: RoleScope): Promise<WorkspaceRole | null> {
  // 1. session grant — not in U2 (session-layer grants live on the daemon).
  //    For relay-side reads, we only consult layers 2-4.
  if (scope.machineId) {
    const share = await store.findShare(scope.machineId, userId);
    if (share) return shareToWorkspaceRole(share.role);
    const machine = await store.findMachine(scope.machineId);
    if (machine?.ownerUserId === userId) return "owner";
    if (machine?.workspaceId && !scope.workspaceId) scope = { ...scope, workspaceId: machine.workspaceId };
  }
  if (scope.projectId) {
    const member = await store.findProjectMember(scope.projectId, userId);
    if (member) return member.role;
    if (!scope.workspaceId) {
      const project = await store.findWorkspaceProject(scope.projectId);
      if (project) scope = { ...scope, workspaceId: project.workspaceId };
    }
  }
  if (scope.workspaceId) {
    const member = await store.findWorkspaceMember(scope.workspaceId, userId);
    if (member) return member.role;
  }
  return null;
}

function shareToWorkspaceRole(role: ShareRow["role"]): WorkspaceRole {
  return role === "collaborator" ? "member" : "viewer";
}

/** Map the 4-tier resolver result to the daemon's 3-tier role for `forwarder.setDefaultRole`. */
export function toDaemonShareRole(role: WorkspaceRole): "collaborator" | "observer" {
  switch (role) {
    case "viewer": return "observer";
    default: return "collaborator";
  }
}

export function canManage(role: WorkspaceRole | null): boolean {
  return role === "owner" || role === "admin";
}
export function canWrite(role: WorkspaceRole | null): boolean {
  return role === "owner" || role === "admin" || role === "member";
}
export function canRead(role: WorkspaceRole | null): boolean {
  return role !== null;
}
```

- [ ] **Step 2: Tests** — use an in-memory `RelayStore` seeded by hand, plus several scenarios:

  - User is not a workspace member: `effectiveRole(store, user, { workspaceId })` returns `null`.
  - User is a `WorkspaceMember(member)`: returns `"member"`.
  - User is a `WorkspaceMember(viewer)` but also a `WorkspaceProjectMember(admin)`: returns `"admin"` (project wins over workspace).
  - User has a per-machine `Share(observer)` and is a workspace `admin`: machine layer wins → `"viewer"`.
  - User is the `Machine.ownerUserId`: returns `"owner"`.
  - `canManage` / `canWrite` / `canRead` truth tables exercised.

- [ ] **Step 3: Verify**

```
pnpm --filter cadre-relay test -- effective-role
pnpm --filter cadre-relay typecheck
```

Both green.

- [ ] **Step 4: Commit**

```
git add packages/relay/src/effective-role.ts packages/relay/src/effective-role.test.ts
git commit -m "feat(relay): add 4-layer effectiveRole resolver"
```

---

### Task 5: REST — workspace CRUD + members

**Files:**
- Modify: `packages/relay/src/app.ts`
- Modify: `packages/relay/src/auth.routes.test.ts` (or split into a new `workspaces.routes.test.ts` — choose whichever keeps each file under ~400 lines)

- [ ] **Step 1: Routes** (all require a bearer principal with `kind === "user"`):

  - `POST /workspaces { name }` → create + owner-membership; reply `WorkspaceInfo`.
  - `GET /workspaces` → all workspaces the caller is a member of with their effective role.
  - `GET /workspaces/:id` → require non-null `effectiveRole`. Reply `WorkspaceInfo`.
  - `PATCH /workspaces/:id { name }` → require `canManage`.
  - `DELETE /workspaces/:id` → require `canManage`. (For U2, **only** allow delete if there are no machines bound. Otherwise reply 409 — the spec leaves cross-workspace migration out of scope; this prevents orphans without solving the full lifecycle.)

  - `GET /workspaces/:id/members` → require non-null role.
  - `POST /workspaces/:id/members { userId, role }` → require `canManage` AND the new role is not `owner` (one owner per workspace; transfers are out of scope).
  - `PATCH /workspaces/:id/members/:userId { role }` → require `canManage`.
  - `DELETE /workspaces/:id/members/:userId` → require `canManage`. Cannot remove the workspace `owner`.

- [ ] **Step 2: Tests**

  - Authenticated user with no workspaces sees `[]`.
  - Create returns a workspace; subsequent `GET` includes it.
  - Add a member; another logged-in user sees the workspace.
  - Non-manager `PATCH` → 401 (uniform). Manager succeeds.
  - Owner cannot be removed; attempting → 409.

- [ ] **Step 3: Verify**

```
pnpm --filter cadre-relay test
pnpm --filter cadre-relay typecheck
```

Both green.

- [ ] **Step 4: Commit**

```
git add packages/relay/src/app.ts packages/relay/src/*.test.ts
git commit -m "feat(relay): add /workspaces CRUD + members"
```

---

### Task 6: REST — projects + members

**Files:**
- Modify: `packages/relay/src/app.ts`
- Modify: `packages/relay/src/*.test.ts`

- [ ] **Step 1: Routes** (under a workspace; require non-null workspace role):

  - `GET /workspaces/:id/projects` → list `OrgProjectInfo[]`.
  - `POST /workspaces/:id/projects { name }` → require `canWrite` at workspace level. Reply `OrgProjectInfo`.
  - `GET /projects/:id` → require non-null `effectiveRole({ projectId })`.
  - `DELETE /projects/:id` → require `canManage` at workspace or project level.

  - `GET /projects/:id/members` → require non-null role.
  - `POST /projects/:id/members { userId, role }` → require `canManage`.
  - `PATCH /projects/:id/members/:userId { role }` → require `canManage`.
  - `DELETE /projects/:id/members/:userId` → require `canManage`.

- [ ] **Step 2: Tests** mirror Task 5 cases.

- [ ] **Step 3: Verify + commit**

```
pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck
git add packages/relay/src/app.ts packages/relay/src/*.test.ts
git commit -m "feat(relay): add workspace project CRUD + members"
```

---

### Task 7: Workspace-scoped invites

**Files:**
- Modify: `packages/relay/src/app.ts`
- Modify: `packages/relay/src/*.test.ts`

- [ ] **Step 1: Routes:**

  - `POST /workspaces/:id/invites { role? }` → require `canManage`. Defaults `role:"member"`. Reply `WorkspaceInviteResponse`. `expiresAt = Date.now() + inviteTtlMs`.
  - `POST /invites/workspace/consume { code }` (bearer required, `kind:"user"`) → consume; reply with the new `WorkspaceInfo`. The store method (`consumeWorkspaceInvite`) already creates the membership.

  - **Keep** the legacy `POST /invites { kind:"machine" }` machine-invite path until U3 retires it, but make it `canManage` over the principal's *default workspace* — for U2, set `kind: "user"` invite to be a no-op (return 410 Gone with `{ error: "user invites have been replaced by open signup" }`) and `kind: "machine"` to behave as today (it disappears in U3).

- [ ] **Step 2: Tests:** create an invite for workspace W1 with role `member`; consume from a second user; verify they appear in `GET /workspaces/W1/members` with role `member`; verify a second consume returns 400; verify expired invites are rejected.

- [ ] **Step 3: Verify + commit**

```
git commit -m "feat(relay): add workspace-scoped invites"
```

---

### Task 8: Wire socket room-join to `effectiveRole`

**Files:**
- Modify: `packages/relay/src/live.ts`

- [ ] **Step 1: In `live.ts`** replace the `allowed = machine !== null && (ownerUserId === principal.id || findShare(...))` block in the `room` handler with:

```ts
import { effectiveRole, canRead } from "./effective-role.js";
// …
const role = await effectiveRole(deps.store, principal.id, { machineId: machine?.id, sessionId: request.type === "session.join" ? request.sessionId : undefined });
if (!machine || !canRead(role)) return ack?.({ ok: false });
```

This keeps the **uniform-401-on-no-access** behavior intact while resolving via the 4-layer rule. The presence path (`addRelayViewer`) is unaffected.

- [ ] **Step 2: Tests** — extend the existing `live.test.ts` (or `forwarding.test.ts`, whichever covers `room` semantics) with cases:
  - workspace `viewer` can join the session of a machine in that workspace.
  - workspace non-member cannot.
  - per-machine `Share(collaborator)` overrides workspace `viewer`.

- [ ] **Step 3: Verify + commit**

```
pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck
git add packages/relay/src/live.ts packages/relay/src/*.test.ts
git commit -m "feat(relay): route socket room-join through 4-layer effectiveRole"
```

---

### Task 9: Daemon role plumbing — relay computes per-machine shares from workspace membership

**Files:**
- Modify: `packages/relay/src/app.ts` (the existing `GET /machines/:id/shares` route and the `shareEvents.emit("share", …)` path)
- New helper in `packages/relay/src/effective-role.ts`

**Why:** The daemon's `forwarder.syncShares()` reads `/machines/:id/shares` to populate per-user default roles. Today shares are explicit rows (`Share` model). Under the 4-layer model, the relay must **derive** the share list for a machine: workspace members + project members (for projects on this machine — irrelevant in U2 since checkout doesn't yet exist) + explicit `Share` overrides. For U2 we cover workspace + machine layers (project layer is for U6).

- [ ] **Step 1: Add a `computeMachineShares(store, machineId)`** helper to `effective-role.ts`:

```ts
import type { MachineShareInfo } from "@cadre/protocol";

/** Derived view of "who can talk to this machine, at what role" — for the daemon's setDefaultRole. */
export async function computeMachineShares(store: RelayStore, machineId: string): Promise<MachineShareInfo[]> {
  const machine = await store.findMachine(machineId);
  if (!machine) return [];
  const owner = await store.findUserById(machine.ownerUserId);
  const out = new Map<string, MachineShareInfo>(); // userId -> info (last-write-wins by precedence)
  if (machine.workspaceId) {
    const members = await store.listWorkspaceMembers(machine.workspaceId);
    for (const m of members) {
      if (m.userId === machine.ownerUserId) continue;
      const user = await store.findUserById(m.userId);
      if (!user) continue;
      out.set(m.userId, {
        machineId, userId: m.userId,
        role: toDaemonShareRole(m.role),
        publicKey: user.publicKey, displayName: user.displayName,
      });
    }
  }
  const explicit = await store.listShares(machineId);
  for (const s of explicit) {
    const user = await store.findUserById(s.userId);
    if (!user) continue;
    out.set(s.userId, { machineId, userId: s.userId, role: s.role, publicKey: user.publicKey, displayName: user.displayName });
  }
  return [...out.values()];
}
```

- [ ] **Step 2: Replace the body of `GET /machines/:id/shares`** to call `computeMachineShares(deps.store, id)` instead of `listShares` + per-row lookups. The shape is identical.

- [ ] **Step 3: Emit derived-share events** when a workspace member is added/changed/removed (the same `shareEvents.emit("share", …)`/`shareEvents.emit("share.removed", …)` channel the share routes already use):
  - On `POST /workspaces/:id/members`, `PATCH /workspaces/:id/members/:userId`, `DELETE /workspaces/:id/members/:userId`: for every machine bound to the workspace, emit a `"share"` event with the new derived role (or `"share.removed"` if the user lost access). Reuse `shareEvents`.

- [ ] **Step 4: Tests:** an existing test (`forwarding.test.ts` covers shareEvents) — add: adding a workspace member to a workspace that contains machine M emits the equivalent `share` event for M with the mapped role.

- [ ] **Step 5: Verify + commit**

```
pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck
git add packages/relay/src/app.ts packages/relay/src/effective-role.ts packages/relay/src/*.test.ts
git commit -m "feat(relay): derive machine shares from workspace membership"
```

---

### Task 10: §8 data migration — backfill existing rows

**Why:** The spec §8 (and the spec opener) mandates: move every legacy `User.publicKey` to a `Device(kind:"desktop")`, give each `User` a placeholder email + an unusable password hash, create a personal workspace per machine owner, set every `Machine.workspaceId` accordingly, and stamp `KeyGrant.granteeDeviceId = ""` (already done via the default in Task 2). After the backfill, drop the legacy `User.publicKey` column.

**Files:**
- Modify: `packages/relay/prisma/schema.prisma` (drop `User.publicKey`)
- New: `packages/relay/prisma/migrations/<ts>_u2_backfill/migration.sql` — produced by `prisma migrate dev` and **manually augmented** with the data-backfill SQL **before** the `ALTER TABLE … DROP COLUMN "publicKey"`.

- [ ] **Step 1: Write the data backfill** as a SQL migration that runs before the `DROP COLUMN`:

```sql
-- Backfill: User -> Device
INSERT INTO "Device" ("id", "userId", "publicKey", "kind", "name", "createdAt", "lastSeenAt")
SELECT
  encode(gen_random_bytes(12), 'base64') AS id,
  u."id" AS "userId",
  u."publicKey" AS "publicKey",
  'desktop' AS "kind",
  'legacy' AS "name",
  COALESCE(u."createdAt", now()),
  now()
FROM "User" u
WHERE NOT EXISTS (SELECT 1 FROM "Device" d WHERE d."publicKey" = u."publicKey");

-- Backfill: User -> placeholder email + emailVerifiedAt
UPDATE "User"
SET "email" = COALESCE("email", "id" || '@local.invalid'),
    "passwordHash" = COALESCE("passwordHash", '$argon2id$v=19$m=65536,t=3,p=4$' || encode(gen_random_bytes(16), 'base64') || '$' || encode(gen_random_bytes(32), 'base64')),
    "emailVerifiedAt" = COALESCE("emailVerifiedAt", now());

-- Backfill: one Workspace per distinct ownerUserId; member = owner; bind every machine.
WITH owners AS (SELECT DISTINCT "ownerUserId" FROM "Machine")
INSERT INTO "Workspace" ("id", "name", "createdAt")
SELECT
  encode(gen_random_bytes(12), 'base64'),
  'Personal',
  now()
FROM owners
WHERE NOT EXISTS (
  SELECT 1 FROM "WorkspaceMember" wm WHERE wm."userId" = owners."ownerUserId" AND wm."role" = 'owner'
);

-- Make the new workspace memberships
INSERT INTO "WorkspaceMember" ("workspaceId", "userId", "role", "createdAt")
SELECT
  w."id",
  u."id",
  'owner',
  now()
FROM "User" u
JOIN "Workspace" w ON w."name" = 'Personal'
WHERE NOT EXISTS (SELECT 1 FROM "WorkspaceMember" wm WHERE wm."workspaceId" = w."id" AND wm."userId" = u."id")
  AND EXISTS (SELECT 1 FROM "Machine" m WHERE m."ownerUserId" = u."id");

-- Set Machine.workspaceId where still null.
UPDATE "Machine" m
SET "workspaceId" = wm."workspaceId"
FROM "WorkspaceMember" wm
WHERE wm."userId" = m."ownerUserId" AND wm."role" = 'owner' AND m."workspaceId" IS NULL;

-- KeyGrant.granteeDeviceId is already '' by default (set in T2). No backfill needed.

-- Finally, drop the legacy User.publicKey column.
ALTER TABLE "User" DROP COLUMN "publicKey";
```

**Important:** the backfill assumes a single "Personal" workspace per existing user. If your scratch DB is empty, the data-backfill SQL is a no-op — that's fine.

- [ ] **Step 2: Remove `publicKey` from the `User` model** in `schema.prisma`. The store-layer's `findUserByPublicKey` and the daemon-side `EnrollUser*` flows are now ONLY against `Device` (the spec calls this "E2E KeyGrants target devices"). Update:

  - `RelayStore.findUserByPublicKey` → returns the *owning user* of a `Device` with that publicKey, when the device is non-revoked. Both impls.
  - `createUserWithPassword` — no longer needs a `publicKey` argument. Update the U1 caller (`POST /auth/register`) to omit it. Update the store interface, both impls, and the routes.
  - `createUser(publicKey, displayName)` → keep the *legacy* signature in the in-memory store **only** for the existing tests that haven't migrated, OR delete it and update the affected tests. Either is acceptable; pick the smaller diff.
  - The old `EnrollUserRequest` (key-based user enroll) was an admin-only flow and no longer applies (open signup replaces it per D3). The route can be removed. (`/enroll/machine` stays — U3 retires it.)

- [ ] **Step 3: Run the migration**

```bash
export DATABASE_URL="postgres://cadre:cadre@localhost:55432/cadre"
cd packages/relay
npx prisma migrate dev --name u2_backfill
# fallback if needed: migrate diff + manual SQL insertion above + migrate deploy
npx prisma generate
cd -
```

- [ ] **Step 4: Verify**

```
pnpm --filter cadre-relay test
DATABASE_URL=postgres://cadre:cadre@localhost:55432/cadre pnpm --filter cadre-relay test
pnpm -r typecheck
```

All green.

- [ ] **Step 5: Commit**

```
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations/ \
        packages/relay/src/store.ts packages/relay/src/store-prisma.ts \
        packages/relay/src/app.ts packages/relay/src/*.test.ts
git commit -m "feat(relay): U2 §8 migration — backfill workspaces, retire User.publicKey"
```

---

### Task 11: Close-out gate

- [ ] **Step 1:** `pnpm -r typecheck` — green.
- [ ] **Step 2:** `pnpm --filter cadre-relay test` — green.
- [ ] **Step 3:** `DATABASE_URL=… pnpm --filter cadre-relay test` — green (Prisma-backed cases included).
- [ ] **Step 4:** Each other package's tests still pass (`@cadre/protocol`, `cadred`, `cadre`, `@cadre/transport`, `@cadre/client`).
- [ ] **Step 5: Two-stage Claude self-review against §3, §5, §8.** Verify:
  - 4-layer ACL walks session → machine → project → workspace.
  - Owner can't be removed; uniform-401 on cross-tenant access; role mapping (admin→owner; member→collaborator; viewer→observer) is exactly the spec.
  - §8 backfill steps land in the migration SQL; legacy `publicKey` column is removed.
  - Workspace-scoped invites (`WorkspaceInvite`) exist; `kind:"user"` invite is retired.
  - The relay still emits `share` events that the daemon's `forwarder.syncShares()` can consume — the daemon code path is unchanged.

U2 done. Move on to U3.
