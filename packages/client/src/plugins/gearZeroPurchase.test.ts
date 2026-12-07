import { beforeEach, expect, it, vi } from "vitest";
import { GEAR_ZERO_PURCHASE_CONFIRM, GEAR_ZERO_PURCHASE_QUOTE, purchaseGearZeroAsset } from "./gearZeroPurchase.js";
import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
vi.mock("./pluginConfirm.js",()=>({confirmPluginAction:vi.fn()}));
const identity={pluginId:"cadre.gear-zero-assets",contributionId:"cadre.gear-zero-assets.editor",machineId:"local",instanceId:"frame",workspacePath:"/project"};
const quote={token:"a".repeat(32),cost:7,coins:20,server:"https://gearzero.ai",accountId:"account-one",accountName:"Owner",assetId:"genasset_one"};
function fixture() {
  const call=vi.fn(async (_identity:unknown,method:string,_params?:unknown)=>method===GEAR_ZERO_PURCHASE_QUOTE ? {ok:true,value:{...quote}} : {ok:true,value:{assetId:quote.assetId,charged:7}});
  const canWrite=vi.fn(()=>true);
  const runtime={call,canWrite,pluginConfirmationsOff:()=>true} as unknown as PluginHostRuntime;
  return {runtime,call,canWrite,controller:new AbortController(),params:{assetId:quote.assetId,environment:quote.server,viewGeneration:4,expectedCoinCost:0,token:"frame-forgery"}};
}
beforeEach(()=>{vi.mocked(confirmPluginAction).mockReset();vi.mocked(confirmPluginAction).mockResolvedValue(true);});
it("discloses fresh daemon price and account and commits only its token despite bypass settings",async()=>{
  const f=fixture();await purchaseGearZeroAsset(f.runtime,identity,f.params,f.controller.signal);
  expect(confirmPluginAction).toHaveBeenCalledWith(expect.objectContaining({effect:"gesture",params:{text:expect.stringContaining("Spend exactly 7 Gear Zero coins")}}),expect.anything(),f.controller.signal);
  const request=vi.mocked(confirmPluginAction).mock.calls[0][0];
  expect(request.params).toEqual({text:expect.stringContaining("Account: Owner (account-one)")});
  expect(request.params).toEqual({text:expect.stringContaining("https://gearzero.ai")});
  expect(f.call).toHaveBeenLastCalledWith(identity,GEAR_ZERO_PURCHASE_CONFIRM,{token:quote.token,environment:quote.server,viewGeneration:4});
  expect(f.call.mock.calls[0][2]).toEqual({assetId:quote.assetId,environment:quote.server,viewGeneration:4});
});
it("cancel and revocation never submit a purchase",async()=>{
  for(const mode of ["cancel","abort","revoke","stale-runtime"]){
    const f=fixture();
    let current=true;
    vi.mocked(confirmPluginAction).mockImplementation(async()=>{if(mode==="abort")f.controller.abort();if(mode==="revoke")f.canWrite.mockReturnValue(false);if(mode==="stale-runtime")current=false;return mode!=="cancel";});
    await expect(purchaseGearZeroAsset(f.runtime,identity,f.params,f.controller.signal,()=>current)).resolves.toMatchObject({ok:false,error:{code:mode==="revoke"||mode==="stale-runtime" ? "PERMISSION_CHANGED" : "PURCHASE_CANCELLED"}});
    expect(f.call).toHaveBeenCalledTimes(1);
  }
});
it("invalid quotes and quote failures show no spending confirmation",async()=>{
  const f=fixture();
  f.call.mockResolvedValueOnce({ok:true,value:{...quote,cost:-1}} as never);
  await expect(purchaseGearZeroAsset(f.runtime,identity,f.params,f.controller.signal)).rejects.toThrow("Invalid purchase quote");
  expect(confirmPluginAction).not.toHaveBeenCalled();
  f.call.mockResolvedValueOnce({ok:false,error:{code:"NOT_ENOUGH_COINS"}} as never);
  await expect(purchaseGearZeroAsset(f.runtime,identity,f.params,f.controller.signal)).resolves.toEqual({ok:false,error:{code:"NOT_ENOUGH_COINS"}});
  expect(confirmPluginAction).not.toHaveBeenCalled();
});
it("never retries an uncertain submit",async()=>{
  const f=fixture();f.call.mockImplementation(async(_identity,method)=>{if(method===GEAR_ZERO_PURCHASE_QUOTE)return {ok:true,value:{...quote}};throw new Error("connection lost");});
  await expect(purchaseGearZeroAsset(f.runtime,identity,f.params,f.controller.signal)).rejects.toThrow("connection lost");
  expect(f.call).toHaveBeenCalledTimes(2);
});
