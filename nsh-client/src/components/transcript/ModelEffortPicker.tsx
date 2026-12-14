import { computed, effect, keymap, Scroll, signal, Text, View, type ViewRef } from "nsh";
import { Button, Popover, Slider, Tooltip } from "nsh/base";
import { effortLabel } from "../../../../packages/client/src/components/effort";
import { contextRows, nameModel, splitModifier } from "../../../../packages/client/src/components/modelIdentity";
import type { EndpointModels } from "../../../../packages/client/src/components/machine/modelEntries";
import { groupModelOptions } from "../../../../packages/client/src/components/modelFamily";
import { visibleModelOptions } from "../../models";
import { machine } from "../../../../packages/client/src/i18n/catalogs/en/machine";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import type { KaxStore } from "../../store";
import type { MachineModel, VendorName } from "../../types";
import { vendors } from "../../providerFork";
import { Icon, MenuCheck } from "../../ui/icons";
import { ProviderIcon, providerLabel } from "../../ui/ProviderIcon";
import { COMPOSER_PILL, MENU_ITEM_CLASS, TOOLTIP_CLASS } from "../../ui/tokens";

const t = spawn.effort;
const label = (level:string)=>effortLabel(level,key=>t.levels[key.slice("spawn.effort.levels.".length) as keyof typeof t.levels]);

