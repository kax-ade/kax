import { afterEach, expect, it, vi } from "vitest";
import { registerGameModelBridge } from "./gameModelBridge.js";
import { resetPluginRegistry, setMachinePlugins } from "../workbench/pluginRegistry.js";
import type { PluginBridgeMethodRegistration, PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
const {methods,call}=vi.hoisted(()=>({methods:new Map<string,PluginBridgeMethodRegistration>(),call:vi.fn(async()=>({ok:true,value:{}}))}));
vi.mock("../workbench/pluginBridge.js",async original=>({...await original<typeof import("../workbench/pluginBridge.js")>(),registerMachinePluginBridgeMethod:(_plugin:string,_contribution:string,method:string,registration:PluginBridgeMethodRegistration)=>{methods.set(method,registration);return()=>methods.delete(method);}}));
vi.mock("./hostRuntime.js",()=>({requirePluginHostRuntime:()=>({call})}));
const identity:PluginMachineBridgeIdentity={pluginId:"cadre.3d-previewer",contributionId:"cadre.3d-previewer.editor",instanceId:"one",machineId:"m",workspacePath:"/game",contextId:"local"};
const context={canWrite:true,takeBlob:()=>undefined,registerCleanup:()=>()=>{}};
let dispose:(()=>void)|undefined;
afterEach(()=>{dispose?.();methods.clear();resetPluginRegistry();vi.clearAllMocks();});
function setup(enabled=true){setMachinePlugins("m",[{enabled,manifest:{id:"cadre.game-design",name:"Game Design",version:"0.2.0",engines:{cadre:"*"},permissions:[],contributions:[]}}]);dispose=registerGameModelBridge();}
it("registers only fixed methods with write authority and host confirmation for mutations",()=>{setup();expect([...methods.keys()]).toEqual(["model.read","model.library","model.preview","model.apply","model.replace","model.rollback"]);for(const method of ["model.read","model.library","model.preview"])expect(methods.get(method)).toMatchObject({requiresWrite:false,effect:"read"});for(const method of ["model.apply","model.replace","model.rollback"])expect(methods.get(method)).toMatchObject({requiresWrite:true,effect:"confirm"});});
it("forwards to the fixed installed file service with original machine/workspace/frame anchors",async()=>{setup();await methods.get("model.read")!.handler({path:"assets/hero.glb"},identity,context);expect(call).toHaveBeenCalledWith({...identity,pluginId:"cadre.game-design",contributionId:"cadre.game-design.assets"},"model.read",{path:"assets/hero.glb"});});
it("refuses disabled file service and subfolder redirection",async()=>{setup(false);await expect(methods.get("model.apply")!.handler({},identity,context)).rejects.toThrow("Enable Game Design");setup();await expect(methods.get("model.apply")!.handler({game:"elsewhere"},identity,context)).rejects.toThrow("game itself");expect(call).not.toHaveBeenCalled();});

it('verifies preview fingerprints in the trusted host and transfers large GLBs outside JSON limits',async()=>{
 const {createHash,webcrypto}=await import('node:crypto');vi.stubGlobal('crypto',webcrypto);try{
 setup();const bytes=Buffer.alloc(100000,7),sha256=createHash('sha256').update(bytes).digest('hex');call.mockResolvedValueOnce({ok:true,value:{base64:bytes.toString('base64'),size:bytes.length,sha256,clips:[]}});
 const result=await methods.get('model.preview')!.handler({path:'assets/hero.glb'},identity,context) as {bytes:Uint8Array;metadata:unknown};expect(Buffer.from(result.bytes)).toEqual(bytes);expect(result.metadata).toEqual({ok:true,value:{size:bytes.length,sha256,clips:[]}});
 for(const patch of [{sha256:'0'.repeat(64)},{size:bytes.length+1},{base64:'x'.repeat(5592409)}]){call.mockResolvedValueOnce({ok:true,value:{base64:bytes.toString('base64'),size:bytes.length,sha256,...patch}});await expect(methods.get('model.preview')!.handler({path:'assets/hero.glb'},identity,context)).rejects.toThrow(/fingerprint|truncated|Invalid/);}
 }finally{vi.unstubAllGlobals();}
});
