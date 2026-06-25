import { describe, expect, it } from "vitest";
import {
  canManage,
  canRead,
  canWrite,
  effectiveRole,
  toDaemonShareRole,
} from "./effective-role.js";
import { InMemoryRelayStore, type WorkspaceRole } from "./store.js";

describe("effectiveRole", () => {
  it("returns null when the user is not a workspace member", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const user = await store.createUser("pk-user", "User");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });

    await expect(effectiveRole(store, user.id, { workspaceId: workspace.id })).resolves.toBeNull();
  });

  it("returns the workspace member role", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const user = await store.createUser("pk-user", "User");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: user.id, role: "member" });

    await expect(effectiveRole(store, user.id, { workspaceId: workspace.id })).resolves.toBe("member");
  });

  it("prefers project membership over workspace membership", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const user = await store.createUser("pk-user", "User");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: user.id, role: "viewer" });
    await store.upsertProjectMember({ projectId: project.id, userId: user.id, role: "admin" });

    await expect(effectiveRole(store, user.id, { projectId: project.id })).resolves.toBe("admin");
  });

  it("uses project workspace membership when there is no project member row", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const user = await store.createUser("pk-user", "User");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: user.id, role: "member" });

    await expect(effectiveRole(store, user.id, { projectId: project.id })).resolves.toBe("member");
  });

  it("prefers machine share over workspace membership", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const user = await store.createUser("pk-user", "User");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const machine = await store.createMachine("pk-machine", "Dev", owner.id, workspace.id);
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: user.id, role: "admin" });
    await store.upsertShare(machine.id, user.id, "observer");

    await expect(effectiveRole(store, user.id, { machineId: machine.id })).resolves.toBe("viewer");
  });

  it("returns owner for the machine owner", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const machine = await store.createMachine("pk-machine", "Dev", owner.id, workspace.id);

    await expect(effectiveRole(store, owner.id, { machineId: machine.id })).resolves.toBe("owner");
  });

  it("uses machine workspace membership when there is no machine share", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUser("pk-owner", "Owner");
    const user = await store.createUser("pk-user", "User");
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const machine = await store.createMachine("pk-machine", "Dev", owner.id, workspace.id);
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: user.id, role: "admin" });

    await expect(effectiveRole(store, user.id, { machineId: machine.id })).resolves.toBe("admin");
  });

  it("maps roles to daemon share roles", () => {
    expect(toDaemonShareRole("owner")).toBe("collaborator");
    expect(toDaemonShareRole("admin")).toBe("collaborator");
    expect(toDaemonShareRole("member")).toBe("collaborator");
    expect(toDaemonShareRole("viewer")).toBe("observer");
  });

  it("checks manage, write, and read permissions", () => {
    const roles: Array<WorkspaceRole | null> = ["owner", "admin", "member", "viewer", null];

    expect(roles.map(canManage)).toEqual([true, true, false, false, false]);
    expect(roles.map(canWrite)).toEqual([true, true, true, false, false]);
    expect(roles.map(canRead)).toEqual([true, true, true, true, false]);
  });
});
