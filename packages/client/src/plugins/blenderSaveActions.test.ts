import { afterEach, expect, it, vi } from 'vitest';
import { registerBlenderToolsBridge, runBlenderSaveAction } from './blenderToolsBridge.js';
import { setPluginHostRuntime } from './hostRuntime.js';
import { setMachinePlugins, resetPluginRegistry } from '../workbench/pluginRegistry.js';
const { confirm }=vi.hoisted(()=>({confirm:vi.fn(async()=>true)}));
vi.mock('./pluginConfirm.js',()=>({confirmPluginAction:confirm,pluginEffectLabelKey:()=> 'Review retained Blender document'}));
const identity={pluginId:'cadre.3d-previewer',contributionId:'cadre.3d-previewer.editor',instanceId:'save-card',machineId:'m',workspacePath:'/game',sessionId:'chat',contextId:'local'};
const digest='a'.repeat(64);
const params={id:'11111111-1111-4111-8111-111111111111',saveId:'22222222-2222-4222-8222-222222222222',expectedGameId:'g',path:'crate.glb',expectedVersion:digest,expectedSavedVersion:digest,thing:'crate',executable:'/Applications/Blender.app/Contents/MacOS/Blender'};
let disposeBridge:()=>void,disposeRuntime:()=>void;
afterEach(()=>{disposeBridge?.();disposeRuntime?.();resetPluginRegistry();vi.clearAllMocks();});
function setup(){
 setMachinePlugins('m',['cadre.3d-previewer','cadre.game-design'].map(id=>({enabled:true,manifest:{id,name:id,version:'0.8.0',engines:{cadre:'*'},permissions:[],contributions:[]}})));
 const listeners=new Set<()=>void>();let writable=true;
 const call=vi.fn(async(_identity,method):Promise<unknown>=>method==='model.read'?{ok:true,value:{gameId:'g',path:'crate.glb',version:digest,things:[{id:'crate',file:'crate.glb',final:false}]}}:{ok:true,value:{}});
 disposeRuntime=setPluginHostRuntime({call,canWrite:()=>writable,currentContextId:()=> 'local',onAnchorStateChanged:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},sendInput:()=>{throw new Error('Must never send a turn');},upload:vi.fn(),download:vi.fn()});disposeBridge=registerBlenderToolsBridge();
 return {call,revoke:()=>{writable=false;for(const fn of listeners)fn();},listeners};
}
it('requires host confirmation and refuses a rejected export without dispatch',async()=>{
 const f=setup();confirm.mockResolvedValueOnce(false);
 await expect(runBlenderSaveAction(identity,'blender.editor.export',params,new AbortController().signal)).rejects.toThrow('confirmed');
 expect(f.call).not.toHaveBeenCalled();expect(confirm).toHaveBeenCalledWith(expect.objectContaining({sessionId:'chat',params}),expect.anything(),expect.any(AbortSignal));
});
it('revoking origin-chat permission during model inspection prevents export dispatch',async()=>{
 const f=setup();let finish!:(value:unknown)=>void;f.call.mockImplementation(async(_identity,method)=>method==='model.read'?await new Promise(done=>{finish=done;}):{ok:true,value:{}});
 const pending=runBlenderSaveAction(identity,'blender.editor.export',params,new AbortController().signal);
 await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));f.revoke();finish({ok:true,value:{gameId:'g',path:'crate.glb',version:digest,things:[{id:'crate',file:'crate.glb',final:false}]}});
 await expect(pending).rejects.toThrow('changed');expect(f.call.mock.calls.some(c=>c[1]==='blender.editor.export')).toBe(false);expect(f.listeners.size).toBe(0);
});
it('an already aborted action refuses before confirmation or native writes',async()=>{
 const f=setup(),abort=new AbortController();abort.abort();await expect(runBlenderSaveAction(identity,'blender.editor.dismissSave',params,abort.signal)).rejects.toThrow('changed');expect(f.call).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled();
});
