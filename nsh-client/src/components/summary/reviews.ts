import { LocalDaemon } from "kax-native";
import type { SessionHistoryResultMsg } from "../../../../packages/protocol/src/history";
import { panelUrl } from "./panel";
import type { KaxStore } from "../../store";
import type { PluginPanelSection, PluginPanelRow } from "../../../../packages/protocol/src/plugin-panel";
import { readForge, type ForgeReport, type ForgeTarget } from "./forge";
import { PrData } from "../../../../packages/protocol/src/events";

// Keep explicit PRs and command evidence on the same schema and URL checks.
type Historical=PrData;
type History={items:Historical[];ok:boolean;complete:boolean};
async function history(store:KaxStore,signal:AbortSignal):Promise<History>{
  const pages:SessionHistoryResultMsg["events"][]=[];
  const seen=new Set<string>();
  let before:string|undefined;
  let complete=false;
  for(let i=0;i<5 && !signal.aborted;i++){
    const page=await store.readGitHistory(signal,before).catch(()=>undefined);
    if (!page || page.error) break;
    pages.unshift(page.events);
    if(!page.hasMore){complete=true;break;}
    if(!page.cursor || seen.has(page.cursor)) break;
    seen.add(page.cursor);
    before=page.cursor;
  }
  const items:Historical[]=[];
  if (!pages.length || signal.aborted) return {items,ok:false,complete:false};
  // A command and its result can straddle a page boundary.
  const evidence:{prs:unknown[];complete:boolean}=JSON.parse(LocalDaemon.prEvidence(JSON.stringify(pages.flat())));
  for (const raw of evidence.prs){
    const pr=PrData.safeParse(raw);
    if(pr.success && (pr.data.number || pr.data.url)) items.push(pr.data);
    else complete=false;
  }
  return {items,ok:true,complete:complete && evidence.complete};
}
export async function readReviews(store:KaxStore,signal:AbortSignal,target?:ForgeTarget){
  const [forge,events]=await Promise.allSettled([readForge(store,target,signal),history(store,signal)]);
  return reviewSections(forge.status==="fulfilled"?forge.value:undefined,
    events.status==="fulfilled"?events.value:{items:[],ok:false,complete:false});
}
const label=(key:string)=>({message:"summary.git."+key});
export function reviewSections(answer:ForgeReport|undefined,events:History){
  const remote=answer?.error?undefined:answer;
  const notes:NonNullable<PluginPanelSection["notes"]>=[];
  if(!events.ok)notes.push(label("prsFailed"));
  const unavailable=!remote?.prs || remote.unavailable || remote.incomplete;
  if(remote?.incomplete || (unavailable && events.items.length))notes.push(label("forgeUnavailable"));
  if(unavailable && !events.items.length)notes.push(label("remoteFailed"));
  const link=(url?:string)=>url && panelUrl(url)?{url}:undefined;
  const rows=new Map<string,PluginPanelRow>();
  const repo=remote?.github?.owner && (remote.github.owner+"/"+remote.github.repo).toLowerCase();
  const keys=new Map<string,string>();
  const titled=new Set<string>();
  const open=new Set<string>();
  const created=new Set<string>();
  const detail=(key:string)=>open.has(key)?label(created.has(key)?"prSourceBoth":"prSourceGh"):created.has(key)?label("prSourceSession"):undefined;
  for(const pr of remote?.prs??[]){
    const project=pr.project?.toLowerCase()||repo;
    const instance=pr.instance?.toLowerCase();
    const prefix=instance && instance!=="github.com"?instance+"/":"";
    const identity=prefix+(project||"")+"#"+pr.number;
    const key=(pr.url && rows.has(pr.url)?pr.url:undefined)||(project && keys.get(identity))||pr.url||identity;
    if(project)keys.set(identity,key);
    if(!pr.provenance || pr.provenance.observedOnRemote)open.add(key);
    if(pr.provenance?.createdBySession)created.add(key);
    const existing=rows.get(key);
    if(existing){
      if(pr.title && !titled.has(key)){existing.text=pr.title.slice(0,8192);titled.add(key);}
      existing.detail=detail(key);
      if(!existing.action)existing.action=link(pr.url);
      continue;
    }
    if(pr.title)titled.add(key);
    rows.set(key,{id:"open:"+rows.size,text:pr.title?.slice(0,8192)||pr.project||"#"+pr.number,icon:"external-link",
      detail:detail(key),suffix:[{text:"#"+pr.number,mono:true}],action:link(pr.url)});
  }
  for(const pr of events.items){
    const identity=pr.repository?pr.repository.toLowerCase()+"#"+pr.number:"#"+pr.number;
    const known=pr.repository && pr.number?keys.get(identity):undefined;
    const key=pr.url && rows.has(pr.url)?pr.url:known??(pr.url||identity);
    if (pr.repository && pr.number && !known) keys.set(identity,key);
    const existing=rows.get(key);
    if(existing){
      created.add(key);
      existing.detail=detail(key);
      if(!existing.action)existing.action=link(pr.url);
      continue;
    }
    rows.set(key,{id:"history:"+rows.size,text:pr.repository||(pr.url && panelUrl(pr.url)?pr.url:"#"+(pr.number??"?")),icon:"external-link",
      detail:label("prSourceSession"),suffix:pr.number?[{text:"#"+pr.number,mono:true}]:undefined,
      action:link(pr.url)});
  }
  const partial=events.ok && !events.complete;
  if(rows.size>256)notes.push({...label("rowsOmitted"),values:{count:rows.size-256}});
  const prs:PluginPanelSection|undefined=rows.size||partial||notes.length?{kind:"section",id:"prs",title:label(remote?.gitlab?(remote.github?"reviewsTitle":"mrsTitle"):"prsTitle"),
    rows:[...rows.values()].slice(0,256),notes,help:partial?label("prsPartial"):undefined}:undefined;
  const issues:PluginPanelSection={kind:"section",id:"issues",title:label("issuesTitle"),rows:[]};
  if(remote?.github){
    if(remote.issues){
      for(const issue of new Map(remote.issues.map(issue=>[issue.number,issue])).values()){
        const state=issue.state?.toUpperCase();
        issues.rows!.push({id:"issue:"+issue.number,text:issue.title.slice(0,8192)||"#"+issue.number,icon:"circle-dot",
          iconTone:state==="OPEN"?"positive":"muted",action:link(issue.url),suffix:[
            ...(state==="OPEN"||state==="CLOSED"?[{text:label(state==="OPEN"?"issueOpen":"issueClosed")}]:[]),
            {text:"#"+issue.number,mono:true}]});
      }
    }else{
      issues.title=label("referencesTitle");
      issues.notes=[label("referencesUnchecked")];
      issues.rows=[...new Set(remote.referencedNumbers??[])].map(n=>({id:"reference:"+n,text:"#"+n,mono:true,icon:"hash"}));
    }
  }
  if(issues.rows!.length>256)issues.notes=[...(issues.notes??[]),{...label("rowsOmitted"),values:{count:issues.rows!.length-256}}];
  return {prs,issues:issues.rows!.length?{...issues,rows:issues.rows!.slice(0,256)}:undefined};
}
