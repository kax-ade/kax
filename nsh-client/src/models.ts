import { modelOptionFor, modelOptionsFor, shownModelOptions, withoutHiddenModels } from "../../packages/client/src/components/modelOptions";
import { modelFamily, optionFamily } from "../../packages/client/src/components/modelFamily";
import type { AppSettings, MachineModel, VendorName } from "./types";

// Match draftSpawn.resolveModel without importing the Tauri controller.
// The displayed base row can also name a specific 1M choice on the wire.
export function resolveModelId(rows:readonly {id:string;longContextId?:string}[],id:string) {
  return modelOptionFor(rows,id)?id:rows.find(row=>row.id==="default")?.id;
}

export function vendorCatalog(models:MachineModel[],vendor:VendorName) {
  return models.filter(m=>m.vendor===vendor).map(row=>({...row,vendor,label:row.label ?? row.id,
    source:row.source==="custom"?"custom" as const:"vendor" as const}));
}

export function visibleModelOptions(models:MachineModel[], vendor:VendorName, settings:AppSettings,
  machineId:string, selected:string|undefined, providerOnly:boolean, served?:readonly string[]) {
  const options=modelOptionsFor(vendorCatalog(models,vendor),vendor);
  const keep=modelOptionFor(options,selected)?.id;
  const choices=providerOnly?options.filter(row=>row.id===keep || optionFamily(row,vendor)===vendor ||
    (row.source==="custom" && modelFamily(row.id)===undefined)):options;
  const shown=shownModelOptions(choices,settings.hiddenModelSources[vendor],keep,served,vendor);
  return withoutHiddenModels(shown,settings.hiddenModels[machineId]?.[vendor],keep,vendor);
}
