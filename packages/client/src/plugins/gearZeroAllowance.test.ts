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
