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
it("registers only fixed methods with write authority and host confirmation for mutations",()=>{setup();expect([...methods.keys()]).toEqual(["model.read","model.library","model.preview","model.apply","model.replace","model.rollback","model.fbx.source","model.fbx.import","model.fbx.history"]);for(const method of ["model.read","model.library","model.preview","model.fbx.source","model.fbx.history"])expect(methods.get(method)).toMatchObject({requiresWrite:false,effect:"read"});for(const method of ["model.apply","model.replace","model.rollback","model.fbx.import"])expect(methods.get(method)).toMatchObject({requiresWrite:true,effect:"confirm"});});
it("forwards to the fixed installed file service with original machine/workspace/frame anchors",async()=>{setup();await methods.get("model.read")!.handler({path:"assets/hero.glb"},identity,context);expect(call).toHaveBeenCalledWith({...identity,pluginId:"cadre.game-design",contributionId:"cadre.game-design.assets"},"model.read",{path:"assets/hero.glb"});});
it("refuses disabled file service and subfolder redirection",async()=>{setup(false);await expect(methods.get("model.apply")!.handler({},identity,context)).rejects.toThrow("Enable Game Design");setup();await expect(methods.get("model.apply")!.handler({game:"elsewhere"},identity,context)).rejects.toThrow("game itself");expect(call).not.toHaveBeenCalled();});

it('verifies preview fingerprints in the trusted host and transfers large GLBs outside JSON limits',async()=>{
 const {createHash,webcrypto}=await import('node:crypto');vi.stubGlobal('crypto',webcrypto);try{
 setup();const bytes=Buffer.alloc(100000,7),sha256=createHash('sha256').update(bytes).digest('hex');call.mockResolvedValueOnce({ok:true,value:{base64:bytes.toString('base64'),size:bytes.length,sha256,clips:[]}});
 const result=await methods.get('model.preview')!.handler({path:'assets/hero.glb'},identity,context) as {bytes:Uint8Array;metadata:unknown};expect(Buffer.from(result.bytes)).toEqual(bytes);expect(result.metadata).toEqual({ok:true,value:{size:bytes.length,sha256,clips:[]}});
 for(const patch of [{sha256:'0'.repeat(64)},{size:bytes.length+1},{base64:'x'.repeat(5592409)}]){call.mockResolvedValueOnce({ok:true,value:{base64:bytes.toString('base64'),size:bytes.length,sha256,...patch}});await expect(methods.get('model.preview')!.handler({path:'assets/hero.glb'},identity,context)).rejects.toThrow(/fingerprint|truncated|Invalid/);}
 }finally{vi.unstubAllGlobals();}
});

it('transfers host-verified FBX and sibling bytes with exact bounded offsets',async()=>{
 const {createHash,webcrypto}=await import('node:crypto');vi.stubGlobal('crypto',webcrypto);try{
 setup();const source=Buffer.alloc(100000,3),sidecar=Buffer.alloc(50000,7),version=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
 const value={gameId:'g',path:'assets/person.fbx',sourceVersion:version(source),size:source.length,base64:source.toString('base64'),resources:[{path:'assets/checker.png',version:version(sidecar),size:sidecar.length,base64:sidecar.toString('base64')}]};
 call.mockResolvedValueOnce({ok:true,value});
 const result=await methods.get('model.fbx.source')!.handler({path:value.path},identity,context) as {bytes:Uint8Array;metadata:unknown};
 expect(Buffer.from(result.bytes)).toEqual(Buffer.concat([source,sidecar]));
 expect(result.metadata).toEqual({ok:true,value:{gameId:'g',path:value.path,sourceVersion:value.sourceVersion,size:source.length,resources:[{path:'assets/checker.png',version:version(sidecar),offset:source.length,size:sidecar.length}]}});
 call.mockResolvedValueOnce({ok:true,value:{...value,sourceVersion:'0'.repeat(64)}});
 await expect(methods.get('model.fbx.source')!.handler({path:value.path},identity,context)).rejects.toThrow(/fingerprint/);
 }finally{vi.unstubAllGlobals();}
});
it('requires confirmed binary input for FBX import and derives size/hash from actual transferred bytes',async()=>{
 const {createHash,webcrypto}=await import('node:crypto');vi.stubGlobal('crypto',webcrypto);try{
 setup();expect(methods.get('model.fbx.import')).toMatchObject({inputBytesLimit:4194304,requiresWrite:true,effect:'confirm'});
 const bytes=Buffer.alloc(100000,9),params={path:'assets/person.fbx',size:1,sha256:'spoof',base64:'spoof'};
 await expect(methods.get('model.fbx.import')!.handler(params,identity,context)).rejects.toThrow(/Transfer/);
 await methods.get('model.fbx.import')!.handler(params,identity,{...context,bytes});
 expect(call).toHaveBeenCalledWith({...identity,pluginId:'cadre.game-design',contributionId:'cadre.game-design.assets'},'model.fbx.import',{...params,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),base64:bytes.toString('base64')});
 }finally{vi.unstubAllGlobals();}
});
