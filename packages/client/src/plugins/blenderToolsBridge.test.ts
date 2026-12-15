import { afterEach, expect, it, vi } from 'vitest';
import { registerBlenderToolsBridge } from './blenderToolsBridge.js';
import { resetPluginRegistry, setMachinePlugins } from '../workbench/pluginRegistry.js';
import type { PluginBridgeMethodRegistration, PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
const { methods, call } = vi.hoisted(() => ({ methods: new Map<string, PluginBridgeMethodRegistration>(), call: vi.fn() }));
vi.mock('../workbench/pluginBridge.js', async original => ({ ...await original<typeof import('../workbench/pluginBridge.js')>(), registerMachinePluginBridgeMethod: (_p: string, _c: string, method: string, registration: PluginBridgeMethodRegistration) => { methods.set(method, registration); return () => methods.delete(method); } }));
vi.mock('./hostRuntime.js', () => ({ requirePluginHostRuntime: () => ({ call }) }));
const identity: PluginMachineBridgeIdentity = { pluginId: 'kax.3d-previewer', contributionId: 'kax.3d-previewer.editor', instanceId: 'one', machineId: 'm', workspacePath: '/game', contextId: 'local' };
const callbacks = new Set<() => void>();
const context = { canWrite: true, takeBlob: () => undefined, registerCleanup: (fn: () => void) => { callbacks.add(fn); return () => callbacks.delete(fn); } };
const id = '11111111-1111-4111-8111-111111111111';
let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); callbacks.clear(); methods.clear(); resetPluginRegistry(); vi.clearAllMocks(); });
function setup() { setMachinePlugins('m', [{ enabled: true, manifest: { id: 'kax.game-design', name: 'Game Design', version: '0.2.1', engines: { kax: '*' }, permissions: [], contributions: [] } }]); dispose = registerBlenderToolsBridge(); }
const ok = (value: unknown) => ({ ok: true, value });
const run = () => methods.get('blender.import')!.handler({ id, expectedGameId: 'g' }, identity, context);
async function mockResult(bytes: Uint8Array, edit: (page: Record<string, unknown>) => void = () => {}) {
 const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer))].map(n => n.toString(16).padStart(2, '0')).join('');
 call.mockImplementation(async (_identity, method, params) => {
  if (method === 'blender.page') { const offset = params.offset; const end = Math.min(offset + 24576, bytes.length); const page = { offset, size: bytes.length, sha256: hash, base64: btoa(String.fromCharCode(...bytes.subarray(offset, end))), next: end < bytes.length ? end : null }; edit(page); return ok(page); }
  if (method === 'blender.importing') return ok({ attemptId: 'attempt-one' });
  if (method === 'catalogue.import.begin') return ok({ id: 'upload' });
  if (method === 'catalogue.import.finish') return ok({ path: 'assets/imported/result.glb', version: hash });
  return ok({});
 });
}
it('requires write authority and host confirmation for process execution and import', () => { setup(); for (const method of ['blender.probe', 'blender.run', 'blender.import', 'blender.restore', 'blender.forget', 'blender.forgetStored']) expect(methods.get(method)).toMatchObject({ requiresWrite: true, effect: 'confirm' }); for (const method of ['blender.page', 'blender.thumbnail', 'blender.cancel', 'blender.discard', 'blender.history', 'blender.storage']) expect(methods.get(method)).toMatchObject({ requiresWrite: true, effect: 'read' }); });
it('verifies every byte then imports to a fixed file service with original workspace anchors', async () => { setup(); await mockResult(new Uint8Array(30000).fill(7)); await expect(run()).resolves.toMatchObject({ ok: true, value: { path: 'assets/imported/result.glb' } }); const chunks = call.mock.calls.filter(c => c[1] === 'catalogue.import.chunk'); expect(chunks).toHaveLength(2); for (const [target, , params] of chunks) { expect(target).toEqual({ ...identity, pluginId: 'kax.game-design', contributionId: 'kax.game-design.assets' }); expect(params.expectedGameId).toBe('g'); } expect(call.mock.calls.findIndex(c => c[1] === 'catalogue.import.begin')).toBeGreaterThan(call.mock.calls.map(c => c[1]).lastIndexOf('blender.page')); });
it.each(['digest', 'continuation', 'size'])('refuses corrupt %s before any project write', async defect => { setup(); await mockResult(new Uint8Array(20), page => { if (defect === 'digest') page.sha256 = 'a'.repeat(64); if (defect === 'continuation') page.next = 20; if (defect === 'size') page.size = 5 * 1024 * 1024; }); await expect(run()).rejects.toThrow(); expect(call.mock.calls.some(c => c[1].startsWith('catalogue.'))).toBe(false); });
it('tab revocation after download prevents import', async () => { setup(); await mockResult(new Uint8Array(20)); const base = call.getMockImplementation()!; call.mockImplementation(async (...args) => { const answer = await base(...args); if (args[1] === 'blender.page') for (const fn of callbacks) fn(); return answer; }); await expect(run()).rejects.toThrow('tab changed'); expect(call.mock.calls.some(c => c[1].startsWith('catalogue.'))).toBe(false); });
it.each(['blender.run','blender.probe'])('cleanup cancels %s using the originating tab identity', async method => { setup(); let resolve!: (value: unknown) => void; call.mockImplementation((_i, called) => called === method ? new Promise(done => { resolve = done; }) : Promise.resolve(ok({}))); const pending = methods.get(method)!.handler({}, identity, context); for (const fn of callbacks) fn(); expect(call).toHaveBeenCalledWith(identity, 'blender.cancel', {}); resolve(ok({})); await pending; expect(callbacks.size).toBe(0); });
it('successful import releases its private quota and keeps the receipt if cleanup fails', async () => { setup(); await mockResult(new Uint8Array(20)); const base = call.getMockImplementation()!; call.mockImplementation(async (...args) => { if (args[1] === 'blender.imported') throw new Error('connection ended after import'); return base(...args); }); await expect(run()).resolves.toMatchObject({ ok: true, value: { path: 'assets/imported/result.glb' } }); expect(call).toHaveBeenCalledWith(identity, 'blender.imported', { id, path: 'assets/imported/result.glb', version: expect.any(String), attemptId: 'attempt-one', expectedGameId: 'g' }); expect(call.mock.calls.findIndex(c => c[1] === 'blender.imported')).toBeGreaterThan(call.mock.calls.findIndex(c => c[1] === 'catalogue.import.finish')); });
it('tab revocation during finish preserves the committed receipt without later service calls', async () => { setup(); await mockResult(new Uint8Array(20)); const base = call.getMockImplementation()!; call.mockImplementation(async (...args) => { const result = await base(...args); if (args[1] === 'catalogue.import.finish') for (const fn of callbacks) fn(); return result; }); await expect(run()).resolves.toMatchObject({ ok: true, value: { path: 'assets/imported/result.glb' } }); expect(call.mock.calls[call.mock.calls.length - 1]?.[1]).toBe('catalogue.import.finish'); });
it('durably marks the exact import attempt before any asset upload and acknowledges the checked commit', async () => {
 setup(); await mockResult(new Uint8Array(20)); await run(); const sequence=call.mock.calls.map(c=>c[1]); expect(sequence.indexOf('blender.importing')).toBeLessThan(sequence.indexOf('catalogue.import.begin')); expect(call).toHaveBeenCalledWith(identity,'blender.importing',{id,expectedGameId:'g'}); expect(call).toHaveBeenCalledWith(identity,'blender.imported',{id,expectedGameId:'g',attemptId:'attempt-one',path:'assets/imported/result.glb',version:expect.any(String)}); expect(methods.has('blender.importing')).toBe(false); expect(methods.has('blender.imported')).toBe(false);
});
it('a failed durable import marker prevents project writes and automatic retry', async () => {
 setup(); await mockResult(new Uint8Array(20)); const base=call.getMockImplementation()!; call.mockImplementation(async(...args)=>{if(args[1]==='blender.importing')throw new Error('import-uncertain: reconcile explicitly');return base(...args);}); await expect(run()).rejects.toThrow('reconcile'); expect(call.mock.calls.some(c=>c[1].startsWith('catalogue.'))).toBe(false);
});
it('a lost commit acknowledgement remains durable uncertainty after the host settles',async()=>{
 setup();await mockResult(new Uint8Array(20));const base=call.getMockImplementation()!;call.mockImplementation(async(...args)=>args[1]==='blender.imported'?{ok:false,error:{message:'ack lost'}}:base(...args));await expect(run()).resolves.toMatchObject({ok:true,value:{path:'assets/imported/result.glb'}});expect(call).toHaveBeenCalledWith(identity,'blender.importEnded',{id,attemptId:'attempt-one'});
});

