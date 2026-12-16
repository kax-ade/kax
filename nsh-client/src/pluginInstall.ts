import { cleanup, effect, signal, untracked } from "nsh";
import { workspace } from "../../packages/client/src/i18n/catalogs/en/workspace";
import { enginesAdmit } from "../../packages/client/src/plugins/pluginUpdates";
import { parseInstallUrl } from "../../packages/client/src/components/workspacePages/pluginInstallSources";
import {
  PluginPackageDirectory, PluginCatalogVersion, PluginInstallRequest, type PluginCatalogEntryMsg,
  type PluginInstallRequestMsg, type PluginPermission, type PluginInstallOutcomeMsg,
} from "../../packages/protocol/src/plugins";
import { decodeDaemonEventTolerant } from "../../packages/protocol/src/envelope";
import type { KaxStore } from "./store";
import type { MachinePluginState } from "./types";

const t=workspace.pluginStore;
const reasons={empty:t.packageUrlEmpty,unparsable:t.packageUrlUnparsable,scheme:t.packageUrlScheme,tooLong:t.packageUrlTooLong};
type Details={name:string;publisher:string;version:string;permissions:PluginPermission[];sha256?:string};
type Prompt={source:PluginInstallRequestMsg;details?:Details;change?:PluginInstallOutcomeMsg};

