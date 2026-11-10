import {beforeEach,expect,it,vi} from "vitest";
import {ALLOWANCE_QUOTE,ALLOWANCE_CONFIRM,grantGearZeroAllowance} from "./gearZeroAllowance.js";
import {confirmPluginAction} from "./pluginConfirm.js";
import type {PluginHostRuntime} from "./hostRuntime.js";
vi.mock("./pluginConfirm.js",()=>({confirmPluginAction:vi.fn()}));
const identity={pluginId:"cadre.gear-zero-assets",contributionId:"cadre.gear-zero-assets.editor",machineId:"local",instanceId:"frame",sessionId:"chat-native"};
const quote={token:"a".repeat(32),limit:50,spent:10,held:5,remaining:35,coins:100,server:"https://gearzero.ai",accountId:"account-one",sessionId:"chat-native"};
function fixture(){const call=vi.fn(async(_identity:unknown,method:string,_params?:unknown)=>method===ALLOWANCE_QUOTE?{ok:true,value:{...quote}}:{ok:true});const canWrite=vi.fn(()=>true);return{call,canWrite,runtime:{call,canWrite} as unknown as PluginHostRuntime,params:{limit:50,environment:quote.server,viewGeneration:4,sessionId:"forged-chat",token:"forged-token"},controller:new AbortController()};}
beforeEach(()=>{vi.mocked(confirmPluginAction).mockReset();vi.mocked(confirmPluginAction).mockResolvedValue(true);});
it("discloses native account, chat, spent and held then confirms only native token",async()=>{
 const f=fixture();await grantGearZeroAllowance(f.runtime,identity,f.params,f.controller.signal);
 expect(f.call.mock.calls[0][2]).toEqual({limit:50,environment:quote.server,viewGeneration:4});
 expect(confirmPluginAction).toHaveBeenCalledWith(expect.objectContaining({effect:"gesture",params:{text:expect.stringContaining("Chat: chat-native")}}),expect.anything(),f.controller.signal);
 const text=vi.mocked(confirmPluginAction).mock.calls[0][0].params as {text:string} | undefined;expect(text?.text).toContain("Already spent: 10; held: 5; remaining after grant: 35");
 expect(f.call).toHaveBeenLastCalledWith(identity,ALLOWANCE_CONFIRM,{token:quote.token,environment:quote.server,viewGeneration:4});
});
it("decline, frame teardown and lost write access do not grant",async()=>{
 for(const mode of ["decline","abort","permission"]){const f=fixture();vi.mocked(confirmPluginAction).mockImplementation(async()=>{if(mode==="abort")f.controller.abort();if(mode==="permission")f.canWrite.mockReturnValue(false);return mode!=="decline";});await grantGearZeroAllowance(f.runtime,identity,f.params,f.controller.signal);expect(f.call).toHaveBeenCalledTimes(1);}
});
it("rejects forged chat, amount, remaining and token before displaying confirmation",async()=>{
 for(const delta of [{sessionId:"other"},{limit:200},{remaining:50},{token:"fake"}]){const f=fixture();f.call.mockResolvedValueOnce({ok:true,value:{...quote,...delta}});await expect(grantGearZeroAllowance(f.runtime,identity,f.params,f.controller.signal)).rejects.toThrow("Invalid allowance quote");expect(confirmPluginAction).not.toHaveBeenCalled();}
});
it("rejects project-only contexts and never retries a lost confirmation reply",async()=>{
 const f=fixture();await expect(grantGearZeroAllowance(f.runtime,{...identity,sessionId:undefined},f.params,f.controller.signal)).rejects.toThrow("from a chat");expect(f.call).not.toHaveBeenCalled();
 f.call.mockImplementation(async(_i,method)=>{if(method===ALLOWANCE_QUOTE)return{ok:true,value:{...quote}};throw new Error("lost reply");});await expect(grantGearZeroAllowance(f.runtime,identity,f.params,f.controller.signal)).rejects.toThrow("lost reply");expect(f.call).toHaveBeenCalledTimes(2);
});
it("requires native build identity and project disclosure before confirming a project-only allowance",async()=>{
 const f=fixture(),build={id:"10000000-0000-4000-8000-000000000001",owner:"native-owner",machineId:"local",project:"/native/game",title:"Forest game"};
 const nativeQuote={...quote,sessionId:`build:${build.id}`,build};
 f.call.mockResolvedValueOnce({ok:true,value:nativeQuote});
 const project={...identity,sessionId:undefined,workspacePath:"/native/game"};
 await grantGearZeroAllowance(f.runtime,project,{...f.params,buildId:build.id},f.controller.signal);
 expect(confirmPluginAction).toHaveBeenCalledWith(expect.objectContaining({effect:"gesture",params:{text:expect.stringContaining("Build: Forest game\nBuild ID:")}}),expect.anything(),f.controller.signal);
 const shown=vi.mocked(confirmPluginAction).mock.calls[0][0].params as {text:string};expect(shown.text).toContain("Project: /native/game");expect(shown.text).toContain("Owner: native-owner");
 expect(f.call).toHaveBeenLastCalledWith(project,ALLOWANCE_CONFIRM,{token:quote.token,environment:quote.server,viewGeneration:4,buildId:build.id});
});
it("a build target cannot be silently replaced by a chat or another native build",async()=>{
 const id="10000000-0000-4000-8000-000000000001",build={id,owner:"native-owner",machineId:"local",project:"/native/game",title:"Forest"};
 for(const delta of [{build:null},{build:{...build,id:"20000000-0000-4000-8000-000000000002"}},{build:{...build,machineId:"other-machine"}},{build:{...build,project:"relative"}}]){
  const f=fixture();f.call.mockResolvedValueOnce({ok:true,value:{...quote,sessionId:`build:${id}`,...delta}});
  await expect(grantGearZeroAllowance(f.runtime,identity,{...f.params,buildId:id},f.controller.signal)).rejects.toThrow(/quote/);
  expect(confirmPluginAction).not.toHaveBeenCalled();
 }
});
