import { computed, effect, signal } from "nsh";
import { WorktreeLifecycle, WorktreeListResult } from "../../packages/protocol/src/events";
import type { WorktreeInfo } from "../../packages/protocol/src/vcs";
import type { sessionCatalog } from "./locale";
import type { SessionSummary, ProjectInfo } from "./types";

type Origin = "local"|"relay";
type Action = "merge"|"discard"|"review";
type DiscardNotice = {kind:"refused";reason:string} | {kind:"unconfirmed"};

export function sessionWorktree(deps:{
  copy:()=>ReturnType<typeof sessionCatalog>;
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
  const immediateError = signal("");
  const notices=signal(new Map<string,DiscardNotice>());
  function setNotice(key:string,message?:DiscardNotice) {
    notices.update(previous=>{
      if (!message && !previous.has(key)) return previous;
      const next=new Map(previous);
      if (message) next.set(key,message);
      else next.delete(key);
      return next;
    });
  }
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
  const error=computed(()=>{
    if (immediateError()) return immediateError();
    const notice=notices().get(target()?.key??"");
    if (!notice) return "";
    if (notice.kind==="unconfirmed") return "Removal not confirmed. Check the worktree before retrying.";
    return deps.copy().sessionHeader.discardFailed+": "+notice.reason;
  });
  function dismiss() {
    if (immediateError()) return immediateError.set("");
    const key=target()?.key;
    if (key) setNotice(key);
  }
  const pending=signal(new Map<string,{id:string;origin:Origin;machineId:string;projectId:string;worktreeId:string;timer:ReturnType<typeof setTimeout>}>());
  const busy=computed(()=>pending().has(target()?.key ?? ""));
  function finish(key:string,message?:DiscardNotice) {
    const job=pending().get(key);
    if (job) clearTimeout(job.timer);
    if (job) pending.update(prev=>{
      const next=new Map(prev);
      next.delete(key);
      return next;
    });
    setNotice(key,message);
  }
  effect(()=>{
    const t=target();
    tree.set(null);
    siblings.set([]);
    immediateError.set("");
    if (t) {
      try { deps.list(t.origin,t.machineId,t.projectId); }
      catch(e) { immediateError.set(String(e)); }
    }
  });
  function receive(origin:Origin,msg:Record<string,unknown>) {
    // The response can arrive after a tab or checkout change. Resolve it
    // independently of the visible inventory, using the original host.
    if (msg.requestId && (msg.type==="worktree.lifecycle" || (msg.type==="session.event" && msg.sessionId==="vcs"))) {
      for (const [key,job] of pending()) {
        if (job.origin!==origin || job.id!==msg.requestId || (origin==="relay" && msg.sourceMachineId!==job.machineId)) continue;
        if (msg.type==="session.event") {
          const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
          if (event?.kind==="error") finish(key,{kind:"refused",reason:event.data?.message || "Removal refused."});
        } else {
          const event=WorktreeLifecycle.safeParse(msg);
          if (event.success && event.data.change==="removed" && event.data.worktree.projectId===job.projectId &&
              event.data.worktree.worktreeId===job.worktreeId) finish(key);
        }
        break;
      }
    }
    const t=target();
    if (!t || t.origin!==origin || (origin==="relay" && msg.sourceMachineId!==t.machineId)) return;
    if (msg.type==="worktree.list.result" && msg.projectId===t.projectId) {
      const result=WorktreeListResult.safeParse(msg);
      if (!result.success) return;
      siblings.set(result.data.worktrees.filter(w=>w.projectId===t.projectId));
      const row=result.data.worktrees.find(w=>w.projectId===t.projectId && w.worktreeId===t.worktreeId);
      tree.set(row ?? null);
      if (!row) finish(t.key);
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
      if (!msg.requestId && event.data?.message) {
        immediateError.set("A version-control action failed: "+event.data.message);
      }
    }
  }
  const reason = computed(()=>{
    const chat=deps.chat();
    return chat ? deps.blocked(chat) : deps.copy().sessionPanel.composerNotLoaded;
  });
  const actions = computed(()=>{
    const t=target();
    const row=tree();
    if (!t || !row) return [];
    const labels=deps.copy().sessionHeader;
    function item(action:Action,label:string) {
      return {action,label,run:()=>{
        if (!t || !row || t!==target() || tree()!==row || busy() || reason()) return;
        immediateError.set("");
        if (action==="discard") setNotice(t.key);
        try {
          const id=deps.send(t.origin,t.machineId,row.worktreeId,action);
          if (action==="discard") {
            const timer=setTimeout(()=>finish(t.key,{kind:"unconfirmed"}),60000);
            pending.update(prev=>new Map(prev).set(t.key,{id,timer,origin:t.origin,machineId:t.machineId,
              projectId:t.projectId,worktreeId:t.worktreeId}));
          }
          return true;
        } catch(e) { immediateError.set(String(e)); return false; }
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
  return {receive,ref,actions,busy,error,dismiss,reason,paths,relayRows};
}
