import { batch, computed, effect, signal, Storage } from "nsh";
import type { BranchPoint } from "../../packages/protocol/src/branch";
import type { RewindInputMsg, RewindRecoveryMsg, SessionRewindResultMsg } from "../../packages/protocol/src/rewind";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import type { SessionSummary } from "./types";

type Origin = "local"|"relay";
type Source = Pick<SessionSummary,"machineId"|"sessionId"|"vendor"|"model"|"cwd"> & {origin:Origin};
type Operation = {context:string;source:Source;at:BranchPoint;requestId:string};
type Draft = Operation & {
  version:string; paths:string[]; index:number; text:string;
  target?:string; pending?:string; recovery?:RewindRecoveryMsg;
};
type Action = "preview"|"apply"|"discard"|"branch"|"input";
const labels = session.rewind;
const prefix = "kax.rewind.v1.";
const same = (a:Source,b:SessionSummary|null)=>b?.sessionId===a.sessionId && b.machineId===a.machineId && b.origin===a.origin;

export function rewindState(host:{
  active:()=>SessionSummary|null;
  context:(origin:Origin)=>string;
  allowed:(s:SessionSummary,resuming:boolean)=>boolean;
  id:()=>string;
  request:(origin:Origin,args:object)=>void;
  branch:(origin:Origin,args:object)=>string;
  target:(source:Source,id:string)=>SessionSummary|undefined;
  add:(origin:Origin,row:SessionSummary)=>boolean;
  stage:(row:SessionSummary,input:RewindInputMsg,text:string,current:()=>boolean)=>Promise<string>;
  input:(row:SessionSummary,text:string,id:string,input:RewindInputMsg)=>void;
}, storage:Pick<typeof Storage,"getItem"|"setItem"|"removeItem"|"keys">=Storage) {
  const operation = signal<Operation|null>(null);
  const preview = signal<SessionRewindResultMsg|null>(null);
  const selection = signal<string[]>([]);
  const drafts = signal(new Map<string,Draft>());
  const draft = computed(()=>drafts().get(operation()?.requestId ?? "") ?? null);
  const error = signal("");
  const busy = signal(false);
  const active = (op:Operation)=>op.context===host.context(op.source.origin) && same(op.source,host.active());
  const saved = computed(()=>[...drafts().values()].filter(active));
  const current = (op:Operation)=>active(op) && operation()?.requestId===op.requestId;
  const allowed = (op:Operation)=>current(op) && host.allowed(host.active()!,!!draft());
  const writable = computed(()=>!!operation() && allowed(operation()!));
  const available = ()=>{
    const s=host.active();
    return !!s?.origin && s.tracked===true && !s.suspension && host.allowed(s,false);
  };
  function put(d:Draft) {
    drafts.update(prev=>new Map(prev).set(d.requestId,d));
  }
  // The daemon owns the transcript and media. Keep only the durable operation
  // reference, edits and delivery cursor here. Never auto-send on hydration.
  const ready = (async()=>{
    for (const key of await storage.keys()) {
      if (!key.startsWith(prefix)) continue;
      try {
        const d = JSON.parse(await storage.getItem(key) || "null") as Draft;
        if (d?.source && d.version && key===prefix+d.requestId && Array.isArray(d.paths) &&
            Number.isSafeInteger(d.index) && d.index>=0 && typeof d.text==="string" &&
            d.at?.space==="live" && d.at.side==="user") put({...d,recovery:undefined});
      } catch { /* A single damaged reference must not hide the other drafts. */ }
    }
  })().catch(()=>error.set(labels.saveFailed));
  let writes:Promise<unknown> = ready;
  async function persist(d:Draft,remove=false) {
    const key=prefix+d.requestId;
    const raw=JSON.stringify({...d,recovery:undefined});
    const task=writes.then(()=>remove?storage.removeItem(key):storage.setItem(key,raw));
    writes=task.catch(()=>{if (current(d)) error.set(labels.saveFailed);});
    try {await task;return true;} catch {return false;}
  }
  let pending:{kind:Action;id:string;timer:ReturnType<typeof setTimeout>}|undefined;
  let work:Promise<void>|undefined;
  function finish(reason="") {
    if (pending) clearTimeout(pending.timer);
    pending=undefined;
    busy.set(false);
    error.set(reason);
  }
  function close() {
    if (busy()) return;
    batch(()=>{operation.set(null);preview.set(null);selection.set([]);error.set("");});
  }
  effect(()=>{
    const op=operation();
    if (!op) return;
    if (!active(op)) {finish();close();}
    else if (busy() && pending && !allowed(op)) finish(labels.unavailable);
  });
  function arm(kind:Action,id:string) {
    busy.set(true);
    pending={kind,id,timer:setTimeout(()=>finish(labels.silent),60000)};
  }
  function fail(e:unknown) {finish(e instanceof Error?e.message:String(e));}
  function request(op:Operation,action:"preview"|"apply"|"discard",d?:Draft) {
    if (!allowed(op)) {finish(labels.unavailable);return;}
    const {machineId,sessionId,origin}=op.source;
    arm(action,op.requestId);
    try {
      host.request(origin,{type:"session.rewind",machineId,sessionId,requestId:op.requestId,action,at:op.at,
        ...(action==="apply" && d?{expectedVersion:d.version,fileSelection:d.paths}:{})});
    } catch(e) {fail(e);}
  }
  function open(at:BranchPoint) {
    const s=host.active();
    if (!s?.origin || !available() || operation() || at.space!=="live" || at.side!=="user" ||
        !Number.isSafeInteger(at.seq) || at.seq<0) return;
    const {origin,machineId,sessionId,cwd,vendor,model}=s;
    const op={context:host.context(origin),source:{origin,machineId,sessionId,cwd,vendor,model},at,requestId:host.id()};
    operation.set(op);
    request(op,"preview");
  }
  function toggle(path:string) {
    const files=preview()?.recovery?.filePreview;
    if (busy() || draft() || files?.state!=="available" ||
        !files.files.some(f=>f.path===path && f.conflict===undefined)) return;
    selection.update(prev=>prev.includes(path)?prev.filter(p=>p!==path):[...prev,path]);
  }
  async function apply() {
    const op=operation(), p=preview();
    if (busy() || !op || !allowed(op) || draft()?.recovery) return;
    let d=draft();
    if (!d) {
      if (!available() || !p?.version || !p.recovery) return;
      d={...op,version:p.version,paths:selection(),text:p.recovery.prompt.text,index:0};
      busy.set(true);
      const ok=await persist(d);
      if (ok) put(d);
      if (operation()!==op || !current(op)) return;
      if (!ok || !available()) {finish(ok?labels.unavailable:labels.saveFailed);return;}
    }
    error.set("");
    request(op,"apply",d);
  }
  function reopen(d:Draft) {
    if (!operation() && active(d) && drafts().get(d.requestId)===d) {
      // Every opening gets a distinct identity, even for a durable retry.
      operation.set({...d});
      selection.set(d.paths);
    }
  }
  const inputFor = (d:Draft)=>d.index===0?d.recovery?.prompt:d.recovery?.followUps[d.index-1];
  const input = computed(()=>draft()?inputFor(draft()!):undefined);
  function edit(text:string) {
    const d=draft();
    if (!d || !input() || busy() || d.pending) return;
    const next={...d,text};
    put(next);
    void persist(next);
  }
  function reconcile(delivered:boolean) {
    const d=draft();
    if (!d?.pending || !d.recovery || busy()) return;
    const next={...d,pending:undefined};
    if (delivered) {
      next.index++;
      next.text=inputFor(next)?.text ?? "";
    }
    error.set("");
    const view=operation();
    busy.set(true);
    work=persist(next).then(ok=>{
      if (ok && drafts().get(d.requestId)===d) put(next);
      if (operation()===view) finish(ok?"":labels.saveFailed);
    });
  }
  async function deliver(d:Draft,view:Operation) {
    const item=inputFor(d);
    if (!d.target || !item) return finish(labels.unavailable);
    const target=()=>host.target(d.source,d.target!);
    const row=target();
    const valid=()=>operation()===view && !!row && !!target() && target()?.cwd===row.cwd && host.allowed(target()!,false) && allowed(d);
    try {
      if (!row || !valid()) throw new Error(labels.unavailable);
      const text=await host.stage(row,item,d.text,valid);
      if (!valid()) throw new Error(labels.unavailable);
      const id=host.id();
      const next={...d,pending:id};
      if (!await persist(next)) throw new Error(labels.saveFailed);
      try {
        if (!valid()) throw new Error(labels.unavailable);
        put(next);
        arm("input",id);
        host.input(row,text,id,item);
      } catch(e) {
        // The native bridge throws only before dispatch. Do not leave the
        // uncertainty marker on a prompt that could not have been sent.
        if (drafts().get(d.requestId)===next) put(d);
        if (drafts().get(d.requestId)===d) await persist(d);
        throw e;
      }
    } catch(e) {if (operation()===view && current(d)) fail(e);}
  }
  async function send() {
    const d=draft(), item=input();
    if (!d || !item || busy() || d.pending || !allowed(d) || (!item.attachments.length && !d.text.trim())) return;
    busy.set(true);
    error.set("");
    const view=operation()!;
    if (d.target) return deliver(d,view);
    if (!await persist(d)) {if (operation()===view) finish(labels.saveFailed);return;}
    if (operation()!==view || !current(d)) return;
    if (!allowed(d)) return finish(labels.unavailable);
    try {
      const s=d.source;
      arm("branch",host.branch(s.origin,{machineId:s.machineId,sourceSessionId:s.sessionId,
        vendor:s.vendor,model:s.model,rewindRequestId:d.requestId}));
    } catch(e) {fail(e);}
  }
  function discard() {
    const d=draft();
    if (!d || busy()) return;
    request(d,"discard");
  }
  function receive(origin:Origin,msg:Record<string,unknown>) {
    const op=operation(), p=pending;
    if (!op || !p || !current(op) || origin!==op.source.origin ||
        (origin==="relay" && msg.sourceMachineId!==op.source.machineId)) return false;
    const d=draft();
    const accepted=msg.type==="session.inputAccepted";
    if ((accepted?msg.clientMsgId:msg.requestId)!==p.id) return false;
    const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
    if (msg.type==="session.event" && event?.kind==="error") {
      if (p.kind==="input" && d?.target!==msg.sessionId) return false;
      finish();
      if (p.kind==="input") reconcile(false);
      error.set(event.data?.message || labels.unavailable);
      return true;
    }
    if (p.kind==="input" && accepted && d?.target===msg.sessionId) {
      finish();
      reconcile(true);
      return true;
    }
    if (p.kind==="branch" && d && msg.type==="session.lifecycle" && msg.change==="created") {
      const row=msg.summary as SessionSummary|undefined;
      if (!row?.sessionId || row.sessionId!==msg.sessionId || row.sessionId===op.source.sessionId ||
          row.machineId!==op.source.machineId || row.vendor!==op.source.vendor || row.cwd!==op.source.cwd ||
          row.parentSessionId || row.automated) return false;
      clearTimeout(p.timer);
      pending=undefined;
      const next={...d,target:row.sessionId};
      put(next);
      work=(async()=>{
        if (!await persist(next)) {if (operation()===op) finish(labels.saveFailed);return;}
        if (operation()!==op || !current(d)) return;
        if (!host.add(origin,row)) return finish(labels.unavailable);
        await deliver(next,op);
      })();
      return false;
    }
    if (msg.type!=="session.rewind.result" || msg.action!==p.kind || msg.machineId!==op.source.machineId ||
        msg.sessionId!==op.source.sessionId) return false;
    const result=msg as unknown as SessionRewindResultMsg;
    if (result.action==="preview" && result.outcome==="preview" && result.version && result.recovery) {
      preview.set(result);
      finish();
    } else if (result.action==="apply" && result.outcome==="applied" && d && result.recovery) {
      put({...d,recovery:result.recovery});
      preview.set(null);
      finish();
    } else if (result.action==="discard" && result.outcome==="discarded" && d) {
      clearTimeout(p.timer);
      pending=undefined;
      work=persist(d,true).then(ok=>{
        if (ok) drafts.update(prev=>{const map=new Map(prev);map.delete(d.requestId);return map;});
        if (operation()!==op) return;
        finish(ok?"":labels.saveFailed);
        if (ok) close();
      });
    } else finish((result.error || labels.unavailable)+(result.sourceSuspended?" "+labels.sourceSuspended:""));
    return true;
  }
  return {available,writable,operation,saved,open,reopen,close,preview,draft,selection,toggle,apply,edit,send,discard,
    input,receive,busy,error,reconcile,settled:async()=>{await work;await writes;}};
}
