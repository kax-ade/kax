import { computed, effect, signal } from "nsh";
import { bulkDoneRows, type BulkDoneThresholdDays } from "../../packages/client/src/components/bulkDoneRules";
import type { SessionSummary as Chat } from "./types";

type Pending = {
  row:Chat;
  action:boolean|string;
  batch?:number;
  timer:ReturnType<typeof setTimeout>;
};

export function sessionFiling(env:{
  rows:()=>Chat[];
  candidates:()=>Chat[];
  scope:()=>string;
  selected:()=>string|null;
  key:(s:Chat)=>string;
  block:(s:Chat,rename:boolean)=>string|null;
  activity:(s:Chat)=>number;
  send:(s:Chat,value:string|boolean)=>string;
  apply:(s:Chat)=>void;
}) {
  const days=signal<BulkDoneThresholdDays|null>(null);
  const visible=signal(false);
  const error=signal("");
  const pending=signal(new Map<string,Pending>());
  const confirmed=signal(new Set<string>());
  let generation=0;
  function dismiss() {
    generation++;
    confirmed.set(new Set());
  }
  function close() {
    visible.set(false);
    days.set(null);
  }
  function open() {
    days.set(null);
    visible.set(true);
  }
  // Neither pending replies nor undo may migrate to a different account or machine.
  let scope:string|undefined;
  effect(()=>{
    const next=env.scope();
    if (scope===undefined) scope=next;
    if (next===scope) return;
    scope=next;
    for (const p of pending().values()) clearTimeout(p.timer);
    pending.set(new Map());
    close();
    dismiss();
    error.set("");
  });
  const waiting=computed(()=>new Set([...pending().values()].map(p=>env.key(p.row))));
  const byKey=computed(()=>new Map(env.rows().map(s=>[env.key(s),s])));
  const reason=(s:Chat,rename=false)=>!byKey().has(env.key(s)) ? "Chat not available in this workspace." :
    waiting().has(env.key(s)) ? "Waiting for the machine…" : env.block(s,rename);
  const preview=computed(()=>{
    const age=days();
    if (!age || !visible()) return [];
    const openId=env.selected();
    return bulkDoneRows(env.candidates().filter(s=>!reason(s)),new Set(openId?[openId]:[]),age,Date.now(),env.activity)
      .map(r=>r.session);
  });
  function finish(id:string) {
    const p=pending().get(id);
    if (!p) return;
    clearTimeout(p.timer);
    const next=new Map(pending());
    next.delete(id);
    pending.set(next);
  }
  function send(row:Chat,action:string|boolean,batch?:number) {
    if (typeof action==="string" && !action.trim()) return;
    const current=byKey().get(env.key(row));
    if (!current || reason(current,typeof action==="string") ||
        (typeof action==="boolean" && !!current.done===action)) return;
    try {
      const id=env.send(current,action);
      const timer=setTimeout(()=>{
        finish(id);
        error.set("The machine did not confirm the change. Check the chat before retrying.");
      },30000);
      pending.update(map=>new Map(map).set(id,{row:current,action,batch,timer}));
    } catch (e) { error.set(String(e)); }
  }
  function confirm() {
    const rows=preview();
    if (!rows.length) return;
    close();
    error.set("");
    dismiss();
    for (const row of rows) send(row,true,generation);
  }
  const outstanding=computed(()=>[...pending().values()].some(p=>p.batch===generation));
  function undo() {
    if (outstanding()) return;
    error.set("");
    for (const key of confirmed()) {
      const row=byKey().get(key);
      if (!row || !row.done) forget(key);
      else {
        const blocked=reason(row);
        if (blocked) error.set(blocked);
        else send(row,false,generation);
      }
    }
  }
  function forget(key:string) {
    const next=new Set(confirmed());
    next.delete(key);
    confirmed.set(next);
  }
  function receive(origin:string,msg:Record<string,unknown>) {
    const id=String(msg.requestId ?? "");
    const p=pending().get(id);
    if (!p || origin!==p.row.origin || msg.sessionId!==p.row.sessionId ||
        (origin==="relay" && msg.sourceMachineId!==p.row.machineId)) return false;
    const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
    if (msg.type==="session.event" && event?.kind==="error") {
      finish(id);
      error.set(event.data?.message || "The machine refused the change.");
      return true;
    }
    const summary=msg.summary as Chat|undefined;
    if (msg.type!=="session.lifecycle" || !summary || summary.machineId!==p.row.machineId ||
        summary.sessionId!==msg.sessionId) return false;
    finish(id);
    env.apply({...summary,origin:p.row.origin});
    if (p.batch===generation && p.action===true && summary.done) confirmed.update(set=>new Set(set).add(env.key(p.row)));
    if (!summary.done && confirmed().has(env.key(p.row))) forget(env.key(p.row));
    return true;
  }
  return {open,close,visible,days,preview,confirm,undo,dismiss,undoCount:()=>confirmed().size,
    outstanding,reason,error,send,receive};
}
