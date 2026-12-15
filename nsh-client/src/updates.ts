import { openUrl, signal } from "nsh";
import { checkForUpdate, downloadUpdate, installAndRestart, type AppUpdate } from "nsh/updater";
import { advanceEstimate, startEstimate, STALL_TICK_MS } from "../../packages/client/src/platform/updateProgress";

export const UPDATE_INTERVAL=60*60*1000;
const native={
  check:checkForUpdate,download:downloadUpdate,install:installAndRestart,
  open:async(url:string)=>(await openUrl(url)).opened,
};
const reason=(error:unknown)=>error instanceof Error?error.message||error.name:String(error);

// NSH downloads the result of its last check. Settings and the launch banner
// must share the same check/install lock and the same version on screen.
export function createUpdates(auto:()=>boolean,optIn:()=>void,host=native) {
  const release=signal<AppUpdate|null>(null);
  const checking=signal(false);
  const checked=signal(false);
  const failure=signal("");
  const dismissedFailure=signal(false);
  const dismissed=signal("");
  const phase=signal<"idle"|"downloading"|"installing"|"cancelled"|"failed">("idle");
  const estimate=signal(startEstimate(0));
  const manualFailure=signal("");
  const installError=signal("");
  let abort:AbortController|undefined;
  let launched=false;
  const installing=()=>phase()==="downloading" || phase()==="installing";
  const busy=()=>checking() || installing();

  async function manual(){
    const offer=release();
    if(!offer) return;
    manualFailure.set("");
    try {
      if(/^https?:\/\//i.test(offer.url) && await host.open(offer.url)) return;
    } catch { /* Leave the link available to copy. */ }
    if(offer===release()) manualFailure.set(offer.url);
  }
  async function install(always=false) {
    if(busy() || !release()?.canInstall) return;
    const controller=new AbortController();
    abort=controller;
    phase.set("downloading");
    manualFailure.set("");
    estimate.set(startEstimate(Date.now()));
    const timer=setInterval(()=>{
      const state=estimate(),now=Date.now();
      if(phase()==="downloading" && now-state.windowStart>=STALL_TICK_MS)
        estimate.set(advanceEstimate(state,state.downloaded,state.total,now));
    },STALL_TICK_MS);
    try {
      if(always) optIn();
      await host.download(p=>{
        if(abort===controller && !controller.signal.aborted)
          estimate.set(advanceEstimate(estimate(),p.received,p.total??null,Date.now()));
      },{signal:controller.signal});
      if(controller.signal.aborted) { phase.set("cancelled");return; }
      abort=undefined;
      phase.set("installing");
      await host.install();
    } catch(error) {
      installError.set(reason(error));
      phase.set(controller.signal.aborted?"cancelled":"failed");
    } finally {
      abort=undefined;
      clearInterval(timer);
    }
  }
  async function check(source:"launch"|"timer"|"manual"){
    if(busy()) return;
    const atLaunch=source==="launch" && !launched && auto();
    if(source==="launch") launched=true;
    checking.set(true);
    const started=Date.now();
    try {
      const next=await host.check();
      failure.set("");
      dismissedFailure.set(false);
      if(next?.version!==release()?.version) {
        phase.set("idle");
        manualFailure.set("");
      }
      release.set(next);
      if(source==="manual") dismissed.set("");
    } catch(error) {
      failure.set(reason(error));
      return;
    } finally {
      checked.set(true);
      checking.set(false);
    }
    if(atLaunch && auto() && Date.now()-started<UPDATE_INTERVAL) void install();
  }
  return {release,checking,checked,failure,manualFailure,phase,estimate,installError,auto,installing,busy,
    visible:()=>release()?dismissed()!==release()?.version:!!failure()&&!dismissedFailure(),
    dismiss:()=>release()?dismissed.set(release()!.version):dismissedFailure.set(true),
    check,install,manual,cancel:()=>abort?.abort()};
}
