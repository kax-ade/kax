import { godotDiagnostics } from "./pluginConfig";
import { cleanup, signal } from "nsh";
import { MachineProvidersResult, type MachineProvidersResultMsg } from "../../packages/protocol/src/events";
import { MachineNodeResult, type NodeRuntimeResolutionMsg } from "../../packages/protocol/src/node-runtime";
import { stillSettling } from "../../packages/client/src/components/home/environmentChecks";
import type { KaxStore } from "./store";
import type { VendorName } from "./types";
import { vendors } from "./providerFork";

// Unlike the network check, these local reads can be repeated while a CLI's
// version or login probe settles. Never repeat the probe itself on a timer.
export function homeDiagnostics(store:KaxStore, machine:()=>string|undefined, scope:()=>string) {
  const node=signal<NodeRuntimeResolutionMsg|undefined>(undefined);
  const providers=signal<MachineProvidersResultMsg["providers"]|undefined>(undefined);
  const godot=godotDiagnostics(store,machine,providers);
  const nodeError=signal("");
  const providersError=signal("");
  const pending=signal(false);
  const reading=signal(false);
  let timeout:ReturnType<typeof setTimeout>|undefined;
  let poll:ReturnType<typeof setTimeout>|undefined;
  let current:{key:string;node?:string;providers?:string;remaining:number}|undefined;
  function cancel() {
    current=undefined;
    clearTimeout(timeout);
    clearTimeout(poll);
    pending.set(false);
    reading.set(false);
  }
  cleanup(cancel);
  function reset(){
    cancel();
    node.set(undefined);
    providers.set(undefined);
    nodeError.set("");
    providersError.set("");
  }
  function settle() {
    const job=current;
    if(!job || job.node || job.providers) return;
    clearTimeout(timeout);
    reading.set(false);
    if(!providersError() && stillSettling(providers()) && job.remaining>0) {
      poll=setTimeout(()=>{
        if(current===job && job.key===scope()) read(undefined,job.remaining-1);
      },2000);
    } else {
      if (!providersError() && stillSettling(providers())) providersError.set("Agent checks are still running.");
      current=undefined;
      pending.set(false);
    }
  }
  function read(vendor?:VendorName,remaining=15) {
    if(remaining===15) cancel();
    const id=machine();
    if (!id) return;
    const job:NonNullable<typeof current>={key:scope(),remaining};
    current=job;
    pending.set(true);
    reading.set(true);
    if(remaining===15) {
      nodeError.set("");
      providersError.set("");
      try {job.node=store.machineNode("local",id,"read",null,null);}
      catch(e){nodeError.set(String(e));}
    }
    try {job.providers=vendor?store.providerAuth("local",id,vendor,JSON.stringify({action:"probe"})):store.readSetupProviders(id);}
    catch(e){providersError.set(String(e));}
    timeout=setTimeout(()=>{
      if(current!==job) return;
      if(job.node) nodeError.set("Node.js check timed out.");
      if(job.providers) providersError.set("Agent check timed out.");
      cancel();
    },vendor?120000:20000);
    settle();
  }
  cleanup(store.watchSetup((_,msg)=>{
    const job=current;
    if(!job || job.key!==scope() || !msg.requestId) return;
    const part=msg.requestId===job.node?"node":msg.requestId===job.providers?"providers":undefined;
    if(!part) return;
    if(msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string}};
      if(event?.kind!=="error") return;
      (part==="node"?nodeError:providersError).set(event.data?.message || "Check failed.");
    } else if(part==="node") {
      const result=MachineNodeResult.safeParse(msg);
      if(!result.success || result.data.machineId!==machine()) return;
      node.set(result.data.resolution);
      nodeError.set("");
    } else {
      const result=MachineProvidersResult.safeParse(msg);
      if(!result.success) return;
      providers.set(result.data.providers);
      providersError.set("");
    }
    delete job[part];
    settle();
  }));
  return {read,reset,pending,reading,values:()=>({
    machine:machine()?{
      capabilities:store.daemonInfo()?.capabilities?.filter((v):v is VendorName=>vendors.some(x=>x===v)),
      unavailable:store.daemonInfo()?.unavailable,
    }:undefined,
    godot:godot(),node:node(),providers:providers(),nodeError:nodeError()||undefined,providersError:providersError()||undefined,
  })};
}
