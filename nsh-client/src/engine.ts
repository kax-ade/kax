import { computed, signal } from "nsh";
import { daemonVersionSkew, engineBuildSkew, isUnresponsive, restartCost } from "../../packages/client/src/daemon/status";
import type { DaemonStatus } from "../../packages/client/src/platform/localDaemon";
import type { BuildStamp } from "../../packages/client/src/platform/buildVersion";
import { connection } from "../../packages/client/src/i18n/catalogs/en/connection";

type Status=DaemonStatus & {appBuild:BuildStamp|null;appVersion:string;receipt?:string};
type Action="status"|"start"|"restart";
type Read=(action:Action,receipt:string|null)=>Promise<string>;
const down=connection.daemonStopped;
const update=connection.daemonUpdate;
const stale=connection.staleEngine;

function describe(status:Status|null) {
  if (!status) return null;
  if (status.state!=="running") {
    const stuck=isUnresponsive(status);
    return {id:"down",title:status.state==="starting"?down.starting:stuck?down.titleUnresponsive:status.state==="failed"?down.titleFailed:down.title,
      body:stuck?down.bodyUnresponsive:status.error?.message || down.body,
      action:stuck && status.receipt?"restart":status.state==="stopped" && status.canStart?"start":null,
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

export function engineControl(read:Read,reconnect:()=>Promise<void>) {
  const status=signal<Status|null>(null);
  const dismissed=signal("");
  const confirming=signal("");
  const busy=signal<Action|null>(null);
  const failure=signal("");
  const notice=computed(()=>describe(status()));
  const visible=()=>notice() && notice()?.id!==dismissed();
  const confirm=()=>!!confirming() && confirming()===status()?.receipt;
  let waiting=false;
  let polling:Promise<void>|null=null;
  async function run(action:Action,allowDismissedStart=false) {
    if (busy()) return;
    const receipt=status()?.receipt;
    const permitted=()=>action===notice()?.action && (visible() || (allowDismissedStart && action==="start"));
    if (action!=="status" && !permitted()) return;
    if (action==="restart" && (!receipt || !confirm())) return;
    if (action!=="status") busy.set(action);
    if (action!=="status") {confirming.set("");failure.set("");}
    try {
      if (action!=="status" && polling) {
        await polling;
        if (!permitted() || status()?.receipt!==receipt) return;
      }
      const next=JSON.parse(await read(action,action==="restart"?receipt!:null)) as Status;
      if (next.receipt!==receipt) confirming.set("");
      if (next.state==="running" && dismissed()==="down") dismissed.set("");
      status.set(next);
      if (action!=="status") waiting=true;
      if (next.state==="running" && waiting) {
        waiting=false;
        await reconnect();
      } else if (next.state!=="starting") waiting=false;
    } catch (err) {
      confirming.set("");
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
  return {status,busy,notice,visible,confirm,failure,poll,
    startIfStopped:()=>run("start",true),
    dismiss:()=>{if (!busy()){dismissed.set(notice()?.id ?? "");confirming.set("");failure.set("");}},
    cancel:()=>confirming.set(""),
    perform:()=>{
      if (busy() || !visible()) return;
      if (notice()?.action==="start") return run("start");
      if (notice()?.action!=="restart") return;
      if (confirm()) return run("restart");
      confirming.set(status()?.receipt ?? "");
    }};
}
