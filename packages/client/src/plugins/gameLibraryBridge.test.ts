import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameLibraryActions } from "./gameLibraryBridge.js";
import { emptyLibrary, type LibraryDocument, type LibraryRepository } from "./gameLibraryStore.js";
import type { GameLibrarySupport } from "./bundled/api.js";
import type { FileSystem } from "../fs/types.js";
import type { PluginBridgeCallContext, PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import type { Library, Review, Starter } from "@cadre/game-library-plugin/model";
import { visibleGames } from "@cadre/game-library-plugin/model";
function copy(document: LibraryDocument): LibraryDocument {
  return { library: structuredClone(document.library), covers: Object.fromEntries(Object.entries(document.covers).map(([id, cover]) => [id, { ...cover, bytes: new Uint8Array(cover.bytes) }])) };
}
class MemoryLibrary implements LibraryRepository {
  documents = new Map<string, LibraryDocument>();
  async read(scope: string) { return copy(this.documents.get(scope) ?? emptyLibrary()); }
  async update(scope: string, revision: number, mutate: (document: LibraryDocument) => void) { const value = await this.read(scope); if (value.library.revision !== revision) throw new Error("Library changed"); mutate(value); value.library.revision++; this.documents.set(scope, copy(value)); return value; }
}
const identity: PluginMachineBridgeIdentity = { pluginId: "cadre.game-library", contributionId: "cadre.game-library.editor", instanceId: "frame-one", machineId: "machine", contextId: "local" };
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); vi.unstubAllGlobals(); });
async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "cadre-library-")); temporary.push(parent);
  const locks = new Set<string>(); vi.stubGlobal("navigator", { locks: { request: async (name: string, _options: unknown, callback: (lock: object | null) => Promise<unknown>) => { if (locks.has(name)) return callback(null); locks.add(name); try { return await callback({}); } finally { locks.delete(name); } } } });
  let owner = "owner", current = true; const listeners = new Set<() => void>(), cleanups = new Set<() => void>();
  const repository = new MemoryLibrary();
  const support: GameLibrarySupport = {
    scope: who => `${who.contextId}:${who.machineId}:${owner}`, current: () => current,
    watch: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    chooseFolder: vi.fn(async () => parent),
    inspect: vi.fn(async (_machine, path) => ({ path, registrationRoot: path, vcs: "none", candidates: [{ path, engine: "unknown" as const, markers: [] }], nestedRepositories: [], configurationPaths: [], incomplete: false, warnings: [] })),
    createDirectory: vi.fn(async (_machine, path) => { await mkdir(path); }),
    writeExclusive: vi.fn(async (_machine, path, bytes) => { await writeFile(path, bytes, { flag: "wx" }); }),
    draftAvailable: vi.fn(() => true), openReviewedDraft: vi.fn(async () => {}),
  };
  const fs: FileSystem = {
    readFile: path => readFile(path, "utf8"), stat: async path => { const info = await stat(path); return { isDir: info.isDirectory(), size: info.size }; },
    readDir: async path => (await readdir(path, { withFileTypes: true })).map(entry => ({ name: entry.name, path: join(path, entry.name), isDir: entry.isDirectory() })),
    writeFile: async () => { throw new Error("No destructive seam"); }, mkdir: async () => { throw new Error("No recursive mkdir"); }, delete: async () => { throw new Error("No deletion"); }, rename: async () => { throw new Error("No rename"); },
  };
  const context: PluginBridgeCallContext = { canWrite: true, takeBlob: () => undefined, registerCleanup: callback => { cleanups.add(callback); return () => { cleanups.delete(callback); }; } };
  let sequence = 0; const actions = new GameLibraryActions(support, () => fs, repository, () => `id-${++sequence}`, async () => "image/png");
  const run = (method: Parameters<GameLibraryActions["run"]>[0], input: Record<string, unknown> = {}, ctx = context) => actions.run(method, identity, input, ctx);
  const library = async () => await run("list") as Library;
  const preview = async (extra = {}) => await run("preview", { kind: "starter", path: parent, title: "Rain garden", engine: "godot", starter: "godot-2d", ...extra }) as Review;
  const confirm = async (review: Review, trust = true) => await run("confirm", { token: review.token, trust, revision: (await library()).revision }) as Library;
  return { parent, support, repository, fs, context, cleanups, locks, run, library, preview, confirm, actions, changeOwner() { owner = "other"; listeners.forEach(listener => listener()); }, changeAccess() { current = false; listeners.forEach(listener => listener()); } };
}
describe("game library host actions", () => {
  it.each([undefined, "unknown", 3])("rejects invalid preview kind %s before filesystem inspection", async kind => {
    const f = await fixture();
    await expect(f.preview({ kind })).rejects.toThrow(/operation kind/);
    expect(f.support.inspect).not.toHaveBeenCalled();
  });
  it("records a final metadata failure after retaining complete starter files", async () => {
    const f = await fixture(), review = await f.preview();
    const update = f.repository.update.bind(f.repository);
    let calls = 0;
    vi.spyOn(f.repository, "update").mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error("metadata unavailable");
      return update(...args);
    });
    await expect(f.confirm(review)).rejects.toThrow(/metadata unavailable/);
    expect((await f.library()).operation).toMatchObject({ path: review.path, status: "failed" });
    expect((await f.library()).games).toEqual([]);
    expect(JSON.parse(await readFile(join(review.path, ".cadre-game.json"), "utf8")).id).toBe("id-1");
    const retained = await f.preview({ kind: "adopt", path: review.path });
    expect(retained.writes).toEqual([]);
    expect((await f.confirm(retained)).games[0]?.id).toBe("id-1");
  });
  it("records failure at the latest revision without replacing a newer operation", async () => {
    const f = await fixture(), review = await f.preview();
    vi.mocked(f.support.writeExclusive).mockImplementationOnce(async () => {
      const document = f.repository.documents.get("local:machine:owner")!;
      document.library.revision++;
      document.library.defaultDirectory = "kept-directory";
      throw new Error("write interrupted");
    });
    await expect(f.confirm(review)).rejects.toThrow(/write interrupted/);
    expect(await f.library()).toMatchObject({ defaultDirectory: "kept-directory", operation: { status: "failed" } });
    const next = await f.preview({ kind: "adopt", path: review.path });
    vi.mocked(f.support.writeExclusive).mockImplementationOnce(async () => {
      const document = f.repository.documents.get("local:machine:owner")!;
      document.library.revision++;
      document.library.operation = { id: "newer-operation", path: "another-folder", status: "writing" };
      throw new Error("another write interrupted");
    });
    await expect(f.confirm(next)).rejects.toThrow(/another write interrupted/);
    expect((await f.library()).operation).toEqual({ id: "newer-operation", path: "another-folder", status: "writing" });
  });
  it("retains an unresolved recovery path instead of replacing it with another creation", async () => {
    const f = await fixture(), first = await f.preview();
    vi.mocked(f.support.writeExclusive).mockRejectedValueOnce(new Error("disk full"));
    await expect(f.confirm(first)).rejects.toThrow(/disk full/);
    const next = await f.preview({ title: "Another game" });
    await expect(f.confirm(next)).rejects.toThrow(/retained folder/);
    expect((await f.library()).operation?.path).toBe(first.path);
    await expect(stat(next.path)).rejects.toMatchObject({ code: "ENOENT" });
    const recovery = await f.preview({ kind: "adopt", path: first.path });
    expect((await f.confirm(recovery)).operation).toBeUndefined();
    await f.confirm(next);
    expect((await f.library()).games).toHaveLength(2);
  });
  it("dismisses only the displayed recovery notice and retains every partial file", async () => {
    const f = await fixture(), first = await f.preview();
    vi.mocked(f.support.writeExclusive).mockRejectedValueOnce(new Error("disk full"));
    await expect(f.confirm(first)).rejects.toThrow(/disk full/);
    const before = await f.library(), operation = before.operation!;
    await expect(f.run("recovery.dismiss", { revision: before.revision, operationId: "wrong", path: operation.path })).rejects.toThrow(/notice changed/);
    const after = await f.run("recovery.dismiss", { revision: before.revision, operationId: operation.id, path: operation.path }) as Library;
    expect(after.operation).toBeUndefined();
    expect((await stat(first.path)).isDirectory()).toBe(true);
    await expect(f.confirm(first)).rejects.toThrow(/review expired/);
    await f.confirm(await f.preview({ title: "Another game" }));
  });
  it("round trips covers for a manifest ID that names an object prototype property", async () => {
    const f = await fixture();
    await writeFile(join(f.parent, ".cadre-game.json"), JSON.stringify({ version: 1, id: "__proto__", title: "Special ID", engine: "web", notes: "NOTES.md", references: [], origin: { kind: "adopted" } }));
    const review = await f.preview({ kind: "adopt" });
    const library = await f.confirm(review);
    expect(await f.run("cover.get", { id: "__proto__" })).toBeNull();
    await f.run("cover", { revision: library.revision, id: "__proto__" }, { ...f.context, bytes: new Uint8Array([4, 5, 6]) });
    expect(await f.run("cover.get", { id: "__proto__" })).toMatchObject({ bytes: new Uint8Array([4, 5, 6]), metadata: { mime: "image/png" } });
  });
  it.each<Starter>(["godot-2d", "godot-3d", "web-2d", "web-3d"])("creates an original %s starter only after explicit review", async starter => {
    const f = await fixture(), review = await f.preview({ starter });
    expect(await readdir(f.parent)).toEqual([]); expect(f.support.writeExclusive).not.toHaveBeenCalled();
    await expect(f.confirm(review, false)).rejects.toThrow(/trust/); expect(await readdir(f.parent)).toEqual([]);
    const library = await f.confirm(review); expect(library.games).toHaveLength(1);
    const manifest = JSON.parse(await readFile(join(review.path, ".cadre-game.json"), "utf8")); expect(manifest.origin).toEqual({ kind: "starter", starter });
    expect(manifest.engine).toBe(starter.split("-")[0]); expect(manifest.dimension).toBe(starter.split("-")[1]);
    expect(vi.mocked(f.support.writeExclusive).mock.calls.at(-1)?.[1]).toBe(join(review.path, ".cadre-game.json"));
    expect(f.support.openReviewedDraft).not.toHaveBeenCalled();
    if (starter.startsWith("godot")) expect(await readFile(join(review.path, "project.godot"), "utf8")).toContain('run/main_scene="res://main.tscn"');
    else expect(await readFile(join(review.path, "index.html"), "utf8")).toContain('src="game.js"');
  });
  it("adopts only new metadata and keeps user notes, nested repos and title-only rename intact", async () => {
    const f = await fixture(); await writeFile(join(f.parent, "NOTES.md"), "My notes"); await writeFile(join(f.parent, "project.godot"), "original"); await mkdir(join(f.parent, "nested/.git"), { recursive: true });
    const review = await f.preview({ kind: "adopt" }); expect(review.writes).toEqual([".cadre-game.json"]);
    const library = await f.confirm(review), id = library.games[0]!.id;
    await f.run("edit", { revision: library.revision, id, action: "rename", title: "Better title" });
    expect((await f.library()).games[0]?.title).toBe("Better title"); expect(await readFile(join(f.parent, "NOTES.md"), "utf8")).toBe("My notes"); expect(await readFile(join(f.parent, "project.godot"), "utf8")).toBe("original"); expect((await stat(join(f.parent, "nested/.git"))).isDirectory()).toBe(true);
    expect(JSON.parse(await readFile(join(f.parent, ".cadre-game.json"), "utf8")).title).toBe("Rain garden");
  });
  it("reopens the same manifest identity after unlisting and preserves title and cover metadata", async () => {
    const f = await fixture(), review = await f.preview(); let library = await f.confirm(review); const game = library.games[0]!;
    library = await f.run("edit", { revision: library.revision, id: game.id, action: "rename", title: "New name" }) as Library;
    await f.run("edit", { revision: library.revision, id: game.id, action: "unlist" });
    const reopened = await f.preview({ path: game.path, kind: "adopt" }); expect(reopened.writes).toEqual([]);
    library = await f.confirm(reopened); expect(library.games).toHaveLength(1); expect(library.games[0]).toMatchObject({ id: game.id, title: "New name", unlisted: false });
  });
  it("refuses conflicting files after preview and never overwrites them", async () => {
    const f = await fixture(), review = await f.preview({ kind: "adopt" }); await writeFile(join(f.parent, "NOTES.md"), "appeared");
    await expect(f.confirm(review)).rejects.toThrow(/planned files changed/); expect(f.support.writeExclusive).not.toHaveBeenCalled(); expect(await readFile(join(f.parent, "NOTES.md"), "utf8")).toBe("appeared");
  });
  it("refuses a changed registered root or hooks/configuration scope", async () => {
    const f = await fixture(), review = await f.preview(); vi.mocked(f.support.inspect).mockImplementation(async (_machine, path) => ({ path, registrationRoot: "/different", vcs: "git", candidates: [], nestedRepositories: [], configurationPaths: ["/different/.claude"], incomplete: false, warnings: [] }));
    await expect(f.confirm(review)).rejects.toThrow(/inspection changed/); expect(f.support.createDirectory).not.toHaveBeenCalled();
  });
  it("keeps partial folders and a durable path after write failure and refuses incomplete starter manifests", async () => {
    const f = await fixture(), review = await f.preview(); vi.mocked(f.support.writeExclusive).mockImplementationOnce(async (_machine, path, bytes) => { await writeFile(path, bytes, { flag: "wx" }); }).mockRejectedValueOnce(new Error("disk full"));
    await expect(f.confirm(review)).rejects.toThrow(/disk full/); expect((await f.library()).operation).toMatchObject({ path: review.path, status: "failed" }); expect((await readdir(review.path)).length).toBe(1); expect((await f.library()).games).toEqual([]);
  });
  it("does not write into an existing fresh-directory collision", async () => {
    const f = await fixture(), review = await f.preview(); await mkdir(review.path); await writeFile(join(review.path, "important.txt"), "retain");
    await expect(f.confirm(review)).rejects.toThrow(); expect(f.support.writeExclusive).not.toHaveBeenCalled(); expect(await readFile(join(review.path, "important.txt"), "utf8")).toBe("retain");
  });
  it("requires a new explicit trust review before preparing a draft and preserves unsent drafts", async () => {
    const f = await fixture(), created = await f.preview(); const library = await f.confirm(created);
    const review = await f.preview({ path: library.games[0]!.path, kind: "open" }); vi.mocked(f.support.draftAvailable).mockReturnValue(false);
    await expect(f.confirm(review)).rejects.toThrow(/unsent chat/); expect(f.support.openReviewedDraft).not.toHaveBeenCalled(); vi.mocked(f.support.draftAvailable).mockReturnValue(true);
    await f.confirm(review); expect(f.support.openReviewedDraft).toHaveBeenCalledWith(identity, review.path, review.inspection.registrationRoot, expect.stringContaining("Read its game notes"), expect.any(AbortSignal));
  });
  it("isolates metadata by viewer and refuses stale revisions", async () => {
    const f = await fixture(); const review = await f.preview(); await f.confirm(review);
    await expect(f.run("edit", { revision: 0, id: "id-1", action: "pin" })).rejects.toThrow(/changed/);
    f.changeOwner(); expect((await f.library()).games).toEqual([]); await expect(f.confirm(review)).rejects.toThrow(/expired/);
  });
  it("aborts on frame disposal while inspecting and writes nothing", async () => {
    const f = await fixture(); vi.mocked(f.support.inspect).mockImplementation(async (_machine, path) => { f.cleanups.forEach(callback => callback()); return { path, registrationRoot: path, vcs: "none", candidates: [], nestedRepositories: [], configurationPaths: [], incomplete: false, warnings: [] }; });
    await expect(f.preview()).rejects.toThrow(/connection changed/); expect(f.support.createDirectory).not.toHaveBeenCalled();
  });
  it("refuses duplicated manifests and a retained path whose manifest disappeared", async () => {
    const f = await fixture(), review = await f.preview(); const library = await f.confirm(review); const other = join(f.parent, "copied"); await mkdir(other);
    await writeFile(join(other, ".cadre-game.json"), await readFile(join(review.path, ".cadre-game.json"))); await expect(f.preview({ kind: "adopt", path: other })).rejects.toThrow(/Another folder/);
    await rm(join(library.games[0]!.path, ".cadre-game.json")); await expect(f.preview({ kind: "adopt", path: library.games[0]!.path })).rejects.toThrow(/identity cannot be verified/);
  });
  it("persists the default directory and orders/pins cards without modifying any game file", async () => {
    const f = await fixture(); let library = await f.run("default", { path: f.parent, revision: 0 }) as Library;
    expect(library.defaultDirectory).toBe(f.parent);
    const first = await f.preview({ title: "First" }); await f.confirm(first);
    const second = await f.preview({ title: "Second" }); library = await f.confirm(second);
    const writes = vi.mocked(f.support.writeExclusive).mock.calls.length;
    library = await f.run("edit", { revision: library.revision, id: library.games[1]!.id, action: "up" }) as Library;
    expect(library.games.map(game => game.title)).toEqual(["Second", "First"]);
    library = await f.run("edit", { revision: library.revision, id: library.games[0]!.id, action: "pin" }) as Library;
    expect(library.games[0]?.pinned).toBe(true); expect(vi.mocked(f.support.writeExclusive).mock.calls).toHaveLength(writes);
  });
  it("stores cover bytes separately from game files and can reset only the scoped cover", async () => {
    const f = await fixture(), review = await f.preview(); let library = await f.confirm(review); const id = library.games[0]!.id;
    library = await f.run("cover", { revision: library.revision, id }, { ...f.context, bytes: new Uint8Array([1, 2, 3]) }) as Library;
    expect(library.games[0]?.cover).toBe(true);
    expect(await f.run("cover.get", { id })).toMatchObject({ bytes: new Uint8Array([1, 2, 3]), metadata: { mime: "image/png" } });
    library = await f.run("cover", { revision: library.revision, id, remove: true }) as Library;
    expect(library.games[0]?.cover).toBeUndefined(); expect(await f.run("cover.get", { id })).toBeNull();
    await expect(f.run("cover", { revision: library.revision, id }, { ...f.context, bytes: new Uint8Array(512 * 1024 + 1) })).rejects.toThrow(/512 KiB/);
    expect(await readdir(review.path)).not.toContain("cover.png");
  });
  it.each<Starter>(["godot-2d", "web-2d"])("opens a developed %s game after original template filenames change", async starter => {
    const f = await fixture(), created = await f.preview({ starter }); await f.confirm(created);
    if (starter === "godot-2d") {
      await rename(join(created.path, "main.tscn"), join(created.path, "level.tscn"));
      const project = await readFile(join(created.path, "project.godot"), "utf8");
      await writeFile(join(created.path, "project.godot"), project.replace("main.tscn", "level.tscn"));
    } else {
      await rm(join(created.path, "README.md"));
    }
    const review = await f.preview({ kind: "open", path: created.path });
    expect(review.writes).toEqual([]);
    await f.confirm(review);
    expect(f.support.openReviewedDraft).toHaveBeenCalled();
  });
  it("uses a valid manifest title before validating a long directory basename", async () => {
    const f = await fixture(), path = join(f.parent, "a".repeat(201)); await mkdir(path);
    await writeFile(join(path, ".cadre-game.json"), JSON.stringify({ version: 1, id: "long-folder", title: "Game", engine: "web", notes: "NOTES.md", references: [], origin: { kind: "adopted" } }));
    await writeFile(join(path, "NOTES.md"), "Game notes");
    const review = await f.preview({ kind: "adopt", path, title: undefined });
    expect(review.title).toBe("Game");
    expect((await f.confirm(review)).games[0]).toMatchObject({ title: "Game", path });
  });
  it.each(["pinned", "unlisted", "filtered"])("moves past intervening %s entries in the displayed order", async kind => {
    const f = await fixture(), query = kind === "filtered" ? "Match" : "";
    const games = [
      { id: "a", title: "Match A", path: "/a", engine: "web" as const, pinned: kind === "pinned", unlisted: false },
      { id: "b", title: "Other", path: "/b", engine: "web" as const, pinned: false, unlisted: kind === "unlisted" },
      { id: "c", title: "Match C", path: "/c", engine: "web" as const, pinned: kind === "pinned", unlisted: false },
    ];
    f.repository.documents.set("local:machine:owner", { library: { revision: 0, games }, covers: {} });
    const library = await f.run("edit", { revision: 0, id: "c", action: "up", query }) as Library;
    expect(visibleGames(library, query).map(game => game.id)).toEqual(kind === "pinned" ? ["c", "a", "b"] : ["c", "a"]);
  });

});

