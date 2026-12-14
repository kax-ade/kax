import { computed, effect, signal } from "nsh";
import { bindingState } from "../../packages/client/src/daemon/enrolment";
import type { engineControl } from "./engine";
import type { SharedWorkspace } from "./projects";

export function machineEnrollment(options:{
  engine:ReturnType<typeof engineControl>;
  target:()=>{account:string|null;url:string|null;workspace?:SharedWorkspace;online:boolean;custom:boolean};
  navigation:()=>number;
  add:(account:string,url:string,id:string|null,trust:boolean,key:string|null)=>Promise<string>;
  refresh:()=>Promise<void>;
  draft:(id:string)=>void;
}) {
  const {engine,target}=options;
  const busy=signal(false);
  const error=signal("");
  const consent=signal("");
  const scope=computed(()=>{
    const {account,url,workspace:w,online,custom}=target();
    if (!account || !url || !w?.workspaceId || custom || w.trustUnknown!==false ||
        (w.pinnedPrivate && w.trustMode!=="private")) return "";
    return JSON.stringify([account,url,w.workspaceId,w.trustMode,online]);
  });
  const offline=()=>!target().online;
  const trusted=()=>target().workspace?.trustMode!=="private";
  const checked=()=>!!scope() && scope()===consent();
  const visible=()=>{
    const status=engine.status();
    const {url,workspace}=target();
    return !!scope() && !!status?.configuredBindings &&
      bindingState(status,{relayUrl:url!,workspaceId:workspace!.workspaceId})==="unbound";
  };
  let revision=0;
  effect(()=>{
    scope();
    revision++;
    consent.set("");
    error.set("");
  });
  const blocked=()=>busy() || !!engine.busy() || offline() || (trusted() && !checked());
  async function enroll(account:string,url:string,workspace:string|null,trust:boolean,key:string|null) {
    if (busy() || engine.busy() || offline() || target().custom || target().account!==account || target().url!==url)
      throw Error("Connect to the server and local engine before adding a machine.");
    busy.set(true);
    try {
      const id=await options.add(account,url,workspace,trust,key);
      await engine.poll();
      // Setup belongs to the machine. Only navigation belongs to the original screen.
      if (!target().custom && engine.status()?.state==="stopped" && engine.status()?.canStart) {
        await engine.startIfStopped();
      }
      if (!offline() && target().account===account && target().url===url) await options.refresh();
      return id;
    } finally {
      busy.set(false);
    }
  }
  async function add(openDraft=true) {
    if (!visible() || blocked()) return;
    const {account,url,workspace}=target();
    const key=scope(), epoch=revision, nav=options.navigation();
    const current=()=>epoch===revision && scope()===key;
    error.set("");
    try {
      const id=await enroll(account!,url!,workspace!.workspaceId,trusted(),null);
      if (openDraft && current() && nav===options.navigation()) options.draft(id);
    } catch (err) {
      if (current()) error.set(err instanceof Error?err.message:String(err));
    }
  }
  return {visible,blocked,offline,trusted,checked,busy,error,add,
    redeem:(account:string,url:string,key:string,trust:boolean)=>enroll(account,url,null,trust,key),
    toggle:()=>{if (!offline() && !busy()) consent.set(checked()?"":scope());}};
}
