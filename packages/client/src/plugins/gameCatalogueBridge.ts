import {registerToolboxExecutionBridge} from './toolboxExecutionBridge.js';
import { registerToolboxShelvesBridge } from './toolboxShelvesBridge.js';
import type { GameCatalogueSupport } from './bundled/api.js';
import { registerMachinePluginBridgeMethod } from '../workbench/pluginBridge.js';
import { requirePluginHostRuntime } from './hostRuntime.js';

export const CATALOGUE_TARGETS = {
 toolbox: { pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.toolbox', title: 'Toolbox' },
 catalogue: { pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.assets', title: 'Game Assets' },
 design: { pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.editor', title: 'Game Design' },
 image: { pluginId: 'cadre.asset-studio', contributionId: 'cadre.asset-studio.editor', title: 'Asset Studio' },
 model: { pluginId: 'cadre.3d-previewer', contributionId: 'cadre.3d-previewer.editor', title: '3D Previewer' },
 tripo: { pluginId: 'cadre.tripo', contributionId: 'cadre.tripo.editor', title: 'Tripo Membership' },
 gearZero: { pluginId: 'cadre.gear-zero-assets', contributionId: 'cadre.gear-zero-assets.editor', title: 'Asset Library' },
} as const;
export type CatalogueTarget = keyof typeof CATALOGUE_TARGETS;
function record(raw: unknown): Record<string, unknown> {
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid catalogue action.');
 return raw as Record<string, unknown>;
}
/** Only host-derived text reaches a composer; a frame cannot supply arbitrary replacement text. */
export function registerGameCatalogueBridge(support: GameCatalogueSupport): () => void {
 const disposers = [registerMachinePluginBridgeMethod('cadre.game-design', 'cadre.game-design.assets', 'host.catalogue.prepare', {
  requiresWrite: true,
  // Local, visible, unsent composer insertion. This does not invoke an agent or mutate a machine.
  effect: 'read',
  async handler(raw, identity, context) {
   const input = record(raw);
   if (!context.canWrite || !identity.sessionId || !support.current(identity)) throw new Error('Open this catalogue from a writable chat.');
   if (typeof input.game !== 'string' || input.game.length > 512 || typeof input.expectedGameId !== 'string' || input.expectedGameId.length > 160
    || typeof input.token !== 'string' || input.token.length > 80 || !['quote', 'make'].includes(String(input.mode))
    || !Array.isArray(input.keys) || input.keys.length < 1 || input.keys.length > 24
    || input.keys.some(key => typeof key !== 'string' || key.length > 600)) throw new Error('Invalid catalogue selection.');
   const scope = support.scope(identity); let cancelled = false;
   const off = context.registerCleanup(() => { cancelled = true; });
   try {
    const answer = await requirePluginHostRuntime().call(identity, 'catalogue.request', {
     game: input.game, expectedGameId: input.expectedGameId, token: input.token, keys: input.keys, mode: input.mode,
    }) as { ok: boolean; value?: { text?: unknown; gameId?: unknown }; error?: { message?: string } };
    if (!answer.ok) throw new Error(answer.error?.message ?? 'Refresh the catalogue selection.');
    const value = answer.value;
    if (cancelled || !support.current(identity) || support.scope(identity) !== scope) throw new Error('The bound chat changed.');
    if (typeof value?.text !== 'string' || !value.text.trim() || value.text.length > 24000 || value.gameId !== input.expectedGameId) throw new Error('Invalid catalogue draft response.');
    return { prepared: support.prepare(identity, value.text) };
   } finally { off(); }
  },
 })];
 disposers.push(registerMachinePluginBridgeMethod('cadre.game-design','cadre.game-design.toolbox','host.toolbox.services',{
  handler(_raw,identity){if(!support.services)throw new Error('Tool discovery is unavailable.');return support.services(identity);},
 }));
 disposers.push(registerMachinePluginBridgeMethod('cadre.game-design','cadre.game-design.toolbox','host.toolbox.prepare',{
  requiresWrite:true,effect:'read',
  async handler(raw,identity,context){
   const input=record(raw);
   if(!context.canWrite||!identity.sessionId||!support.current(identity))throw new Error('Open Toolbox from a writable chat.');
   if(typeof input.game!=='string'||input.game.length>512||typeof input.expectedGameId!=='string'||input.expectedGameId.length>160||typeof input.id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.id))throw new Error('Choose a saved Toolbox request.');
   const scope=support.scope(identity);let cancelled=false;const off=context.registerCleanup(()=>{cancelled=true;});
   try{
    const answer=await requirePluginHostRuntime().call(identity,'toolbox.request',{game:input.game,expectedGameId:input.expectedGameId,id:input.id}) as {ok:boolean;value?:{gameId?:unknown;text?:unknown};error?:{message?:string}};
    if(!answer.ok)throw new Error(answer.error?.message??'Refresh the Toolbox request.');
    if(cancelled||!support.current(identity)||support.scope(identity)!==scope)throw new Error('The bound chat changed.');
    if(answer.value?.gameId!==input.expectedGameId||typeof answer.value?.text!=='string'||!answer.value.text.trim()||answer.value.text.length>16000)throw new Error('Invalid Toolbox draft response.');
    return {prepared:support.prepare(identity,answer.value.text)};
   }finally{off();}
  },
 }));
 disposers.push(registerMachinePluginBridgeMethod('cadre.game-design', 'cadre.game-design.assets', 'host.rig.prepare', {
  requiresWrite: true, effect: 'read',
  async handler(raw, identity, context) {
   const p = record(raw);
   if (!context.canWrite || !identity.sessionId || !support.current(identity)) throw new Error('Open this rig from a writable chat.');
   if (typeof p.game !== 'string' || p.game.length > 512 || typeof p.expectedGameId !== 'string' || p.expectedGameId.length > 160 || typeof p.thing !== 'string' || p.thing.length > 80 || typeof p.expectedSnapshot !== 'string' || !/^[a-f0-9]{64}$/.test(p.expectedSnapshot) || typeof p.start !== 'string' || p.start.length > 200 || !Number.isInteger(p.frame) || (p.frame as number) < 0 || (p.frame as number) > 3600 || typeof p.note !== 'string' || !p.note.trim() || p.note.length > 2000 || p.mark != null && (!Array.isArray(p.mark) || p.mark.length !== 2 || p.mark.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1))) throw new Error('Invalid rig correction.');
   const previewValues = p.previewValues === undefined ? {} : record(p.previewValues);
   if (Object.keys(previewValues).length > 24 || Object.values(previewValues).some(n => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 1000)) throw new Error('Invalid rig preview values.');
   const scope = support.scope(identity); let cancelled = false;
   const off = context.registerCleanup(() => { cancelled = true; });
   try {
    const forwarded = { game:p.game,expectedGameId:p.expectedGameId,thing:p.thing,expectedSnapshot:p.expectedSnapshot,start:p.start,frame:p.frame,mark:p.mark ?? null,note:p.note,previewValues };
    const answer = await requirePluginHostRuntime().call(identity, 'rig.request', forwarded) as {ok:boolean;value?:{text?:unknown;gameId?:unknown};error?:{message?:string}};
    if (!answer.ok) throw new Error(answer.error?.message ?? 'The rig snapshot changed.');
    if (cancelled || !support.current(identity) || support.scope(identity) !== scope) throw new Error('The bound chat changed.');
    if (typeof answer.value?.text !== 'string' || !answer.value.text.trim() || answer.value.text.length > 24000 || answer.value.gameId !== p.expectedGameId) throw new Error('Invalid rig correction response.');
    return {prepared:support.prepare(identity,answer.value.text)};
   } finally { off(); }
  },
 }));
 disposers.push(registerMachinePluginBridgeMethod('cadre.game-design', 'cadre.game-design.assets', 'host.film.prepare', {
  requiresWrite: true, effect: 'confirm',
  async handler(raw, identity, context) {
   const p=record(raw);
   if(!context.canWrite||!identity.sessionId||!support.current(identity))throw new Error('Open move films from a writable chat.');
   if(typeof p.game!=='string'||p.game.length>512||typeof p.expectedGameId!=='string'||p.expectedGameId.length>160||typeof p.thing!=='string'||p.thing.length>80||typeof p.id!=='string'||!/^[a-f0-9-]{36}$/.test(p.id)||typeof p.expectedSnapshot!=='string'||!/^[a-f0-9]{64}$/.test(p.expectedSnapshot)||!Number.isInteger(p.frame)||(p.frame as number)<0||(p.frame as number)>29||typeof p.strip!=='boolean'||typeof p.note!=='string'||!p.note.trim()||p.note.length>2000||p.mark!=null&&(!Array.isArray(p.mark)||p.mark.length!==2||p.mark.some(n=>typeof n!=='number'||!Number.isFinite(n)||n<0||n>1)))throw new Error('Invalid film correction.');
   const scope=support.scope(identity);let cancelled=false;const off=context.registerCleanup(()=>{cancelled=true;});
   try{
    const answer=await requirePluginHostRuntime().call(identity,'film.request',{game:p.game,expectedGameId:p.expectedGameId,thing:p.thing,id:p.id,expectedSnapshot:p.expectedSnapshot,frame:p.frame,strip:p.strip,mark:p.mark??null,note:p.note}) as {ok:boolean;value?:{text?:unknown;gameId?:unknown};error?:{message?:string}};
    if(!answer.ok)throw new Error(answer.error?.message??'The film is no longer current.');
    if(cancelled||!support.current(identity)||support.scope(identity)!==scope)throw new Error('The bound chat changed. The correction remains unsent.');
    if(typeof answer.value?.text!=='string'||!answer.value.text.trim()||answer.value.text.length>24000||answer.value.gameId!==p.expectedGameId)throw new Error('Invalid film correction response.');
    return {prepared:support.prepare(identity,answer.value.text)};
   }finally{off();}
  },
 }));
 for (const target of Object.values(CATALOGUE_TARGETS)) disposers.push(registerMachinePluginBridgeMethod(target.pluginId, target.contributionId, 'host.catalogue.open', {
  async handler(raw, identity, context) {
   const input = record(raw);
   if (typeof input.target !== 'string' || !Object.hasOwn(CATALOGUE_TARGETS, input.target)) throw new Error('Choose a catalogue or asset studio.');
   const game = input.game ?? '';
   if (typeof game !== 'string' || game.length > 512 || /[\\:\0]/.test(game) || game.startsWith('/') || game && game.split('/').some(part => !part || part === '.' || part === '..')
    || input.expectedGameId !== undefined && (typeof input.expectedGameId !== 'string' || input.expectedGameId.length > 160)
    || game && typeof input.expectedGameId !== 'string') throw new Error('Choose a safe game subfolder and current game identity.');
   const lifetime = new AbortController(), off = context.registerCleanup(() => lifetime.abort());
   try { return { opened: await support.open(identity, input.target as CatalogueTarget, game, lifetime.signal, input.expectedGameId as string | undefined) }; }
   finally { off(); }
  },
 }));
 disposers.push(registerToolboxExecutionBridge(support));
 if (support.shelves) disposers.push(registerToolboxShelvesBridge(support.shelves));
 return () => { for (const dispose of disposers) dispose(); };
}
