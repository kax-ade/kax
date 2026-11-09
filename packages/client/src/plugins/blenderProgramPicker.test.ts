import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { setPluginHostRuntime, resetPluginHostRuntime } from "./hostRuntime.js";
import { registerBlenderProgramPicker } from "./blenderProgramPicker.js";
const identity: PluginBridgeIdentity = { pluginId: "cadre.3d-previewer", contributionId: "cadre.3d-previewer.editor", instanceId: "picker-tab", machineId: "m", workspacePath: "/game", contextId: "local" };
let nonce=0;
let dispose=()=>{};
afterEach(()=>{dispose();resetPluginBridgeMethods();resetPluginHostRuntime();});
function setup() {
 let local=true,write=true,supported=true; const listeners=new Set<()=>void>(); const emit=()=>{for(const listener of listeners)listener();};
 const pick=vi.fn(async()=>"/Applications/Chosen.app/Contents/MacOS/Blender" as string|null),call=vi.fn();
 setPluginHostRuntime({canWrite:()=>write,call,upload:async()=>null,download:async()=>({filename:"",mime:"",bytes:new Uint8Array()}),sendInput:()=>false});
 dispose=registerBlenderProgramPicker({isLocal:()=>local,subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>listeners.delete(listener);},native:{supported:()=>supported,pick}});
 const session=new PluginBridgeSession(identity,()=>write);
 const ask=(method="host.chooseBlenderProgram",params:unknown={})=>session.handle({type:"cadre-plugin-bridge.call",...identity,method,params,nonce:`picker-${++nonce}`,ts:Date.now()});
 return {pick,call,session,ask,set local(v:boolean){local=v;emit();},set write(v:boolean){write=v;emit();},set supported(v:boolean){supported=v;}};
}
it("reports availability without opening a dialog or dispatching to a daemon",async()=>{const f=setup();expect(await f.ask("host.blenderProgramPicker")).toMatchObject({type:"cadre-plugin-bridge.result",result:{ok:true,value:{available:true}}});expect(f.pick).not.toHaveBeenCalled();expect(f.call).not.toHaveBeenCalled();});
it("returns only the selected path without executing or persisting it",async()=>{const f=setup();expect(await f.ask()).toMatchObject({type:"cadre-plugin-bridge.result",result:{ok:true,value:{executable:"/Applications/Chosen.app/Contents/MacOS/Blender"}}});expect(f.pick).toHaveBeenCalledWith();expect(f.call).not.toHaveBeenCalled();});
it.each(["local","write","supported"] as const)("refuses unavailable %s before showing a dialog",async key=>{const f=setup();f[key]=false;await f.ask();expect(f.pick).not.toHaveBeenCalled();});
it("refuses frame-supplied dialog options",async()=>{const f=setup();await f.ask("host.chooseBlenderProgram",{path:"/private"});expect(f.pick).not.toHaveBeenCalled();});
it.each(["local","write","tab"] as const)("drops selected paths after %s revocation",async key=>{const f=setup();let resolve!:(s:string)=>void;f.pick.mockImplementation(()=>new Promise(done=>{resolve=done;}));const pending=f.ask();await vi.waitFor(()=>expect(f.pick).toHaveBeenCalledOnce());if(key==="tab")f.session.dispose();else f[key]=false;resolve("/Applications/Secret.app/Contents/MacOS/Blender");const result=await pending;expect(JSON.stringify(result)).not.toContain("Secret.app");expect(f.call).not.toHaveBeenCalled();});
it("serializes native dialogs and releases the slot on dismissal",async()=>{const f=setup();let resolve!:(s:null)=>void;f.pick.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));const pending=f.ask();await vi.waitFor(()=>expect(f.pick).toHaveBeenCalledOnce());await f.ask();expect(f.pick).toHaveBeenCalledOnce();resolve(null);expect(await pending).toMatchObject({type:"cadre-plugin-bridge.result",result:{ok:true,value:{executable:null}}});await f.ask();expect(f.pick).toHaveBeenCalledTimes(2);});
it("releases the picker slot when the native command throws",async()=>{const f=setup();f.pick.mockRejectedValueOnce(new Error("native error"));await f.ask();await f.ask();expect(f.pick).toHaveBeenCalledTimes(2);});

it.each(["local","write"] as const)("an intervening %s revocation stays cancelled after access returns",async key=>{const f=setup();let resolve!:(s:string)=>void;f.pick.mockImplementation(()=>new Promise(done=>{resolve=done;}));const pending=f.ask();await vi.waitFor(()=>expect(f.pick).toHaveBeenCalledOnce());f[key]=false;f[key]=true;resolve("/Applications/Secret.app/Contents/MacOS/Blender");expect(JSON.stringify(await pending)).not.toContain("Secret.app");});
