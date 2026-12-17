import { signal } from "nsh";
import { NativePlugins } from "kax-native";
import { DEFAULT_REGISTRY_URL, PluginCatalogPage, MachinePluginState as PluginRow, type PluginCatalogEntryMsg } from "../../packages/protocol/src/plugins";
import { updatesFor } from "../../packages/client/src/plugins/pluginUpdates";
import { shouldCheckCatalog, type PluginCatalogSnapshot } from "../../packages/client/src/plugins/catalogCheck";
import type { AppSettings, MachinePluginState } from "./types";

export function catalogUpdates(roster:readonly MachinePluginState[],entries:readonly PluginCatalogEntryMsg[],version?:string) {
  const unique=new Map(roster.map(row=>[row.manifest.id,row]));
  const rows=[...unique.values()].flatMap(row=>{
    const result=PluginRow.safeParse(row);
    return result.success?[result.data]:[];
  });
  return new Map(updatesFor(rows,entries,version).map(u=>[u.pluginId,u]));
}

export function createCatalog(settings:()=>AppSettings,update:(patch:Partial<AppSettings>)=>unknown) {
  const url=()=>settings().registryUrl ?? DEFAULT_REGISTRY_URL;
  const snapshot=signal<PluginCatalogSnapshot|undefined>(undefined);
  const loading=signal("");
  let generation=0;
  const client={
    url, loading,
    snapshot:()=>snapshot()?.registryUrl===url()?snapshot():undefined,
    fetch:(base:string)=>NativePlugins.catalog(base),
    readIcon:(base:string,id:string)=>NativePlugins.catalogIcon(base,id),
    readVersion:(base:string,id:string,version:string)=>NativePlugins.catalogVersion(base,id,version),
    async check(force=false) {
      const base=url();
      if (loading()===base || (!force && !shouldCheckCatalog(snapshot(),settings().catalogCheckedAt,base,Date.now()))) return;
      const ticket=++generation;
      loading.set(base);
      const current=()=>generation===ticket && base===url();
      try {
        const response=await client.fetch(base);
        if (!current()) return;
        let document:unknown;
        try { document=JSON.parse(response); } catch { document=null; }
        const parsed=PluginCatalogPage.safeParse(document);
        if (parsed.success) {
          update({catalogCheckedAt:new Date().toISOString()});
          snapshot.set({registryUrl:base,ok:true,entries:parsed.data.entries});
        }
        else snapshot.set({registryUrl:base,ok:false,error:{kind:"malformed",message:"Invalid registry response."}});
      } catch (err) {
        if (current()) snapshot.set({registryUrl:base,ok:false,error:{kind:"offline",message:String(err)}});
      } finally {
        if (generation===ticket) loading.set("");
      }
    },
  };
  return client;
}