export function ModelEffortPicker(props:{store:KaxStore;draft?:boolean;label:string;
  rows:MachineModel[];working?:boolean}) {
  const store = props.store;
  const draft = !!props.draft;
  const prefix = draft?"draft-model":"composer-model";
  const local = signal(false);
  const browsing = signal(false);
  const fork = store.providerFork;
  const other = signal<VendorName|null>(null);
  const canFork = ()=>!draft && fork.available();
  const listDisabled = ()=>other() ? !fork.canChoose(other()!) : modelDisabled();
  const options = computed(()=>store.effortOptions(store.activeSession(),draft));
  const mirrored = () => !draft && store.activeSession()?.state==="occupied";
  const present = computed(()=>!!options()?.levels.length || (options()?.choice ?? "default")!=="default");
  const modelDisabled = ()=>draft?store.spawning():store.modelPickerDisabled();
  const locked = ()=>draft?store.spawning() || !!store.draftBlock():!!store.composerBlock();
  const vendor = ()=>draft?store.spawnVendor():store.activeSession()?.vendor || "claude";
  const origin=()=>draft?store.spawnOrigin():store.activeSession()?.origin??"local";
  const machineId = ()=>draft?store.modelSettingsKey(store.spawnOrigin(),store.spawnMachineId()):
    store.modelSettingsKey(store.activeSession()?.origin ?? "local",store.activeSession()?.machineId ?? "local");
  const modelId = ()=>draft?store.draftModel():store.activeSession()?.pendingModel || store.activeSession()?.model || "default";
  const open = ()=>local() || (!draft && store.modelPickerOpen());
  const current = ()=>options()?.current ?? "default";
  const atDefault = ()=>!options()?.choice || options()?.choice==="default" || current()===options()?.defaultLevel;
  const levels = ()=>options()?.levels ?? [];
  // As on the Tauri dial, an implicit default is reachable with Home, but
  // doesn't take up a separate stop on the visible track.
  const keyStops = ()=>options()?.defaultLevel ? levels() : ["default",...levels()];
  const showSlider = computed(()=>levels().length>1);
  const disabled = ()=>!canFork() && modelDisabled() && (!present() || locked());
  const detail = ()=>{
    if (atDefault()) return options()?.defaultLevel?t.modelDefault.replace("{{level}}",label(current())):t.defaultDetail;
    return Object.hasOwn(t.details,current())?t.details[current() as keyof typeof t.details]:t.unknownDetail;
  };
  function close() {
    local.set(false);
    if (!draft) store.modelPickerOpen.set(false);
    browsing.set(false);
  }
  let owner:string|undefined;
  effect(()=>{
    if (!open()) {
      owner = undefined;
      other.set(null);
      browsing.set(false);
      return;
    }
    const chat = store.activeSession();
    const target = JSON.stringify(draft?[store.spawnOrigin(),store.spawnMachineId(),vendor()]:
      [chat?.origin,chat?.machineId,chat?.sessionId,vendor()]);
    if ((owner && owner!==target) || disabled()) close();
    else owner = target;
  });
  effect(()=>{
    if (!open() || browsing() || !levels().length || locked()) return;
    const move = (delta:number)=>{
      const items = keyStops();
      const at = items.indexOf(current());
      choose(items[Math.max(0,Math.min(items.length-1,at+delta))]);
    };
    return keymap.bind({
      left:()=>move(-1), down:()=>move(-1), right:()=>move(1), up:()=>move(1),
      home:()=>move(-Infinity), end:()=>move(Infinity),
    },{when:"always",forFocus:true});
  });
  function choose(level:string) {
    if (!locked() && level!==current()) store.chooseEffort(level,draft);
  }
  function select(row:Row,id:string) {
    if (!open() || listDisabled()) return;
    const target=other();
    close();
    if (target) fork.prepare(target,id);
    else if (draft) {
      store.spawnVendor.set(row.vendor as VendorName);
      store.draftModel.set(id);
    } else store.setSessionModel(id);
  }
  return <Popover placement="top" align="end" offset={6} margin={8} open={open()}
    onOpenChange={e=>{
      if (!e.open) return close();
      if (canFork()) fork.read();
      else {
        try { store.readModelProfiles(origin(),machineId()); }
        catch { /* Without a profile read the menu still has the CLI advertisement. */ }
      }
      browsing.set(false);
      if (draft || modelDisabled()) local.set(true);
      else store.openModelPicker();
    }}
    popupClass="w-[300px] p-1.5 rounded-lg bg-popover border border-border shadow-md"
    trigger={<Button testID={prefix+"-btn"} disabled={disabled()}
      tooltip={options()?.offered===false?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t.notOffered}</Text></Tooltip>:undefined}
      class={COMPOSER_PILL+" shrink min-w-0"}>
      <ProviderIcon vendor={vendor()} working={props.working}/>
      <Text class="text-foreground text-xs shrink truncate max-w-[140px]">{props.label}</Text>
      {mirrored()?<Text class="text-muted-foreground text-xs">{label(store.activeTranscriptDisplay().recorded.reasoningEffort ?? "default")}</Text>:
        present()?<Text class="text-muted-foreground text-xs">{label(current())}</Text>:null}
      <Icon name="chevronUp" size={12} tone="muted"/>
    </Button>}>
    {/* Keep the Popover's root mounted while its two views switch. */}
    <View>
    {present() && !browsing()?<View class="px-2 py-1 gap-1">
      <View class="flex-row justify-end">
        <Button testID="effort-reset" class="px-2 py-1 rounded hover:bg-accent disabled:opacity-40"
          disabled={locked() || atDefault()} onPress={()=>choose(options()?.defaultLevel ?? "default")}>
          <Text class="text-muted-foreground text-xs">{t.reset}</Text>
        </Button>
      </View>
      <Text class="text-center text-popover-foreground text-xl font-medium">{label(current())}</Text>
      <Button testID="effort-models" class="flex-row justify-center items-center rounded hover:bg-accent p-1 gap-1"
        disabled={modelDisabled() && !canFork()} onPress={()=>browsing.set(true)}>
        <ProviderIcon vendor={vendor()}/><Text class="shrink truncate text-xs text-muted-foreground">{props.label}</Text>
        <Icon name="chevronRight" size={12} tone="muted"/>
      </Button>
      <Text class="text-center text-xs text-muted-foreground">{detail()}</Text>
      {showSlider()?<Slider testID="effort-slider" min={0} max={levels().length-1} step={1}
        class="px-3 w-full" trackClass="h-6 justify-center" indicatorClass="h-1.5 rounded-full bg-border"
        rangeClass="rounded-full bg-primary" thumbClass="size-4 rounded-full bg-background border-2 border-primary"
        value={Math.max(0,levels().indexOf(current()))} disabled={locked()} accessibilityLabel={t.aria}
        onChange={e=>{if(typeof e.value==="number" && levels()[e.value]) choose(levels()[e.value]);}}/>:null}
      <View class="flex-row flex-wrap justify-between">
        {levels().map(level=><Button testID={"effort-"+level} disabled={locked()}
          class="p-1 rounded hover:bg-accent" onPress={()=>choose(level)}>
          <Text class={current()===level?"text-xs text-primary-ink font-semibold":"text-xs text-muted-foreground"}>{label(level)}</Text>
        </Button>)}
      </View>
      {options()?.offered===false?<Text class="text-center text-xs text-muted-foreground">{t.notOffered}</Text>:null}
    </View>:<View>
      {present()?<Button testID="models-back" class={MENU_ITEM_CLASS} onPress={()=>browsing.set(false)}>
        <Text class="text-xs text-muted-foreground">{"‹ "+t.aria}</Text>
      </Button>:null}
      <View class="flex-row items-start">
        {canFork()?<View class="w-[124px] gap-1 pr-1 border-r border-border">
          {vendors.map(v=><View>
            <Button testID={"provider-"+v} disabled={v!==vendor() && !fork.canChoose(v)}
              class={MENU_ITEM_CLASS+" disabled:opacity-40 selected:bg-accent"} selected={(other()||vendor())===v}
              onPress={()=>other.set(v===vendor()?null:v)}>
              <ProviderIcon vendor={v}/><Text class="text-xs text-foreground shrink truncate">{providerLabel(v)}</Text>
            </Button>
            {v===vendor()?fork.profiles().map(p=><Button testID={"provider-profile-"+p.id}
              class="ml-4 px-1 py-1 hover:bg-accent rounded selected:bg-accent" selected={p.id===store.activeSession()?.profileId}
              onPress={()=>{close();fork.profile(p.id);}}>
              <Text class="text-xs text-muted-foreground truncate">{p.name}</Text>
            </Button>):null}
          </View>)}
        </View>:null}
        <View class="flex-1 min-w-0">
          <ModelRows rows={other()?fork.models(other()!):props.rows} prefix={prefix} draft={draft} open={open()} disabled={listDisabled()}
            store={store} origin={origin()} machineId={machineId()} fork={!!other()} vendor={vendor()} modelId={modelId()} select={select}/>
        </View>
      </View>
    </View>}
    </View>
  </Popover>;
}

