import { describe, expect, it } from "vitest";
import type { KeyGrant } from "@cadre/protocol";
import { InMemoryRelayStore } from "./store.js";

describe("InMemoryRelayStore", () => {
  it("bootstraps the first admin exactly once", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    expect(admin!.isAdmin).toBe(true);
    expect(await store.bootstrapAdmin("pk-other", "Other")).toBeNull();
    expect(await store.findUserByPublicKey("pk-other")).toBeNull();
  });

  it("creates, consumes, and expires invites", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const invite = await store.createInvite("user", admin!.id, Date.now() + 60_000);
    expect(await store.consumeInvite(invite.code, "machine", Date.now())).toBeNull();
    expect(await store.consumeInvite(invite.code, "user", Date.now())).toBeTruthy();
    expect(await store.consumeInvite(invite.code, "user", Date.now())).toBeNull();
    const stale = await store.createInvite("machine", admin!.id, Date.now() - 1);
    expect(await store.consumeInvite(stale.code, "machine", Date.now())).toBeNull();
  });

  it("upserts sessions idempotently and scopes them to machines", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const machine = await store.createMachine("pk-m", "dev-box", admin!.id);
    const session = {
      sessionId: "s-1", machineId: machine.id, class: "app-managed" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    };
    await store.upsertSession(session);
    await store.upsertSession({ ...session, status: "ended" });
    const sessions = await store.listSessions(machine.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.status).toBe("ended");
    await store.removeSession("s-1");
    expect(await store.listSessions(machine.id)).toHaveLength(0);
  });

  it("lists users", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    await store.createUser("pk-u2", "Member");
    const users = await store.listUsers();
    expect(users.map((u) => u.displayName).sort()).toEqual(["Admin", "Member"]);
    expect(users.find((u) => u.id === admin!.id)?.isAdmin).toBe(true);
  });

  it("upserts, finds, and lists machine shares", async () => {
    const store = new InMemoryRelayStore();
    const created = await store.upsertShare("m-1", "u-2", "collaborator");
    expect(created).toMatchObject({ machineId: "m-1", userId: "u-2", role: "collaborator" });
    const updated = await store.upsertShare("m-1", "u-2", "observer"); // re-share updates role
    expect(updated.role).toBe("observer");
    expect(updated.createdAt).toBe(created.createdAt); // re-share preserves createdAt
    expect(await store.listShares("m-1")).toHaveLength(1);
    expect(await store.findShare("m-1", "u-2")).toMatchObject({ role: "observer" });
    expect(await store.findShare("m-1", "u-9")).toBeNull();
    expect(await store.listShares("m-9")).toEqual([]);
  });
});

describe("InMemoryRelayStore key grants + lookups", () => {
  const grant = (over: Partial<KeyGrant> = {}): KeyGrant => ({
    scope: "session", machineId: "m-1", sessionId: "s-1", granteeUserId: "u-1",
    boxedKey: "bk", nonce: "n", senderPublicKey: "mpk", ...over,
  });

  it("upserts grants idempotently keyed by (machine, scope, session, grantee)", async () => {
    const store = new InMemoryRelayStore();
    await store.upsertKeyGrant(grant());
    await store.upsertKeyGrant(grant({ boxedKey: "bk-2" })); // same key tuple -> replace
    await store.upsertKeyGrant(grant({ scope: "machine", sessionId: undefined, boxedKey: "bk-m" }));
    await store.upsertKeyGrant(grant({ granteeUserId: "u-2" })); // other grantee -> invisible to u-1
    const grants = await store.listKeyGrants("m-1", "u-1");
    expect(grants).toHaveLength(2);
    expect(grants.find((g) => g.scope === "session")?.boxedKey).toBe("bk-2");
    expect(grants.find((g) => g.scope === "machine")?.boxedKey).toBe("bk-m");
    expect(await store.listKeyGrants("m-1", "u-3")).toEqual([]);
  });

  it("finds machines, users, and sessions by id", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const machine = await store.createMachine("pk-m", "dev-box", admin!.id);
    expect((await store.findMachine(machine.id))?.ownerUserId).toBe(admin!.id);
    expect(await store.findMachine("nope")).toBeNull();
    expect((await store.findUserById(admin!.id))?.publicKey).toBe("pk-admin");
    expect(await store.findUserById("nope")).toBeNull();
    const session = {
      sessionId: "s-1", machineId: machine.id, class: "app-managed" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    };
    await store.upsertSession(session);
    expect(await store.findSession("s-1")).toEqual(session);
    expect(await store.findSession("nope")).toBeNull();
  });
});
