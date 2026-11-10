import { beforeEach, expect, it, vi } from "vitest";
import { enableAutomaticSpending, AUTOMATIC_QUOTE, AUTOMATIC_CONFIRM } from "./gearZeroAutomatic.js";
import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
vi.mock("./pluginConfirm.js", () => ({ AUTOMATIC_SPENDING_EFFECT: "plugin.confirm.effectAutomaticSpending", confirmPluginAction: vi.fn() }));
const identity={machineId:"local-owner",contextId:"local",pluginId:"cadre.gear-zero-assets",contributionId:"cadre.gear-zero-assets.editor"};
const environment="https://gearzero.ai";
const quote={token:"a".repeat(32),accountId:"owner-account",server:environment,coins:100};
function fixture(delta={}) {
 const call=vi.fn(async (_identity:unknown,method:string)=>({ok:true,value:method===AUTOMATIC_QUOTE?{...quote,...delta}:{enabled:true}}));
 const canWrite=vi.fn(()=>true);const controller=new AbortController();
 return {call,canWrite,controller,runtime:{call,canWrite} as unknown as PluginHostRuntime};
}
beforeEach(()=>{vi.mocked(confirmPluginAction).mockReset().mockResolvedValue(true);});
it("discloses unlimited scope and requires one mandatory gesture before native confirmation",async()=>{
 const f=fixture();expect(await enableAutomaticSpending(f.runtime,identity,environment,f.controller.signal)).toBe(true);
 const shown=vi.mocked(confirmPluginAction).mock.calls[0][0];expect(shown.effect).toBe("gesture");
 for(const words of ["NO TOTAL COIN LIMIT","owner-account",environment,"local-owner","Toolbox","game ideas","Disable stops new dispatch","does not buy coins"])expect((shown.params as {text:string}).text).toContain(words);
 expect(f.call).toHaveBeenLastCalledWith(identity,AUTOMATIC_CONFIRM,{environment,token:quote.token});expect(f.call).toHaveBeenCalledTimes(2);
});
it("cancellation, unmount and lost owner access never confirm",async()=>{
 for(const mode of ["cancel","abort","permission"]){
 const f=fixture();vi.mocked(confirmPluginAction).mockImplementation(async()=>{if(mode==="abort")f.controller.abort();if(mode==="permission")f.canWrite.mockReturnValue(false);return mode!=="cancel";});
 const work=enableAutomaticSpending(f.runtime,identity,environment,f.controller.signal);if(mode==="permission")await expect(work).rejects.toThrow("permission changed");else expect(await work).toBe(false);
 expect(f.call).toHaveBeenCalledTimes(1);
 }
});
it("rejects wrong environment, missing account, fractional balance or forged token before review",async()=>{
 for(const delta of [{server:"https://other.example"},{accountId:""},{coins:1.5},{coins:-1},{token:"forged"}]){const f=fixture(delta);await expect(enableAutomaticSpending(f.runtime,identity,environment,f.controller.signal)).rejects.toThrow("review changed");expect(f.call).toHaveBeenCalledTimes(1);}
 expect(confirmPluginAction).not.toHaveBeenCalled();
});
it("an uncertain confirmation is not retried",async()=>{
 const f=fixture();f.call.mockImplementation(async(_identity,method)=>{if(method===AUTOMATIC_CONFIRM)throw new Error("lost reply");return{ok:true,value:quote};});
 await expect(enableAutomaticSpending(f.runtime,identity,environment,f.controller.signal)).rejects.toThrow("lost reply");expect(f.call).toHaveBeenCalledTimes(2);
});
