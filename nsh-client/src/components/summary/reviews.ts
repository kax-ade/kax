import { panelUrl } from "./panel";
import type { KaxStore } from "../../store";
import type { PluginPanelSection, PluginPanelRow } from "../../../../packages/protocol/src/plugin-panel";
import type { VcsRemoteResultMsg } from "../../../../packages/protocol/src/vcs";
import { PrData } from "../../../../packages/protocol/src/events";

// Only normalized PR events are evidence; do not infer authorship from arbitrary links.
type Historical=PrData;
type History={items:Historical[];ok:boolean;complete:boolean};
async function history(store:KaxStore,signal:AbortSignal):Promise<History>{
  const items:Historical[]=[];
  const seen=new Set<string>();
  let before:string|undefined;
  let complete=true;
  for(let i=0;i<5;i++){
    const page=await store.readGitHistory(signal,before).catch(()=>undefined);
    if (!page || page.error) return {items,ok:i>0,complete:false};
    for(const row of page.events){
      if(row.event.kind!=="pr")continue;
      const pr=PrData.safeParse(row.event.data);
      if(pr.success && (pr.data.number || pr.data.url)) items.push(pr.data);
      else complete=false;
    }
    if(!page.hasMore)return {items,ok:true,complete};
    if(!page.cursor || seen.has(page.cursor))break;
    seen.add(page.cursor);
    before=page.cursor;
  }
  return {items,ok:true,complete:false};
}
export async function readReviews(store:KaxStore,signal:AbortSignal){
  const [forge,events]=await Promise.allSettled([store.readGitRemote(signal),history(store,signal)]);
  return reviewSections(forge.status==="fulfilled"?forge.value:undefined,
    events.status==="fulfilled"?events.value:{items:[],ok:false,complete:false});
}
const label=(key:string)=>({message:"summary.git."+key});
export function reviewSections(answer:VcsRemoteResultMsg|undefined,events:History){
  const remote=answer?.error?undefined:answer;
  const notes:NonNullable<PluginPanelSection["notes"]>=[];
  if(!events.ok)notes.push(label("prsFailed"));
  if(!remote || remote.unavailable) notes.push(label(events.items.length?"forgeUnavailable":"remoteFailed"));
  const link=(url?:string)=>url && panelUrl(url)?{url}:undefined;
  const rows=new Map<string,PluginPanelRow>();
  const repo=remote?.github && (remote.github.owner+"/"+remote.github.repo).toLowerCase();
  const keys=new Map<string,string>();
  for(const pr of remote?.prs??[]){
    const key=pr.url;
    if (rows.has(key) || (repo && keys.has(repo+"#"+pr.number)))continue;
    if(repo)keys.set(repo+"#"+pr.number,key);
    rows.set(key,{id:"open:"+rows.size,text:pr.title.slice(0,8192)||"#"+pr.number,icon:"external-link",
      detail:label("prSourceGh"),suffix:[{text:"#"+pr.number,mono:true}],action:link(pr.url)});
  }
  for(const pr of events.items){
    const identity=pr.repository?pr.repository.toLowerCase()+"#"+pr.number:"#"+pr.number;
    const known=pr.repository && pr.number?keys.get(identity):undefined;
    const key=known??(pr.url||identity);
    if (pr.repository && pr.number) keys.set(identity,key);
    const existing=rows.get(key);
    if(existing){
      if(existing.id.startsWith("open:"))existing.detail=label("prSourceBoth");
      if(!existing.action)existing.action=link(pr.url);
      continue;
    }
    rows.set(key,{id:"history:"+rows.size,text:pr.repository||(pr.url && panelUrl(pr.url)?pr.url:"#"+(pr.number??"?")),icon:"external-link",
      detail:label("prSourceSession"),suffix:pr.number?[{text:"#"+pr.number,mono:true}]:undefined,
      action:link(pr.url)});
  }
  const partial=events.ok && !events.complete;
  if(rows.size>256)notes.push({...label("rowsOmitted"),values:{count:rows.size-256}});
  const prs:PluginPanelSection|undefined=rows.size||partial||notes.length?{kind:"section",id:"prs",title:label("prsTitle"),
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