it('tab revocation while failed-upload cleanup settles prevents a later native acknowledgement',async()=>{
 setup();await mockResult(new Uint8Array(20));const base=call.getMockImplementation()!;call.mockImplementation(async(...args)=>{if(args[1]==='catalogue.import.chunk')throw new Error('upload failed');if(args[1]==='catalogue.import.discard'){for(const fn of callbacks)fn();return ok({});}return base(...args);});await expect(run()).rejects.toThrow('upload failed');expect(call.mock.calls[call.mock.calls.length-1]?.[1]).toBe('catalogue.import.discard');expect(call.mock.calls.some(c=>c[1]==='blender.importEnded')).toBe(false);expect(callbacks.size).toBe(0);
});

const editor = { gameId: 'g', thing: 'crate', sourcePath: 'assets/crate.glb', sourceVersion: 'a'.repeat(64), savedVersion: 'b'.repeat(64) };
async function putBackFixture() {
 setup(); const bytes=new Uint8Array(20); await mockResult(bytes); const base=call.getMockImplementation()!;
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes.buffer))].map(n=>n.toString(16).padStart(2,'0')).join('');
 const review={thing:editor.thing,sourcePath:editor.sourcePath,sourceVersion:editor.sourceVersion,savedVersion:editor.savedVersion,resultSha256:digest};
 call.mockImplementation(async(...args)=>{
  if(args[1]==='blender.history')return ok({receipts:[{id,status:'ready',gameId:'g',sha256:digest,options:{operation:'editor-export'},report:{editor}}]});
  if(args[1]==='blender.bindIntent')return ok({id:'binding-intent-one',settlementToken:'binding-secret-one'});
  if(args[1]==='model.replace')return ok({id:'replacement',path:'assets/imported/models/edited.glb',version:digest});
  return base(...args);
 });
 return {id,expectedGameId:'g',expectedThingsVersion:'c'.repeat(64),review};
}
it('retained editor open/export/forget and put-back require separate host confirmations',()=>{setup();for(const method of ['blender.editor.open','blender.editor.export','blender.editor.forget','blender.putBack'])expect(methods.get(method)).toMatchObject({requiresWrite:true,effect:'confirm'});expect(methods.get('blender.editor.history')).toMatchObject({requiresWrite:true,effect:'read'});expect(methods.has('blender.bindIntent')).toBe(false);});
it("refuses a self-consistent download that differs from the reviewed bytes",async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;
 input.review.resultSha256="a".repeat(64);
 call.mockImplementation(async(...args)=>{
   const reply=await base(...args);
   if(args[1]==="blender.history")reply.value.receipts[0].sha256=input.review.resultSha256;
   return reply;
 });
 await expect(methods.get("blender.putBack")!.handler(input,identity,context)).rejects.toThrow("integrity");
 expect(call.mock.calls.some(c=>c[1].startsWith("catalogue."))).toBe(false);
});
it("retains the imported path without replacing a model on lost verification",async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;
 call.mockImplementation(async(...args)=>args[1]==="blender.imported"?{ok:false,error:{message:"ack lost"}}:base(...args));
 await expect(methods.get("blender.putBack")!.handler(input,identity,context)).resolves.toMatchObject({ok:true,value:{bound:false,path:"assets/imported/result.glb"}});
 expect(call.mock.calls.some(c=>c[1]==="model.replace")).toBe(false);
});
it('put-back persists its complete intent before import and binds native receipt anchors',async()=>{
 const input=await putBackFixture();await expect(methods.get('blender.putBack')!.handler(input,identity,context)).resolves.toMatchObject({ok:true,value:{bound:true}});
 const order=call.mock.calls.map(c=>c[1]);expect(order.indexOf('blender.bindIntent')).toBeLessThan(order.indexOf('catalogue.import.begin'));expect(order.indexOf('model.replace')).toBeGreaterThan(order.indexOf('blender.imported'));
 expect(call).toHaveBeenCalledWith(identity,'blender.bindIntent',input);
 expect(call).toHaveBeenCalledWith(identity,'blender.bindingEnded',{id,intentId:'binding-intent-one',settlementToken:'binding-secret-one'});expect(order.indexOf('blender.bindingEnded')).toBeGreaterThan(order.indexOf('model.replace'));
 expect(call).toHaveBeenCalledWith({...identity,pluginId:'kax.game-design',contributionId:'kax.game-design.assets'},'model.replace',{expectedGameId:'g',path:editor.sourcePath,expectedVersion:editor.sourceVersion,thing:'crate',expectedThingsVersion:input.expectedThingsVersion,source:'assets/imported/result.glb',expectedSourceVersion:input.review.resultSha256,blenderResultId:id,blenderIntentId:'binding-intent-one'});
});
it('a changed saved revision or result refuses before intent and project writes',async()=>{
 const input=await putBackFixture();input.review.savedVersion='f'.repeat(64);await expect(methods.get('blender.putBack')!.handler(input,identity,context)).rejects.toThrow('revision or result changed');expect(call.mock.calls.some(c=>c[1]==='blender.bindIntent'||c[1].startsWith('catalogue.'))).toBe(false);
});
it('a failed durable put-back intent prevents upload',async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;call.mockImplementation(async(...args)=>args[1]==='blender.bindIntent'?{ok:false,error:{message:'disk full'}}:base(...args));await expect(methods.get('blender.putBack')!.handler(input,identity,context)).rejects.toThrow('disk full');expect(call.mock.calls.some(c=>c[1].startsWith('catalogue.'))).toBe(false);
});
it('a catalogue binding conflict returns the committed asset instead of failing or retrying import',async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;call.mockImplementation(async(...args)=>args[1]==='model.replace'?{ok:false,error:{message:'things changed'}}:base(...args));await expect(methods.get('blender.putBack')!.handler(input,identity,context)).resolves.toMatchObject({ok:true,value:{path:'assets/imported/result.glb',bound:false,bindError:'things changed'}});expect(call.mock.calls.filter(c=>c[1]==='catalogue.import.finish')).toHaveLength(1);
});
it('navigation after import preserves its receipt and prevents a later binding',async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;call.mockImplementation(async(...args)=>{const result=await base(...args);if(args[1]==='catalogue.import.finish')for(const callback of callbacks)callback();return result;});await expect(methods.get('blender.putBack')!.handler(input,identity,context)).resolves.toMatchObject({ok:true,value:{bound:false,path:'assets/imported/result.glb'}});expect(call.mock.calls.some(c=>c[1]==='model.replace')).toBe(false);
});
it.each(['blender.editor.open','blender.editor.export'])('retained %s checks the exact non-Final thing in the file service before native process calls',async method=>{
 setup();call.mockResolvedValue(ok({gameId:'g',path:'assets/crate.glb',version:editor.sourceVersion,things:[{id:'crate',file:'assets/crate.glb',final:true}]}));await expect(methods.get(method)!.handler({path:'assets/crate.glb',thing:'crate',expectedGameId:'g',expectedVersion:editor.sourceVersion},identity,context)).rejects.toThrow('non-Final');expect(call.mock.calls.some(c=>c[1]===method)).toBe(false);
});
it('closing the original editor tab during inspection prevents launching Blender',async()=>{
 setup();call.mockImplementation(async(_target,method)=>{if(method==='blender.cancel')return ok({cancelled:true});for(const fn of callbacks)fn();return ok({gameId:'g',path:editor.sourcePath,version:editor.sourceVersion,things:[{id:'crate',file:editor.sourcePath,final:false}]});});await expect(methods.get('blender.editor.open')!.handler({path:editor.sourcePath,thing:'crate',expectedGameId:'g',expectedVersion:editor.sourceVersion},identity,context)).rejects.toThrow('tab changed');expect(call.mock.calls.some(c=>c[1]==='blender.editor.open')).toBe(false);
});

