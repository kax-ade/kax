import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_LABELS, FIELD_LABELS, assistantReply, checkCurrent, emptyIdea, type Brief, type Idea } from "@cadre/game-ideas-plugin/model";
import { GameIdeasActions, inspectReferenceImage, registerGameIdeasBridge } from "./gameIdeasBridge.js";
import type { GameIdeasSupport } from "./bundled/api.js";
import { validateStoredIdea, type IdeasRepository, type StoredIdea } from "./gameIdeasStore.js";
import { PluginBridgeSession, type PluginBridgeCallContext, type PluginMachineBridgeIdentity, type PluginBridgeCallRequest } from "../workbench/pluginBridge.js";

class MemoryIdeas implements IdeasRepository {
  readonly documents = new Map<string, StoredIdea>();
  private key(scope: string, id: string) { return JSON.stringify([scope, id]); }
  async list(scope: string) { return [...this.documents].filter(([key]) => JSON.parse(key)[0] === scope).map(([, { idea }]) => ({ id: idea.id, title: idea.title, engine: idea.engine })); }
  async read(scope: string, id: string) { const value = this.documents.get(this.key(scope, id)); return value ? structuredClone(value) : undefined; }
  async remove(scope: string, id: string, expected: number) {
    const current = await this.read(scope, id);
    if (!current || current.idea.revision !== expected) throw new Error("changed");
    if (current.idea.pending || current.idea.handover?.status === "writing") throw new Error("operation running");
    this.documents.delete(this.key(scope, id));
  }
  async update(scope: string, id: string, expected: number | undefined, mutate: (current: StoredIdea | undefined) => StoredIdea) {
    const current = await this.read(scope, id);
    if (current && current.idea.revision !== expected) throw new Error("changed in another tab");
    if (!current && expected !== undefined) throw new Error("missing");
    const revision = (current?.idea.revision ?? -1) + 1;
    const output = mutate(current); output.idea.revision = revision;
    validateStoredIdea(output);
    this.documents.set(this.key(scope, id), structuredClone(output)); return structuredClone(output);
  }
}
const identity: PluginMachineBridgeIdentity = { pluginId: "cadre.game-ideas", contributionId: "cadre.game-ideas.editor", instanceId: "frame-one", machineId: "m1", contextId: "local" };
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function design(): StoredIdea {
  const idea = emptyIdea("idea-one"); idea.title = "Rain garden";
  idea.brief = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, `Design ${key}`])) as Brief;
  idea.check = assistantReply(checkReply(), idea, "check", "claude", "chosen-model").check;
  return { idea, images: {} };
}
function checkReply() { return JSON.stringify({ reply: "Keep the first playable small.", check: { points: Object.keys(CHECK_LABELS).map(key => ({ key, status: "question", note: "Verify in a playable." })), topRisk: "Too many mechanics at once." } }); }
async function fixture(document = design()) {
  const parent = await mkdtemp(join(tmpdir(), "cadre-ideas-test-")); temporary.push(parent);
  const repository = new MemoryIdeas(); await repository.update("local-m1-owner", document.idea.id, undefined, () => document);
  const locks = new Set<string>();
  vi.stubGlobal("navigator", { locks: { request: async (key: string, _options: unknown, callback: (lock: object | null) => Promise<unknown>) => {
    if (locks.has(key)) return callback(null);
    locks.add(key); try { return await callback({}); } finally { locks.delete(key); }
  } } });
  let sequence = 0, writable = true, owner = "owner";
  const listeners = new Set<() => void>(), cleanup = new Set<() => void>();
  const support: GameIdeasSupport = {
    scope: who => `${who.contextId}-${who.machineId}-${owner}`, current: () => writable,
    watch: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    readSettings: vi.fn(async (): ReturnType<GameIdeasSupport["readSettings"]> => ({ settings: { enabled: true, vendor: "claude", model: "chosen-model" }, version: "settings-v1", ready: true, ideaChat: true })),
    complete: vi.fn(async (): ReturnType<GameIdeasSupport["complete"]> => ({ type: "prompt.enhance.result", machineId: "m1", requestId: "assist-one", purpose: "idea", outcome: "ok", text: checkReply(), vendor: "claude", model: "chosen-model" })),
    chooseParent: vi.fn(async () => parent),
    createDirectory: vi.fn(async (_machine, path) => { await mkdir(path); }),
    makeDirectory: vi.fn(async (_machine, path) => { await mkdir(path); }),
    writeFile: vi.fn(async (_machine, path, bytes) => { await writeFile(path, bytes); }),
    draftAvailable: vi.fn(() => true), openDraft: vi.fn(async () => {}),
  };
  const context: PluginBridgeCallContext = { canWrite: true, takeBlob: () => undefined,
    registerCleanup: callback => { cleanup.add(callback); return () => { cleanup.delete(callback); }; } };
  const actions = new GameIdeasActions(support, repository, () => `new-${++sequence}`, async () => "image/png");
  const run = (method: Parameters<GameIdeasActions["run"]>[0], params: Record<string, unknown> = {}, ctx = context) => actions.run(method, params, identity, ctx);
  const saved = async () => (await repository.read("local-m1-owner", "idea-one"))!;
  const changeAccess = (allowed: boolean) => { writable = allowed; listeners.forEach(listener => listener()); };
  const changeOwner = () => { owner = "someone-else"; listeners.forEach(listener => listener()); };
  return { parent, support, context, actions, repository, run, saved, changeAccess, changeOwner, cleanup };
}
describe("game idea host actions", () => {
  it("retries the retained final user turn without appending a duplicate question", async () => {
    const document = design(); document.idea.messages = Array.from({ length: 38 }, (_, index) => ({ id: `turn-${index}`, role: index % 2 ? "assistant" : "user", text: "Explore rain" }));
    const f = await fixture(document);
    vi.mocked(f.support.complete).mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "The final question" })).rejects.toThrow(/unavailable/);
    const failed = (await f.saved()).idea; expect(failed.messages).toHaveLength(39);
    const reply = await f.run("assist", { id: "idea-one", expectedRevision: failed.revision, mode: "chat", text: "The final question", retry: true }) as Idea;
    expect(reply.messages).toHaveLength(40); expect(reply.messages.filter(row => row.text === "The final question")).toHaveLength(1);
    expect(reply.messages[39]!.role).toBe("assistant"); expect(f.support.complete).toHaveBeenCalledTimes(2);
  });
  it("keeps every incomplete folder path when a second handover also fails", async () => {
    const f = await fixture(); vi.mocked(f.support.writeFile).mockRejectedValue(new Error("disk full"));
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/folder was kept/);
    const first = (await f.saved()).idea;
    await expect(f.run("handover", { id: "idea-one", expectedRevision: first.revision })).rejects.toThrow(/folder was kept/);
    const second = (await f.saved()).idea;
    expect(second.handover!.path).not.toBe(first.handover!.path);
    expect(second.handoverHistory).toEqual([{ status: "failed", path: first.handover!.path }]);
  });
  it("refuses inference before a valid maximum-sized reply could exceed saved conversation space", async () => {
    const document = design(); document.idea.messages = Array.from({ length: 30 }, (_, index) => ({ id: `turn-${index}`, role: index % 2 ? "assistant" : "user", text: "\u0001".repeat(1150) }));
    const f = await fixture(document);
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "Keep this question" })).rejects.toThrow(/saved-text limit/);
    expect(f.support.complete).not.toHaveBeenCalled(); expect((await f.saved()).idea.messages).toHaveLength(30);
  });
  it("holds reply space against concurrent brief edits until the reply is saved", async () => {
    const document = design(); document.idea.messages = Array.from({ length: 30 }, (_, index) => ({ id: `turn-${index}`, role: index % 2 ? "assistant" : "user", text: "\u0001".repeat(800) }));
    const f = await fixture(document);
    vi.mocked(f.support.complete).mockImplementationOnce(async () => {
      const current = (await f.saved()).idea;
      const largeBrief = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, "\u0001".repeat(1200)]));
      await expect(f.run("save", { id: "idea-one", expectedRevision: current.revision, patch: { brief: largeBrief } })).rejects.toThrow(/saved-text limit/);
      return { type: "prompt.enhance.result", machineId: "m1", requestId: "reserved", purpose: "idea", outcome: "ok", vendor: "claude", text: JSON.stringify({ reply: "\u0001".repeat(6000), proposedBrief: largeBrief }) };
    });
    const reply = await f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "Keep this question" }) as Idea;
    expect(reply.messages).toHaveLength(32); expect(reply.messages[31]!.text).toBe("\u0001".repeat(6000));
    expect(reply.brief).toEqual(document.idea.brief);
    expect(reply.replyReserveBytes).toBeUndefined();
  });
  it("refuses another handover before touching disk when retaining its paths would fill operation storage", async () => {
    const document = design(); document.idea.handover = { status: "failed", path: "/old/" + "x".repeat(32_000) };
    document.idea.handoverHistory = [{ status: "failed", path: "/older/" + "y".repeat(32_900) }];
    const f = await fixture(document); vi.mocked(f.support.chooseParent).mockResolvedValue("/" + "z".repeat(1000));
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/saved-text limit/);
    expect(f.support.createDirectory).not.toHaveBeenCalled(); expect((await f.saved()).idea.handover).toEqual(document.idea.handover);
    expect((await f.saved()).idea.handoverHistory).toEqual(document.idea.handoverHistory);
  });
  it("leaves room to record failure before creating a folder near the operation limit", async () => {
    const document = design(); document.idea.handover = { status: "failed", path: "/games/previous" };
    document.idea.handoverHistory = [{ status: "failed", path: "/games/" + "x".repeat(65_250) }];
    const f = await fixture(document); vi.mocked(f.support.writeFile).mockRejectedValueOnce(new Error("disk full"));
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/saved-text limit/);
    expect(f.support.createDirectory).not.toHaveBeenCalled();
    expect((await f.saved()).idea.handover).toEqual(document.idea.handover);
  });
  it("bounds a provider failure's saved error and releases reply space for retry", async () => {
    const f = await fixture(); vi.mocked(f.support.complete).mockRejectedValueOnce(new Error("\u0001".repeat(10_000)));
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "Keep this question" })).rejects.toThrow();
    const saved = (await f.saved()).idea;
    expect(saved.error).toHaveLength(512); expect(saved.pending).toBeUndefined(); expect(saved.replyReserveBytes).toBeUndefined();
    expect(saved.retryMessageId).toBe(saved.messages[0]!.id);
  });
  it("keeps projectless creation isolated by machine and account scope", async () => {
    const f = await fixture();
    const created = await f.run("create") as Idea;
    expect(created.handover).toBeUndefined(); expect(f.support.createDirectory).not.toHaveBeenCalled(); expect(f.support.complete).not.toHaveBeenCalled();
    expect(await f.run("list")).toHaveLength(2);
    expect(await f.actions.run("list", {}, { ...identity, machineId: "m2" }, f.context)).toEqual([]);
    f.changeOwner(); expect(await f.run("list")).toEqual([]);
  });
  it("deletes only the scoped saved idea and leaves its already created game files alone", async () => {
    const f = await fixture(), result = await f.run("handover", { id: "idea-one", expectedRevision: 0 }) as Idea;
    await expect(f.run("delete", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/changed/);
    await f.run("delete", { id: "idea-one", expectedRevision: result.revision });
    expect(await f.run("list")).toEqual([]); expect(await readdir(result.handover!.path)).toContain("NOTES.md");
  });
  it("refuses a stale tab without changing any saved user fields", async () => {
    const f = await fixture();
    const next = await f.run("save", { id: "idea-one", expectedRevision: 0, patch: { title: "Changed" } }) as Idea;
    expect(next.revision).toBe(1);
    await expect(f.run("save", { id: "idea-one", expectedRevision: 0, patch: { title: "Stale overwrite" } })).rejects.toThrow(/changed/);
    expect((await f.saved()).idea.title).toBe("Changed");
  });
  it("refuses a viewer who lost write access before reading or spending", async () => {
    const f = await fixture(); f.changeAccess(false);
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "test" })).rejects.toThrow(/no longer writable/);
    expect(f.support.complete).not.toHaveBeenCalled(); expect((await f.saved()).idea.messages).toEqual([]);
  });
  it("persists the original question and real provenance without creating any project or auto-applying a proposal", async () => {
    const f = await fixture();
    const result = await f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "check" }) as Idea;
    expect(result.check!.vendor).toBe("claude"); expect(result.check!.model).toBe("chosen-model");
    expect(checkCurrent(result)).toBe(true); expect(result.messages).toHaveLength(0);
    expect(f.support.complete).toHaveBeenCalledWith("m1", expect.any(String), expect.objectContaining({ purpose: "idea", expectedSettingsVersion: "settings-v1", signal: expect.any(AbortSignal) }));
    expect(f.support.createDirectory).not.toHaveBeenCalled(); expect(f.support.openDraft).not.toHaveBeenCalled();
  });
  it("does not spend with an old daemon or unconfigured assistance model", async () => {
    const f = await fixture(); vi.mocked(f.support.readSettings).mockResolvedValue({ settings: { enabled: true, vendor: "claude" }, ready: true, version: "old" });
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "hello" })).rejects.toThrow(/tool-free idea support/);
    expect(f.support.complete).not.toHaveBeenCalled(); expect((await f.saved()).idea.messages).toEqual([]);
  });
  it.each(["wrong-purpose", "invalid-json", "incomplete-check"])("keeps the person's message and reports %s without fabricating an assistant result", async kind => {
    const f = await fixture();
    vi.mocked(f.support.complete).mockResolvedValue({ type: "prompt.enhance.result", machineId: "m1", requestId: "bad", purpose: kind === "wrong-purpose" ? "plan" : "idea", outcome: "ok", text: kind === "invalid-json" ? "not JSON" : '{"reply":"hello"}', vendor: "claude" });
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 0, mode: kind === "incomplete-check" ? "check" : "chat", text: "Keep this question" })).rejects.toThrow(/incomplete|complete idea reply/);
    const saved = (await f.saved()).idea;
    expect(saved.messages).toHaveLength(kind === "incomplete-check" ? 0 : 1); expect(saved.pending).toBeUndefined(); expect(saved.error).toBeTruthy();
    if (saved.messages.length) expect(saved.messages[0]!.text).toBe("Keep this question");
  });
  it.each(["frame", "access", "owner", "host"])("cancels assistance on %s loss and does not accept a late successful result", async reason => {
    const f = await fixture();
    let finish!: (value: Awaited<ReturnType<GameIdeasSupport["complete"]>>) => void;
    vi.mocked(f.support.complete).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "keep me" });
    await vi.waitFor(() => expect(f.support.complete).toHaveBeenCalled());
    const signal = vi.mocked(f.support.complete).mock.calls[0]![2].signal;
    if (reason === "frame") f.cleanup.forEach(stop => stop());
    if (reason === "access") f.changeAccess(false);
    if (reason === "owner") f.changeOwner();
    if (reason === "host") f.actions.dispose();
    expect(signal.aborted).toBe(true);
    finish({ type: "prompt.enhance.result", machineId: "m1", requestId: "late", purpose: "idea", outcome: "ok", text: '{"reply":"too late"}', vendor: "claude" });
    await expect(pending).rejects.toThrow(/cancelled/);
    const saved = (await f.saved()).idea; expect(saved.messages).toHaveLength(1); expect(saved.messages[0]!.role).toBe("user"); expect(saved.pending).toBeUndefined();
  });
  it("a second window does not clear a live request, while an expired interrupted request recovers", async () => {
    const f = await fixture();
    await f.repository.update("local-m1-owner", "idea-one", 0, document => {
      document!.idea.pending = "another-window"; document!.idea.pendingUntil = Date.now() + 150_000; return document!;
    });
    expect((await f.run("load", { id: "idea-one" }) as Idea).pending).toBe("another-window");
    await expect(f.run("assist", { id: "idea-one", expectedRevision: 1, mode: "chat", text: "duplicate" })).rejects.toThrow(/already has/);
    expect(f.support.complete).not.toHaveBeenCalled();
    await f.repository.update("local-m1-owner", "idea-one", 1, document => { document!.idea.pendingUntil = 0; document!.idea.replyReserveBytes = 100_000; return document!; });
    const recovered = await f.run("load", { id: "idea-one" }) as Idea;
    expect(recovered.pending).toBeUndefined(); expect(recovered.error).toContain("interrupted");
    expect(recovered.replyReserveBytes).toBeUndefined();
  });
  it("a delayed live request holds a shared lock beyond its lease, preventing another window from spending", async () => {
    const f = await fixture(); let finish!: (value: Awaited<ReturnType<GameIdeasSupport["complete"]>>) => void;
    vi.mocked(f.support.complete).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "chat", text: "keep me" });
    await vi.waitFor(() => expect(f.support.complete).toHaveBeenCalled());
    await f.repository.update("local-m1-owner", "idea-one", 1, document => { document!.idea.pendingUntil = 0; return document!; });
    const otherWindow = new GameIdeasActions(f.support, f.repository);
    const loaded = await otherWindow.run("load", { id: "idea-one" }, identity, f.context) as Idea;
    expect(loaded.pending).toBeTruthy();
    await expect(otherWindow.run("assist", { id: "idea-one", expectedRevision: loaded.revision, mode: "chat", text: "duplicate" }, identity, f.context)).rejects.toThrow(/another window/);
    expect(f.support.complete).toHaveBeenCalledTimes(1);
    finish({ type: "prompt.enhance.result", machineId: "m1", requestId: "late", purpose: "idea", outcome: "ok", vendor: "claude", text: '{"reply":"done"}' });
    expect((await pending as Idea).messages).toHaveLength(2); otherWindow.dispose();
  });
  it("an expired handover journal retains its real path and becomes recoverable", async () => {
    const f = await fixture();
    await f.repository.update("local-m1-owner", "idea-one", 0, document => {
      document!.idea.handover = { status: "writing", path: "/games/partial", expiresAt: 0 }; return document!;
    });
    const recovered = await f.run("load", { id: "idea-one" }) as Idea;
    expect(recovered.handover).toMatchObject({ status: "failed", path: "/games/partial" }); expect(recovered.error).toContain("retained");
  });
  it("retains a concurrent user edit and marks the old check stale", async () => {
    const f = await fixture();
    let finish!: (value: Awaited<ReturnType<GameIdeasSupport["complete"]>>) => void;
    vi.mocked(f.support.complete).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "check" });
    await vi.waitFor(() => expect(f.support.complete).toHaveBeenCalled());
    const latest = await f.saved();
    await f.run("save", { id: "idea-one", expectedRevision: latest.idea.revision, patch: { engine: "web" } });
    finish({ type: "prompt.enhance.result", machineId: "m1", requestId: "done", purpose: "idea", outcome: "ok", text: checkReply(), vendor: "claude" });
    const result = await pending as Idea; expect(result.engine).toBe("web"); expect(checkCurrent(result)).toBe(false);
    await expect(f.run("handover", { id: result.id, expectedRevision: result.revision })).rejects.toThrow(); expect(f.support.createDirectory).not.toHaveBeenCalled();
  });
  it.each([false, true])("retries a racing final CAS and clears its marker (provider failure: %s)", async failed => {
    const f = await fixture(), update = f.repository.update.bind(f.repository);
    vi.mocked(f.support.complete).mockImplementationOnce(async () => {
      vi.spyOn(f.repository, "update").mockImplementationOnce(async (scope, id, expected, mutate) => {
        await update(scope, id, expected, document => { document!.idea.title = "Concurrent title"; return document!; });
        return update(scope, id, expected, mutate);
      });
      return { type: "prompt.enhance.result", machineId: "m1", requestId: "race", purpose: "idea", outcome: failed ? "error" : "ok", vendor: "claude", text: checkReply() };
    });
    const pending = f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "check" });
    if (failed) await expect(pending).rejects.toThrow(/did not return/); else await pending;
    const saved = (await f.saved()).idea;
    expect(saved.title).toBe("Concurrent title"); expect(saved.pending).toBeUndefined();
    if (failed) expect(saved.error).toContain("did not return"); else expect(checkCurrent(saved)).toBe(true);
  });
  it.each(["godot", "web"] as const)("creates an exclusive %s project with original selected image bytes and a prepared chat", async engine => {
    const document = design(); document.idea.engine = engine;
    document.images.chosen = new Uint8Array([1, 2, 3]); document.images.aside = new Uint8Array([4, 5]);
    document.idea.references = [{ id: "chosen", name: "../../outside.png", mime: "image/png", size: 3, caption: "Keep this light", inUse: true },
      { id: "aside", name: "aside.jpg", mime: "image/jpeg", size: 2, caption: "Not this", inUse: false }];
    document.idea.check = assistantReply(checkReply(), document.idea, "check", "claude").check;
    document.idea.messages.push({ id: "question", role: "user", text: "Keep the rain" });
    const f = await fixture(document), result = await f.run("handover", { id: "idea-one", expectedRevision: 0 }) as Idea;
    const path = result.handover!.path;
    expect(result.handover!.status).toBe("ready");
    expect(await readFile(join(path, "references/chosen.png"))).toEqual(Buffer.from([1, 2, 3]));
    expect(await readdir(join(path, "references"))).toEqual(["chosen.png"]);
    const archive = JSON.parse(await readFile(join(path, ".cadre-idea.json"), "utf8")); expect(archive.idea.engine).toBe(engine); expect(archive.idea.messages[0].text).toBe("Keep the rain");
    expect(await readdir(path)).toContain(engine === "godot" ? "project.godot" : "index.html");
    expect(f.support.openDraft).toHaveBeenCalledWith(identity, path, expect.stringContaining(engine === "godot" ? "Godot 4" : "Web (HTML"), expect.any(AbortSignal));
    expect(f.support.complete).not.toHaveBeenCalled();
  });
  it("keeps an existing destination untouched and never starts writing into it", async () => {
    const f = await fixture(), path = join(f.parent, "rain-garden-new-1"); await mkdir(path); await writeFile(join(path, "important.txt"), "keep me");
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/could not be confirmed/);
    expect(await readFile(join(path, "important.txt"), "utf8")).toBe("keep me"); expect(f.support.writeFile).not.toHaveBeenCalled(); expect(f.support.openDraft).not.toHaveBeenCalled();
    expect((await f.saved()).idea.handover!.status).toBe("failed");
  });
  it("a lost mkdir acknowledgement records an uncertain folder outcome and preserves its actual path", async () => {
    const f = await fixture(); vi.mocked(f.support.createDirectory).mockImplementation(async (_machine, path) => { await mkdir(path); throw new Error("acknowledgement lost"); });
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/could not be confirmed/);
    const saved = (await f.saved()).idea; expect(saved.error).toContain("may exist"); expect(await readdir(saved.handover!.path)).toEqual([]);
    expect(f.support.writeFile).not.toHaveBeenCalled(); expect(f.support.openDraft).not.toHaveBeenCalled();
  });
  it("an account change during initial load prevents a ready project's draft from reopening", async () => {
    const document = design(); document.idea.handover = { status: "ready", path: "/another-viewer/game" };
    const f = await fixture(document), originalRead = f.repository.read.bind(f.repository);
    vi.spyOn(f.repository, "read").mockImplementationOnce(async (scope, id) => { const saved = await originalRead(scope, id); f.changeOwner(); return saved; });
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/account changed/);
    expect(f.support.openDraft).not.toHaveBeenCalled(); expect(f.support.createDirectory).not.toHaveBeenCalled();
  });
  it("checks remain available at the conversation cap so the idea can still be handed over", async () => {
    const document = design(); document.idea.messages = Array.from({ length: 40 }, (_, index) => ({ id: `turn-${index}`, role: "user", text: "Explore the garden" })); delete document.idea.check;
    const f = await fixture(document), checked = await f.run("assist", { id: "idea-one", expectedRevision: 0, mode: "check" }) as Idea;
    expect(checked.messages).toHaveLength(40); expect(checkCurrent(checked)).toBe(true);
    const created = await f.run("handover", { id: "idea-one", expectedRevision: checked.revision }) as Idea;
    expect(created.handover!.status).toBe("ready");
  });
  it("keeps a partially written new folder and records its real path without claiming success", async () => {
    const f = await fixture(); vi.mocked(f.support.writeFile).mockImplementationOnce(async (_machine, path, bytes) => { await writeFile(path, bytes); }).mockRejectedValueOnce(new Error("disk full"));
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/folder was kept/);
    const saved = (await f.saved()).idea; expect(saved.handover!.status).toBe("failed");
    expect(await readdir(saved.handover!.path)).toEqual(["NOTES.md"]); expect(f.support.openDraft).not.toHaveBeenCalled();
  });
  it("a cancelled picker or an existing unsent chat creates nothing", async () => {
    const f = await fixture(); vi.mocked(f.support.chooseParent).mockResolvedValue(undefined);
    expect((await f.run("handover", { id: "idea-one", expectedRevision: 0 }) as Idea).handover).toBeUndefined();
    expect(f.support.createDirectory).not.toHaveBeenCalled();
    vi.mocked(f.support.draftAvailable).mockReturnValue(false);
    await expect(f.run("handover", { id: "idea-one", expectedRevision: 0 })).rejects.toThrow(/unsent chat/); expect(f.support.createDirectory).not.toHaveBeenCalled();
  });
  it("losing the connection while the picker is open prevents all disk writes", async () => {
    const f = await fixture(); vi.mocked(f.support.chooseParent).mockImplementation(async () => { f.changeAccess(false); return f.parent; });
    await f.run("handover", { id: "idea-one", expectedRevision: 0 }); expect(f.support.createDirectory).not.toHaveBeenCalled(); expect((await f.saved()).idea.handover).toBeUndefined();
  });
  it("bounds reference inputs and keeps their original bytes without trusting filenames", async () => {
    const f = await fixture(), bytes = new Uint8Array([1, 2, 3]);
    const saved = await f.run("reference.add", { id: "idea-one", expectedRevision: 0, name: "../../image.png" }, { ...f.context, bytes }) as Idea;
    expect(saved.references[0]!.name).toBe("../../image.png"); expect(saved.references[0]!.id).toBe("new-1"); expect(Array.from((await f.saved()).images["new-1"]!)).toEqual(Array.from(bytes));
    await expect(f.run("reference.add", { id: "idea-one", expectedRevision: saved.revision, name: "large.png" }, { ...f.context, bytes: new Uint8Array(4 * 1024 * 1024 + 1) })).rejects.toThrow(/4 MiB/);
  });
});

