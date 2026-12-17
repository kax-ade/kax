import { computed, signal } from "nsh";
import { daemonVersionSkew, engineBuildSkew, isUnresponsive, restartCost } from "../../packages/client/src/daemon/status";
import type { DaemonStatus } from "../../packages/client/src/platform/localDaemon";
import type { BuildStamp } from "../../packages/client/src/platform/buildVersion";
import { connection } from "../../packages/client/src/i18n/catalogs/en/connection";

type Status=DaemonStatus & {appBuild:BuildStamp|null;appVersion:string;receipt?:string;mirrorEnabled?:boolean;isDev?:boolean};
type Order="stop"|"restart";
type Action="status"|"start"|Order|"mirror-on"|"mirror-off"|"reveal-log"|"logs";
type Read=(action:Action,receipt:string|null)=>Promise<string>;
const down=connection.daemonStopped;
const update=connection.daemonUpdate;
const stale=connection.staleEngine;

export function settingsCost(count?:number,update=connection.daemonUpdate) {
  return count===undefined?update.confirmUnknown:count===0?update.confirmNone:
    count===1?update.confirmSessions_one:update.confirmSessions_other.replace("{{count}}",String(count));
}

function describe(status:Status|null) {
  if (!status) return null;
  if (status.state!=="running") {
    const stuck=isUnresponsive(status);
    return {id:"down",title:status.state==="starting"?down.starting:stuck?down.titleUnresponsive:status.state==="failed"?down.titleFailed:down.title,
      body:stuck?down.bodyUnresponsive:status.error?.message || down.body,
      action:stuck && status.receipt?"restart":status.state==="stopped" && status.canStart && !status.error?"start":null,
      confirm:down.confirmRestart};
  }
  const skew=daemonVersionSkew(status,status.appVersion);
  const build=engineBuildSkew(status,status.appBuild);
  if (!skew && !build) return null;
  const count=status.info?.activeSessions;
  const cost=skew?restartCost(skew):count===undefined?{kind:"unknown"}:count?{kind:"known"}:{kind:"none"};
  return {id:"boot:"+status.info?.nonce,action:status.receipt?"restart":null,
    title:skew?update.title:stale.title,
    body:skew?update.body.replace("{{actual}}",()=>skew.actual).replace("{{expected}}",()=>skew.expected):
      stale.body.replace("{{engineCommit}}",()=>build!.engineCommit)
        .replace("{{engineDate}}",build!.engineCommittedAt.slice(0,10)).replace("{{appCommit}}",()=>build!.appCommit),
    confirm:cost.kind==="unknown"?update.confirmUnknown:cost.kind==="none"?update.confirmNone:
      count===1?update.confirmSessions_one:update.confirmSessions_other.replace("{{count}}",String(count))};
}

