import { pluginHostRuntime,setPluginHostRuntime,type PluginHostRuntime } from "../plugins/hostRuntime.js";
import { AUTOMATIC_STATUS,AUTOMATIC_QUOTE,AUTOMATIC_CONFIRM,AUTOMATIC_DISABLE } from "../plugins/gearZeroAutomatic.js";
declare global { interface Window { __automaticSpendingFixture?: { enabled:boolean; confirms:number; disables:number; uncertain:boolean } } }
export function installGearZeroAutomaticFixture() {
 const previous=pluginHostRuntime();const fixture={enabled:false,confirms:0,disables:0,uncertain:false};window.__automaticSpendingFixture=fixture;
 const quotes=new Set<string>();const ok=(value:unknown)=>({ok:true,value});
 setPluginHostRuntime({...previous,canWrite:()=>true,call:async(identity,method,raw)=>{
  const params=(raw??{}) as Record<string,unknown>;
  if(method===AUTOMATIC_STATUS)return ok({server:"https://zero.example",decisions:fixture.enabled?[{id:"automatic-fixture",accountId:"owner-account",enabled:true,retainedEnabled:true}]:[]});
  if(method===AUTOMATIC_QUOTE){const token=crypto.randomUUID().replaceAll("-","");quotes.add(token);return ok({token,server:"https://zero.example",accountId:"owner-account",coins:100});}
  if(method===AUTOMATIC_CONFIRM){if(!quotes.delete(String(params.token)))throw new Error("Expired review");fixture.enabled=true;fixture.confirms++;if(fixture.uncertain)throw new Error("Settings reply deliberately lost");return ok({enabled:true});}
  if(method===AUTOMATIC_DISABLE){fixture.enabled=false;fixture.disables++;return ok({disabled:true});}
  if(previous)return previous.call(identity,method,raw);throw new Error("No fixture for this method");
 }} as PluginHostRuntime);
}
