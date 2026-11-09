import { PLUGIN_ID, EDITOR_ID, MAX_INPUT_BYTES, BUILTIN, editEntry, identifier, importLibrary, importSkill, prepareRun, recipesForFailure, record, text, type Library } from "@cadre/game-build-plugin/model";
import type { GameBuildSupport } from "./bundled/api.js";
import { IndexedBuildRepository, type BuildRepository } from "./gameBuildStore.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity, type PluginBridgeCallContext } from "../workbench/pluginBridge.js";
const METHODS = ["load", "save", "remove", "import", "skill.import", "recipes", "choose", "prepare", "run.remove", "open", "packaged", "packaged.read", "packaged.toggle"] as const;
type Method = typeof METHODS[number];
const binary = (value: unknown) => pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(value)), { encoding: "json" });
export class GameBuildActions {
  constructor(private readonly support: GameBuildSupport, private readonly repository: BuildRepository = new IndexedBuildRepository(), private readonly newId: () => string = () => crypto.randomUUID()) {}
  async run(method: Method, raw: unknown, identity: PluginMachineBridgeIdentity, context: Pick<PluginBridgeCallContext, "registerCleanup" | "bytes">): Promise<unknown> {
    const abort = new AbortController();
    const scope = this.support.scope(identity), input = record(context.bytes ? JSON.parse(new TextDecoder().decode(context.bytes)) : raw), current = () => !abort.signal.aborted && this.support.current(identity) && scope === this.support.scope(identity);
    const assertCurrent = () => { if (!current()) throw new Error("The connection, account or plugin changed. Reopen Game Build."); };
    const offState = this.support.watch(() => { if (!current()) abort.abort(); });
    const offCleanup = context.registerCleanup(() => abort.abort());
    try {
      assertCurrent();
      const expected = () => { if (!Number.isSafeInteger(input.revision) || (input.revision as number) < 0) throw new Error("Reload the build library before editing."); return input.revision as number; };
      const update = (mutate: (library: Library) => void) => this.repository.update(scope, expected(), library => { assertCurrent(); mutate(library); }, abort.signal);
      if (method === "load") { const library = await this.repository.read(scope); assertCurrent(); return { library, builtin: BUILTIN }; }
      if (method === "save") return await update(library => { editEntry(library, input.entry, this.newId); });
      if (method === "remove" || method === "run.remove") return await update(library => {
        const id = identifier(input.id), rows = method === "remove" ? library.entries : library.runs;
        const at = rows.findIndex(row => row.id === id); if (at < 0) throw new Error("This item no longer exists."); rows.splice(at, 1);
      });
      if (method === "import") return await update(library => { importLibrary(library, text(input.json, MAX_INPUT_BYTES, "Library import"), this.newId); });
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
        assertCurrent(); await this.support.togglePackaged(identity, identifier(input.pluginId), identifier(input.name), input.enabled); assertCurrent(); const result = await this.support.packaged(identity); assertCurrent(); return result;
      }
      if (method === "choose") { const project = await this.support.chooseProject(identity, abort.signal); assertCurrent(); return project; }
      if (method === "open") {
        const library = await this.repository.read(scope); assertCurrent();
        const run = library.runs.find(run => run.id === identifier(input.id));
        if (!run || run.project !== text(input.project, 2000, "Project")) throw new Error("Reopen the saved run snapshot before preparing its chat.");
        if (abort.signal.aborted || !this.support.draftAvailable(identity.machineId)) throw new Error("An unsent chat already exists or this connection changed. Your prepared snapshot is kept.");
        await this.support.openDraft(identity, run.project, run.prompt, abort.signal); assertCurrent(); return { id: run.id, status: "draft-opened" };
      }
      throw new Error("Unknown build library action.");
    } finally { offState(); offCleanup(); }
  }
}
export function registerGameBuildBridge(support: GameBuildSupport, repository?: BuildRepository): () => void {
  const actions = new GameBuildActions(support, repository);
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, `build.${method}`, {
    requiresWrite: true,
    ...(["save", "import", "skill.import", "prepare"].includes(method) ? { inputBytesLimit: MAX_INPUT_BYTES * 2 + 1024 } : {}),
    ...(method === "open" || method === "packaged.toggle" ? { effect: "confirm" as const } : {}),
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
