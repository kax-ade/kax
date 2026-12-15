import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, Menu, MenuItem, Tooltip } from "nsh/base";
import { Input } from "../ui/Input";
import { MachineModel, MachineModelDefaultsField, MachineModelVersionsField, MachineModelHarvestField,
  type CustomModelInput } from "../../../packages/protocol/src/binding";
import { z } from "../../../packages/protocol/src/zod";
import { modelRows, modelEntries } from "../../../packages/client/src/components/machine/modelEntries";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { vendorCatalog } from "../models";
import { providerLabel } from "../ui/ProviderIcon";
import { Icon } from "../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS } from "../ui/tokens";
import type { providerPrograms } from "./ProviderExecutable";

const t=machine.providers.models;
const snapshot=z.object({models:MachineModel.array(),modelVersions:MachineModelVersionsField,
  modelDefaults:MachineModelDefaultsField,harvest:MachineModelHarvestField});
type Models=z.infer<typeof snapshot>;
const field="h-8 px-2 border border-input rounded-md text-xs text-foreground";
const button="px-2 py-1.5 rounded-md border border-border hover:bg-row-hover disabled:opacity-50";
const hint=(label:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;

export function modelSettings(s:ReturnType<typeof providerPrograms>) {
  const {store,host,vendor}=s;
  const data=signal<Models|null>(null);
  const id=signal("");
  const name=signal("");
  const error=signal("");
  const busy=signal<"write"|"refresh"|null>(null);
  const context=computed(()=>{
    const h=host();
    return h && !store.searchOffline(h.origin,h.id)?JSON.stringify([h.origin,h.id,store.pluginContext(h.origin)]):"";
  });
  const label=(text:string)=>text.replaceAll("{{vendor}}",providerLabel(vendor()))
    .replaceAll("{{machine}}",()=>host()?store.machineDisplayName(host()!.id,host()!.origin):"");
  const rows=computed(()=>{
    const h=host();
    const models=data()?.models;
    return modelRows(models??vendorCatalog(h?store.catalogFor(h.origin,h.id):[],vendor()),vendor());
  });
  const entries=computed(()=>{
    const h=host();
    return h?modelEntries(vendor(),rows(),store.endpointFor(h.origin,h.id,vendor())):[];
  });
  const custom=():CustomModelInput[]=>rows().custom.map(row=>row.label===row.id?{id:row.id}:{id:row.id,name:row.label});
  const current=()=>data()?.modelDefaults?.find(m=>m.vendor===vendor())?.modelId??"";
  const options=computed(()=>{
    const values=new Map<string,string>([["",label(t.defaultNone)]]);
    function put(key:string,title:string) {
      values.set(key,key===title?key:t.defaultOption.replace("{{label}}",()=>title).replace("{{id}}",()=>key));
    }
    for (const row of rows().offered) {
      const first=row.advertisedIds[0];
      if (!first || first==="default") continue;
      put(row.advertisedIds.includes(current())?current():first,entries().find(e=>e.key===row.id)?.label??row.label);
    }
    for (const row of rows().custom) put(row.id,entries().find(e=>e.customIds.includes(row.id))?.label??row.label);
    if (!values.has(current())) values.set(current(),t.defaultUnknown.replace("{{id}}",current));
    return values;
  });
  const harvest=()=>{
    const history=data()?.harvest;
    const result=history?.find(item=>item.vendor===vendor());
    if (!history) return label(t.harvestUnknown);
    if (!result) return label(t.harvestNever);
    if (result.outcome==="ok") return "";
    const reason=result.outcome==="empty"?t.harvestEmpty:result.outcome==="timed-out"?t.harvestTimedOut:
      result.outcome==="unsupported"?t.harvestUnsupported:result.outcome==="vendor-error"?t.harvestVendorError:
      t.harvestOther.replace("{{outcome}}",()=>result.outcome);
    return label(reason)+(result.detail?" "+t.harvestDetail.replace("{{detail}}",()=>result.detail!):"");
  };
  const disabled=()=>!!busy() || s.locked() || !data();
  const harvested=new Set<string>();
  let key="";
  let request="";
  let dirty=false;
  let submitted=false;
  let pendingVendor="";
  let timer:ReturnType<typeof setTimeout>|undefined;
  let closed=false;
  function finish() {
    clearTimeout(timer);
    request="";
    dirty=false;
    submitted=false;
    busy.set(null);
  }
  function fail(message:string) {
    const write=busy()==="write";
    if (write) data.set(null);
    finish();
    if (pendingVendor===vendor()) error.set(write?t.writeFailed.replace("{{message}}",()=>message):message);
    if (write || !data()) s.read();
  }
  function send(models?:CustomModelInput[],defaultModel?:string) {
    const h=host();
    if (closed || !key || key!==context() || !h || busy() || s.writing() || (models && disabled())) return;
    error.set("");
    pendingVendor=vendor();
    const expectedVersion=data()?.modelVersions?.find(m=>m.vendor===vendor())?.version;
    busy.set(models?"write":"refresh");
    try {
      request=store.providerModels(h.origin,h.id,vendor(),models?JSON.stringify({models,defaultModel,expectedVersion}):null);
      timer=setTimeout(()=>fail("Model request timed out."),models?10000:40000);
    } catch(e) {fail(e instanceof Error?e.message:String(e));}
  }
  function add() {
    const value=id().trim(),title=name().trim();
    if (!value || disabled()) return;
    if (rows().offered.some(row=>row.advertisedIds.includes(value)) || rows().custom.some(row=>row.id===value)) {
      error.set(label(t.duplicate).replace("{{id}}",()=>value));
      return;
    }
    send([...custom(),{id:value,...(title?{name:title}:{})}]);
    submitted=!!request;
  }
  cleanup(store.onProviderControl((origin,msg)=>{
    const h=host();
    if (!h || key!==context() || !key || origin!==h.origin ||
      (origin==="relay" && msg.sourceMachineId!==h.id)) return;
    if (msg.type==="machine.models.result" && msg.requestId===undefined) {
      if (request) dirty=true;
      else {
        const broadcast=snapshot.safeParse(msg);
        if (broadcast.success && data() && broadcast.data.modelVersions) data.set(broadcast.data);
        else {data.set(null);s.read();}
      }
      return;
    }
    if (!request || msg.requestId!==request) return;
    if (msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string}};
      if (event?.kind==="error") fail(event.data?.message??"Machine refused the model request.");
      return;
    }
    if (msg.type!=="machine.models.result") return;
    const parsed=snapshot.safeParse(msg);
    if (!parsed.success) return fail("Invalid model response.");
    const refresh=busy()==="refresh" || dirty || (!!data()?.modelVersions && !parsed.data.modelVersions);
    if (submitted && pendingVendor===vendor()) {id.set("");name.set("");}
    data.set(refresh?null:parsed.data);
    finish();
    if (refresh) s.read();
  }));
  effect(()=>{
    const next=context();
    if (next===key) return;
    key=next;
    finish();
    harvested.clear();
    data.set(null);
    error.set("");id.set("");name.set("");
  });
  effect(()=>{
    const reply=s.providerReply();
    if (!reply || !untracked(context) || untracked(busy)) return;
    const parsed=snapshot.safeParse(reply);
    if (parsed.success) data.set(parsed.data);
  });
  effect(()=>{
    vendor();
    submitted=false;
    id.set("");name.set("");error.set("");
  });
  effect(()=>{
    const history=data()?.harvest;
    if (!history || !context() || s.blocked() || busy() || s.writing() || harvested.has(vendor()) ||
        history.some(row=>row.vendor===vendor())) return;
    harvested.add(vendor());
    untracked(()=>send());
  });
  cleanup(()=>{closed=true;finish();});
  return {label,entries,options,current,harvest,id,name,error,add,disabled,busy,
    refreshing:()=>!context() || !!busy() || s.writing() || !s.loaded(),
    refresh:()=>send(),select:(value:string)=>send(custom(),value),
    remove:(ids:string[])=>send(custom().filter(m=>!ids.includes(m.id)))};
}

