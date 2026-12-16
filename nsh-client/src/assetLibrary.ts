import {signal} from "nsh";
import {purchaseDisclosure,allowanceDisclosure,type PurchaseQuote,type AllowanceQuote} from "../../packages/client/src/plugins/gearZeroQuote";
import type {ReferenceTab} from "./workspace";

export type AssetTab=Extract<ReferenceTab,{kind:"assets"}>;
export const assetsId="kax.gear-zero-assets";

type Send=(tab:AssetTab,instance:string,method:string,raw:string)=>string;
export type LibraryPrompt={instance:string;purchase:boolean;text:string;finish:(allow:boolean)=>void};

// A result from another editor instance or a previous host must never
// populate a replacement library, even when their folder names match.
export function assetLibrary(current:(tab:AssetTab)=>boolean,
  send:Send,sendReview?:Send){
  const pending=new Map<string,{tab:AssetTab;instance:string;finish:(value?:unknown)=>void}>();
  const failure=()=>Error("Asset Library is unavailable for this folder.");
  function dispatch(send:Send,tab:AssetTab,instance:string,method:string,params:Record<string,unknown>){
    return new Promise<unknown>((resolve,reject)=>{
      if(!current(tab) || pending.size>=32 || !instance)throw failure();
      const id=send(tab,instance,method,JSON.stringify(params));
      const timer=setTimeout(()=>finish(),315000);
      function finish(value?:unknown){
        clearTimeout(timer);
        pending.delete(id);
        if(value!==undefined && current(tab))resolve(value);
        else reject(failure());
      }
      pending.set(id,{tab,instance,finish});
    });
  }
  const call=(tab:AssetTab,instance:string,method:string,params:Record<string,unknown>)=>dispatch(send,tab,instance,method,params);
  const prompt=signal<LibraryPrompt|null>(null);
  let active:{instance:string}|undefined;
  let cooldown=0;
  function cancelReview(instance:string){
    if(active?.instance!==instance)return;
    active=undefined;
    prompt()?.finish(false);
  }
  async function review(tab:AssetTab,instance:string,method:"assets.purchase"|"generation.grant",params:Record<string,unknown>){
    const purchase=method==="assets.purchase";
    const cancelled={ok:false,error:purchase?
      {code:"PURCHASE_CANCELLED",message:"Purchase cancelled. Nothing was submitted."}:
      {code:"ALLOWANCE_CANCELLED",message:"Allowance review cancelled. No grant was made."}};
    if(active || Date.now()<cooldown)return cancelled;
    if(!sendReview || (!purchase && typeof params.buildId!=="string"))throw failure();
    const base={environment:params.environment,viewGeneration:params.viewGeneration,...(purchase?{}:{buildId:params.buildId})};
    const prefix=purchase?"purchase.":"allowance.";
    const job={instance};
    active=job;
    try {
      const reply=await dispatch(sendReview,tab,instance,prefix+"quote",
        {...base,...(purchase?{assetId:params.assetId}:{limit:params.limit})}) as
        {ok:false;error:unknown}|{ok:true;value:PurchaseQuote|AllowanceQuote};
      if(active!==job || !current(tab))return cancelled;
      if(reply?.ok===false)return {ok:false,error:reply.error};
      if(reply?.ok!==true || !reply.value)throw failure();
      const q=reply.value;
      const text=purchase?purchaseDisclosure(q as PurchaseQuote,params):allowanceDisclosure(q as AllowanceQuote,params,tab);
      const granted=await new Promise<boolean>(resolve=>{
        const entry:LibraryPrompt={instance,purchase,text,finish:allow=>{
          if(prompt()!==entry)return;
          clearTimeout(timeout);
          if(!allow)cooldown=Date.now()+10000;
          prompt.set(null);
          resolve(allow);
        }};
        const timeout=setTimeout(()=>entry.finish(false),90000);
        prompt.set(entry);
      });
      if(!granted || active!==job || !current(tab))return cancelled;
      return await dispatch(sendReview,tab,instance,prefix+"confirm",{...base,token:q.token});
    } finally {
      if(active===job)active=undefined;
    }
  }
  function receive(origin:string,msg:Record<string,unknown>){
    if(origin!=="local" || typeof msg.requestId!=="string" ||
      (msg.type!=="plugin.error" && msg.type!=="plugin.result"))return;
    const job=pending.get(msg.requestId);
    const ref=msg.context as {machineId?:string;workspacePath?:string;sessionId?:string}|undefined;
    if(!job || msg.pluginId!==assetsId || msg.contributionId!==assetsId+".editor" || msg.instanceId!==job.instance ||
      !ref || ref.sessionId!=null || ref.machineId!==job.tab.machineId || ref.workspacePath!==job.tab.root)return;
    job.finish(msg.type==="plugin.result"?msg.result:undefined);
  }
  function cancel(instance:string){
    cancelReview(instance);
    for(const job of pending.values())if(job.instance===instance)job.finish();
  }
  return {call,receive,cancel,review,cancelReview,prompt};
}
