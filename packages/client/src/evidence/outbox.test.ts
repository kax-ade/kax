// @vitest-environment node
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { EvidenceOutbox } from "./outbox.js";
import { scope, seal, deferred } from "./test-support.js";
async function setup() {
  const factory = new IDBFactory(), name = crypto.randomUUID(), outbox = new EvidenceOutbox(factory, name), image = await seal();
  const intent = (id = "operation-a") => outbox.intent({ id, scope, sessionId: "chat-a", text: "request", images: [{ receipt: image.receipt, bytes: image.copyBytes(), fileName: "a.png" }], createdAt: 1, status: "pending" });
  return { outbox, intent, factory, name };
}
describe("durable evidence outbox", () => {
  it("cannot delete a replacement operation through a second concurrent discard", async () => {
    const s = await setup(); await s.intent(); await s.outbox.insert(scope, "chat-a", "operation-a", "request", 1);
    const held = deferred<void>(), close = s.outbox.close.bind(s.outbox); let closes = 0;
    s.outbox.close = async (...args) => { const index = ++closes; await close(...args); if (index === 2) await held.promise; };
    const first = s.outbox.discard(scope, "operation-a"), second = s.outbox.discard(scope, "operation-a").catch(error => error);
    await first; await s.intent(); await s.outbox.insert(scope, "chat-a", "operation-a", "request", 1);
    held.resolve(); await second;
    expect(await s.outbox.list(scope)).toHaveLength(1);
    await s.outbox.update(scope, "chat-a", { operationId: "operation-a", text: "replacement", version: 2, attachments: [] });
    expect((await s.outbox.list(scope))[0].composer?.text).toBe("replacement");
  });
  it("rejects a composer supplied with a new intent", async () => {
    const s = await setup(); await s.intent(); const row = (await s.outbox.list(scope))[0];
    await expect(s.outbox.intent({ ...row, id: "forged", composer: { operationId: "forged", text: "hidden bytes", version: 1, attachments: [{ id: "binary", extra: new ArrayBuffer(5 * 1024 * 1024) }] } })).rejects.toThrow(/intent|delivery/);
    expect(await s.outbox.list(scope)).toHaveLength(1);
  });
  it.each([new Blob([new Uint8Array(5 * 1024 * 1024)]), new ArrayBuffer(5 * 1024 * 1024)])("refuses unaccounted binary attachment fields", async bytes => {
    const s = await setup(); await s.intent(); await s.outbox.insert(scope, "chat-a", "operation-a", "request", 1);
    await expect(s.outbox.update(scope, "chat-a", { operationId: "operation-a", text: "edited", version: 2, attachments: [{ id: "binary", extra: { bytes } }] })).rejects.toThrow(/attachment|binary/i);
    expect((await s.outbox.list(scope))[0].composer?.text).toBe("request");
  });
  it("survives reload as inspectable intent without automatic reinsertion", async () => {
    const s = await setup(); await s.intent(); const reloaded = new EvidenceOutbox(s.factory, s.name);
    expect((await reloaded.list(scope))[0].status).toBe("pending");
    expect(await reloaded.list({ ...scope, viewerId: "changed-profile" })).toEqual([]);
    await expect(reloaded.insert({ ...scope, viewerId: "other" }, "chat-a", "operation-a", "request", 1)).rejects.toThrow();
  });
  it("keeps latest retained composer text after closure and releases its marker", async () => {
    const s = await setup(); await s.intent(); await s.outbox.insert(scope, "chat-a", "operation-a", "request", 1);
    await s.outbox.update(scope, "chat-a", { operationId: "operation-a", text: "edited", version: 2, attachments: [] });
    await expect(s.outbox.close(scope, "chat-a", "operation-a", "request")).rejects.toThrow(/not durably retained/);
    expect((await s.outbox.list(scope))[0].status).toBe("inserted");
    await s.outbox.close(scope, "chat-a", "operation-a", "edited");
    expect((await s.outbox.list(scope))[0].composer?.text).toBe("edited");
    await s.intent("operation-b"); await s.outbox.insert(scope, "chat-a", "operation-b", "request", 1);
  });
  it("bounds edits including retained ordinary attachments and rolls back failed quota changes", async () => {
    const s = await setup(); await s.intent(); await s.outbox.insert(scope, "chat-a", "operation-a", "request", 1);
    await expect(s.outbox.update(scope, "chat-a", { operationId: "operation-a", text: "x".repeat(160_001), version: 2, attachments: [] })).rejects.toThrow(/too large/);
    await expect(s.outbox.update(scope, "chat-a", { operationId: "operation-a", text: "edited", version: 2, attachments: Array.from({ length: 5 }, (_, n) => ({ id: String(n) })) })).rejects.toThrow(/too large/);
    expect((await s.outbox.list(scope))[0].composer?.text).toBe("request");
  });
});
