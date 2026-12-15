import {effect,signal} from "nsh";
import {GearZeroSyncTasks,ackSyncFocus,dismissSyncNotice,focusSyncEnvironment,focusSyncProject,
  getSyncNotices,subscribeSyncNotices,syncEnvironment,type SyncNotice} from "../../packages/client/src/plugins/gearZeroSyncTasks";
import type {ReferenceTab} from "./workspace";

export type SyncTab=Extract<ReferenceTab,{kind:"sync"}>;
type Identity=SyncNotice["identity"];
export const syncId="kax.gear-zero-sync";
const contributionId=syncId+".editor";

export function syncHost(deps:{
  targets:()=>SyncTab[];
  context:()=>string;
  send:(tab:SyncTab,instance:string,method:string,raw:string)=>string;
  open:(tab:SyncTab)=>void;
}){
  const notices=signal<SyncNotice[]>([]);
  const pending=new Map<string,{identity:Identity;resolve:(value:unknown)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const target=(i:Identity)=>deps.targets().find(t=>i.contextId===deps.context() && t.machineId===i.machineId &&
    t.root===i.workspacePath && i.pluginId===syncId && i.contributionId===contributionId);
  const current=(tab:SyncTab)=>deps.targets().some(t=>t.id===tab.id && t.machineId===tab.machineId && t.root===tab.root);
  const unavailable=()=>Error("Gear Zero Sync is unavailable for this folder.");
  function send(identity:Identity,method:string,params:unknown){
    return new Promise<unknown>((resolve,reject)=>{
      const tab=target(identity);
      if(!tab || pending.size>=32 || !identity.instanceId)throw unavailable();
      const id=deps.send(tab,identity.instanceId,method,JSON.stringify(params));
      const timer=setTimeout(()=>{pending.delete(id);reject(Error("Gear Zero Sync timed out."));},39000);
      pending.set(id,{identity,resolve,reject,timer});
    });
  }
  function receive(origin:string,msg:Record<string,unknown>){
    if(origin!=="local" || typeof msg.requestId!=="string")return;
    const job=pending.get(msg.requestId);
    if(!job)return;
    const ref=msg.context as {machineId?:string;workspacePath?:string;sessionId?:string}|undefined;
    if(msg.pluginId!==syncId || msg.contributionId!==contributionId || msg.instanceId!==job.identity.instanceId ||
       !ref || ref.sessionId!=null || ref.machineId!==job.identity.machineId || ref.workspacePath!==job.identity.workspacePath)return;
    clearTimeout(job.timer);pending.delete(msg.requestId);
    if(msg.type==="plugin.result" && target(job.identity))job.resolve(msg.result);
    else job.reject(unavailable());
  }
  const tasks=new GearZeroSyncTasks(send,i=>!!target(i));
  async function call(tab:SyncTab,instanceId:string,method:string,params:Record<string,unknown>,live=()=>true){
    if(!current(tab))throw unavailable();
    const identity={machineId:tab.machineId,workspacePath:tab.root,contextId:deps.context(),
      pluginId:syncId,contributionId,instanceId};
    if(method==="flow.ack"){
      ackSyncFocus(identity,params.flowRequest);
      return {ok:true,value:{}};
    }
    const environment=typeof params.environment==="string" && params.environment.trim()?params.environment:syncEnvironment(identity);
    const values={...params,environment};
    const generation=tasks.generation(identity,values.environment);
    const result=await send(identity,method,values);
    if(!live() || !current(tab) || !target(identity))throw unavailable();
    const answer=tasks.observe(identity,method,values,result,generation) as {ok?:boolean;value?:Record<string,unknown>};
    if(method==="status" && answer?.ok && answer.value){
      answer.value.workspacePath=tab.root;
      if(typeof answer.value.server==="string")focusSyncEnvironment(identity,answer.value.server);
    }
    return answer;
  }
  async function show(notice:SyncNotice){
    const tab=target(notice.identity);
    if(!tab || !getSyncNotices().includes(notice))return false;
    try{
      const status=await call(tab,crypto.randomUUID(),"status",{environment:notice.server,project:notice.project});
      if(!status.ok || !status.value?.connected || status.value.server!==notice.server ||
        (notice.accountId && status.value.accountId!==notice.accountId) || !getSyncNotices().includes(notice) ||
        !current(tab))return false;
    }catch{return false;}
    focusSyncEnvironment(notice.identity,notice.server);
    focusSyncProject(notice.identity,notice.project,notice.flow,notice.operation);
    deps.open(tab);
    dismissSyncNotice(notice.key);
    return true;
  }
  function watch(){
    const update=()=>notices.set(getSyncNotices().filter(n=>!!target(n.identity)));
    const off=subscribeSyncNotices(update);
    effect(()=>{
      // Track revocations even when no notice existed on the initial render.
      deps.targets();deps.context();
      for(const n of getSyncNotices())if(!target(n.identity))dismissSyncNotice(n.key);
      update();
      for(const [id,job] of pending)if(!target(job.identity)){
        clearTimeout(job.timer);pending.delete(id);job.reject(unavailable());
      }
    });
    return ()=>{
      off();tasks.dispose();
      for(const job of pending.values()){clearTimeout(job.timer);job.reject(unavailable());}
      pending.clear();
    };
  }
  return {current,watch,receive,call,show,notices,dismiss:dismissSyncNotice};
}
