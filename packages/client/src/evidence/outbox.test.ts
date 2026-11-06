// @vitest-environment node
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { EvidenceOutbox } from "./outbox.js";
import { scope, seal } from "./test-support.js";
async function setup() {
  const factory = new IDBFactory(), name = crypto.randomUUID(), outbox = new EvidenceOutbox(factory, name), image = await seal();
  const intent = (id = "operation-a") => outbox.intent({ id, scope, sessionId: "chat-a", text: "request", images: [{ receipt: image.receipt, bytes: image.copyBytes(), fileName: "a.png" }], createdAt: 1, status: "pending" });
  return { outbox, intent, factory, name };
}
describe("durable evidence outbox", () => {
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
