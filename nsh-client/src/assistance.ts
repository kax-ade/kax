import { computed, effect, signal } from "nsh";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import { machine } from "../../packages/client/src/i18n/catalogs/en/machine";
import { MachinePromptEnhancementResult, PromptEnhanceResult, type MachinePromptEnhancementResultMsg as Snapshot,
  type PromptEnhancementSettingsMsg as Settings } from "../../packages/protocol/src/prompt-enhance";

export type Host={origin:"local"|"relay";machineId:string};
type Target=Host & {identity:string;context:string;blocked:boolean;busy:boolean};
type SettingsRequest={id:string;write:boolean;timer:ReturnType<typeof setTimeout>};
type Review={plan:string;revision:number;request:string;identity:string};
type Attempt={previous?:Review;feedback?:string};
type Job={route:Host;key:string;id:string;original:string;identity:string;attempt?:Attempt;timer:ReturnType<typeof setTimeout>};
const l=session.planReview;
const e=session.enhance;
const settingsLabels=machine.promptEnhancement;

export function promptAssistance(env:{
  key:(host:Host)=>string;
  online:(host:Host)=>boolean;
  target:()=>Target|null;
  text:()=>string;
  replace:(text:string)=>void;
  send:(host:Host,action:object)=>string;
}) {
  const snapshots=signal(new Map<string,Snapshot>());
  const waiting=signal(new Map<string,SettingsRequest>());
  const errors=signal(new Map<string,string>());
  function snapshot(host:Host) {return snapshots().get(env.key(host));}
  const current=computed(()=>{const t=env.target();return t?snapshot(t):undefined;});
  function finishSettings(key:string,message="") {
    const pending=waiting().get(key);
    if (pending) clearTimeout(pending.timer);
    waiting.update(prev=>{const next=new Map(prev);next.delete(key);return next;});
    errors.update(prev=>new Map(prev).set(key,message));
  }
  function read(host:Host,settings?:Settings,version?:string) {
    const key=env.key(host);
    const prior=waiting().get(key);
    if (prior?.write || (prior && !settings)) return;
    finishSettings(key);
    try {
      if (!env.online(host)) throw Error(settingsLabels.unsupported);
      const id=env.send(host,{settings,version});
      const timer=setTimeout(()=>finishSettings(key,settingsLabels.unsupported),12000);
      waiting.update(prev=>new Map(prev).set(key,{id,write:!!settings,timer}));
    } catch(err) {finishSettings(key,String(err));}
  }
  const armed=signal(false);
  const notice=signal("");
  const review=signal<Review|null>(null);
  const retry=signal<Attempt|null>(null);
  const job=signal<Job|null>(null);
  const original=signal<{text:string;rewrite:string;identity:string}|null>(null);
  const identity=()=>{
    const t=env.target();
    return t?JSON.stringify([env.key(t),t.identity,current()?.version]):"";
  };
  const offered=()=>!!current()?.ready && !env.target()?.blocked;
  const routeKey=computed(()=>{
    const target=env.target();
    return target && env.online(target)?env.key(target):"";
  });
  function watch() {
    let prior="";
    effect(()=>{
      const key=routeKey();
      if (key===prior) return;
      prior=key;
      const t=env.target();
      if (key && t) read(t);
    });
    effect(()=>()=>{cancel();original.set(null);});
  }
  const unavailable=()=>{
    const t=env.target();
    return !t || t.blocked || t.busy?l.cannotSend:!current()?.planReview?l.unavailable:"";
  };
  function dismissJob(cancel=false) {
    const run=job();
    if (!run) return;
    clearTimeout(run.timer);
    job.set(null);
    if (cancel && run.key===env.key(run.route)) {
      try {env.send(run.route,{cancel:run.id});} catch { /* The original host disconnected. */ }
    }
  }
  function cancel() {
    dismissJob(true);
    armed.set(false);
    review.set(null);
    retry.set(null);
    notice.set("");
  }
  function toggle() {
    if (armed()) return cancel();
    if (job()) return;
    armed.set(true);
    notice.set(unavailable() || l.armed);
  }
  function changed() {
    dismissJob(true);
    review.set(null);
    retry.set(null);
    notice.set(armed()?l.changed:e.changed);
  }
  function start(attempt?:Attempt) {
    if (job()) return;
    const t=env.target();
    const base=env.text();
    const capability=current();
    if (attempt && unavailable()) {notice.set(unavailable());return;}
    if (!t || !capability || t.blocked || (!attempt && !offered())) return;
    if (!base.trim() || (attempt && base.trimStart().startsWith("/"))) {
      if (attempt) notice.set(l.needsTask);
      return;
    }
    original.set(null);
    review.set(null);
    retry.set(null);
    notice.set("");
    const previous=attempt?.previous;
    const prior=previous && previous.request===base && previous.identity===identity()?previous:null;
    const draft=prior?base+"\n\nPrevious unapproved plan:\n"+prior.plan+"\n\nRequested revision:\n"+attempt?.feedback:base;
    try {
      const id=env.send(t,{draft,context:t.context.slice(0,2000),purpose:attempt?"plan":undefined,
        version:attempt?capability.version:undefined});
      const timer=setTimeout(()=>{
        if (job()?.id!==id) return;
        dismissJob(true);
        notice.set(e.timeout);
        if (attempt) retry.set(attempt);
      },135000);
      job.set({route:t,key:env.key(t),id,identity:identity(),original:base,attempt:prior?attempt:attempt?{}:undefined,timer});
    } catch(err) {
      notice.set(String(err));
      if (attempt) retry.set(attempt);
    }
  }

  function receive(origin:Host["origin"],msg:Record<string,unknown>) {
    if (msg.type==="session.event" && msg.sessionId==="vcs" && typeof msg.requestId==="string") {
      const event=msg.event as {kind:string;data?:{message:string}};
      if (event?.kind!=="error") return false;
      for (const [key,p] of waiting()) {
        const [transport,machineId]=JSON.parse(key);
        if (p.id===msg.requestId && origin===transport && (origin==="local" || machineId===msg.sourceMachineId)) {
          finishSettings(key,event.data?.message || settingsLabels.unsupported);
          return true;
        }
      }
      return false;
    }
    if (msg.type!=="machine.promptEnhancement.result" && msg.type!=="prompt.enhance.result") return false;
    if (typeof msg.machineId!=="string" || (origin==="relay" && msg.sourceMachineId!==msg.machineId)) return true;
    const route={origin,machineId:msg.machineId};
    const key=env.key(route);
    if (msg.type==="machine.promptEnhancement.result") {
      const parsed=MachinePromptEnhancementResult.safeParse(msg);
      if (!parsed.success || (msg.requestId && waiting().get(key)?.id!==msg.requestId)) return true;
      snapshots.update(prev=>new Map(prev).set(key,parsed.data));
      if (msg.requestId) finishSettings(key);
      return true;
    }
    const run=job();
    if (!run || run.key!==key || run.id!==msg.requestId) return true;
    dismissJob();
    const t=env.target();
    if (!t || t.blocked || identity()!==run.identity || env.text()!==run.original || (run.attempt && unavailable())) {
      changed();
      return true;
    }
    const parsed=PromptEnhanceResult.safeParse(msg);
    const result=parsed.success?parsed.data:null;
    if (result?.outcome==="cancelled") {cancel();return true;}
    const settings=current()?.settings;
    if (result?.outcome!=="ok" || !result.text?.trim() || (run.attempt?
      result.purpose!=="plan" || result.truncated || !result.vendor ||
        result.vendor!==settings?.vendor || result.model!==settings?.model : result.purpose!==undefined)) {
      notice.set(result?.error?.message || (run.attempt?l.noPlan:e.empty));
      if (run.attempt) {retry.set(run.attempt);read(t);}
    } else if (run.attempt) {
      review.set({request:run.original,identity:run.identity,plan:result.text,revision:(run.attempt.previous?.revision ?? 0)+1});
    } else {
      env.replace(result.text);
      original.set({text:run.original,rewrite:result.text,identity:run.identity});
      notice.set(result.truncated?e.truncated.replace("{{count}}","20000"):e.done);
    }
    return true;
  }
  function approve(dispatch:(text:string)=>void) {
    const plan=review();
    if (!plan) return;
    if (unavailable() || identity()!==plan.identity || plan.request!==env.text()) return changed();
    cancel();
    dispatch(plan.request+"\n\nApproved plan (revision "+plan.revision+"):\n"+plan.plan);
  }
  function intercept() {
    if (!armed()) return false;
    if (!job() && !review()) start(retry() ?? {});
    return true;
  }
  function undo() {
    const old=original();
    if (old && old.identity===identity() && old.rewrite===env.text()) env.replace(old.text);
    original.set(null);
    notice.set("");
  }
  let destination:string|undefined;
  effect(()=>{
    const t=env.target();
    const next=t?JSON.stringify([env.key(t),t.identity]):"";
    const moved=destination!==undefined && destination!==next;
    destination=next;
    if (moved) cancel();
    const run=job();
    const plan=review();
    if ((run && (run.identity!==identity() || env.target()?.blocked || run.original!==env.text() ||
        (run.attempt && unavailable()))) ||
        (plan && (plan.request!==env.text() || plan.identity!==identity() || unavailable()))) changed();
    const old=original();
    if (old && (env.text()!==old.rewrite || old.identity!==identity())) {
      original.set(null);
      notice.set("");
    }
  });
  // Arming, a failed attempt and a plain rewrite all leave the prompt editable.
  const planLocked=()=>!!job()?.attempt || !!review();
  return {watch,read,snapshot,current,receive,planLocked,waiting:(t:Host)=>waiting().get(env.key(t)),
    error:(t:Host)=>errors().get(env.key(t)),armed,toggle,review,notice,retry,job,offered,unavailable,
    enhance:()=>start(),cancel,intercept,undo,original,approve,revise:(feedback:string)=>{
      const previous=review();
      if (previous && feedback.trim()) start({previous,feedback});
    }};
}