type Editor=ReturnType<typeof modelSettings>;
export function ModelHeading(props:{editor:Editor}) {
  const e=props.editor;
  return <View class="gap-1">
    <View class="flex-row justify-between gap-2 items-center">
      <Text class="text-sm text-foreground font-semibold">{t.heading}</Text>
      <Button class={button} testID="refresh-models" disabled={e.refreshing()} tooltip={hint(e.label(t.refreshWhy))} onPress={e.refresh}>
        <Text class="text-xs text-foreground">{e.busy()==="refresh"?t.refreshing:t.refresh}</Text>
      </Button>
    </View>
    <Text class="text-xs text-muted-foreground">{e.label(t.lead)}</Text>
    {e.harvest()?<Text class="text-xs text-muted-foreground">{e.harvest()}</Text>:null}
    {e.error()?<Text role="alert" class="text-xs text-destructive">{e.error()}</Text>:null}
  </View>;
}

export function CustomModels(props:{editor:Editor}) {
  const e=props.editor;
  return <View class="gap-2 pt-2 border-t border-divider">
    <View class="gap-1 p-2 rounded-md bg-accent">
      <Text class="text-xs font-medium text-foreground">{t.defaultHeading}</Text>
      <Menu placement="bottom" popupClass={MENU_POPUP_CLASS+" w-72"}
        trigger={<Button testID="model-default" accessibilityLabel={e.label(t.defaultAria)} disabled={e.disabled()}
          class={button+" flex-row gap-2 items-center bg-background"}>
          <Text class="flex-1 text-xs text-foreground truncate">{e.options().get(e.current())}</Text>
          <Icon name="chevronDown" size={12}/>
        </Button>}>
        {[...e.options()].map(([id,title])=><MenuItem testID={id?"model-option-"+id:"model-none"}
          class={MENU_ITEM_CLASS} onSelect={()=>e.select(id)}>
          <Text class="text-xs text-popover-foreground">{title}</Text>
        </MenuItem>)}
      </Menu>
      <Text class="text-xs text-muted-foreground">{e.label(e.current()?t.defaultHint:t.defaultHintNone)}</Text>
    </View>
    <Text class="text-xs text-muted-foreground">{t.customLead}</Text>
    <View class="flex-row flex-wrap gap-2">
      <Input testID="custom-name" class={field+" w-32"} disabled={e.disabled()} accessibilityLabel={e.label(t.addNameAria)}
        placeholder={t.addNamePlaceholder} value={e.name()} onChange={event=>e.name.set(event.value)} onSubmit={e.add}/>
      <Input testID="custom-id" class={field+" flex-1 min-w-32"} disabled={e.disabled()} accessibilityLabel={e.label(t.addAria)}
        placeholder={t.addPlaceholder} value={e.id()} onChange={event=>e.id.set(event.value)} onSubmit={e.add}/>
      <Button class={button} testID="custom-add" disabled={e.disabled() || !e.id().trim()} onPress={e.add}>
        <Text class="text-xs text-foreground">{t.add}</Text>
      </Button>
    </View>
  </View>;
}
