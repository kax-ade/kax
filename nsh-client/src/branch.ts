import { batch, computed, effect, signal } from "nsh";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import type { BranchPoint } from "../../packages/protocol/src/branch";
import type { MachineModel, SessionSummary, TranscriptEntry } from "./types";
import { contextRows } from "../../packages/client/src/components/modelIdentity";
import { modelOptionFor } from "../../packages/client/src/components/modelOptions";
import { resolveModelId } from "./models";

type Origin = "local" | "relay";
type Target = {origin:Origin; machineId:string; name:string; capabilities:string[]};
type Intent = {source:SessionSummary; at?:BranchPoint; unresolved:boolean; context:string};
const labels = session.branch;

export function branchState(host:{
  active:()=>SessionSummary|null;
  context:()=>string;
  online:(origin:Origin,id:string)=>boolean;
  targets:()=>Target[];
  folders:(origin:Origin,id:string)=>string[];
  modelsFor:(origin:Origin,id:string,vendor:string)=>MachineModel[];
  send:(origin:Origin,args:object,exporting:boolean)=>string;
  created:(origin:Origin,summary:SessionSummary)=>boolean;
}) {
  const intent = signal<Intent|null>(null);
  const busy = signal(false);
  const error = signal("");
  const machine = signal("");
  const vendor = signal("");
  const model = signal("");
  const cwd = signal("");
  const followUp = signal("");
  const targets = computed(host.targets);
  const target = computed(()=>targets().find(t=>t.machineId === machine()));
  const source = () => intent()?.source;
  const same = () => machine() === source()?.machineId && target()?.origin === source()?.origin;
  const available = () => ["codex","claude"].includes(host.active()?.vendor ?? "");
  const selectable = (v:string) => {
    const t = target();
    return !!t && (!t.capabilities.length || t.capabilities.includes(v));
  };
  const folders = computed(()=>{
    const t = target();
    if (!t) return [];
    const paths = host.folders(t.origin,t.machineId);
    if (same() && source()?.cwd) paths.unshift(source()!.cwd);
    return [...new Set(paths)];
  });
  const models = computed(()=>{
    const t = target();
    return t ? contextRows(host.modelsFor(t.origin,t.machineId,vendor())) : [];
  });
  const resolvedId = () => resolveModelId(models(),model());
  const resolved = () => modelOptionFor(models(),resolvedId());
  const sourceOnline = () => !!source()?.origin && host.online(source()!.origin!,source()!.machineId);
  const valid = () => sourceOnline() && !intent()?.unresolved && selectable(vendor()) && !!cwd().trim() &&
    (!folders().length || folders().includes(cwd()));
  const method = () => {
    if (!same()) return labels.methodSeededMachine;
    const native = vendor() === source()?.vendor && (vendor() !== "claude" || cwd() === source()?.cwd);
    return (native ? labels.methodFork : labels.methodSeeded).replace("{{vendor}}",vendor());
  };

  function pickVendor(v:string) {
    if (busy()) return;
    vendor.set(v);
    model.set(v === source()?.vendor ? source()?.model || "default" : "default");
  }
  function pickMachine(id:string) {
    if (busy()) return;
    machine.set(id);
    cwd.set(same() ? source()!.cwd : "");
  }
  function open(entry?:TranscriptEntry) {
    const s = host.active();
    if (busy() || !s?.origin || !available()) return;
    const at = entry?.branchPoint;
    const unresolved = !!entry && (!at || at.space !== "live" || at.side !== entry.kind || !Number.isSafeInteger(at.seq) || at.seq < 0);
    intent.set({source:s,at,unresolved,context:host.context()});
    pickVendor(s.vendor);
    pickMachine((targets().find(t=>t.machineId === s.machineId && t.origin === s.origin) ?? targets()[0])?.machineId ?? "");
    followUp.set(entry?.kind === "user" ? entry.text : "");
    error.set(unresolved ? labels.unresolvable : "");
  }

  type Request = {origin:Origin; machine:string; id:string; timer:ReturnType<typeof setTimeout>;
    afterExport?: (seed:unknown)=>void};
  let pending:Request|null = null;
  function finish(reason?:string) {
    if (pending) clearTimeout(pending.timer);
    pending = null;
    batch(()=>{
      busy.set(false);
      if (reason) error.set(labels.failed.replace("{{reason}}",()=>reason));
      else {
        error.set("");
        intent.set(null);
        followUp.set("");
      }
    });
  }
  function current(i:Intent) {
    const s = host.active();
    return i.context === host.context() && s?.sessionId === i.source.sessionId &&
      s.machineId === i.source.machineId && s.origin === i.source.origin;
  }
  effect(()=>{
    const i = intent();
    if (i && !current(i)) finish();
    else if (i && busy() && pending && !host.online(pending.origin,pending.machine))
      finish(pending.afterExport ? labels.errorSourceOffline : labels.errorTargetOffline);
  });
  function dispatch(origin:Origin,id:string,args:object,afterExport?:(seed:unknown)=>void) {
    try {
      const request = host.send(origin,args,!!afterExport);
      pending = {origin,machine:id,id:request,afterExport,timer:setTimeout(()=>
        finish(afterExport ? labels.errorSourceSilent : labels.errorTargetSilent),60000)};
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
    }
  }

  function submit() {
    const i = intent();
    const t = target();
    if (busy() || !i?.source.origin || !t || !current(i) || !valid()) return;
    const s = i.source;
    const args = {sourceSessionId:s.sessionId,at:i.at,vendor:vendor(),
      model:resolvedId() === "default" ? undefined : resolvedId()};
    const destination = { ...args, machineId:t.machineId,
      cwd:same() && s.cwd === cwd() ? undefined : cwd().trim(),
      followUp:followUp().trim() ? followUp() : undefined };
    error.set("");
    if (same()) dispatch(t.origin,t.machineId,destination);
    else dispatch(i.source.origin,s.machineId,{...args,machineId:s.machineId},seed=>{
      if (!current(i) || !valid() || t.origin !== target()?.origin || t.machineId !== machine()) {
        finish(labels.errorTargetOffline);
        return;
      }
      dispatch(t.origin,t.machineId,{...destination,sourceMachineId:s.machineId,seed});
    });
    busy.set(!!pending);
  }

  function receive(origin:Origin,msg:Record<string,unknown>) {
    const p = pending;
    const i = intent();
    if (!p || !i || msg.requestId !== p.id || p.origin !== origin ||
      (origin === "relay" && p.machine !== msg.sourceMachineId)) return false;
    if (!current(i)) { finish(); return false; }
    const event = msg.event as {kind?:string;data?:{message?:string}}|undefined;
    if (msg.type === "session.event" && event?.kind === "error") {
      finish(event.data?.message || labels.errorNoReason);
      return true;
    }
    if (p.afterExport) {
      if (msg.type !== "session.branchExport.result" || msg.sessionId !== i.source.sessionId ||
        msg.machineId !== p.machine) return false;
      clearTimeout(p.timer);
      pending = null;
      if (msg.error || !msg.seed) finish(String(msg.error || labels.errorNoReason));
      else p.afterExport(msg.seed);
      return true;
    }
    if (msg.type === "session.lifecycle" && msg.change === "created") {
      const row = msg.summary as SessionSummary|undefined;
      if (!row?.sessionId || row.sessionId !== msg.sessionId || row.machineId !== p.machine ||
        row.sessionId === i.source.sessionId || row.parentSessionId || row.automated) return false;
      if (host.created(origin,row)) finish();
      else {
        finish("Another machine reported the same chat ID.");
        return true;
      }
    }
    // Leave lifecycle events to the normal roster refresh path too.
    return false;
  }
  return {intent,available,targets,target,selectable,models,resolved,resolvedId,folders,same,valid,method,sourceOnline,
    open,pickVendor,pickMachine,submit,receive,close:()=>{if (!busy()) finish();},
    vendor,model,cwd,followUp,busy,error};
}