it('recovery confirms a retained editor reopen without requiring the public model service',async()=>{setup();call.mockResolvedValue(ok({id}));expect(methods.get('blender.editor.reopen')).toMatchObject({requiresWrite:true,effect:'confirm'});const params={id,expectedGameId:'g',executable:'/Applications/Blender.app/Contents/MacOS/Blender'};await methods.get('blender.editor.reopen')!.handler(params,identity,context);expect(call).toHaveBeenCalledWith(identity,'blender.editor.reopen',params);expect(call.mock.calls.some(c=>c[1]==='model.read')).toBe(false);});

it('program discovery reads while remembering and resetting each require confirmation',()=>{setup();expect(methods.get('blender.program.discover')).toMatchObject({requiresWrite:true,effect:'read'});for(const method of ['blender.program.select','blender.program.reset'])expect(methods.get(method)).toMatchObject({requiresWrite:true,effect:'confirm'});});
it('closing the original tab cancels the program probe without a follow-up write',async()=>{setup();call.mockImplementation(async(_target,method)=>{if(method==='blender.program.select')for(const callback of callbacks)callback();return ok({});});await methods.get('blender.program.select')!.handler({executable:'/Applications/Chosen.app/Contents/MacOS/Blender',expectedChoice:null},identity,context);expect(call.mock.calls.filter(c=>c[1]==='blender.cancel')).toHaveLength(1);expect(call.mock.calls.filter(c=>c[1]==='blender.program.select')).toHaveLength(1);});

