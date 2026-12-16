import { computed, signal } from "nsh";
import type { KaxClient } from "kax-native";
import type { WorktreeInfo, WorktreeStatus } from "../../packages/protocol/src/vcs";
import type { SessionState } from "../../packages/protocol/src/events";
import { stillIdle } from "../../packages/client/src/components/project/idleWorktrees";
import type { ProjectInfo, SessionSummary } from "./types";

type Finish = (error?:string) => void;
export function localWorktrees(
  client:Pick<KaxClient,"listWorktrees"|"removeIdleWorktree">,
  projects:()=>ProjectInfo[], sessions:()=>SessionSummary[],
) {
  const rows = signal<Record<string,WorktreeInfo[]>>({});
  const status = signal<Record<string,WorktreeStatus>>({});
  const error = signal("");
  const pending = new Map<string,{id:string;finish:Finish}>();
  let serial = 0;
  const idle = computed(() => {
    const chats = new Map(sessions().map(s => [s.sessionId,{
      worktreeId:s.worktreeId,state:(s.state ?? "alive") as SessionState,
    }]));
    return projects().flatMap(project => (rows()[project.projectId ?? ""] ?? []).filter(w =>
      stillIdle(w,status()[w.worktreeId],chats)).map(worktree => ({project,worktree})));
  });

  function list(sizes=false) {
    error.set("");
    for (const p of projects()) {
      if (!p.projectId || !p.vcs || p.vcs.capabilities.isolation === "none") continue;
      try { client.listWorktrees(p.projectId,sizes); }
      catch (err) { error.set(String(err)); }
    }
  }

  function remove(id:string, deleteRef:boolean) {
    return new Promise<void>((resolve,reject) => {
      const row = idle().find(r => r.worktree.worktreeId === id);
      if (!row) { reject(new Error("This worktree is no longer idle.")); return; }
      const request = "idle-" + Date.now() + "-" + ++serial;
      const timer = setTimeout(() => pending.get(request)?.finish("Removal not confirmed. Refresh the list."),60000);
      const finish:Finish = reason => {
        pending.delete(request);
        clearTimeout(timer);
        if (reason) reject(new Error(reason)); else resolve();
      };
      pending.set(request,{id,finish});
      try { client.removeIdleWorktree(id,deleteRef && row.worktree.ref !== "HEAD",request); }
      catch (err) { finish(String(err)); }
    });
  }

  function handle(msg:Record<string,unknown>) {
    const job = pending.get(String(msg.requestId));
    switch (msg.type) {
      case "worktree.list.result": {
        const list = msg.worktrees as WorktreeInfo[];
        const id = String(msg.projectId);
        const previous = new Map((rows()[id] ?? []).map(w => [w.worktreeId,w.diskBytes]));
        status.update(current => {
          const next = {...current};
          for (const key of previous.keys()) delete next[key];
          for (const w of list) delete next[w.worktreeId];
          return next;
        });
        rows.update(prev => ({...prev,[id]:list.map(w => {
          const bytes = w.diskBytes ?? previous.get(w.worktreeId);
          return bytes === undefined ? w : {...w,diskBytes:bytes};
        })}));
        break;
      }
      case "worktree.status":
        status.update(prev => ({...prev,[String(msg.worktreeId)]:msg.status as WorktreeStatus}));
        break;
      case "worktree.lifecycle": {
        const w = msg.worktree as WorktreeInfo;
        const removed = msg.change === "removed";
        status.update(current => {
          const next = {...current};
          delete next[w.worktreeId];
          return next;
        });
        rows.update(prev => {
          const rest = (prev[w.projectId] ?? []).filter(row => row.worktreeId !== w.worktreeId);
          return {...prev,[w.projectId]:removed ? rest : [...rest,w]};
        });
        if (removed && job?.id === w.worktreeId) job.finish();
        break;
      }
      case "session.event": {
        const event = msg.event as {kind:string;data?:{message?:string}};
        if (job && event.kind === "error") {
          job.finish(event.data?.message || "Worktree removal refused.");
          return true;
        }
        break;
      }
      case "nsh.connection":
        if (msg.state === "disconnected") {
          for (const pendingJob of pending.values()) pendingJob.finish("Daemon disconnected.");
          rows.set({});
          status.set({});
        }
    }
    return false;
  }
  return {idle,list,remove,handle,error,rows,status};
}
