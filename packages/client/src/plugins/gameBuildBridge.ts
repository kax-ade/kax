import { PLUGIN_ID, EDITOR_ID, MAX_INPUT_BYTES, BUILTIN, editEntry, identifier, importLibrary, importSkill, prepareRun, recipesForFailure, record, text, type Library } from "@cadre/game-build-plugin/model";
import { MAX_REPORT_BYTES, MAX_BOARDS, parseBoardReport, verifyBoardMedia, followUp, boardOf } from "@cadre/game-build-plugin/board";
import type { GameBuildSupport } from "./bundled/api.js";
import { IndexedBuildRepository, type BuildRepository } from "./gameBuildStore.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity, type PluginBridgeCallContext } from "../workbench/pluginBridge.js";
const METHODS = ["load", "save", "remove", "import", "skill.import", "recipes", "choose", "prepare", "run.remove", "open", "packaged", "packaged.read", "packaged.toggle", "observe", "native.observe", "board.import", "board.remove", "board.open"] as const;
type Method = typeof METHODS[number];
const binary = (value: unknown) => pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(value)), { encoding: "json" });
export class GameBuildActions {
  constructor(private readonly support: GameBuildSupport, private readonly repository: BuildRepository = new IndexedBuildRepository(), private readonly newId: () => string = () => crypto.randomUUID()) {}
  async run(method: Method, raw: unknown, identity: PluginMachineBridgeIdentity, context: Pick<PluginBridgeCallContext, "registerCleanup" | "bytes">): Promise<unknown> {
    const abort = new AbortController();
    const scope = this.support.scope(identity), input = record(context.bytes ? JSON.parse(new TextDecoder().decode(context.bytes)) : raw), current = () => !abort.signal.aborted && this.support.current(identity) && scope === this.support.scope(identity);
    const assertCurrent = () => { if (!current()) throw new Error("The connection, account or plugin changed. Reopen Game Build."); };
    assertCurrent();
    const offState = this.support.watch(() => { if (!current()) abort.abort(new Error("The connection, account or plugin changed. Reopen Game Build.")); });
    const offCleanup = context.registerCleanup(() => abort.abort(new Error("The library action was cancelled.")));
    try {
      const expected = () => { if (!Number.isSafeInteger(input.revision) || (input.revision as number) < 0) throw new Error("Reload the build library before editing."); return input.revision as number; };
      const update = (mutate: (library: Library) => void) => this.repository.update(scope, expected(), library => { assertCurrent(); mutate(library); }, abort.signal);
      if (method === "load") { const library = await this.repository.read(scope); assertCurrent(); return { library, builtin: BUILTIN }; }
      if (method === "save") return await update(library => { editEntry(library, input.entry, this.newId); });
      if (method === "remove" || method === "run.remove") return await update(library => {
      const id = identifier(input.id), rows = method === "remove" ? library.entries : library.runs;
      const at = rows.findIndex(row => row.id === id); if (at < 0) throw new Error("This item no longer exists."); rows.splice(at, 1);
      if (method === "run.remove" && library.boards) library.boards = library.boards.filter(board => board.snapshotId !== id);
      });
      if (method === "import") {
      const json = text(input.json, MAX_INPUT_BYTES, "Library import"), document = record(JSON.parse(json));
      if (document.boards !== undefined && !Array.isArray(document.boards)) throw new Error("Invalid board report list.");
      for (const report of (document.boards ?? []) as unknown[]) { const parsed = parseBoardReport(report, identifier(record(report).snapshotId)); await verifyBoardMedia(parsed); assertCurrent(); }
      return await update(library => { importLibrary(library, json, this.newId); });
      }
      if (method === "board.import") {
      const id = identifier(input.id), report = parseBoardReport(input.report, id); await verifyBoardMedia(report); assertCurrent();
      return await update(library => {
        if (!library.runs.some(run => run.id === id)) throw new Error("This prepared snapshot no longer exists.");
        const boards = library.boards ??= [], at = boards.findIndex(each => each.snapshotId === id);
        if (at < 0 && boards.length >= MAX_BOARDS) throw new Error(`Keep at most ${MAX_BOARDS} build reports. Export a backup before removing one.`);
        if (at < 0) boards.push(report); else boards[at] = report;
      });
      }
      if (method === "board.remove") return await update(library => { const id = identifier(input.id), at = library.boards?.findIndex(each => each.snapshotId === id) ?? -1; if (at < 0) throw new Error("This report no longer exists."); library.boards!.splice(at, 1); });
      if (method === "observe" || method === "native.observe") {
      const library = await this.repository.read(scope); assertCurrent();
      const run = library.runs.find(each => each.id === identifier(input.id));
      if (!run) throw new Error("This prepared snapshot no longer exists.");
      if (method === "native.observe") {
        if (!this.support.observeNative) throw new Error("Native execution observations are unavailable. Update Cadre and reopen Builds.");
        const result = await this.support.observeNative(identity, run.project, input.runId === undefined ? undefined : identifier(input.runId)); assertCurrent(); return result;
      }
      if (!this.support.observe) throw new Error("This host cannot read project activity. Update Cadre and reopen Game Build.");
      const result = await this.support.observe(identity, run.project, input.sessionId === undefined ? undefined : identifier(input.sessionId)); assertCurrent(); return result;
      }
      if (method === "skill.import") return await update(library => {
      if (!Array.isArray(input.files)) throw new Error("Choose Markdown skill files.");
      const files = input.files.map(rawFile => { const file = record(rawFile); return { path: text(file.path, 240, "Markdown path"), body: (text(file.body, 32_000, "Markdown content"), file.body as string) }; });
      editEntry(library, importSkill(files), this.newId);
      });
      if (method === "recipes") {
      const library = await this.repository.read(scope); assertCurrent();
      return recipesForFailure(library, { check: text(input.check, 100, "Check", true), defect: text(input.defect, 2000, "Defect", true), project: text(input.project, 2000, "Project", true) });
      }
      if (method === "prepare") return await update(library => { prepareRun(library, input, this.newId); });
      if (method === "packaged") { const result = await this.support.packaged(identity); assertCurrent(); return result; }
      if (method === "packaged.read") { const result = await this.support.readPackaged(identity, identifier(input.pluginId), identifier(input.name)); assertCurrent(); return result; }
      if (method === "packaged.toggle") {
      if (typeof input.enabled !== "boolean") throw new Error("Choose enabled or disabled.");
      assertCurrent(); await this.support.togglePackaged(identity, identifier(input.pluginId), identifier(input.name), input.enabled); assertCurrent(); return await this.support.packaged(identity);
      }
      assertCurrent();
      if (method === "choose") { const project = await this.support.chooseProject(identity, abort.signal); assertCurrent(); return project; }
      if (method === "open" || method === "board.open") {
        const library = await this.repository.read(scope); assertCurrent();
        const run = library.runs.find(run => run.id === identifier(input.id));
        if (!run || (method === "open" && run.project !== text(input.project, 2000, "Project"))) throw new Error("Reopen the saved run snapshot before preparing its chat.");
        let prompt = run.prompt;
        if (method === "board.open") {
          if (library.revision !== expected()) throw new Error("The build report changed. Reload it before preparing a follow-up.");
          const report = library.boards?.find(each => each.snapshotId === run.id); if (!report) throw new Error("This build report no longer exists.");
          prompt = followUp(report, input.itemId === undefined ? undefined : identifier(input.itemId));
          if (!boardOf(report).latest) throw new Error("Recheck an unjudged build before preparing a scored follow-up.");
        }
        if (abort.signal.aborted || !this.support.draftAvailable(identity.machineId)) throw new Error("An unsent chat already exists or this connection changed. Your prepared snapshot is kept.");
        const recheck = async () => { const fresh = await this.repository.read(scope); assertCurrent(); if (fresh.revision !== library.revision || !fresh.boards?.some(each => each.snapshotId === run.id)) throw new Error("The build report changed while preparing its draft. Reload it and try again."); };
        if (method === "board.open") await this.support.openDraft(identity, run.project, prompt, abort.signal, recheck);
        else await this.support.openDraft(identity, run.project, prompt, abort.signal);
        assertCurrent(); return { id: run.id, status: "draft-opened" };
      }
      throw new Error("Unknown build library action.");
    } finally { offState(); offCleanup(); }
  }
}
export function registerGameBuildBridge(support: GameBuildSupport, repository?: BuildRepository): () => void {
  const actions = new GameBuildActions(support, repository);
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, `build.${method}`, {
    requiresWrite: method !== "native.observe",
    ...(method === "native.observe" ? { effect: "read" as const } : {}),
    ...(["save", "import", "skill.import", "prepare", "board.import"].includes(method) ? { inputBytesLimit: Math.max(MAX_INPUT_BYTES * 2 + 1024, MAX_REPORT_BYTES) } : {}),
    ...(method === "open" || method === "board.open" || method === "packaged.toggle" ? { effect: "confirm" as const } : {}),
    handler: async (raw, identity, context) => {
      const scope = support.scope(identity);
      try {
        const result = await actions.run(method, raw, identity, context);
        if (!support.current(identity) || scope !== support.scope(identity)) throw new Error("The connection or account changed. Reopen Game Build.");
        return binary({ ok: true, value: result });
      } catch (error) { return binary({ ok: false, error: error instanceof Error ? error.message : "The build library action failed." }); }
    },
  }));
  return () => { for (const dispose of disposers) dispose(); };
}
