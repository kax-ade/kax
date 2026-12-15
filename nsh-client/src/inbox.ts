import { computed, signal } from "nsh";
import { notifications as t } from "../../packages/client/src/i18n/catalogs/en/notifications";
import { requestsOf } from "../../packages/client/src/notifications/requests";
import { backgroundTasks, unsettled } from "../../packages/client/src/components/transcript/background-tasks";
import { chatTitle } from "./sessionView";
import type { SessionTranscriptState } from "./transcript";
import type { RawSessionEvent, SessionSummary } from "./types";
import type { DraftStorage } from "./draftRecovery";

type Item={id:string;key:string;sessionId:string;title:string;body:string;at:number;waiting:boolean;activity:boolean};
const clip=(body:string)=>[...body.replace(/\s+/g," ").trim()].slice(0,240).join("");

export function createInbox(sessions:()=>SessionSummary[],transcripts:()=>Record<string,SessionTranscriptState>,
  keyOf:(s:SessionSummary)=>string,minutes:()=>number) {
  const read=signal(new Set<string>());
  const activity=signal<Item[]>([]);
  const storageKey="kax.inbox.v1";
  let disk:DraftStorage|undefined;
  const cleared=new Set<string>();
  let writing=Promise.resolve();
  function save() {
    const storage=disk;
    if (!storage) return;
    const body=JSON.stringify({read:[...read()].slice(-400),activity:activity()});
    writing=writing.then(async()=>{await storage.setItem(storageKey,body);})
      .catch(()=>console.warn("Could not save the notification inbox."));
  }
  async function load(storage:DraftStorage) {
    let raw:string|null;
    try {raw=await storage.getItem(storageKey);}
    catch {console.warn("Could not load the notification inbox.");return;}
    try {
      if (raw) {
        const data=JSON.parse(raw)??{};
        const saved=Array.isArray(data.activity)?data.activity.filter((e:Item)=>e && e.activity===true &&
          e.waiting===false && Number.isFinite(e.at) && [e.id,e.key,e.title,e.body,e.sessionId].every(v=>typeof v==="string")):[];
        const live=new Set(activity().map(e=>e.id));
        activity.update(prev=>[...prev,...saved.filter((e:Item)=>!cleared.has(e.id)&&!live.has(e.id))].slice(0,200));
        if (Array.isArray(data.read)) read.update(prev=>new Set([...data.read.filter((id:unknown)=>typeof id==="string"),...prev].slice(-400)));
      }
    } catch {console.warn("Ignoring invalid notification inbox data.");}
    cleared.clear();
    disk=storage;
    save();
  }
  const tasks=new WeakMap<object,ReturnType<typeof backgroundTasks>>();
  function item(s:SessionSummary,kind:string,id:string,title:string,body:string,at:number,waiting=false,activity=false):Item {
    const key=keyOf(s);
    return {key,id:JSON.stringify([key,kind,id]),sessionId:s.sessionId,at:at||0,waiting,activity,
      title:title.replace("{{session}}",()=>chatTitle(s)),body:clip(body)};
  }
  function receive(s:SessionSummary,ev:RawSessionEvent,at:number) {
    if (!at || ev.event.kind!=="state_update") return;
    const data=ev.event.data;
    if (data?.state!=="idle" || data.subagentId) return;
    const done=data.stopReason==="end_turn";
    if (!done && !["_error","refusal","max_tokens"].includes(String(data.stopReason))) return;
    if (!sessions().some(current=>keyOf(current)===keyOf(s))) return;
    const row=item(s,done?"done":"error",String(ev.seq),done?t.doneTitle:t.errorTitle,done?t.doneBody:t.errorBody,at,false,true);
    activity.update(prev=>[row,...prev.filter(e=>e.id!==row.id)].slice(0,200));
    save();
  }
  const rows=computed(()=>{
    const roster=sessions();
    const keys=new Map(roster.map(s=>[s.sessionId,keyOf(s)]));
    const result=activity().filter(e=>keys.get(e.sessionId)===e.key);
    const states=transcripts();
    for (const s of roster) {
      const state=states[s.sessionId];
      if (!state) continue;
      const pending=state.promptEvents??[];
      const events=state.inboxPlan?[...pending,state.inboxPlan]:pending;
      for(const req of requestsOf(events,k=>k==="notifications.aTool"?t.aTool:t.questionBody)) {
        result.push(item(s,req.kind,req.requestId,req.kind==="question"?t.questionTitle:req.kind==="approval"?
          t.approvalTitle:t.planTitle,req.body,Date.parse(req.event.ts),req.kind!=="plan"));
      }
      if (state.taskCache) {
        let jobs=tasks.get(state.taskCache);
        if (!jobs) {
          const history=[];
          for(let node=state.history;node;node=node.previous) history.push(node.event);
          jobs=backgroundTasks(history.reverse(),0,minutes()*60000).filter(job=>unsettled(job.status));
          tasks.set(state.taskCache,jobs);
        }
        for (const job of jobs) result.push(item(s,"task",job.key,t.taskTitle,job.label,Date.parse(job.startedAt)));
      }
    }
    return result.sort((a,b)=>Number(b.waiting)-Number(a.waiting)||b.at-a.at).slice(0,200);
  });
  const count=computed(()=>rows().filter(e=>e.waiting || !read().has(e.id)).length);
  function mark(items:Item[]) {
    if (!items.length) return;
    read.update(prev=>new Set([...new Set([...prev,...items.map(e=>e.id)])].slice(-400)));
    save();
  }
  function clear() {
    const ids=new Set(rows().filter(e=>e.activity && read().has(e.id)).map(e=>e.id));
    if (!disk) for(const id of ids) cleared.add(id);
    activity.update(prev=>prev.filter(e=>!ids.has(e.id)));
    save();
  }
  return {rows,read,count,receive,mark,clear,load};
}
