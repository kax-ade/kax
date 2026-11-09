import { registerMachinePluginBridgeMethod, type PluginBridgeCallContext, type PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
import { normalize } from '../fs/sandbox.js';
import { requirePluginHostRuntime } from './hostRuntime.js';
import { IndexedLibraryRepository, type LibraryRepository } from './gameLibraryStore.js';

type Identity = PluginMachineBridgeIdentity;
type Source = { token: string; id: string; path: string; title: string; current: boolean };
type Result = { id: string; name: string; kind: string; placement: string; createdAt: number; parent: string | null };
export interface ToolboxShelvesSupport {
 current(identity: Identity): boolean;
 scope(identity: Identity): string;
 libraryScope(identity: Identity): string;
 watch(listener: () => void): () => void;
 openOrigin(identity: Identity, path: string, current: () => boolean, validate: () => Promise<void>): Promise<boolean>;
}
type Plan = { token: string; frame: string; identity: Identity; scope: string; libraryScope: string; revision?: number; membership?: string; sources: Source[]; expires: number; off: (() => void)[]; busy: boolean };
const fail = (): never => { throw new Error('The shelf search expired or its game library changed. Browse again.'); };
function record(raw: unknown): Record<string, unknown> {
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid shelf request.');
 return raw as Record<string, unknown>;
}
function text(raw: unknown, max: number, multiline = false): raw is string {
 // eslint-disable-next-line no-control-regex -- Metadata must be valid text without control characters.
 return typeof raw === 'string' && raw.length > 0 && raw.length <= max && !/[\x00-\x1f]/.test(multiline ? raw.replace(/[\t\r\n]/g, '') : raw) && new TextDecoder().decode(new TextEncoder().encode(raw)) === raw;
}
const identityKey = (who: Identity) => JSON.stringify([who.pluginId, who.contributionId, who.instanceId, who.machineId, who.sessionId, who.workspacePath, who.contextId]);
const uuid = (raw: unknown): raw is string => typeof raw === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(raw);
function metadata(raw: unknown, gameId: string): { gameId: string; title: string; version: string | null; results: Result[] } {
 const value = record(raw);
 if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 60 * 1024 || value.gameId !== gameId || !text(value.title, 160, true)
  || !(value.version === null || typeof value.version === 'string' && /^[a-f0-9]{64}$/.test(value.version)) || !Array.isArray(value.results) || value.results.length > 64) throw new Error('Invalid shelf metadata.');
 const ids = new Map<string, string>();
 const results = value.results.map(raw => {
  const row = record(raw);
  if (!uuid(row.id) || ids.has(row.id) || !text(row.name, 160, true) || !['image', 'model', 'video', 'audio'].includes(String(row.kind))
   || !['reference', 'asset'].includes(String(row.placement)) || !Number.isSafeInteger(row.createdAt)
   || !(row.parent === null || uuid(row.parent) && ids.get(row.parent) === row.kind)) throw new Error('Invalid shelf result metadata.');
  ids.set(row.id, String(row.kind));
  return { id: row.id, name: row.name, kind: String(row.kind), placement: String(row.placement), createdAt: row.createdAt as number, parent: row.parent as string | null };
 });
 return { gameId, title: value.title, version: value.version as string | null, results };
}
/** Foreign paths come exclusively from the current local owner's library, never from a frame. */
export class ToolboxShelvesActions {
 private plans = new Map<string, Plan>();
 private disposed = false;
 private activeReads = new Set<string>();
 constructor(private support: ToolboxShelvesSupport, private repository: LibraryRepository = new IndexedLibraryRepository()) {}
 dispose() { this.disposed = true; for (const plan of [...this.plans.values()]) this.release(plan); }
 private release(plan: Plan) {
  if (this.plans.get(plan.frame) === plan) this.plans.delete(plan.frame);
  for (const off of plan.off.splice(0)) off();
 }
 private live(plan: Plan) {
  return !this.disposed && this.plans.get(plan.frame) === plan && plan.expires > Date.now()
   && this.support.current(plan.identity) && this.support.scope(plan.identity) === plan.scope && this.support.libraryScope(plan.identity) === plan.libraryScope;
 }
 private assert(plan: Plan) { if (!this.live(plan)) { this.release(plan); fail(); } }
 private async library(plan: Plan) {
  this.assert(plan);
  const { library } = await this.repository.read(plan.libraryScope); this.assert(plan);
  if (!Number.isSafeInteger(library.revision) || library.revision < 0 || !Array.isArray(library.games) || library.games.length > 200) throw new Error('Invalid game library.');
  const ids = new Set<string>(), paths = new Set<string>();
  for (const game of library.games) {
   if (!text(game.id, 128) || !/^[a-zA-Z0-9_-]+$/.test(game.id) || !text(game.path, 32768) || !(/^(?:\/|[a-zA-Z]:[\\/])/.test(game.path))
    || !text(game.title, 200, true) || typeof game.unlisted !== 'boolean' || ids.has(game.id) || paths.has(game.path)) throw new Error('Invalid or duplicate library game.');
   ids.add(game.id); paths.add(game.path);
  }
  const membership = JSON.stringify(library.games.map(({ id, path, title, unlisted }) => [id, path, title, unlisted]));
  if (plan.revision !== undefined && (plan.revision !== library.revision || plan.membership !== membership)) { this.release(plan); fail(); }
  return { library, membership };
 }
 async run(method: 'begin' | 'read' | 'open' | 'cancel', raw: unknown, identity: Identity, context: PluginBridgeCallContext) {
  if (this.disposed || !context.canWrite || !this.support.current(identity)) throw new Error('Shelf browsing requires the local owner and a connected game.');
  const input = record(raw);
  // Reap idle plans without accumulating timers or frame cleanup registrations.
  for (const plan of [...this.plans.values()]) if (!this.live(plan)) this.release(plan);
  if (method === 'begin') {
   const folder = input.game ?? '';
   if (typeof folder !== 'string' || folder.length > 512 || folder !== '' && (folder.includes('\\') || folder.includes(':') || folder.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('Choose a valid loaded game subfolder.');
   const currentPath = identity.workspacePath ? normalize(`${identity.workspacePath}/${folder}`) : undefined;
   const old = this.plans.get(identity.instanceId); if (old) this.release(old);
   if (this.plans.size >= 16) throw new Error('Too many shelf browsers are open. Close one first.');
   const plan: Plan = { token: crypto.randomUUID(), frame: identity.instanceId, identity: { ...identity }, scope: this.support.scope(identity), libraryScope: this.support.libraryScope(identity), sources: [], expires: Date.now() + 300000, off: [], busy: false };
   this.plans.set(plan.frame, plan);
   const timer = setTimeout(() => this.release(plan), 300000); plan.off.push(() => clearTimeout(timer));
   plan.off.push(context.registerCleanup(() => this.release(plan)), this.support.watch(() => { if (!this.live(plan)) this.release(plan); }));
   try {
    const { library, membership } = await this.library(plan); this.assert(plan);
    plan.revision = library.revision; plan.membership = membership;
    plan.sources = library.games.filter(game => !game.unlisted).map(game => ({ token: crypto.randomUUID(), id: game.id, path: game.path, title: new TextDecoder().decode(new TextEncoder().encode(game.title.slice(0, 48))), current: game.id === input.currentGameId && normalize(game.path) === currentPath }));
    return { token: plan.token, sources: plan.sources.map(({ token, title, current }) => ({ token, title, current })) };
   } catch (error) { this.release(plan); throw error; }
  }
  const plan = this.plans.get(identity.instanceId);
  if (!plan) throw new Error('The shelf search expired. Browse again.');
  if (input.token !== plan.token || identityKey(identity) !== identityKey(plan.identity)) fail();
  this.assert(plan);
  if (method === 'cancel') { this.release(plan); return { cancelled: true }; }
  const source = plan.sources.find(source => source.token === input.source);
  if (!source) throw new Error('Choose a game from this shelf search.');
  if (plan.busy || this.activeReads.has(plan.frame)) throw new Error('Wait for the current shelf read.');
  if (this.activeReads.size >= 16) throw new Error('Too many shelf reads are pending. Wait before browsing again.');
  this.activeReads.add(plan.frame);
  plan.busy = true;
  try {
   await this.library(plan);
   const target = { ...identity, sessionId: undefined, workspacePath: source.path };
   let value: ReturnType<typeof metadata>;
   try {
    const answer = await requirePluginHostRuntime().call(target, 'toolbox.shelf', { game: '', expectedGameId: source.id }) as { ok: boolean; value?: unknown; error?: { message?: string } };
    this.assert(plan);
    if (!answer.ok) throw new Error(answer.error?.message ?? 'This game shelf is unavailable.');
    value = metadata(answer.value, source.id);
   } catch (error) {
    await this.library(plan);
    if (method === 'open') throw error;
    return { source: source.token, error: (error instanceof Error ? error.message : 'This game shelf is unavailable.').slice(0, 500) };
   }
   await this.library(plan);
   if (method === 'open') {
    const opened = await this.support.openOrigin(identity, source.path, () => this.live(plan), async () => { await this.library(plan); }); this.assert(plan);
    await this.library(plan);
    if (!opened) throw new Error('Open this registered game from its project first.');
    return { opened: true };
   }
   return { source: source.token, ...value };
  } finally { plan.busy = false; this.activeReads.delete(plan.frame); }
 }
}
export function registerToolboxShelvesBridge(support: ToolboxShelvesSupport, repository?: LibraryRepository): () => void {
 const actions = new ToolboxShelvesActions(support, repository);
 const off = (['begin', 'read', 'open', 'cancel'] as const).map(method => registerMachinePluginBridgeMethod('cadre.game-design', 'cadre.game-design.toolbox', `host.toolbox.shelves.${method}`, {
  requiresWrite: true, effect: 'read', handler: (raw, identity, context) => actions.run(method, raw, identity, context),
 }));
 return () => { actions.dispose(); off.forEach(dispose => dispose()); };
}