describe("reference image admission", () => {
  it("refuses SVG and disguised active formats before decoding", async () => {
    const decode = vi.fn(); vi.stubGlobal("createImageBitmap", decode);
    await expect(inspectReferenceImage(new TextEncoder().encode('<svg onload="alert(1)"/>'))).rejects.toThrow(/PNG, JPEG or WebP/);
    expect(decode).not.toHaveBeenCalled();
  });
  it("refuses corrupt and oversized decoded images and releases the decoded bitmap", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), close = vi.fn();
    const decode = vi.fn().mockResolvedValue({ width: 4097, height: 20, close }); vi.stubGlobal("createImageBitmap", decode);
    await expect(inspectReferenceImage(bytes)).rejects.toThrow(/4096 pixels/); expect(close).toHaveBeenCalled();
    decode.mockRejectedValue(new Error("broken")); await expect(inspectReferenceImage(bytes)).rejects.toThrow(/could not be decoded/);
    decode.mockResolvedValue({ width: 32, height: 32, close }); expect(await inspectReferenceImage(bytes)).toBe("image/png");
  });
});


describe("Game Ideas real frame dispatch", () => {
  it("refuses observers, forged machine anchors, oversized binary input and denied paid/write effects before handlers", async () => {
    const f = await fixture(), off = registerGameIdeasBridge(f.support, f.repository);
    let nonce = 0;
    const request = (method: string, patch: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest => ({
      type: "cadre-plugin-bridge.call", ...identity, nonce: `port-${++nonce}`, ts: Date.now(), method, params: {}, ...patch,
    });
    const observer = new PluginBridgeSession(identity, () => false), writer = new PluginBridgeSession(identity, () => true, Date.now, () => false);
    try {
      expect((await observer.handle(request("ideas.list")))?.type).toBe("cadre-plugin-bridge.error");
      expect((await writer.handle(request("ideas.list", { machineId: "m2" })))?.type).toBe("cadre-plugin-bridge.error");
      expect((await writer.handle(request("ideas.reference.add", { bytes: new ArrayBuffer(4 * 1024 * 1024 + 1) })))?.type).toBe("cadre-plugin-bridge.error");
      for (const method of ["ideas.assist", "ideas.handover"]) {
        expect((await writer.handle(request(method, { params: { id: "idea-one", expectedRevision: 0, mode: "chat", text: "test" } })))?.type).toBe("cadre-plugin-bridge.error");
      }
      expect(f.support.complete).not.toHaveBeenCalled(); expect(f.support.chooseParent).not.toHaveBeenCalled(); expect(f.support.createDirectory).not.toHaveBeenCalled();
      expect((await f.saved()).idea.revision).toBe(0);
      const list = await writer.handle(request("ideas.list")); expect(list?.type).toBe("cadre-plugin-bridge.result");
      if (list?.type === "cadre-plugin-bridge.result") {
        const data = JSON.parse(new TextDecoder().decode((list.result as { bytes: ArrayBuffer }).bytes));
        expect(data).toMatchObject({ ok: true, value: [{ id: "idea-one", title: "Rain garden", engine: "godot" }] });
      }
    } finally { observer.dispose(); writer.dispose(); off(); }
  });
});
