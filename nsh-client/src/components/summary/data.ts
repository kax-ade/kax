import { pluginDataRegistration, PLUGIN_DATA_PERMISSIONS, isPluginDataMethod } from "../../../../packages/client/src/plugins/pluginDataBridge";
import { checkPluginDataParams, type PluginDataSource } from "../../../../packages/client/src/plugins/pluginData";
import { SessionSummary, PresenceViewer } from "../../../../packages/protocol/src/events";
import { summarySections, type FrameTarget } from "./sections";
import type { KaxStore } from "../../store";

export async function readSectionData(store:KaxStore,target:FrameTarget,instanceId:string,method:string,params:unknown,signal:AbortSignal){
  const {machineId,sessionId}=target.anchors;
  const host=store.sectionHost();
  const live=()=>summarySections(store).find(section=>section.frame?.pluginId===target.pluginId &&
    section.frame.contributionId===target.contributionId)?.frame;
  const current=live();
  if(!current || JSON.stringify(current)!==JSON.stringify(target) || !machineId || !host || host.origin!==target.origin || host.machineId!==machineId || target.context!==host.context ||
    (sessionId && host.sessionId!==sessionId) || signal.aborted || !isPluginDataMethod(method) ||
    !target.permissions.includes(PLUGIN_DATA_PERMISSIONS[method]))throw Error("Unbound Summary request");
  const identity={pluginId:target.pluginId,contributionId:target.contributionId,instanceId,...target.anchors,contextId:host.context};
  if(checkPluginDataParams(params,identity) || (target.anchors.workspacePath && host.workspacePath!==target.anchors.workspacePath))
    throw Error("Summary context changed");
  const machine=host.origin==="relay"?store.remoteMachines().find(m=>m.machineId===machineId):store.daemonInfo();
  const sessions=new Map<string,SessionSummary>();
  const transcripts:Map<string,ReturnType<KaxStore["sectionEvents"]>>=new Map();
  const eventsNeeded=["plugin.data.sessions.rounds","plugin.data.sessions.loop","plugin.data.sessions.plan","plugin.data.sessions.subagents"].includes(method);
  for(const row of store.sectionSessions(host.origin,machineId)){
    if(row.origin!==host.origin || row.machineId!==machineId)continue;
    if(sessionId && row.sessionId!==sessionId && (method!=="plugin.data.sessions.subagents" || row.parentSessionId!==sessionId))continue;
    const parsed=SessionSummary.safeParse(row);
    if(!parsed.success)continue;
    sessions.set(row.sessionId,parsed.data);
    if(row.sessionId===sessionId && eventsNeeded)transcripts.set(row.sessionId,store.sectionEvents(row));
  }
  const projects=new Map<string,{projectId:string;name:string;machineId:string;path:string}>();
  const worktrees=new Map<string,ReturnType<typeof store.worktrees.rows>[string]>();
  const files=new Map<string,NonNullable<ReturnType<KaxStore["sectionFiles"]>>>();
  if(method==="plugin.data.vcs.status"){
    for(const project of store.projects()){
      if(!project.projectId || !project.path || project.origin!==host.origin ||
        (project.machineId!==machineId && !(host.origin==="local" && !project.machineId)))continue;
      const id=project.projectId;
      projects.set(id,{projectId:id,name:project.name,path:project.path,machineId});
      if(host.origin!=="local")continue;
      const rows=store.worktrees.rows()[id];
      if(!Array.isArray(rows))continue;
      worktrees.set(id,rows);
      for(const row of rows){
        const items=store.sectionFiles(host.origin,machineId,row.worktreeId);
        if(items)files.set(row.worktreeId,items);
      }
    }
  }
  const presence=method==="plugin.data.presence" && sessionId;
  const turn=presence?store.sectionTurn(host.origin,machineId,presence):undefined;
  const source:PluginDataSource={
    sessions,transcripts,projects,worktrees,worktreeFiles:files,
    worktreeStatuses:worktrees.size?new Map(Object.entries(store.worktrees.status())):new Map(),
    machines:new Map([[machineId,{pathStyle:machine?.pathStyle,capabilities:machine?.capabilities,online:true}]]),
    presence:presence?new Map([[presence,PresenceViewer.array().parse(store.activeViewers())]]):new Map(),
    turns:turn && sessionId?new Map([[sessionId,turn]]):new Map(),
  };
  const registration=pluginDataRegistration({method,machineId},{
    getState:()=>({...source,active:{contextId:host.context}}),
    isPluginInstalled:()=>!!live(),
    getPluginPermissions:()=>live()?.permissions,
    readVcsSummary:()=>store.readGitSummary(signal),
    readVcsRemote:()=>store.readGitRemote(signal),
    readSessionHistory:(_,cursor,maxBytes)=>store.readGitHistory(signal,cursor,Math.floor(maxBytes)),
    readVcsDiff:async(_,path,maxBytes)=>{
      const diff=await store.readSectionDiff(signal,path,maxBytes);
      if(diff.target!==path)throw Error("Diff target changed");
      return diff;
    },
  });
  if(!registration)throw Error("Unavailable Summary request");
  return registration.handler(params,identity);
}
