import { modelOptionFor, modelOptionsFor, shownModelOptions, withoutHiddenModels } from "../../packages/client/src/components/modelOptions";
import { modelFamily, optionFamily } from "../../packages/client/src/components/modelFamily";
import type { AppSettings, MachineModel, VendorName } from "./types";

export function vendorCatalog(models:MachineModel[],vendor:VendorName) {
  return models.filter(m=>m.vendor===vendor).map(row=>({...row,vendor,label:row.label ?? row.id,
    source:row.source==="custom"?"custom" as const:"vendor" as const}));
}

export function visibleModelOptions(models:MachineModel[], vendor:VendorName, settings:AppSettings,
  machineId:string, selected:string|undefined, fork:boolean, served?:readonly string[]) {
  const options=modelOptionsFor(vendorCatalog(models,vendor),vendor);
  const keep=modelOptionFor(options,selected)?.id;
  const choices=fork?options.filter(row=>optionFamily(row,vendor)===vendor ||
    (row.source==="custom" && modelFamily(row.id)===undefined)):options;
  const shown=shownModelOptions(choices,settings.hiddenModelSources[vendor],keep,served,vendor);
  return withoutHiddenModels(shown,settings.hiddenModels[machineId]?.[vendor],keep,vendor);
}
