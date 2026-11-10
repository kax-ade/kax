import { EDITOR_ID, MAX_COVER_BYTES, MAX_GAMES, PLUGIN_ID, engine, folderName, inspectionKey, join, parseManifest, record, starter, starterFiles, text, visibleGames, type Game, type Library, type GameManifestV1, type Review, type Inspection } from "@cadre/game-library-plugin/model";
import type { GameLibrarySupport } from "./bundled/api.js";
import type { FileSystem } from "../fs/types.js";
import { IndexedLibraryRepository, type LibraryRepository, type LibraryDocument } from "./gameLibraryStore.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginBridgeCallContext, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { inspectReferenceImage } from "./gameIdeasBridge.js";

const METHODS = ["list", "choose", "default", "preview", "confirm", "edit", "cover", "cover.get", "recovery.dismiss"] as const;
const binary = (value: unknown) => pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(value)), { encoding: "json" });
type PendingReview = { review: Review; scope: string; frame: string; expires: number; inspectionPath: string; baseline: string; manifest?: string; notesExists: boolean; gameId: string };
function missing(error: unknown): boolean { return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"; }

export class GameLibraryActions {
  private readonly reviews = new Map<string, PendingReview>();
  private readonly operations = new Set<AbortController>();
  constructor(private readonly support: GameLibrarySupport, private readonly fsFor: (machine: string) => FileSystem | undefined,
    private readonly repository: LibraryRepository = new IndexedLibraryRepository(), private readonly newId: () => string = () => crypto.randomUUID(), private readonly imageInfo = inspectReferenceImage) {}
  dispose(): void { for (const operation of this.operations) operation.abort(); this.reviews.clear(); }
  private fs(identity: PluginMachineBridgeIdentity): FileSystem { const fs = this.fsFor(identity.machineId); if (!fs) throw new Error("The machine filesystem is unavailable."); return fs; }
  private async optional(identity: PluginMachineBridgeIdentity, path: string): Promise<string | undefined> {
    try { return await this.fs(identity).readFile(path); } catch (error) { if (missing(error)) return undefined; throw error; }
  }
  private async exists(identity: PluginMachineBridgeIdentity, path: string): Promise<boolean> {
    try { await this.fs(identity).stat(path); return true; } catch (error) { if (missing(error)) return false; throw error; }
  }
  private async project(identity: PluginMachineBridgeIdentity, game: Game): Promise<GameManifestV1 | undefined> {
    try {
      const path = join(game.path, ".cadre-game.json"), stat = await this.fs(identity).stat(path);
      if (stat.isDir || stat.size > 128 * 1024) return undefined;
      const manifest = parseManifest(await this.fs(identity).readFile(path));
      if (manifest.id !== game.id) return undefined;
      return manifest;
    } catch { return undefined; } // Retain library metadata when the project is unavailable or invalid.
  }
  private projectCover(manifest: GameManifestV1 | undefined): GameManifestV1["cover"] {
    const cover = manifest?.cover;
    if (!cover || typeof cover.id !== "string" || !cover.id || typeof cover.path !== "string"
      || !cover.path || /[\\:\0]/.test(cover.path) || cover.path.startsWith("/")
      || cover.path.split("/").some(part => !part || part === "." || part === "..")
      || !["image/png", "image/jpeg", "image/webp"].includes(cover.mime)) return undefined;
    return cover;
  }
  private async present(identity: PluginMachineBridgeIdentity, document: LibraryDocument): Promise<Library> {
    const games = await Promise.all(document.library.games.map(async game => {
      const manifest = await this.project(identity, game), projectCover = this.projectCover(manifest);
      const local = Object.hasOwn(document.covers, game.id) ? document.covers[game.id] : undefined;
      const localWins = !!local && (!manifest || (local.projectCoverId ?? null) === (projectCover?.id ?? null));
      return { ...game, ...(game.titleOverride === false && manifest ? { title: manifest.title } : {}), cover: localWins || !!projectCover ? true : undefined };
    }));
    return { ...document.library, games };
  }
  private revision(raw: unknown): number { if (!Number.isSafeInteger(raw) || (raw as number) < 0) throw new Error("Reload the library before editing."); return raw as number; }
  async run(method: typeof METHODS[number], identity: PluginMachineBridgeIdentity, raw: unknown, context: PluginBridgeCallContext): Promise<unknown> {
    const scope = this.support.scope(identity), input = record(raw ?? {}), controller = new AbortController();
    const current = () => !controller.signal.aborted && this.support.current(identity) && scope === this.support.scope(identity);
    const assert = () => { if (!current()) throw new Error("The library connection changed. Reopen this tab."); };
    const off = this.support.watch(() => { if (!current()) controller.abort(); });
    const offFrame = context.registerCleanup(() => controller.abort()); this.operations.add(controller);
    try {
      assert();
      if (method === "list") { const document = await this.repository.read(scope); assert(); const library = await this.present(identity, document); assert(); return library; }
      if (method === "choose") { const path = await this.support.chooseFolder(identity, controller.signal, typeof input.initialPath === "string" ? input.initialPath : undefined); assert(); return { path }; }
      if (method === "cover.get") {
        const document = await this.repository.read(scope); assert(); const id = text(input.id);
        const game = document.library.games.find(game => game.id === id); if (!game) return null;
        const manifest = await this.project(identity, game), project = this.projectCover(manifest); assert();
        const local = Object.hasOwn(document.covers, id) ? document.covers[id] : undefined;
        if (local && (!manifest || (local.projectCoverId ?? null) === (project?.id ?? null))) return pluginBridgeBinaryResult(local.bytes, { mime: local.mime });
        if (!project) return null;
        try {
          const fs = this.fs(identity), path = join(game.path, project.path), stat = await fs.stat(path); assert();
          if (stat.isDir || stat.size > 4 * 1024 * 1024 || !fs.readFileBytes) throw new Error("The project cover is unavailable.");
          const bytes = await fs.readFileBytes(path); assert();
          if (bytes.byteLength > 4 * 1024 * 1024) throw new Error("The project cover exceeds its image limit.");
          const mime = await this.imageInfo(bytes); assert(); return pluginBridgeBinaryResult(bytes, { mime });
        } catch { assert(); return null; }
      }
      if (method === "preview") {
        if (input.kind !== "starter" && input.kind !== "open" && input.kind !== "adopt") throw new Error("Choose a valid library operation kind.");
        const kind = input.kind;
        const inspectionPath = text(input.path, 32768), inspection = await this.support.inspect(identity.machineId, inspectionPath); assert();
        const document = await this.repository.read(scope); assert();
        let path = inspection.path, title = "", selectedEngine = engine(inspection.candidates[0]?.engine === "unknown" ? input.engine : inspection.candidates[0]?.engine), dimension: "2d" | "3d" | undefined;
        const basename = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "Game";
        let selectedStarter: ReturnType<typeof starter> | undefined, existing: GameManifestV1 | undefined, manifest: string | undefined, notesExists = false;
        const newId = this.newId(); let gameId = newId, writes: string[];
        let displayed: Inspection = inspection;
        if (kind === "starter") {
          title = text(input.title ?? basename);
          selectedStarter = starter(input.starter); selectedEngine = selectedStarter.startsWith("godot") ? "godot" : "web"; dimension = selectedStarter.endsWith("3d") ? "3d" : "2d";
          path = join(inspection.path, folderName(title, newId));
          existing = { version: 1, id: newId, title, engine: selectedEngine, dimension, notes: "NOTES.md", references: [], origin: { kind: "starter", starter: selectedStarter } };
          writes = Object.keys(starterFiles(selectedStarter, existing)).filter(name => name !== ".cadre-game.json").concat(".cadre-game.json");
          displayed = { ...inspection, path, registrationRoot: inspection.vcs === "none" ? path : inspection.registrationRoot };
        } else {
          manifest = await this.optional(identity, join(path, ".cadre-game.json")); assert();
          existing = manifest === undefined ? undefined : parseManifest(manifest);
          if (existing) { gameId = existing.id; title = existing.title; selectedEngine = existing.engine; dimension = existing.dimension; }
          const held = document.library.games.find(game => game.path === path);
          if (held && !existing) throw new Error("This listed folder no longer has its game manifest. Its identity cannot be verified; files and the retained library entry were kept.");
          if (held) { gameId = held.id; if (held.titleOverride !== false || !existing) title = held.title; }
          if (existing && document.library.games.some(game => game.id === existing!.id && game.path !== path)) throw new Error("Another folder has this game ID. Choose the original folder; copied manifests cannot share a library identity.");
          // The manifest is written last at creation. Later development may replace
          // any template file while retaining this game identity and provenance.
          if (!existing && !held) title = text(input.title ?? basename.slice(0, 200));
          if (kind === "open" && !held) throw new Error("Add this folder to your library before opening a game chat.");
          if (held && existing && held.id !== existing.id) throw new Error("This folder's game identity changed. Its files were retained; review its manifest before reopening.");
          notesExists = await this.exists(identity, join(path, "NOTES.md")); assert();
          writes = existing ? [] : [...(!notesExists ? ["NOTES.md"] : []), ".cadre-game.json"];
        }
        const review: Review = { token: this.newId(), kind, path, title, engine: selectedEngine, inspection: displayed, writes, ...(dimension ? { dimension } : {}), ...(existing ? { existing } : {}), ...(selectedStarter ? { starter: selectedStarter } : {}) };
        if (this.reviews.size > 50) this.reviews.clear();
        this.reviews.set(review.token, { review, scope, frame: identity.instanceId, expires: Date.now() + 15 * 60_000, inspectionPath: inspection.path, baseline: inspectionKey(inspection), manifest, notesExists, gameId });
        return review;
      }
      if (!navigator.locks) throw new Error("This browser cannot coordinate game operations. Use a browser with Web Locks support.");
      return await navigator.locks.request(`cadre.game-library:${scope}`, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error("The library is being edited in another window. Reload after it finishes."); assert();
        const original = await this.repository.read(scope); assert();
        if (original.library.revision !== this.revision(input.revision)) throw new Error("The library changed. Reload before editing.");
        const update = async (mutate: Parameters<LibraryRepository["update"]>[2]) => { assert(); const result = await this.repository.update(scope, original.library.revision, mutate); assert(); const library = await this.present(identity, result); assert(); return library; };
        if (method === "recovery.dismiss") {
          const id = text(input.operationId), path = text(input.path, 32768);
          if (original.library.operation?.id !== id || original.library.operation.path !== path) throw new Error("The retained-folder notice changed. Reload before dismissing it.");
          const library = await update(document => { delete document.library.operation; });
          this.reviews.delete(id); return library;
        }
        if (method === "default") { const path = text(input.path, 32768); const inspected = await this.support.inspect(identity.machineId, path); assert(); return update(document => { document.library.defaultDirectory = inspected.path; }); }
        if (method === "edit" || method === "cover") {
          const id = text(input.id), selected = original.library.games.find(game => game.id === id); if (!selected) throw new Error("This game is no longer listed.");
          const presentation = method === "edit" && (input.action === "up" || input.action === "down") ? await this.present(identity, original) : undefined; assert();
          if (method === "cover") {
            if (input.remove === true) return update(document => { delete document.covers[id]; delete document.library.games.find(game => game.id === id)!.cover; });
            const bytes = context.bytes; if (!bytes || bytes.byteLength > MAX_COVER_BYTES) throw new Error("Choose a PNG, JPEG or WebP cover up to 512 KiB.");
            const info = await this.imageInfo(bytes); assert();
            const project = await this.project(identity, selected); assert(); const projectCoverId = this.projectCover(project)?.id ?? null;
            return update(document => { document.covers = { ...document.covers, [id]: { mime: info, bytes: new Uint8Array(bytes), projectCoverId } }; document.library.games.find(game => game.id === id)!.cover = true; });
          }
          return update(document => {
            const game = document.library.games.find(game => game.id === id)!;
            if (input.action === "rename") { game.title = text(input.title); game.titleOverride = true; }
            else if (input.action === "use-game-name") game.titleOverride = false;
            else if (input.action === "pin") game.pinned = !game.pinned;
            else if (input.action === "unlist") game.unlisted = true;
            else if (input.action === "restore") game.unlisted = false;
            else if (input.action === "up" || input.action === "down") {
              const group = visibleGames(presentation ?? document.library, typeof input.query === "string" ? input.query : "", game.unlisted).filter(candidate => candidate.pinned === game.pinned);
              const position = group.findIndex(candidate => candidate.id === game.id);
              const neighbor = position < 0 ? undefined : group[position + (input.action === "up" ? -1 : 1)];
              if (neighbor) {
                const index = document.library.games.indexOf(game), other = document.library.games.findIndex(candidate => candidate.id === neighbor.id);
                [document.library.games[index], document.library.games[other]] = [document.library.games[other]!, game];
              }
            }
            else throw new Error("Unknown library edit.");
          });
        }
        if (method !== "confirm") throw new Error("Unknown library operation.");
        const pending = this.reviews.get(text(input.token));
        if (!pending || pending.scope !== scope || pending.frame !== identity.instanceId || pending.expires < Date.now()) throw new Error("This folder review expired. Inspect it again.");
        if (input.trust !== true) throw new Error("Explicitly trust this project's instructions, settings and hooks before continuing.");
        const { review } = pending;
        const latest = await this.support.inspect(identity.machineId, pending.inspectionPath); assert();
        if (inspectionKey(latest) !== pending.baseline) throw new Error("The folder inspection changed. Review it again before continuing.");
        if (review.kind !== "starter") {
          const manifest = await this.optional(identity, join(review.path, ".cadre-game.json")); assert();
          const notes = await this.exists(identity, join(review.path, "NOTES.md")); assert();
          if (manifest !== pending.manifest || notes !== pending.notesExists) throw new Error("The planned files changed. Review this folder again.");
        }
        if (review.kind === "open") {
          if (!this.support.draftAvailable(identity.machineId)) throw new Error("An unsent chat already exists. Finish it before opening a game chat.");
          await this.support.openReviewedDraft(identity, review.path, review.inspection.registrationRoot, `Work on the ${review.engine} game “${review.title}” in ${review.path}. Read its game notes before making changes.`, controller.signal); assert();
          this.reviews.delete(review.token); const library = await this.present(identity, original); assert(); return library;
        }
        if (!original.library.games.some(game => game.path === review.path) && original.library.games.length >= MAX_GAMES) throw new Error("The game library is full. Your folder was retained.");
        if (review.writes.length && original.library.operation && original.library.operation.path !== review.path) throw new Error(`Inspect the retained folder at ${original.library.operation.path} before starting another creation or adoption. Its recovery record was kept.`);
        let revision = original.library.revision;
        try {
          if (review.writes.length) {
            const saved = await this.repository.update(scope, revision, document => { document.library.operation = { id: review.token, path: review.path, status: "writing" }; }); revision = saved.library.revision; assert();
            const manifest: GameManifestV1 = review.existing ?? { version: 1, id: pending.gameId, title: review.title, engine: review.engine, notes: "NOTES.md", references: [], origin: { kind: "adopted" } };
            if (review.kind === "starter") { assert(); await this.support.createDirectory(identity.machineId, review.path, controller.signal); assert(); }
            const files = review.starter ? starterFiles(review.starter, manifest) : { "NOTES.md": `# ${review.title}\n\nAdopted existing game. Project files and repositories were retained.\n`, ".cadre-game.json": JSON.stringify(manifest, null, 2) };
            for (const name of review.writes) { assert(); await this.support.writeExclusive(identity.machineId, join(review.path, name), new TextEncoder().encode(files[name]!), controller.signal); assert(); }
          }
          assert();
          const saved = await this.repository.update(scope, revision, document => {
            const held = document.library.games.find(game => game.path === review.path);
            if (held) held.unlisted = false;
            else {
              if (document.library.games.some(game => game.id === pending.gameId && game.path !== review.path)) throw new Error("Another folder has this game ID. Its files were retained; choose the original folder.");
              document.library.games.push({ id: pending.gameId, path: review.path, title: review.title, titleOverride: false, engine: review.engine, ...(review.dimension ? { dimension: review.dimension } : {}), pinned: false, unlisted: false });
            }
            if (document.library.operation?.path === review.path) delete document.library.operation;
          }); assert(); this.reviews.delete(review.token); const library = await this.present(identity, saved); assert(); return library;
        } catch (error) {
          // Record file or final metadata failure only for this operation, at its latest revision.
          // If storage remains unavailable, its existing writing record still retains the path.
          if (this.support.scope(identity) === scope) {
            await (async () => {
              const latest = await this.repository.read(scope);
              if (latest.library.operation?.id !== review.token || latest.library.operation.path !== review.path) return;
              await this.repository.update(scope, latest.library.revision, document => {
                if (document.library.operation?.id === review.token && document.library.operation.path === review.path) {
                  document.library.operation.status = "failed";
                  document.library.operation.error = `Creation or adoption was interrupted. All existing and partial files were retained at ${review.path}. Inspect this folder before retrying.`;
                }
              });
            })().catch(() => {});
          }
          throw error;
        }
      });
    } finally { off(); offFrame(); this.operations.delete(controller); }
  }
}
export function registerGameLibraryBridge(support: GameLibrarySupport, fsFor: (machine: string) => FileSystem | undefined): () => void {
  const actions = new GameLibraryActions(support, fsFor);
  const unregister = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, `gameLibrary.${method}`, {
    requiresWrite: true,
    ...(method === "cover" ? { inputBytesLimit: MAX_COVER_BYTES } : {}),
    ...(method === "confirm" ? { effect: "confirm" as const } : {}),
    handler: async (payload, identity, context) => {
      try {
        const result = await actions.run(method, identity, payload, context);
        return method === "cover.get" && result !== null ? result : binary({ ok: true, value: result });
      } catch (error) { return binary({ ok: false, error: error instanceof Error ? error.message : "The game library action failed." }); }
    },
  }));
  return () => { actions.dispose(); for (const off of unregister) off(); };
}
