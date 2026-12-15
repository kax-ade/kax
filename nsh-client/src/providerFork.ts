import { computed, effect, signal, Storage } from "nsh";
import type { MachineProvider } from "../../packages/protocol/src/binding";
import { providerCan } from "../../packages/protocol/src/providers";
import { vendorSelectable } from "../../packages/client/src/components/draft/vendorSelectable";
import { contextRows } from "../../packages/client/src/components/modelIdentity";
import { modelOptionFor } from "../../packages/client/src/components/modelOptions";
import type { MachineAdvertisement } from "../../packages/client/src/components/terminalAvailability";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import type { MachineModel, SessionSummary, VendorName } from "./types";

type Origin="local"|"relay";
type Source=SessionSummary & {origin:Origin};
type Choice={key:string;vendor:VendorName;model:string};
type Draft=Choice & {text:string;requestId?:string;target?:string;pending?:string;
  source:Pick<Source,"origin"|"machineId"|"sessionId"|"vendor"|"cwd">};
const labels=session.providerFork;
const prefix="kax.providerFork.v1.";
export const vendors:VendorName[]=["claude","codex","gemini"];

export function providerForkState(host:{
  active:()=>SessionSummary|null;
  key:(s:Draft["source"])=>string;
  allowed:(s:Source,resuming:boolean)=>boolean;
  machine:(s:Source)=>MachineAdvertisement|undefined;
  models:(s:Source,v:VendorName)=>MachineModel[];
  id:()=>string;
  read:(s:Source)=>string;
  profile:(s:Source,id:string)=>void;
  check:(s:Source,args:object)=>string;
  launch:(s:Source,args:object)=>void;
  target:(s:Source,id:string)=>SessionSummary|undefined;
  add:(origin:Origin,s:SessionSummary)=>boolean;
  input:(s:SessionSummary,text:string,id:string)=>void;
  inspect:(s:Source,id:string)=>void;
}) {
  const source=computed(()=>host.active() as Source|null);
  const key=computed(()=>source()?.origin?host.key(source()!):"");
  const available=()=>!!key() && !!source()?.tracked && !source()?.suspension &&
    providerCan(source()!.vendor,"branching") && host.allowed(source()!,false);
  const config=signal<{key:string;rows:MachineProvider[]}|null>(null);
  let reading:{key:string;request:string}|undefined;
  const providers=()=>config()?.key===key()?config()!.rows:[];
  const profiles=computed(()=>providers().find(p=>p.vendor===source()?.vendor)?.profiles
    ?.filter(p=>p.hasToken || p.baseUrl?.trim()) ?? []);
  function read() {
    config.set(null);
    reading=undefined;
    const s=source();
    // A model-only chat still shows the machine's configured profiles.
    // Listing them is independent of permission to switch to one.
    if (!s?.origin || !host.allowed(s,false)) return;
    try {reading={key:key(),request:host.read(s)};} catch {reading=undefined;}
  }
  function profile(id:string) {
    if (available() && source()?.profileId!==id && profiles().some(p=>p.id===id)) host.profile(source()!,id);
  }
  function canChoose(v:VendorName) {
    const s=source();
    if (!available() || !s || s.vendor===v || !vendors.includes(v)) return false;
    return vendorSelectable(host.machine(s),providers(),v).selectable;
  }
  const models=(v:VendorName)=>source()?host.models(source()!,v):[];
  const intent=signal<Choice|null>(null);
  const drafts=signal(new Map<string,Draft>());
  const draft=computed(()=>drafts().get(key()) ?? null);
  const choices=computed(()=>{
    const d=draft();
    return d?contextRows(models(d.vendor)):[];
  });
  // Send freezes the displayed choice across export, persistence and launch.
  // A retry with an existing request ID must replay the same arguments.
  const exporting=signal<{draft:Draft;model:string}|null>(null);
  const selectedModel=computed(()=>{
    const d=draft();
    if (!d || d.requestId) return d?.model;
    const frozen=exporting();
    if (frozen?.draft===d) return frozen.model;
    return modelOptionFor(choices(),d.model)?d.model:"default";
  });
  const error=signal("");
  const busy=signal(false);
  let writes:Promise<unknown>=Promise.resolve();
  let work:Promise<void>|undefined;
  let pending:{key:string;id:string;phase:"export"|"launch"|"input";timer:ReturnType<typeof setTimeout>}|undefined;
  function finish(reason="") {
    if (pending) clearTimeout(pending.timer);
    pending=undefined;
    exporting.set(null);
    busy.set(false);
    error.set(reason);
  }
  function wait(d:Draft,id:string,phase:"export"|"launch"|"input") {
    if (pending) clearTimeout(pending.timer);
    busy.set(true);
    pending={key:d.key,id,phase,timer:setTimeout(()=>finish(phase==="export"?session.branch.errorSourceSilent:labels.uncertain),60000)};
  }
  function put(d:Draft,remove=false) {
    drafts.update(prev=>{
      const next=new Map(prev);
      if (remove) next.delete(d.key); else next.set(d.key,d);
      return next;
    });
    const name=prefix+d.key;
    const task=writes.then(()=>remove?Storage.removeItem(name):Storage.setItem(name,JSON.stringify(d)));
    writes=task.catch(()=>{if (key()===d.key) error.set(session.rewind.saveFailed);});
    return task;
  }
  let view=0;
  let previous="";
  effect(()=>{
    const k=key();
    if (k===previous) return;
    previous=k;
    const current=++view;
    finish();
    intent.set(null);
    config.set(null);
    reading=undefined;
    if (!k) return;
    void writes.then(()=>Storage.getItem(prefix+k)).then(raw=>{
      if (!raw || current!==view || drafts().has(k)) return;
      const d=JSON.parse(raw) as Draft;
      if (d.source && host.key(d.source)===k && d.key===k && vendors.includes(d.vendor) && typeof d.text==="string" && typeof d.model==="string")
        drafts.update(prev=>new Map(prev).set(k,d));
    }).catch(()=>{if (current===view) error.set(labels.missing);});
  });
  function prepare(vendor:VendorName,model:string) {
    if (canChoose(vendor) && !draft() && !busy()) intent.set({key:key(),vendor,model});
  }
  function confirm() {
    const c=intent();
    if (!c || c.key!==key() || !canChoose(c.vendor) || draft() || busy()) return;
    intent.set(null);
    error.set("");
    const {origin,machineId,sessionId,vendor,cwd}=source()!;
    void put({...c,text:"",source:{origin,machineId,sessionId,vendor,cwd}});
  }
  function edit(text:string,model?:string) {
    const d=draft();
    if (!d || d.pending || busy()) return;
    void put({...d,text,model:d.requestId?d.model:model ?? d.model});
  }
  function cancel() {
    if (busy()) return;
    intent.set(null);
    const d=draft();
    if (d) void put(d,true);
    finish();
  }
  const valid=(d:Draft)=>draft()===d && d.key===key() && !!source() &&
    (d.target || d.requestId && source()?.suspension?.requestId===d.requestId
      ?host.allowed(source()!,true):canChoose(d.vendor));
  const canSend=()=>{
    const d=draft();
    return !!d && !busy() && !d.pending && !!d.text.trim() && valid(d);
  };
  function args(d:Draft) {
    const s=source()!;
    return {machineId:s.machineId,sourceSessionId:s.sessionId,vendor:d.vendor,model:d.model==="default"?undefined:d.model};
  }
  const failure=(e:unknown)=>finish(e instanceof Error?e.message:String(e));
  async function launch(d:Draft) {
    const current=view;
    const next={...d,requestId:d.requestId ?? host.id()};
    try {
      await put(next);
      if (current!==view) return;
      if (!valid(next)) return finish(labels.contextChanged);
      const s=source()!;
      wait(next,next.requestId,"launch");
      host.launch(s,{...args(next),requestId:next.requestId,cwd:s.cwd});
    } catch(e) {
      if (drafts().get(d.key)===next) void put(d);
      if (current===view) failure(e);
    }
  }
  async function deliver(d:Draft) {
    const current=view;
    const s=source()!;
    const next={...d,pending:host.id()};
    try {
      await put(next);
      if (current!==view || !valid(next)) throw Error(labels.contextChanged);
      const row=host.target(s,d.target!);
      if (!row || row.vendor!==d.vendor || row.cwd!==s.cwd || !host.allowed(row as Source,false))
        throw Error(labels.contextChanged);
      wait(next,next.pending,"input");
      host.input(row,d.text,next.pending);
    } catch(e) {
      if (drafts().get(d.key)===next) void put(d);
      if (current===view) failure(e);
    }
  }
  async function send() {
    const d=draft();
    if (!canSend() || !d) return;
    busy.set(true);
    error.set("");
    if (d.target) return deliver(d);
    if (d.requestId) return launch(d);
    const model=selectedModel()!;
    exporting.set({draft:d,model});
    try {wait(d,host.check(source()!,args({...d,model})),"export");}
    catch(e) {failure(e);}
  }
  function inspect() {
    const d=draft();
    if (d?.target && source()) host.inspect(source()!,d.target);
  }
  function prepareResend() {
    const d=draft();
    if (!d?.target || !d.pending || busy()) return;
    void put({...d,pending:undefined});
    error.set("");
  }
  function receive(origin:Origin,msg:Record<string,unknown>) {
    // Late receipts settle the original draft but must never initiate a send
    // or steal focus after a timeout or navigation to a different session.
    const receipt=msg.type==="session.inputAccepted";
    const created=msg.type==="session.lifecycle" && msg.change==="created";
    const id=receipt?msg.clientMsgId:msg.requestId;
    if ((receipt || created) && typeof id==="string" && id!==pending?.id) {
      const saved=[...drafts().values()].find(d=>(receipt?d.pending:d.requestId)===id &&
        d.source.origin===origin && d.key===host.key(d.source) &&
        (origin==="local" || d.source.machineId===msg.sourceMachineId));
      if (saved && receipt && saved.target===msg.sessionId) {
        void put(saved,true);
        return true;
      }
      if (saved && created && !saved.target) {
        const row=msg.summary as SessionSummary|undefined;
        if (row?.sessionId && row.sessionId===msg.sessionId && row.sessionId!==saved.source.sessionId &&
            row.machineId===saved.source.machineId && row.vendor===saved.vendor && row.cwd===saved.source.cwd &&
            !row.automated && !row.parentSessionId && host.add(origin,row))
          void put({...saved,target:row.sessionId});
      }
    }
    const s=source();
    if (!s || origin!==s.origin || (origin==="relay" && s.machineId!==msg.sourceMachineId)) return false;
    if (msg.type==="machine.providers.result" && reading?.key===key() && reading?.request===msg.requestId) {
      config.set({key:key(),rows:Array.isArray(msg.providers)?msg.providers:[]});
      reading=undefined;
      return true;
    }
    const p=pending,d=draft();
    const accepted=msg.type==="session.inputAccepted";
    if (!d || !p || p.key!==key() || p.id!==(accepted?msg.clientMsgId:msg.requestId)) return false;
    const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
    if (msg.type==="session.event" && event?.kind==="error") {
      if (p.phase==="input" && msg.sessionId!==d.target) return false;
      if (d.pending) void put({...d,pending:undefined});
      finish(event.data?.message || session.branch.errorNoReason);
      return true;
    }
    if (p.phase==="export" && msg.type==="session.branchExport.result" && msg.sessionId===s.sessionId &&
        msg.machineId===s.machineId) {
      if (!msg.seed || msg.error) finish(String(msg.error || session.branch.errorNoReason));
      else if (msg.deferInputSupported!==true || msg.providerSwitchSupported!==true) finish(labels.upgradeRequired);
      else if (!valid(d)) finish(labels.contextChanged);
      else {clearTimeout(p.timer);pending=undefined;work=launch({...d,model:selectedModel()!});}
      return true;
    }
    if (p.phase==="launch" && msg.type==="session.lifecycle" && msg.change==="created") {
      const row=msg.summary as SessionSummary|undefined;
      if (!row?.sessionId || row.sessionId!==msg.sessionId || row.sessionId===s.sessionId ||
          row.machineId!==s.machineId || row.cwd!==s.cwd || row.vendor!==d.vendor || row.automated || row.parentSessionId)
        return false;
      if (!host.add(origin,row)) finish(labels.contextChanged);
      else {
        clearTimeout(p.timer);
        pending=undefined;
        work=deliver({...d,target:row.sessionId});
      }
      return false;
    }
    if (p.phase==="input" && accepted && msg.sessionId===d.target) {
      finish();
      void put(d,true);
      host.inspect(s,d.target!);
      return true;
    }
    return false;
  }
  return {available,canChoose,models,choices,selectedModel,profiles,read,profile,prepare,confirm,intent,draft,busy,error,edit,cancel,
    canSend,send,inspect,prepareResend,receive,settled:async()=>{await work;await writes;}};
}
