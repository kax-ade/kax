import { computed, effect, signal } from "nsh";
import { WorktreeLifecycle, WorktreeListResult } from "../../packages/protocol/src/events";
import type { WorktreeInfo } from "../../packages/protocol/src/vcs";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import type { SessionSummary, ProjectInfo } from "./types";

type Origin = "local"|"relay";
type Action = "merge"|"discard"|"review";
const labels = session.sessionHeader;

export function sessionWorktree(deps:{
  chat:()=>SessionSummary|null;
  projects:(origin:Origin)=>ProjectInfo[];
  context:(origin:Origin)=>string;
  offline:(origin:Origin,machine:string)=>string|null;
  blocked:(chat:SessionSummary)=>string|null;
  list:(origin:Origin,machine:string,project:string)=>void;
  send:(origin:Origin,machine:string,id:string,action:Action)=>string;
}) {
  const tree = signal<WorktreeInfo|null>(null);
  const siblings = signal<WorktreeInfo[]>([]);
  const error = signal("");
  const target = computed(()=>{
    const chat = deps.chat();
    if (!chat?.origin || !chat.projectId || !chat.worktreeId || deps.offline(chat.origin,chat.machineId)) return;
    const {origin,machineId,projectId,worktreeId,sessionId} = chat;
    const project = deps.projects(origin).find(p=>p.projectId===projectId && (origin==="local" || p.machineId===machineId));
    const vcs = project?.vcs;
    if (!vcs?.capabilities.isolation || vcs.capabilities.isolation==="none") return;
    const key=JSON.stringify([origin,deps.context(origin),machineId,projectId,worktreeId]);
    return {origin,machineId,projectId,worktreeId,sessionId,vcs,key};
  },{equals:(a,b)=>JSON.stringify(a)===JSON.stringify(b)});
  const pending=signal(new Map<string,{id:string;timer:ReturnType<typeof setTimeout>}>());
  const busy=computed(()=>pending().has(target()?.key ?? ""));
  function finish(key:string,message="") {
    clearTimeout(pending().get(key)?.timer);
    pending.update(prev=>{
      const next=new Map(prev);
      next.delete(key);
      return next;
    });
    if (target()?.key===key) error.set(message);
  }
  effect(()=>{
    const t=target();
    tree.set(null);
    siblings.set([]);
    error.set("");
    if (t) {
      try { deps.list(t.origin,t.machineId,t.projectId); }
      catch(e) { error.set(String(e)); }
    }
  });
  function receive(origin:Origin,msg:Record<string,unknown>) {
    const t=target();
    if (!t || t.origin!==origin || (origin==="relay" && msg.sourceMachineId!==t.machineId)) return;
    if (msg.type==="worktree.list.result" && msg.projectId===t.projectId) {
      const result=WorktreeListResult.safeParse(msg);
      if (!result.success) return;
      siblings.set(result.data.worktrees.filter(w=>w.projectId===t.projectId));
      const row=result.data.worktrees.find(w=>w.projectId===t.projectId && w.worktreeId===t.worktreeId);
      tree.set(row ?? null);
      if (!row && busy()) finish(t.key);
    } else if (msg.type==="worktree.lifecycle") {
      const event=WorktreeLifecycle.safeParse(msg);
      if (!event.success) return;
      const {worktree,change}=event.data;
      if (worktree.projectId!==t.projectId) return;
      siblings.update(rows=>{
        const rest=rows.filter(w=>w.worktreeId!==worktree.worktreeId);
        return change==="removed"?rest:[...rest,worktree];
      });
      if (worktree.worktreeId!==t.worktreeId) return;
      tree.set(change==="removed"?null:worktree);
      if (change==="removed") finish(t.key);
    } else if (msg.type==="session.event" && msg.sessionId==="vcs") {
      const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
      if (event?.kind!=="error") return;
      if (msg.requestId && msg.requestId===pending().get(t.key)?.id) {
        finish(t.key,labels.discardFailed+": "+(event.data?.message || "Removal refused."));
      } else if (!msg.requestId && event.data?.message) {
        error.set("A version-control action failed: "+event.data.message);
      }
    }
  }
  const reason = computed(()=>{
    const chat=deps.chat();
    return chat ? deps.blocked(chat) : session.sessionPanel.composerNotLoaded;
  });
  const actions = computed(()=>{
    const t=target();
    const row=tree();
    if (!t || !row) return [];
    function item(action:Action,label:string) {
      return {action,label,run:()=>{
        if (!t || !row || t!==target() || tree()!==row || busy() || reason()) return;
        error.set("");
        try {
          const id=deps.send(t.origin,t.machineId,row.worktreeId,action);
          if (action==="discard") {
            const timer=setTimeout(()=>finish(t.key,"Removal not confirmed. Check the worktree before retrying."),60000);
            pending.update(prev=>new Map(prev).set(t.key,{id,timer}));
          }
          return true;
        } catch(e) { error.set(String(e)); return false; }
      }};
    }
    return [
      ...(t.vcs.capabilities.merge?[item("merge",labels.merge)]:[]),
      ...(!row.isPrimary?[item("discard",labels.discard)]:[]),
      item("review",labels.openReview),
    ];
  });
  const ref = computed(()=>tree() && target() ? target()!.vcs.refKind+" "+tree()!.ref : "");
  function relayRows(machine:string,project:string) {
    const t=target();
    return t?.origin==="relay" && t.machineId===machine && t.projectId===project?siblings():[];
  }
  const paths=(machine:string,project:string)=>relayRows(machine,project).map(w=>w.path);
  return {receive,ref,actions,busy,error,reason,paths,relayRows};
}
