import { computed, effect, signal, untracked } from "nsh";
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
  relayIdentity:()=>string;
  localRows:(project:string)=>WorktreeInfo[];
  list:(machine:string,project:string)=>void;
  send:(origin:Origin,machine:string,id:string,action:Action)=>string;
}) {
  // The sidebar and file links need sibling checkouts before any chat is open.
  // Keep registrations separate per relay account and host, even for equal IDs.
  const inventory=signal(new Map<string,WorktreeInfo[]>());
  const relayKey=(machine:string,id:string)=>JSON.stringify([deps.relayIdentity(),machine,id]);
  const eligible=computed(()=>new Map(deps.projects("relay").flatMap(project=>{
    const {machineId,projectId,vcs}=project;
    if (!projectId || !machineId || !vcs?.capabilities.isolation || vcs.capabilities.isolation==="none" ||
        deps.offline("relay",machineId)) return [];
    return [[relayKey(machineId,projectId),project] as const];
  })));
  let requested=new Map<string,ProjectInfo>();
  effect(()=>{
    const projects=eligible();
    untracked(()=>{
      const previous=requested;
      requested=new Map(projects);
      const stale=[...inventory().keys()].filter(key=>!projects.has(key) || projects.get(key)?.path!==previous.get(key)?.path);
      if (stale.length) {
        const kept=new Map(inventory());
        for (const key of stale) kept.delete(key);
        inventory.set(kept);
      }
      for (const [key,project] of projects) {
        // A health update replaces the row but retains the VCS descriptor.
        // A fresh list or registration supplies a new descriptor.
        const prior=previous.get(key);
        if (prior && prior.vcs===project.vcs && prior.path===project.path) continue;
        try { deps.list(project.machineId!,project.projectId!); }
        catch { requested.delete(key); }
      }
    });
  });
  function relayRows(machine:string,project:string) {
    return inventory().get(relayKey(machine,project))??[];
  }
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
  const tree=computed(()=>{
    const t=target();
    if (!t) return;
    const rows=t.origin==="relay"?relayRows(t.machineId,t.projectId):deps.localRows(t.projectId);
    return rows.find(w=>w.worktreeId===t.worktreeId && w.projectId===t.projectId);
  });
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
    immediateError.set("");
    if (t?.origin!=="relay") return;
    const key=relayKey(t.machineId,t.projectId);
    const project=untracked(()=>eligible().get(key));
    if (project && !requested.has(key)) {
      try {
        deps.list(t.machineId,t.projectId);
        requested.set(key,project);
      } catch(e) { immediateError.set(String(e)); }
    }
  });
  function receive(origin:Origin,msg:Record<string,unknown>) {
    const machine=origin==="relay" && typeof msg.sourceMachineId==="string"?msg.sourceMachineId:undefined;
    const t=target();
    const active=t && t.origin===origin && (origin==="local" || machine===t.machineId)?t:undefined;
    if (msg.type==="worktree.list.result") {
      if (origin==="local" && active?.projectId!==msg.projectId) return;
      const result=WorktreeListResult.safeParse(msg);
      if (!result.success) return;
      const {projectId,worktrees}=result.data;
      const rows=worktrees.filter(w=>w.projectId===projectId);
      if (machine) {
        const key=relayKey(machine,projectId);
        if (eligible().has(key)) inventory.update(prev=>new Map(prev).set(key,rows));
      }
      if (active?.projectId===projectId && !rows.some(w=>w.worktreeId===active.worktreeId)) finish(active.key);
      return;
    }
    const event=msg.type==="worktree.lifecycle"?WorktreeLifecycle.safeParse(msg).data:undefined;
    if (event) {
      const {worktree,change}=event;
      if (machine) {
        const key=relayKey(machine,worktree.projectId);
        if (eligible().has(key)) inventory.update(rows=>{
          const rest=(rows.get(key)??[]).filter(w=>w.worktreeId!==worktree.worktreeId);
          return new Map(rows).set(key,change==="removed"?rest:[...rest,worktree]);
        });
      }
      if (change==="removed" && active?.projectId===worktree.projectId && active.worktreeId===worktree.worktreeId)
        finish(active.key);
    }
    // The response can arrive after a tab or checkout change. Resolve it
    // independently of the visible inventory, using the original host.
    if (msg.requestId && (msg.type==="worktree.lifecycle" || (msg.type==="session.event" && msg.sessionId==="vcs"))) {
      for (const [key,job] of pending()) {
        if (job.origin!==origin || job.id!==msg.requestId || (origin==="relay" && msg.sourceMachineId!==job.machineId)) continue;
        if (msg.type==="session.event") {
          const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
          if (event?.kind==="error") finish(key,{kind:"refused",reason:event.data?.message || "Removal refused."});
        } else {
          if (event?.change==="removed" && event.worktree.projectId===job.projectId &&
              event.worktree.worktreeId===job.worktreeId) finish(key);
        }
        break;
      }
    }
    if (active && msg.type==="session.event" && msg.sessionId==="vcs") {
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
  const paths=(machine:string,project:string)=>relayRows(machine,project).map(w=>w.path);
  return {receive,ref,actions,busy,error,dismiss,reason,paths,relayRows};
}
