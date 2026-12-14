import type { KaxClient, RelayFleetClient } from "kax-native";
import type { SessionSummary } from "./types";
import type { ReferenceTab } from "./workspace";

export type TaskTab = Extract<ReferenceTab,{kind:"task"}>;
type Origin = TaskTab["origin"];
type Window = {text:string;offset:number;size:number};

// Only the foreground task tab reads. A pane can be disposed while a reply
// is in flight, so cancellation also drops the reply handler and timeout.
export function taskOutputReader(
  active:()=>SessionSummary|null, tab:()=>ReferenceTab|null,
  offline:(origin:Origin,machine:string)=>string|null|undefined,
  local:KaxClient,relay:RelayFleetClient,
) {
  let pending:{target:TaskTab;request:string;cancel:()=>void;finish:(window?:Window,error?:string)=>void}|undefined;
  function current(target:TaskTab) {
    const chat = active();
    return tab()?.id===target.id && chat?.sessionId===target.sessionId &&
      chat.machineId===target.machineId && chat.origin===target.origin;
  }
  function read(target:TaskTab,offset:number|undefined,done:(window?:Window,error?:string)=>void) {
    if (!current(target)) return;
    pending?.cancel();
    const reason = offline(target.origin,target.machineId);
    if (reason) return done(undefined,reason);
    try {
      const request = (target.origin==="relay"?relay:local)
        .readTaskOutput(target.machineId,target.sessionId,target.taskId,offset ?? null);
      const cancel = ()=>{
        clearTimeout(timer);
        if (pending?.request===request) pending=undefined;
      };
      const finish = (window?:Window,error?:string)=>{
        cancel();
        if (current(target)) done(window,error);
      };
      const timer = setTimeout(()=>finish(undefined,"Reading the log timed out."),15000);
      pending = {target,request,finish,cancel};
      return cancel;
    } catch (err) {
      done(undefined,err instanceof Error?err.message:String(err));
    }
  }
  function receive(origin:Origin,msg:Record<string,unknown>) {
    if (msg.type!=="session.taskOutput.result") return false;
    if (!pending || pending.request!==msg.requestId) return true;
    const {target,finish} = pending;
    if (target.origin!==origin || target.sessionId!==msg.sessionId || target.machineId!==msg.machineId ||
        target.taskId!==msg.taskId || (origin==="relay" && msg.sourceMachineId!==target.machineId)) return true;
    if (typeof msg.error==="string") finish(undefined,msg.error);
    else if (typeof msg.text==="string" && typeof msg.offset==="number" && Number.isSafeInteger(msg.offset) && msg.offset>=0 &&
      typeof msg.size==="number" && Number.isSafeInteger(msg.size) && msg.size>=0)
      finish({text:msg.text,offset:msg.offset,size:msg.size});
    else finish(undefined,"Invalid task output.");
    return true;
  }
  return {read,receive,current,offline};
}