it('an export from another original chat refuses before put-back intent or project writes',async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;
 call.mockImplementation(async(...args)=>{const reply=await base(...args);if(args[1]==='blender.history')reply.value.receipts[0].report.exportChatId='original-chat';return reply;});
 await expect(methods.get('blender.putBack')!.handler(input,{...identity,sessionId:'another-chat'},context)).rejects.toThrow('original chat');
 expect(call.mock.calls.some(c=>c[1]==='blender.bindIntent'||c[1].startsWith('catalogue.'))).toBe(false);
});
it('acknowledges the exact binding intent only after the game replacement settles',async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;let finish!:(value:unknown)=>void;
 call.mockImplementation(async(...args)=>args[1]==='model.replace'?new Promise(done=>{finish=done;}):base(...args));
 const pending=methods.get('blender.putBack')!.handler(input,identity,context);await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));
 expect(call.mock.calls.some(c=>c[1]==='blender.bindingEnded')).toBe(false);finish(ok({id:'replacement',path:'assets/imported/models/edited.glb',version:input.review.resultSha256}));await pending;
 expect(call).toHaveBeenCalledWith(identity,'blender.bindingEnded',{id,intentId:'binding-intent-one',settlementToken:'binding-secret-one'});
});
it('a lost binding-end acknowledgement preserves the committed result for native recovery',async()=>{
 const input=await putBackFixture(),base=call.getMockImplementation()!;
 call.mockImplementation(async(...args)=>args[1]==='blender.bindingEnded'?{ok:false,error:{message:'ack lost'}}:base(...args));
 await expect(methods.get('blender.putBack')!.handler(input,identity,context)).resolves.toMatchObject({ok:true,value:{bound:true,path:'assets/imported/models/edited.glb'}});
 expect(call).toHaveBeenCalledWith(identity,'blender.bindingEnded',{id,intentId:'binding-intent-one',settlementToken:'binding-secret-one'});expect(callbacks.size).toBe(0);
});