export function packageActions(store:KaxStore,machine:()=>string,local:()=>string) {
  const origin=()=>machine()===local()?"local" as const:"relay" as const;
  const context=()=>JSON.stringify([origin(),machine(),store.pluginContext(origin()),store.catalog.url(),
    store.pluginWriteBlock(origin(),machine())]);
  const daemonVersion=()=>origin()==="local"?store.daemonInfo()?.kaxVersion:undefined;
  const compatible=(entry:PluginCatalogEntryMsg)=>enginesAdmit(entry.latest.engines.kax,daemonVersion());
  const prompt=signal<Prompt|null>(null);
  const busy=signal(false);
  const error=signal("");
  const draft=signal<string|null>(null);
  const problem=signal("");
  const disabled=()=>busy() || !!store.pluginWriteBlock(origin(),machine());
  let generation=0;
  let closed=false;
  type Toggle={id:string;version:string;enabled:boolean};
  let job:({request:string;key:string}&({dialog:Prompt}|{toggle:Toggle}|{directory:string}))|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  function finish(message="") {
    clearTimeout(timer);
    job=undefined;
    busy.set(false);
    error.set(message);
  }
  function reset() {
    generation++;
    finish();
    prompt.set(null);
    draft.set(null);
    problem.set("");
  }
  let key=untracked(context);
  effect(()=>{
    const next=context();
    if (next!==key) {key=next;reset();}
  });
  cleanup(()=>{closed=true;reset();});
  const appOnly=(row:MachinePluginState)=>!!row.manifest.contributions?.length &&
    row.manifest.contributions.every(c=>c.kind==="theme" || c.scope?.min==="app");
  const enabled=(row:MachinePluginState)=>appOnly(row)?
    (row.installed?.source==="bundled" || !!store.settings().installedPlugins?.includes(row.manifest.id)) &&
      !store.settings().disabledAppPlugins?.includes(row.manifest.id):row.enabled;
  const available=(row:MachinePluginState)=>appOnly(row)?
    !!store.machinePlugins()[local()]?.some(p=>p.manifest.id===row.manifest.id && appOnly(p)):
    !store.pluginWriteBlock(origin(),machine());
  function record(id:string,installed:boolean,on=true) {
    const settings=store.settings();
    const ids=new Set(settings.installedPlugins);
    const off=new Set(settings.disabledAppPlugins);
    if (installed) ids.add(id); else ids.delete(id);
    if (installed && !on) off.add(id); else off.delete(id);
    store.updateSettings({installedPlugins:[...ids],disabledAppPlugins:[...off]});
  }
  const switchingBlocked=()=>busy() || !!prompt() || draft()!==null;
  const adding=(id:string)=>store.pluginDetails(machine())?.installing?.includes(id)??false;
  function toggle(row:MachinePluginState,on:boolean,install=true) {
    if (closed || context()!==key || switchingBlocked() || adding(row.manifest.id) ||
        !store.machinePlugins()[machine()]?.includes(row)) return;
    const {id,version}=row.manifest;
    error.set("");
    if (!install) {
      if (row.installed?.source!=="bundled") record(id,false);
      return;
    }
    if (!available(row)) return;
    if (appOnly(row)) return record(id,true,on);
    if (row.enabled===on && !row.question) return record(id,true);
    busy.set(true);
    try {
      const request=store.pluginAction(origin(),machine(),JSON.stringify({pluginId:id,enabled:on,answering:row.question}));
      job={request,key,toggle:{id,version,enabled:on}};
      timer=setTimeout(()=>finish("The machine did not respond. Refresh the plugin list."),120000);
    } catch(err) {finish(err instanceof Error?err.message:String(err));}
  }
  function present(source:PluginInstallRequestMsg,details?:Details) {
    if (closed || prompt() || context()!==key) return;
    const valid=PluginInstallRequest.safeParse(source);
    if (!valid.success) {
      if (source.kind==="url") problem.set(t.packageUrlUnparsable);
      else error.set("Invalid plugin package source.");
      return;
    }
    draft.set(null);
    error.set("");
    prompt.set({source,details});
  }
  function submit() {
    if (disabled() || closed || prompt() || context()!==key || draft()===null) return;
    const result=parseInstallUrl(draft()??"");
    if (!result.ok) {
      // NSH's URL implementation rejects some non-HTTP schemes before exposing protocol.
      const scheme=draft()?.trim().match(/^([a-z][a-z0-9+.-]*):/i)?.[1];
      problem.set(result.reason==="unparsable" && scheme && !/^https?$/i.test(scheme)
        ? reasons.scheme : reasons[result.reason]);
      return;
    }
    present({kind:"url",url:result.url});
  }
  async function prepare(entry?:PluginCatalogEntryMsg) {
    if (disabled() || prompt() || closed || context()!==key || (entry && adding(entry.id)) || (!entry && origin()!=="local")) return;
    const ticket=++generation;
    const current=()=>ticket===generation && !closed && key===context();
    busy.set(true);
    error.set("");
    try {
      if (!entry) {
        const path=await store.pickPluginFile();
        if (path && current()) present({kind:"path",path});
        return;
      }
      const version=entry.latest.version;
      const registry=store.catalog.url();
      const raw=await store.catalog.readVersion(registry,entry.id,version);
      if (!current()) return;
      let document:unknown;
      try {document=JSON.parse(raw);} catch {throw Error(t.catalogUnreachable);}
      const parsed=PluginCatalogVersion.safeParse(document);
      if (!parsed.success) throw Error(t.catalogUnreachable);
      const v=parsed.data;
      const reject=(reason:string)=>{throw Error(reason.replace("{{plugin}}",()=>entry.displayName).replace("{{version}}",()=>version));};
      if (v.id!==entry.id || v.version!==version || v.manifest.id!==entry.id || v.manifest.version!==version)
        reject(t.catalogMismatch);
      if (v.yanked) reject(t.catalogYanked);
      if (!v.assets.length) reject(t.catalogNoAsset);
      if (!compatible(entry) || !enginesAdmit(v.manifest.engines.kax,daemonVersion())) reject(t.catalogIncompatible);
      present({kind:"registry",registry,pluginId:entry.id,version},
        {name:entry.displayName,publisher:entry.publisher,version,permissions:v.manifest.permissions,
          ...(v.assets.length===1?{sha256:v.assets[0]!.sha256}:{})});
    } catch(err) {
      if (current()) error.set(err instanceof Error?err.message:String(err));
    } finally {
      if (current()) busy.set(false);
    }
  }
  function answer(yes:boolean) {
    const dialog=prompt();
    if (!dialog || closed || busy() || context()!==key) return;
    const change=dialog.change;
    if (!change && !yes) {prompt.set(null);return;}
    if (disabled()) return;
    if (change && (!change.question || !sameQuestion(change))) {
      prompt.set(null);
      error.set("The permission question changed. Refresh the plugin list.");
      return;
    }
    const data=change?{pluginId:change.pluginId,answering:change.question,enabled:yes}:dialog.source;
    error.set("");
    busy.set(true);
    try {
      const request=store.pluginAction(origin(),machine(),JSON.stringify(data));
      job={request,key,dialog};
      if (!change) prompt.set(null);
      timer=setTimeout(()=>finish("The machine did not respond. Refresh the plugin list."),120000);
    } catch(err) {finish(err instanceof Error?err.message:String(err));}
  }
  function dismiss() {
    if (prompt()?.change && error() && !busy()) prompt.set(null);
    else answer(false);
  }
  function deleteBroken(directory:string){
    if(closed || context()!==key || disabled() || switchingBlocked() ||
      !PluginPackageDirectory.safeParse(directory).success ||
      !store.pluginDetails(machine())?.broken?.some(p=>p.directory===directory))return;
    error.set("");
    busy.set(true);
    try {
      const request=store.pluginAction(origin(),machine(),JSON.stringify({deleteDirectory:directory}));
      job={request,key,directory};
      timer=setTimeout(()=>finish("The machine did not respond. Refresh the plugin list."),120000);
    }catch(err){finish(err instanceof Error?err.message:String(err));}
  }
  function sameQuestion(change:PluginInstallOutcomeMsg) {
    const row=store.machinePlugins()[machine()]?.find(p=>p.manifest.id===change.pluginId);
    return row && row.manifest.version===change.version && row.question===change.question;
  }
  cleanup(store.onPluginResult((from,msg)=>{
    if (!job || job.key!==context() || from!==origin() || msg.requestId!==job.request ||
        (from==="relay" && msg.sourceMachineId!==machine())) return;
    const pending=job;
    if (msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string}};
      if (event?.kind!=="error") return;
      finish(event.data?.message || "The machine refused the request.");
      if ("toggle" in pending || "directory" in pending || pending.dialog.change) store.refreshPlugins();
      return;
    }
    const parsed=decodeDaemonEventTolerant(msg);
    if (parsed?.type!=="machine.plugins.result" || (parsed.machineId && parsed.machineId!==machine()))
      return finish("Invalid package response.");
    if ("directory" in pending) return finish();
    if ("toggle" in pending) {
      const {id,version,enabled}=pending.toggle;
      const row=parsed.plugins.find(p=>p.manifest.id===id);
      if (!row || row.manifest.version!==version || row.enabled!==enabled || row.question)
        return finish("The plugin changed. Refresh the plugin list.");
      finish();
      record(id,true);
      return;
    }
    const {dialog}=pending;
    finish();
    prompt.set(null);
    const installed=parsed.installed;
    if (dialog.change) return;
    if (!installed) return finish("The machine did not identify the added package. Refresh the plugin list.");
    const source=dialog.source;
    if (source.kind==="registry" && (source.pluginId!==installed.pluginId || source.version!==installed.version))
      return finish("Unexpected package result. Refresh the plugin list.");
    const ids=store.settings().installedPlugins??[];
    if (!ids.includes(installed.pluginId)) store.updateSettings({installedPlugins:[...ids,installed.pluginId]});
    if (installed.permissionsChanged) prompt.set({source,change:installed});
  }));
  return {adding,deleteBroken,prepare,answer,dismiss,prompt,busy,disabled,error,draft,problem,submit,compatible,daemonVersion,
    toggle,enabled,available,switchingBlocked};
}
