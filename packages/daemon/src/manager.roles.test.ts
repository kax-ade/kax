import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import type { DaemonEventMsg, PresenceMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}
function ctxWith(connectionId: string, identity: { userId: string; name: string }, sink?: DaemonEventMsg[]): ReplyContext {
  return { connectionId, identity, reply: (e) => sink?.push(e) };
}
function presenceFor(out: DaemonEventMsg[]): PresenceMsg[] {
  return out.filter((e): e is PresenceMsg => e.type === "presence");
}

// Alice (c-a) spawns and is therefore the owner; the spawned session is "s-1".
async function ownedSession(): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "2026-06-09T00:00:00.000Z" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
  await flush();
  return { mgr, out };
}

describe("SessionManager roles — presence + ownership", () => {
  it("stamps the spawner as owner and others as collaborator in presence", async () => {
    const { mgr, out } = await ownedSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-b", { userId: "u-b", name: "Bob" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([
      { userId: "u-a", name: "Alice", role: "owner" },
      { userId: "u-b", name: "Bob", role: "collaborator" },
    ]);
  });

  it("applies machine-level default roles beneath per-session grants (3R)", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-obs", "observer");
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "nope", clientMsgId: "m-1" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);

    // a per-session grant overrides the machine-level default
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-obs", role: "collaborator" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    const after: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "now ok", clientMsgId: "m-2" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, after),
    );
    await flush();
    expect(after.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  });
});

// Issue #103: the daemon half of workspace-member removal. Until this existed, `defaultRoles` had
// no removal path and the daemon kept whatever role it was last told, for the process's lifetime.
describe("SessionManager roles — revocation (issue #103)", () => {
  it("stops reporting a machine role, which is what denies filesystem access", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-gone", "collaborator");
    expect(mgr.machineRoleFor("u-gone")).toBe("collaborator");

    mgr.revokeDefaultRole("u-gone");
    // `FsAuthorizer`'s resolver is `localOwnerRoleResolver(machineRoleFor)`, and `undefined` there
    // is "no role on this machine" -> denied. Absence is the deny signal, so it must be absence.
    expect(mgr.machineRoleFor("u-gone")).toBeUndefined();
  });

  it("does not promote a revoked observer to the collaborator default", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-obs", "observer");
    mgr.revokeDefaultRole("u-obs");

    // The trap this test exists for: session-scoped enforcement is `effectiveRole(...) ===
    // "observer"`, over a map whose miss falls back to `"collaborator"`. A revocation implemented
    // as a bare `defaultRoles.delete` therefore *upgrades* a revoked observer to a writer.
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "still nope", clientMsgId: "m-1" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
  });

  it("drops per-session grants, so a later re-share cannot resurrect them", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-obs", "observer");
    // A per-session grant sits *above* the machine-level role, and this one raised an observer to
    // a writer for one session.
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-obs", role: "collaborator" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    mgr.revokeDefaultRole("u-obs");
    // Re-shared later at the lowest role. If the revocation had left the grant standing, the
    // machine-level `observer` would go back to being outranked by it and the user would silently
    // regain write access they were never re-granted.
    mgr.setDefaultRole("u-obs", "observer");

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "nope", clientMsgId: "m-2" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
  });

  it("a re-share does not activate a per-session grant issued while revoked", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-obs", "observer");
    mgr.revokeDefaultRole("u-obs");
    // Nothing refuses a `role.grant` naming a revoked user — the guard on that command checks the
    // *granter*. While the revocation stands the grant is inert, because `effectiveRole`
    // short-circuits; the danger is the moment the revocation is lifted, when ordinary precedence
    // resumes and this grant would outrank the observer role the user was actually re-given.
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-obs", role: "collaborator" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    mgr.setDefaultRole("u-obs", "observer");

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "nope", clientMsgId: "m-4" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
  });

  it("re-granting after a revocation restores the role", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-back", "collaborator");
    mgr.revokeDefaultRole("u-back");
    mgr.setDefaultRole("u-back", "collaborator");
    expect(mgr.machineRoleFor("u-back")).toBe("collaborator");

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-back", text: "ok", clientMsgId: "m-3" },
      ctxWith("c-back", { userId: "u-back", name: "Back" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  });
});

describe("SessionManager roles — enforcement", () => {
  it("lets a default collaborator send (no error reply)", async () => {
    const { mgr } = await ownedSession();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-b", text: "hi", clientMsgId: "m-1" },
      ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  });

  it("rejects an observer's input with an error to the requester only (no broadcast)", async () => {
    const { mgr, out } = await ownedSession();
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-b", role: "observer" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    const replies: DaemonEventMsg[] = [];
    const broadcastBefore = out.length;
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-b", text: "hi", clientMsgId: "m-2" },
      ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
    // No user_message and no broadcast error were emitted for the rejected input.
    expect(out.slice(broadcastBefore).some((e) => e.type === "session.event" && (e.event.kind === "user_message" || e.event.kind === "error"))).toBe(false);
  });

  it("rejects an observer's permission decision", async () => {
    const { mgr } = await ownedSession();
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-b", role: "observer" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-b", decision: "allow", scope: "once" },
      ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
  });
});

describe("SessionManager roles — granting", () => {
  it("rejects a grant from a non-owner", async () => {
    const { mgr, out } = await ownedSession();
    const replies: DaemonEventMsg[] = [];
    const before = presenceFor(out).length;
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-a", role: "observer" }, ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies));
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
    expect(presenceFor(out).length).toBe(before); // no presence re-emit
  });

  it("an owner grant re-emits presence with the new role", async () => {
    const { mgr, out } = await ownedSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-b", { userId: "u-b", name: "Bob" }));
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-b", role: "observer" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([
      { userId: "u-a", name: "Alice", role: "owner" },
      { userId: "u-b", name: "Bob", role: "observer" },
    ]);
  });
});
