// @vitest-environment node
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { EvidenceComposers, type EvidenceComposerSnapshot } from "./composer.js";
import { EvidenceOutbox } from "./outbox.js";
import { deferred, scope, seal } from "./test-support.js";
async function setup() {
  const outbox = new EvidenceOutbox(new IDBFactory(), crypto.randomUUID()), registry = new EvidenceComposers(outbox);
  let snapshot: EvidenceComposerSnapshot = { text: "", attachments: [] }, current = true, blocked = false;
  const listeners = new Set<() => void>();
  const change = (value: EvidenceComposerSnapshot) => { snapshot = value; for (const fn of listeners) fn(); };
  const port = { scope, sessionId: "chat-a", current: () => current, snapshot: () => snapshot, setText: (text: string) => change({ ...snapshot, text }),
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }, blocked(value: boolean) { blocked = value; } };
  const registration = registry.register(port), evidence = await seal();
  const intent = () => outbox.intent({ id: "op-a", scope, sessionId: "chat-a", text: "reviewed", images: [{ receipt: evidence.receipt, bytes: evidence.copyBytes(), fileName: "evidence.png" }], status: "pending", createdAt: 1 });
  return { outbox, registry, registration, port, change, intent, value: () => snapshot, blocked: () => blocked, revoke: () => { current = false; } };
}
describe("exact unsent evidence composers", () => {
  it("rechecks the retained binding synchronously at the dispatch boundary", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    const dispatch = await s.registration.beforeSend("reviewed");
    expect(dispatch).toBeTypeOf("function");
    s.revoke(); expect(() => dispatch!()).toThrow(/changed|available/);
    expect(s.registration.retained()).toBe(true);
  });
  it("allows ordinary drafts when local evidence custody is unavailable", async () => {
    const s = await setup(); s.revoke();
    await expect(s.registration.beforeSend("ordinary draft")).resolves.toBeUndefined();
  });
  it("commits intent/marker before UI insertion and never inserts twice", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    expect(s.value().text).toBe("reviewed"); expect(s.blocked()).toBe(false);
    expect((await s.outbox.list(scope))[0].status).toBe("inserted");
    await expect(s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0)).rejects.toThrow(/changed/);
  });
  it("preserves new typing and refuses source revocation during the journal await", async () => {
    const s = await setup(), held = deferred<void>(); await s.intent();
    const insert = s.outbox.insert.bind(s.outbox); s.outbox.insert = async (...args) => { await held.promise; await insert(...args); };
    let source = true; const work = s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0, () => source);
    source = false; s.change({ text: "my new draft", attachments: [] }); held.resolve();
    await expect(work).rejects.toThrow(/changed after persistence/); expect(s.value().text).toBe("my new draft");
    expect((await s.outbox.list(scope))[0].status).toBe("inserted");
  });
  it("refuses ambiguous split-pane destinations", async () => {
    const s = await setup(), other = s.registry.register(s.port); await s.intent();
    expect(s.registry.snapshot(scope, "chat-a")).toBeUndefined();
    await expect(s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0)).rejects.toThrow(/Open this exact chat/); other.dispose();
    expect(s.registry.snapshot(scope, "chat-a")).toEqual({ version: 0, empty: true });
    await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    expect(s.value().text).toBe("reviewed");
  });
  it("refuses only source revocation during persistence even when the composer stays empty", async () => {
    const s = await setup(), held = deferred<void>(); await s.intent();
    const insert = s.outbox.insert.bind(s.outbox); s.outbox.insert = async (...args) => { await held.promise; await insert(...args); };
    let current = true; const work = s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0, () => current);
    current = false; held.resolve(); await expect(work).rejects.toThrow(/changed after persistence/);
    expect(s.value().text).toBe("");
  });
  it("retains completed attachments and final edited text before ordinary Send", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    const attachment = { id: "file-a", content: [{ type: "text", text: "[file](/work/game/a.png)" }], status: { type: "complete" } };
    s.change({ text: "edited", attachments: [attachment] }); expect(s.blocked()).toBe(true);
    s.change({ text: "", attachments: [attachment] });
    s.change({ text: "", attachments: [] });
    (await s.registration.beforeSend("edited", [attachment]))?.();
    const row = (await s.outbox.list(scope))[0]; expect(row.status).toBe("closed"); expect(row.composer?.text).toBe("edited"); expect(row.composer?.attachments).toEqual([attachment]);
  });
  it("does not send through failed persistence and restores empty cleared text", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    s.change({ text: "", attachments: [] }); s.change({ text: "", attachments: [] });
    s.outbox.update = async () => { throw new Error("disk failed"); };
    await expect(s.registration.beforeSend("reviewed")).rejects.toThrow(/disk failed/);
    expect(s.value().text).toBe("reviewed"); expect(s.blocked()).toBe(true); expect((await s.outbox.list(scope))[0].status).toBe("inserted");
  });
  it("does not overwrite typing after Send cleared the old draft", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    s.change({ text: "", attachments: [] }); s.change({ text: "", attachments: [] });
    const held = deferred<void>(); s.outbox.update = async () => held.promise;
    const sending = s.registration.beforeSend("reviewed"); s.change({ text: "new typing", attachments: [] }); held.reject(new Error("disk failed"));
    await expect(sending).rejects.toThrow(); expect(s.value().text).toBe("new typing");
  });
  it("retains the outgoing text while uploads finish and newer typing appears", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    const attachment = { id: "upload", name: "sprite.png", content: [{ type: "text", text: "sprite path" }] };
    s.change({ text: "reviewed", attachments: [attachment] });
    s.change({ text: "", attachments: [attachment] });
    s.change({ text: "next draft", attachments: [attachment] });
    s.change({ text: "next draft", attachments: [] });
    (await s.registration.beforeSend("reviewed", [attachment]))?.();
    expect(s.value().text).toBe("next draft"); expect(s.blocked()).toBe(false);
    const row = (await s.outbox.list(scope))[0]; expect(row.composer?.text).toBe("reviewed"); expect(row.composer?.attachments).toEqual([attachment]);
  });
  it("keeps an identical restored or pasted draft ambiguous until reviewed recovery", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    const attachment = { id: "upload" };
    s.change({ text: "reviewed", attachments: [attachment] });
    s.change({ text: "", attachments: [attachment] });
    s.change({ text: "reviewed", attachments: [attachment] });
    expect(s.blocked()).toBe(true);
    expect(s.registry.snapshot(scope, "chat-a")?.empty).toBe(false);
    s.change({ text: "", attachments: [] });
    expect(s.registry.snapshot(scope, "chat-a")?.empty).toBe(false);
    s.change({ text: "unrelated", attachments: [] });
    await expect(s.registration.beforeSend("unrelated")).rejects.toThrow(/earlier evidence draft/);
    expect((await s.outbox.list(scope))[0].status).toBe("inserted");
  });
  it("retains a disposed draft fence instead of authorizing it in another binding", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    s.registration.dispose(); expect(s.registration.retained()).toBe(true);
    await expect(s.registration.beforeSend("reviewed")).rejects.toThrow(/no longer available/);
  });
  it("releases a detached retained guard after the destination is cleared and its operation discarded", async () => {
    const s = await setup(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    s.registration.dispose();
    const current = s.registry.register(s.port);
    expect(s.registration.retained()).toBe(true);
    await expect(s.registration.beforeSend("new draft")).rejects.toThrow(/no longer available/);
    s.change({ text: "", attachments: [] });
    expect(s.registry.cleared(scope, "chat-a")).toBe(true);
    await s.outbox.discard(scope, "op-a"); s.registry.discarded(scope, "chat-a", "op-a");
    expect(s.registration.retained()).toBe(false);
    expect(s.registry.snapshot(scope, "chat-a")?.empty).toBe(true);
    await expect(current.beforeSend("new draft")).resolves.toBeUndefined();
  });
  it("allows only one concurrent Send callback to claim an outgoing candidate", async () => {
    const s = await setup(), held = deferred<void>(); await s.intent(); await s.registry.insert(scope, "chat-a", "op-a", "reviewed", 0);
    s.change({ text: "", attachments: [] });
    const update = s.outbox.update.bind(s.outbox); s.outbox.update = async (...args) => { await held.promise; return update(...args); };
    const first = s.registration.beforeSend("reviewed");
    await expect(s.registration.beforeSend("reviewed")).rejects.toThrow(/already being retained/);
    held.resolve(); (await first)?.(); expect((await s.outbox.list(scope))[0].status).toBe("closed");
  });
});