describe('game design metadata in library cards',()=>{
 it('keeps effective project metadata after preparing a reviewed game chat',async()=>{
  const f=await fixture(),created=await f.preview();await f.confirm(created);
  const path=join(created.path,'.cadre-game.json'),manifest=JSON.parse(await readFile(path,'utf8'));
  await writeFile(path,JSON.stringify({...manifest,title:'Current project name',cover:{id:'project-cover',path:'references/cover.png',mime:'image/png'}}));
  const review=await f.preview({kind:'open',path:created.path});
  const result=await f.confirm(review);
  expect(f.support.openReviewedDraft).toHaveBeenCalledOnce();
  expect(result.games[0]).toMatchObject({title:'Current project name',cover:true});
  expect(f.repository.documents.get('local:machine:owner')!.library.games[0]).toMatchObject({title:'Rain garden'});
 });
 it('moves search results by effective project titles and retains stored local metadata',async()=>{
  const f=await fixture();const first=await f.preview({title:'Old first'});await f.confirm(first);const second=await f.preview({title:'Old second'});await f.confirm(second);
  for(const [review,title] of [[first,'Match first'],[second,'Match second']] as const){const path=join(review.path,'.cadre-game.json'),manifest=JSON.parse(await readFile(path,'utf8'));await writeFile(path,JSON.stringify({...manifest,title}));}
  const before=await f.library();const after=await f.run('edit',{revision:before.revision,id:second.existing!.id,action:'up',query:'Match'}) as Library;
  expect(visibleGames(after,'Match').map(game=>game.id)).toEqual([second.existing!.id,first.existing!.id]);
  expect(f.repository.documents.get('local:machine:owner')!.library.games.map(game=>game.title)).toEqual(['Old second','Old first']);
 });
 it('new cards follow project names, explicit names remain local and Use game name resets them',async()=>{
  const f=await fixture(),review=await f.preview();await f.confirm(review);const path=join(review.path,'.cadre-game.json'),manifest=JSON.parse(await readFile(path,'utf8'));await writeFile(path,JSON.stringify({...manifest,title:'Saved design title'}));let list=await f.library();expect(list.games[0]?.title).toBe('Saved design title');
  await f.run('edit',{revision:list.revision,id:manifest.id,action:'rename',title:'Local label'});await writeFile(path,JSON.stringify({...manifest,title:'Later design title'}));expect((await f.library()).games[0]?.title).toBe('Local label');list=await f.library();await f.run('edit',{revision:list.revision,id:manifest.id,action:'use-game-name'});expect((await f.library()).games[0]?.title).toBe('Later design title');
 });
 it('project cover changes supersede older local covers, while a new local choice wins until the project changes again',async()=>{
  const f=await fixture(),review=await f.preview();await f.confirm(review);f.fs.readFileBytes=path=>readFile(path);const path=join(review.path,'.cadre-game.json'),manifest=JSON.parse(await readFile(path,'utf8'));await mkdir(join(review.path,'references'));const coverPath=join(review.path,'references/cover.png');await writeFile(coverPath,new Uint8Array([1,2,3]));await writeFile(path,JSON.stringify({...manifest,cover:{id:'project-one',path:'references/cover.png',mime:'image/png'}}));let list=await f.library();expect(list.games[0]?.cover).toBe(true);
  const project=await f.run('cover.get',{id:manifest.id}) as {bytes:Uint8Array};expect(Array.from(project.bytes)).toEqual([1,2,3]);
  await f.run('cover',{revision:list.revision,id:manifest.id},{...f.context,bytes:new Uint8Array([7,8,9])});
  expect(Array.from((await f.run('cover.get',{id:manifest.id}) as {bytes:Uint8Array}).bytes)).toEqual([7,8,9]);await writeFile(coverPath,new Uint8Array([4,5,6]));await writeFile(path,JSON.stringify({...manifest,cover:{id:'project-two',path:'references/cover.png',mime:'image/png'}}));expect(Array.from((await f.run('cover.get',{id:manifest.id}) as {bytes:Uint8Array}).bytes)).toEqual([4,5,6]);
  list=await f.library();await f.run('cover',{revision:list.revision,id:manifest.id,remove:true});expect((await f.library()).games[0]?.cover).toBe(true);expect(Array.from((await f.run('cover.get',{id:manifest.id}) as {bytes:Uint8Array}).bytes)).toEqual([4,5,6]);
 });
 it('a changed but unreadable project cover never revives a superseded local cover',async()=>{
  const f=await fixture(),review=await f.preview();await f.confirm(review);const id=review.existing!.id,path=join(review.path,'.cadre-game.json'),manifest=JSON.parse(await readFile(path,'utf8'));let library=await f.library();await f.run('cover',{revision:library.revision,id},{...f.context,bytes:new Uint8Array([7,8,9])});
  await writeFile(path,JSON.stringify({...manifest,cover:{id:'new-project-cover',path:'references/missing.png',mime:'image/png'}}));expect(await f.run('cover.get',{id})).toBeNull();library=await f.library();expect(library.games[0]?.cover).toBe(true);
 });
 it('legacy names and local covers survive missing, invalid or mismatched game manifests',async()=>{
  const f=await fixture(),review=await f.preview();await f.confirm(review);const stored=f.repository.documents.get('local:machine:owner')!;delete stored.library.games[0]!.titleOverride;stored.library.games[0]!.title='Legacy name';stored.covers[review.existing!.id]={mime:'image/png',bytes:new Uint8Array([1])};stored.library.games[0]!.cover=true;const path=join(review.path,'.cadre-game.json');for(const content of ['invalid',JSON.stringify({...review.existing,id:'other',title:'Wrong game'})]){await writeFile(path,content);expect((await f.library()).games[0]).toMatchObject({title:'Legacy name',cover:true});expect(Array.from((await f.run('cover.get',{id:review.existing!.id}) as {bytes:Uint8Array}).bytes)).toEqual([1]);}
 });
});
