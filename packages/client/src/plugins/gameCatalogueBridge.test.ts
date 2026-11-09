import { afterEach, expect, it, vi } from 'vitest';
import { registerGameCatalogueBridge } from './gameCatalogueBridge.js';
import { bundledPluginRuntime } from './bundled/host.js';
import { createSessionStore } from '../store/store.js';
import { claudeSession, seedSession } from '../scenarios/seed.js';
import { resetPluginRegistry, setMachinePlugins } from '../workbench/pluginRegistry.js';
import type { PluginBridgeMethodRegistration, PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
import type { Controller } from '../store/controller.js';
const { methods, call, open } = vi.hoisted(() => ({ methods: new Map<string, PluginBridgeMethodRegistration>(), call: vi.fn(), open: vi.fn(async (_deps: unknown, _target: unknown, _anchors: unknown, _options: { stillWanted(state: unknown): boolean }) => 'opened') }));
vi.mock('../workbench/pluginBridge.js', async importOriginal => ({ ...await importOriginal<typeof import('../workbench/pluginBridge.js')>(),
 registerMachinePluginBridgeMethod: (plugin: string, contribution: string, method: string, registration: PluginBridgeMethodRegistration) => {
  const key = `${plugin}:${contribution}:${method}`; methods.set(key, registration); return () => methods.delete(key);
 },
}));
vi.mock('./hostRuntime.js', async importOriginal => ({ ...await importOriginal<typeof import('./hostRuntime.js')>(), requirePluginHostRuntime: () => ({ call }) }));
vi.mock('../components/openPlugin.js', () => ({ openPlugin: open }));
const identity: PluginMachineBridgeIdentity = { pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.assets', instanceId: 'one', machineId: 'm1', sessionId: 's1', workspacePath: '/game', contextId: 'local' };
const input = { game: '', expectedGameId: 'garden', token: 'snapshot', keys: ['thing:hero'], mode: 'make' };
let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); methods.clear(); resetPluginRegistry(); vi.clearAllMocks(); });
function fixture() {
 const store = createSessionStore();
 store.getState().setMachines([{ machineId: 'm1', name: 'Mac', online: true, capabilities: [], lastSeenAt: '' }]);
 seedSession(store, claudeSession('s1', '/game', { machineId: 'm1' }), { active: true });
 const plugins = [{ enabled: true, manifest: { id: identity.pluginId, name: 'Game Design', version: '0.2.0', engines: { cadre: '*' }, permissions: [], contributions: [
  { kind: 'editor' as const, id: identity.contributionId, title: 'Game Assets', entry: 'game-assets.html', scope: { min: 'project' as const, max: 'session' as const } },
 ] } }];
 store.getState().setMachinePlugins('m1', plugins, true); setMachinePlugins('m1', plugins); store.getState().setPluginInstalled(identity.pluginId, true);
 const support = bundledPluginRuntime({ store, controller: {} as Controller }).catalogue!;
 dispose = registerGameCatalogueBridge(support);
 const cleanups = new Set<() => void>();
 const context = { canWrite: true, takeBlob: () => undefined, registerCleanup: (fn: () => void) => { cleanups.add(fn); return () => { cleanups.delete(fn); }; } };
 const run = (value: unknown = input, who = identity) => methods.get('cadre.game-design:cadre.game-design.assets:host.catalogue.prepare')!.handler(value, who, context);
 call.mockResolvedValue({ ok: true, value: { text: 'Quoted project requirements', gameId: 'garden' } });
 return { store, support, run, cleanups, context };
}
it('revalidates the original selection through the service and appends an unsent pending seed', async () => {
 const f = fixture(); f.store.getState().seedComposer('s1', 'Keep this pending draft');
 expect(await f.run({ ...input, text: 'Frame supplied instructions', sessionId: 'other' })).toEqual({ prepared: true });
 expect(call).toHaveBeenCalledWith(identity, 'catalogue.request', input);
 expect(f.store.getState().composerSeeds.get('s1')).toBe('Keep this pending draft\n\nQuoted project requirements');
 expect(methods.get('cadre.game-design:cadre.game-design.assets:host.catalogue.prepare')).toMatchObject({ requiresWrite: true, effect: 'read' });
 expect(f.cleanups.size).toBe(0);
});
it('refuses observers, project-only and foreign-context frames without preparing a seed', async () => {
 const f = fixture(); await expect(f.run(input, { ...identity, sessionId: undefined })).rejects.toThrow('writable chat');
 await expect(f.run(input, { ...identity, contextId: 'other' })).rejects.toThrow('writable chat');
 f.context.canWrite = false; await expect(f.run()).rejects.toThrow('writable chat'); expect(call).not.toHaveBeenCalled(); expect(f.store.getState().composerSeeds.size).toBe(0);
});
it('rejects source conflicts and malformed draft responses', async () => {
 const f = fixture(); call.mockResolvedValueOnce({ ok: false, error: { message: 'Source changed' } }); await expect(f.run()).rejects.toThrow('Source changed');
 for (const value of [{ text: 'x', gameId: 'other' }, { text: 'x'.repeat(24001), gameId: 'garden' }, {}]) { call.mockResolvedValueOnce({ ok: true, value }); await expect(f.run()).rejects.toThrow('draft response'); }
 expect(f.store.getState().composerSeeds.size).toBe(0);
});
it('rechecks connection, session workspace, cancellation and plugin disable after the awaited read', async () => {
 for (const change of ['cwd', 'cancel', 'disabled']) {
  const f = fixture(); call.mockImplementationOnce(async () => { if (change === 'cwd') f.store.setState({ sessions: new Map([['s1', { ...f.store.getState().sessions.get('s1')!, cwd: '/other' }]]) });
   else if (change === 'cancel') for (const cleanup of f.cleanups) cleanup(); else f.store.getState().setPluginInstalled(identity.pluginId, false);
   return { ok: true, value: { text: 'Must not appear', gameId: 'garden' } }; });
  await expect(f.run()).rejects.toThrow('bound chat changed'); expect(f.store.getState().composerSeeds.size).toBe(0); dispose?.();
 }
});
it('bounds pending text and suppresses an immediately repeated pending seed', () => {
 const f = fixture(); expect(f.support.prepare(identity, 'context')).toBe(true); expect(f.support.prepare(identity, 'context')).toBe(true); expect(f.store.getState().composerSeeds.get('s1')).toBe('context');
 f.store.getState().seedComposer('s1', 'x'.repeat(48000)); expect(() => f.support.prepare(identity, 'context')).toThrow('full'); expect(f.store.getState().composerSeeds.get('s1')).toHaveLength(48000);
});
it('opens only fixed tools with the original trusted anchors and rejects arbitrary paths/targets', async () => {
 const f = fixture(), method = methods.get('cadre.game-design:cadre.game-design.assets:host.catalogue.open')!;
 expect(await method.handler({ target: 'image', workspacePath: '/other', machineId: 'm2' }, identity, f.context)).toEqual({ opened: true });
 expect(open).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ pluginId: 'cadre.asset-studio' }), { machineId: 'm1', workspacePath: '/game', sessionId: 's1' }, expect.objectContaining({ contextId: 'local' }));
 await expect(method.handler({ target: '../arbitrary' }, identity, f.context)).rejects.toThrow('Choose');
 expect(methods.has('cadre.asset-studio:cadre.asset-studio.editor:host.catalogue.open')).toBe(true);
 expect(methods.has('cadre.3d-previewer:cadre.3d-previewer.editor:host.catalogue.open')).toBe(true);
});
it('limits shelf support to the advertised local owner machine and a writable live scope', () => {
 const f=fixture(),shelves=f.support.shelves!;
 expect(shelves.current(identity)).toBe(true);
 expect(shelves.current({...identity,machineId:'foreign'})).toBe(false);
 expect(shelves.current({...identity,contextId:'relay'})).toBe(false);
 f.store.getState().setPluginInstalled(identity.pluginId,false);
 expect(shelves.current(identity)).toBe(false);
});
it('prepares only service-checked rig correction context in the anchored unsent composer', async () => {
 const f = fixture(), method = methods.get('cadre.game-design:cadre.game-design.assets:host.rig.prepare')!;
 const p = {game:'',expectedGameId:'garden',thing:'hero',expectedSnapshot:'a'.repeat(64),start:'x'.repeat(200),frame:15,mark:[0.2,0.8],note:'Arm clips head'};
 call.mockResolvedValueOnce({ok:true,value:{gameId:'garden',text:'Checked rig frame context'}});
 expect(await method.handler({...p,text:'Untrusted replacement',sessionId:'other'},identity,f.context)).toEqual({prepared:true});
 expect(call).toHaveBeenLastCalledWith(identity,'rig.request',{...p,previewValues:{}});expect(f.store.getState().composerSeeds.get('s1')).toBe('Checked rig frame context');
 expect(method).toMatchObject({requiresWrite:true,effect:'read'});
});
it('rig corrections refuse unbounded input, wrong response game and a context changed during the read', async () => {
 const f=fixture(),method=methods.get('cadre.game-design:cadre.game-design.assets:host.rig.prepare')!;
 const p={game:'',expectedGameId:'garden',thing:'hero',expectedSnapshot:'a'.repeat(64),start:'wave',frame:15,mark:null,note:'Fix this'};
 for(const bad of [{frame:3601},{mark:[NaN,0]},{note:'x'.repeat(2001)}])await expect(method.handler({...p,...bad},identity,f.context)).rejects.toThrow('Invalid rig');
 call.mockResolvedValueOnce({ok:true,value:{gameId:'other',text:'Wrong game'}});await expect(method.handler(p,identity,f.context)).rejects.toThrow('response');
 call.mockImplementationOnce(async()=>{for(const cleanup of f.cleanups)cleanup();return {ok:true,value:{gameId:'garden',text:'Do not insert'}};});
 await expect(method.handler(p,identity,f.context)).rejects.toThrow('bound chat changed');expect(f.store.getState().composerSeeds.size).toBe(0);
});
it('stages film correction only through checked native fields and confirms its write effect', async () => {
 const f=fixture(),method=methods.get('cadre.game-design:cadre.game-design.assets:host.film.prepare')!;
 const p={game:'',expectedGameId:'garden',thing:'hero',expectedSnapshot:'a'.repeat(64),id:'00000000-0000-0000-0000-000000000001',frame:12,strip:true,mark:[.2,.8],note:'Fix the hand'};
 call.mockResolvedValueOnce({ok:true,value:{gameId:'garden',text:'Checked native image and receipt paths'}});
 expect(await method.handler({...p,text:'Untrusted replacement',base64:'untrusted',sessionId:'other'},identity,f.context)).toEqual({prepared:true});
 expect(call).toHaveBeenLastCalledWith(identity,'film.request',p);expect(f.store.getState().composerSeeds.get('s1')).toBe('Checked native image and receipt paths');expect(method.effect).toBe('confirm');expect(method.requiresWrite).toBe(true);
});
it('film correction refuses observer/context changes, cancellation and foreign checked responses', async () => {
 const f=fixture(),method=methods.get('cadre.game-design:cadre.game-design.assets:host.film.prepare')!;
 const p={game:'',expectedGameId:'garden',thing:'hero',expectedSnapshot:'a'.repeat(64),id:'00000000-0000-0000-0000-000000000001',frame:12,strip:false,mark:null,note:'Fix the hand'};
 f.context.canWrite=false;await expect(method.handler(p,identity,f.context)).rejects.toThrow('writable chat');expect(call).not.toHaveBeenCalled();f.context.canWrite=true;
 call.mockImplementationOnce(async()=>{for(const cleanup of f.cleanups)cleanup();return{ok:true,value:{gameId:'garden',text:'Must remain unsent'}};});await expect(method.handler(p,identity,f.context)).rejects.toThrow('bound chat changed');
 call.mockResolvedValueOnce({ok:true,value:{gameId:'other',text:'Wrong source'}});await expect(method.handler(p,identity,f.context)).rejects.toThrow('response');expect(f.store.getState().composerSeeds.size).toBe(0);
});