type Row = Pick<MachineModel,"vendor"|"id"|"label"|"description"|"resolvedModel"> & {
  longContextId?:string;longContextOnly?:boolean;heading?:string;divider?:boolean;
};
const families=machine.providers.models;
const headings={claude:families.familyClaude,codex:families.familyCodex,gemini:families.familyGemini,other:families.familyOther};

function menuRows(models:MachineModel[],props:ModelRowsProps):Row[] {
  return [...new Set(models.map(m=>m.vendor))].flatMap<Row>((v,providerIndex)=>{
    const rows=models.filter(m=>m.vendor===v);
    const vendor=vendors.find(item=>item===v);
    if (!vendor) return contextRows(rows);
    const visible=visibleModelOptions(rows,vendor,props.store.settings(),props.machineId,
      vendor===props.vendor?props.modelId:undefined,props.fork,
      props.store.endpointFor(props.origin,props.machineId,vendor).served);
    const groups=groupModelOptions(visible,vendor);
    return groups.flatMap((group,groupIndex)=>group.options.map((option,index)=>({
      ...option,vendor,
      divider:index===0 && (providerIndex>0 || groupIndex>0),
      heading:groups.length>1 && !index?headings[group.family??"other"]:undefined,
    })));
  });
}

function modelAside(row:Row,long:boolean,endpoint:EndpointModels) {
  const sent=long && row.longContextId?row.longContextId:row.id;
  const alias=splitModifier(sent).base;
  if (sent==="default") return;
  const vendor=vendors.find(v=>v===row.vendor);
  const naming=vendor?nameModel(vendor,sent,endpoint.served,row.resolvedModel):undefined;
  const text=session.transcript;
  const note=naming?.confirmed ? (naming.confirmed===sent?text.modelIdListed:text.modelIdListedAs)
    :naming?.unlisted?text.modelIdUnlisted:undefined;
  if (!note && alias===row.label) return;
  const runs=naming?.confirmed??row.resolvedModel?.replace(/-\d{8}(?=\[|$)/,"");
  const full=runs && runs!==sent && runs!==alias?sent+" → "+runs:sent;
  return {alias,full:note?full+" · "+note.replace("{{endpoint}}",()=>endpoint.endpoint??text.modelIdEndpoint)
    .replace("{{sent}}",()=>sent):full};
}

type ModelRowsProps={rows:MachineModel[];prefix:string;draft:boolean;open:boolean;disabled:boolean;
  store:KaxStore;origin:"local"|"relay";machineId:string;fork:boolean;vendor:string;modelId:string;select:(row:Row,id:string)=>void};
function ModelRows(props:ModelRowsProps) {
  const rows = computed(()=>menuRows(props.rows,props));
  const aside=(row:Row)=>modelAside(row,selected(row) && props.modelId===row.longContextId,
    props.store.endpointFor(props.origin,props.machineId,row.vendor as VendorName));
  const id = (row:Row)=>props.prefix+"-"+(props.draft?row.vendor+"-":"")+row.id;
  const selected = (row:Row)=>props.vendor===row.vendor && (props.modelId===row.id || props.modelId===row.longContextId);
  const active = signal("");
  const refs = new Map<string,ViewRef>();
  function highlight(row:Row) {
    active.set(id(row));
    const node = refs.get(id(row));
    node?.focus();
    node?.reveal({vertical:"nearest",animated:false});
  }
  effect(()=>{
    if (!props.open || props.disabled) return;
    const items = rows();
    if (!items.length) return;
    highlight(items.find(selected) ?? items[0]);
    const index = ()=>Math.max(0,items.findIndex(row=>id(row)===active()));
    const move = (n:number)=>highlight(items[(n+items.length)%items.length]);
    const context = (long:boolean)=>{
      const row = items[index()];
      if (row.longContextId && !row.longContextOnly) props.select(row,long?row.longContextId:row.id);
    };
    let search = "", at = 0;
    const keys:Record<string,()=>void> = {
      up:()=>move(index()-1), down:()=>move(index()+1), home:()=>move(0), end:()=>move(-1),
      left:()=>context(false),right:()=>context(true),
    };
    for (const letter of "abcdefghijklmnopqrstuvwxyz0123456789") keys[letter]=()=>{
      const now = Date.now();
      search = (now-at<700?search:"")+letter;
      at = now;
      const prefix = [...search].every(c=>c===letter)?letter:search;
      const start = index()+1;
      const match = [...items.slice(start),...items.slice(0,start)]
        .find(row=>(row.label||row.id).toLowerCase().startsWith(prefix));
      if (match) highlight(match);
    };
    return keymap.bind(keys,{when:"notEditing",forFocus:true});
  });
  return <Scroll class="max-h-[320px]">
    {rows().map(row=><View class={row.divider?"mt-1 pt-1 border-t border-border":""}>
      {row.heading?<Text class="text-muted-foreground text-xs px-2 py-1">{row.heading}</Text>:null}
      <View class="flex-row items-center">
      <Button testID={id(row)} ref={node=>{refs.set(id(row),node);}}
        class={MENU_ITEM_CLASS+" flex-1 min-w-0"+(active()===id(row)?" bg-accent":"")}
        onMouseMove={()=>{if(active()!==id(row)) highlight(row);}}
        disabled={props.disabled} selected={selected(row)} onPress={()=>props.select(row,row.id)}>
        <MenuCheck selected={selected(row)}/>
        {props.draft?<ProviderIcon vendor={row.vendor}/>:null}
        <View class="flex-1 min-w-0">
          <View class="flex-row items-center gap-2">
            <Text class="text-popover-foreground text-xs flex-1 truncate">{(props.draft?providerLabel(row.vendor)+" · ":"")+(row.label||row.id)}</Text>
            {aside(row)?<View testID={id(row)+"-id"} class="max-w-[45%]" accessibilityLabel={aside(row)?.full}
              tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-popover-foreground text-xs">{aside(row)?.full}</Text></Tooltip>}>
              <Text class="text-muted-foreground text-[10px] truncate">{aside(row)?.alias}</Text>
            </View>:null}
          </View>
          {row.description?<View tooltip={<Tooltip class={TOOLTIP_CLASS}>
            <Text class="text-popover-foreground text-xs">{row.description}</Text>
          </Tooltip>}><Text class="text-muted-foreground text-xs truncate">{row.description}</Text></View>:null}
        </View>
      </Button>
      {row.longContextOnly?<View class="px-2" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <Text class="text-popover-foreground text-xs">{session.transcript.longContextOnly}</Text>
      </Tooltip>}><Text class="text-primary-ink text-xs">1M</Text></View>:
        row.longContextId?<Button testID={id(row)+"-1m"} class="px-2 py-1 rounded hover:bg-accent"
          disabled={props.disabled} selected={selected(row) && props.modelId===row.longContextId}
          accessibilityLabel={session.transcript.longContextFor.replace("{{model}}",row.label)}
          onPress={()=>props.select(row,selected(row) && props.modelId===row.longContextId?row.id:row.longContextId!)}>
          <Text class={selected(row) && props.modelId===row.longContextId?"text-primary-ink text-xs":"text-muted-foreground text-xs"}>1M</Text>
        </Button>:null}
      </View>
    </View>)}
  </Scroll>;
}
