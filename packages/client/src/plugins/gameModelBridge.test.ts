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
it("registers only fixed methods with write authority and host confirmation for mutations",()=>{setup();expect([...methods.keys()]).toEqual(["model.read","model.apply","model.replace","model.rollback"]);expect(methods.get("model.read")).toMatchObject({requiresWrite:false,effect:"read"});for(const method of ["model.apply","model.replace","model.rollback"])expect(methods.get(method)).toMatchObject({requiresWrite:true,effect:"confirm"});});
it("forwards to the fixed installed file service with original machine/workspace/frame anchors",async()=>{setup();await methods.get("model.read")!.handler({path:"assets/hero.glb"},identity,context);expect(call).toHaveBeenCalledWith({...identity,pluginId:"cadre.game-design",contributionId:"cadre.game-design.assets"},"model.read",{path:"assets/hero.glb"});});
it("refuses disabled file service and subfolder redirection",async()=>{setup(false);await expect(methods.get("model.apply")!.handler({},identity,context)).rejects.toThrow("Enable Game Design");setup();await expect(methods.get("model.apply")!.handler({game:"elsewhere"},identity,context)).rejects.toThrow("game itself");expect(call).not.toHaveBeenCalled();});