export function engineControl(read:Read,reconnect:()=>Promise<void>,managed:()=>boolean=()=>true) {
  const status=signal<Status|null>(null);
  const dismissed=signal("");
  const confirming=signal("");
  const order=signal<{action:Order;receipt:string}|null>(null);
  const pending=()=>order()?.receipt===status()?.receipt?order()?.action??null:null;
  const started=signal<{nonce:string;mirror?:boolean}|null>(null);
  const ours=()=>!!started()?.nonce && started()?.nonce===status()?.info?.nonce;
  const mirrorMessage=(labels=connection.daemonControls)=>{
    const next=status()?.mirrorEnabled;
    if (status()?.state!=="running") return next?labels.mirrorNextOn:labels.mirrorNextOff;
    if (!ours() || started()?.mirror===undefined) return next?labels.mirrorForeignOn:labels.mirrorForeignOff;
    if (next!==started()?.mirror) return next?labels.mirrorPendingOn:labels.mirrorPendingOff;
    return next?labels.mirrorLiveOn:labels.mirrorLiveOff;
  };
  const busy=signal<Action|null>(null);
  const checking=signal(false);
  const failure=signal("");
  const notice=computed(()=>describe(status()));
  const visible=()=>notice() && notice()?.id!==dismissed();
  const confirm=()=>!!confirming() && confirming()===status()?.receipt;
  let waiting=false;
  let probeFailed=false;
  let bootChecked=false;
  let polling:Promise<void>|null=null;
  async function run(action:Action,allowDismissed=false,settings=false) {
    if (busy() || !managed()) return;
    const receipt=status()?.receipt;
    const destructive=action==="stop" || action==="restart";
    const permitted=()=>managed() && (settings ?
      (destructive?!!receipt && status()?.state==="running" && pending()===action:
       action!=="start" || notice()?.action==="start") :
      action===notice()?.action && (visible() || (allowDismissed && notice()?.id==="down")));
    if (action!=="status" && !permitted()) return;
    if (action==="restart" && !settings && (!receipt || !confirm())) return;
    if (action!=="status") busy.set(action);
    if (action!=="status") {confirming.set("");failure.set("");}
    try {
      if (action!=="status" && polling) {
        await polling;
        if (!permitted() || (destructive && status()?.receipt!==receipt)) return;
      }
      if (action!=="status") order.set(null);
      const response=JSON.parse(await read(action,destructive?receipt!:null));
      if (action==="reveal-log") return;
      if (action==="mirror-on" || action==="mirror-off") {
        status.update(s=>s?{...s,mirrorEnabled:response.enabled}:s);
        return;
      }
      const next=response as Status;
      if (probeFailed || next.info?.nonce!==status()?.info?.nonce ||
          (next.state==="running" && status()?.state!=="running")) failure.set("");
      probeFailed=false;
      if (next.receipt!==receipt) {confirming.set("");order.set(null);}
      if (next.state==="running" && dismissed()==="down") dismissed.set("");
      if ((action==="start" || action==="restart") && next.canStop && next.info?.nonce) {
        started.set({nonce:next.info.nonce,mirror:next.mirrorEnabled});
      }
      status.set(next);
      if (action!=="status") waiting=action!=="stop";
      if (next.state==="running" && waiting) {
        waiting=false;
        await reconnect();
      } else if (next.state!=="starting") waiting=false;
    } catch (err) {
      probeFailed=action==="status";
      confirming.set("");
      order.set(null);
      failure.set(err instanceof Error?err.message:String(err));
      if (action!=="status") {
        try {
          const fresh=JSON.parse(await read("status",null)) as Status;
          status.set(fresh);
        } catch { /* Keep the original error and last known state. */ }
      }
    } finally {if (action!=="status") busy.set(null);}
  }
  function poll() {
    if (!polling) polling=run("status").finally(()=>{polling=null;});
    return polling;
  }
  // This is a first-probe action, never a supervisor. A user stopping the
  // engine later must not cause the next status poll to launch it again.
  async function boot(eligible:()=>boolean) {
    if (bootChecked || !eligible()) return;
    bootChecked=true;
    checking.set(true);
    try {
      await poll();
      if (!eligible() || busy() || failure()) return;
      if (status()?.state==="starting") waiting=true;
      if (notice()?.action==="start") await run("start",true);
    } finally {checking.set(false);}
  }
  function manage(action:Order) {
    const receipt=status()?.receipt;
    if (!receipt || !managed() || busy() || status()?.state!=="running") return;
    if (pending()===action) return run(action,false,true);
    confirming.set("");
    order.set({receipt,action});
  }
  return {status,busy,checking,notice,visible,confirm,failure,poll,boot,manage,pending,mirrorMessage,ours,
    logs:async()=>JSON.parse(await read("logs",null)) as string[],
    cancelOrder:()=>order.set(null),
    setMirror:(enabled:boolean)=>run(enabled?"mirror-on":"mirror-off",false,true),
    revealLog:()=>run("reveal-log",false,true),
    startIfStopped:()=>run("start",true),
    dismiss:()=>{if (!busy()){dismissed.set(notice()?.id ?? "");confirming.set("");failure.set("");}},
    cancel:()=>confirming.set(""),
    perform:(fromPanel=false)=>{
      if (busy() || (!visible() && !(fromPanel && notice()?.id==="down"))) return;
      if (notice()?.action==="start") return run("start");
      if (notice()?.action!=="restart") return;
      if (confirm()) return run("restart",fromPanel);
      confirming.set(status()?.receipt ?? "");
    }};
}
