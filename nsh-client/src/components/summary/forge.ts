import { queryExtensions, type PluginExtensionOutcome, type PluginExtensionDeps } from "../../../../packages/client/src/plugins/extensionQuery";
import { MachinePluginState, PluginResult } from "../../../../packages/protocol/src/plugins";
import { pluginLevelAtLeast, pluginLevelOf, samePluginAnchors, truncatePluginAnchors } from "../../../../packages/protocol/src/plugin-anchors";
import { VcsRemoteResult, type VcsRemoteResultMsg } from "../../../../packages/protocol/src/vcs";
import type { KaxStore } from "../../store";

const point="kax.git-panel.reviewRequests";
const owner="kax.git-panel";

// Only older Git packages lack the point. An empty contributor list on a
// modern package means "no reviewers", never permission to fall back to gh.
export function forgeTarget(store:KaxStore){
  const machine=store.activeOrigin()==="relay"?store.activeMachineId():store.daemonInfo()?.machineId??"local";
  const rows=store.machinePlugins()[machine]??[];
  if(!rows.some(p=>p.manifest.id===owner && p.manifest.contributions?.some(c=>c.kind==="extensionPoint" && c.id===point)))return;
  const settings=store.settings();
  const host=store.sectionHost();
  const roster=rows.filter(p=>p.enabled && settings.installedPlugins?.includes(p.manifest.id) &&
    !settings.disabledAppPlugins?.includes(p.manifest.id) &&
    (p.manifest.id===owner || p.manifest.contributions?.some(c=>c.kind==="extension" && c.target===point)));
  if(!host || host.machineId!==machine || host.origin!==store.activeOrigin() ||
    !roster.some(p=>p.manifest.id===owner && !p.blocked?.length))return null;
  return {host,roster};
}
export type ForgeTarget=ReturnType<typeof forgeTarget>;
export type RequestRow={number:number;title?:string;url?:string;project?:string;instance?:string;
  provenance?:{observedOnRemote?:boolean;createdBySession?:boolean}};
export type ForgeReport=Partial<Omit<VcsRemoteResultMsg,"prs">> & {
  prs?:RequestRow[];incomplete?:boolean;gitlab?:boolean;
};

export async function readForge(store:KaxStore,target:ForgeTarget,signal:AbortSignal):Promise<ForgeReport>{
  if(target===undefined)return store.readGitRemote(signal);
  if(!target)throw Error("No active checkout");
  const {host}=target;
  if(signal.aborted)throw Error("No active checkout");
  const roster=MachinePluginState.array().parse(target.roster);
  const call:PluginExtensionDeps["call"]=(identity,method,params,timeout)=>new Promise((resolve,reject)=>{
    const service=roster.find(p=>p.manifest.id===identity.pluginId)?.manifest.contributions.find(c=>c.kind==="service");
    if(!service || service.kind!=="service" || signal.aborted)return reject(Error("No service"));
    const context=truncatePluginAnchors(host,service.scope.max);
    const level=pluginLevelOf(context);
    if(!context.machineId || !level || !pluginLevelAtLeast(level,service.scope.min))return reject(Error("Missing context"));
    const {pluginId,instanceId,contributionId}=identity;
    const id=store.sectionCall(host.origin,JSON.stringify({type:"plugin.call",context,pluginId,instanceId,contributionId,method,params}));
    const cancel=()=>{finish();reject(Error("Review request cancelled"));};
    const timer=setTimeout(cancel,timeout);
    const finish=()=>{off();clearTimeout(timer);signal.removeEventListener("abort",cancel);};
    const off=store.onPluginResult((via,msg)=>{
      if(via!==host.origin || msg.requestId!==id || (via==="relay" && msg.sourceMachineId!==host.machineId) ||
        msg.pluginId!==pluginId || msg.instanceId!==instanceId || msg.contributionId!==contributionId ||
        !msg.context || !samePluginAnchors(context,msg.context as typeof context))return;
      finish();
      const answer=PluginResult.safeParse(msg);
      if(answer.success && answer.data.result!==undefined)resolve(answer.data.result);
      else reject(Error("Review request failed"));
    });
    signal.addEventListener("abort",cancel);
  });
  const outcomes=await queryExtensions({pluginId:owner,contributionId:owner+".summary",instanceId:"summary",
    machineId:host.machineId,sessionId:host.sessionId,workspacePath:host.workspacePath},point,null,{roster:()=>roster,call});
  return collectReviews(outcomes);
}

export function collectReviews(outcomes:PluginExtensionOutcome[]){
  const report:ForgeReport={prs:[]};
  for(const outcome of outcomes){
    if(outcome.status==="error"){report.incomplete=true;continue;}
    if(outcome.status!=="ready")continue;
    const data=outcome.value as {applies?:unknown;forge?:unknown;requests?:unknown;unavailable?:unknown;
      issues?:{issues?:unknown;referencedNumbers?:unknown}}|null;
    if(data?.applies!==true)continue;
    if(data.unavailable!=null)report.incomplete=true;
    if(Array.isArray(data.requests))for(const row of data.requests){
      if(!Number.isSafeInteger(row?.number) || row.number<1)continue;
      const text=(v:unknown)=>typeof v==="string" && v.length?v:undefined;
      report.prs!.push({number:row.number,title:text(row.title),url:text(row.url),project:text(row.project),instance:text(row.instance),
        provenance:{createdBySession:row.provenance?.createdBySession===true,observedOnRemote:row.provenance?.observedOnRemote===true}});
    }
    if(data.forge==="gitlab")report.gitlab=true;
    if(data.forge==="github" && !report.issues && !report.referencedNumbers){
      report.github={owner:"",repo:""};
      const issues=VcsRemoteResult.pick({issues:true,referencedNumbers:true}).safeParse({
        issues:data.issues?.issues??undefined,referencedNumbers:data.issues?.referencedNumbers??undefined});
      if(issues.success)Object.assign(report,issues.data);
      else report.incomplete=true;
    }
  }
  return report;
}
