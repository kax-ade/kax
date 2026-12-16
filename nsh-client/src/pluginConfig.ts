import { cleanup, effect, signal, untracked } from "nsh";
import { MachinePluginsConfigResult, type MachinePluginsConfigResultMsg } from "../../packages/protocol/src/plugins";
import { godotPlugins, godotCheckInput } from "../../packages/client/src/components/home/godotPlugins";
import type { KaxStore } from "./store";

type Edit={values:Record<string,string>;secrets?:Record<string,string|null>};

// Reads and writes share a reply type. Match the route, request and plugin, including
// for a read made while a different plugin is saving. Never retain credentials here.
export function configRequests(store:KaxStore) {
  const pending=new Map<string,()=>void>();
  cleanup(()=>{ for(const cancel of pending.values()) cancel(); });
  return (origin:"local"|"relay",machine:string,pluginId:string,edit?:Edit)=>
    new Promise<MachinePluginsConfigResultMsg>((resolve,reject)=>{
      const context=store.pluginContext(origin);
      const id=edit?store.pluginAction(origin,machine,JSON.stringify({action:"writeConfig",pluginId,...edit})):
        store.readPluginConfig(origin,machine,pluginId);
      const timer=setTimeout(()=>finish("Plugin settings request timed out."),20000);
      const off=store.onPluginResult((source,msg)=>{
        if(source!==origin || msg.requestId!==id || origin==="relay" && msg.sourceMachineId!==machine) return;
        if(store.pluginContext(origin)!==context) return finish("Machine changed.");
        if(msg.type==="session.event"){
          const event=msg.event as {kind?:string;data?:{message?:string}};
          if(event.kind==="error") finish(event.data?.message||"Plugin settings unavailable.");
          return;
        }
        const parsed=MachinePluginsConfigResult.safeParse(msg);
        if(parsed.success && parsed.data.machineId===machine && parsed.data.pluginId===pluginId) {
          finish();
          resolve(parsed.data);
        }
      });
      function finish(error?:string){
        clearTimeout(timer);
        off();
        pending.delete(id);
        if(error)reject(Error(error));
      }
      pending.set(id,()=>finish("View closed."));
    });
}

export function godotDiagnostics(store:KaxStore,machine:()=>string|undefined,revision:()=>unknown){
  const input=signal<ReturnType<typeof godotCheckInput>|undefined>(undefined);
  effect(()=>{
    revision();
    const id=machine();
    store.pluginContext("local");
    const rows=id?store.machinePlugins()[id]:undefined;
    input.set(undefined);
    if(!id || !rows)return;
    const plugins=godotPlugins(rows);
    if(!plugins.length)return;
    const request=configRequests(store);
    let live=true;
    untracked(()=>void Promise.all(plugins.map(p=>request("local",id,p.manifest.id))).then(configs=>{
      if(live)input.set(godotCheckInput(plugins,configs));
    },()=>{ /* A failed read is not a missing install. */ }));
    return ()=>{live=false;};
  });
  return input;
}
