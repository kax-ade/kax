import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AutomaticSpendingControl } from "./GearZeroAutomaticSettings.js";
import { setPluginHostRuntime,resetPluginHostRuntime,type PluginHostRuntime } from "../../plugins/hostRuntime.js";
import { AUTOMATIC_STATUS,AUTOMATIC_QUOTE,AUTOMATIC_CONFIRM,AUTOMATIC_DISABLE } from "../../plugins/gearZeroAutomatic.js";
import { confirmPluginAction } from "../../plugins/pluginConfirm.js";
vi.mock("../../plugins/pluginConfirm.js",()=>({AUTOMATIC_SPENDING_EFFECT:"plugin.confirm.effectAutomaticSpending",confirmPluginAction:vi.fn()}));
const identity={machineId:"local",pluginId:"cadre.gear-zero-assets",contributionId:"cadre.gear-zero-assets.editor"};
let enabled=false;const calls:string[]=[];
beforeEach(()=>{enabled=false;calls.length=0;vi.mocked(confirmPluginAction).mockReset().mockResolvedValue(true);setPluginHostRuntime({canWrite:()=>true,call:async(_identity:unknown,method:string)=>{
 calls.push(method);
 if(method===AUTOMATIC_STATUS)return{ok:true,value:{server:"https://gearzero.ai",decisions:enabled?[{id:"policy",accountId:"owner",enabled:true,retainedEnabled:true}]:[]}};
 if(method===AUTOMATIC_QUOTE)return{ok:true,value:{token:"a".repeat(32),server:"https://gearzero.ai",accountId:"owner",coins:100}};
 if(method===AUTOMATIC_CONFIRM){enabled=true;return{ok:true,value:{enabled:true}};}
 if(method===AUTOMATIC_DISABLE){enabled=false;return{ok:true,value:{disabled:true}};}
 throw new Error(method);
}} as unknown as PluginHostRuntime);});
afterEach(()=>{cleanup();resetPluginHostRuntime();});
it("reads an off default without granting, then reviews and disables only by explicit Settings actions",async()=>{
 render(<AutomaticSpendingControl identity={identity}/>);await screen.findByText("Environment: https://gearzero.ai");
 expect(calls).toEqual([AUTOMATIC_STATUS]);expect(screen.getByText(/Off by default/)).toBeTruthy();
 fireEvent.click(screen.getByRole("button",{name:"Review unlimited automatic spending"}));await screen.findByText("owner: Enabled — no total coin limit");expect(confirmPluginAction).toHaveBeenCalledOnce();
 fireEvent.click(screen.getByRole("button",{name:"Disable automatic spending for owner"}));await waitFor(()=>expect(enabled).toBe(false));
 expect(calls.filter(m=>m===AUTOMATIC_CONFIRM)).toHaveLength(1);expect(calls.filter(m=>m===AUTOMATIC_DISABLE)).toHaveLength(1);
});
it("unmount during review never sends a late confirmation",async()=>{
 let resolve:((v:boolean)=>void)|undefined;vi.mocked(confirmPluginAction).mockImplementation(()=>new Promise(r=>{resolve=r;}));
 const view=render(<AutomaticSpendingControl identity={identity}/>);await screen.findByText("Environment: https://gearzero.ai");fireEvent.click(screen.getByRole("button",{name:"Review unlimited automatic spending"}));
 await waitFor(()=>expect(resolve).toBeTypeOf("function"));view.unmount();await act(async()=>{resolve!(true);});expect(calls).not.toContain(AUTOMATIC_CONFIRM);
});
it("shows a platform limitation without a spending action on unsupported daemons",async()=>{
 setPluginHostRuntime({canWrite:()=>true,call:async()=>({ok:true,value:{supported:false,server:"",decisions:[]}})} as unknown as PluginHostRuntime);
 render(<AutomaticSpendingControl identity={identity}/>);
 await screen.findByText("Automatic spending is available on the local macOS desktop.");
 expect(screen.queryByRole("button",{name:"Review unlimited automatic spending"})).toBeNull();
 expect(confirmPluginAction).not.toHaveBeenCalled();
});
