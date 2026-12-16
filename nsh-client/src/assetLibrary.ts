import type {ReferenceTab} from "./workspace";

export type AssetTab=Extract<ReferenceTab,{kind:"assets"}>;
export const assetsId="kax.gear-zero-assets";

// A result from another editor instance or a previous host must never
// populate a replacement library, even when their folder names match.
export function assetLibrary(current:(tab:AssetTab)=>boolean,
  send:(tab:AssetTab,instance:string,method:string,raw:string)=>string){
  const pending=new Map<string,{tab:AssetTab;instance:string;finish:(value?:unknown)=>void}>();
  const failure=()=>Error("Asset Library is unavailable for this folder.");
  function call(tab:AssetTab,instance:string,method:string,params:Record<string,unknown>){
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
    for(const job of pending.values())if(job.instance===instance)job.finish();
  }
  return {call,receive,cancel};
}
