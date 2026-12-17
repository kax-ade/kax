import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { MachineProvidersResult, type MachineProvidersResultMsg } from "../../../packages/protocol/src/events";
import { ProviderExecutableSection, providerPrograms } from "./ProviderExecutable";
import { Button, Tooltip } from "nsh/base";
import { canHideModel } from "../../../packages/client/src/components/machine/modelEntries";
import { modelSettings, CustomModels, ModelHeading } from "./ModelSettings";
import { MODEL_SOURCE_TAGS, withHiddenModels, type ModelSourceTag } from "../../../packages/client/src/components/modelSources";
import { modelFamily } from "../../../packages/client/src/components/modelFamily";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { vendors } from "../providerFork";
import type { KaxStore } from "../store";
import type { VendorName } from "../types";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { ProviderAccounts } from "./ProviderAccounts";
import { ProviderAuth } from "./ProviderAuth";
import { ExperimentalBadge } from "./ExperimentalBadge";
import { experimentalVendor } from "../locale";
import { EXPERIMENTAL_VENDORS } from "../../../packages/client/src/components/machine/sections";

const t=machine.providers.models;
const labels={cli:t.tagCli,upstream:t.tagUpstream,custom:t.tagCustom};
const tips={cli:t.tagCliTitle,upstream:t.tagUpstreamTitleBare,custom:t.tagCustomTitle};
const badges={claude:t.familyBadgeClaude,codex:t.familyBadgeCodex,gemini:t.familyBadgeGemini,other:t.familyBadgeOther};
const hint=(text:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{text}</Text></Tooltip>;

type SetupTarget={
  machineId:()=>string|undefined;
  vendor:()=>VendorName;
  onRead:(providers:MachineProvidersResultMsg["providers"]|undefined)=>void;
  onBusy:(busy:boolean)=>void;
  refresh:()=>number;
};

export function ProviderModels(props:{store:KaxStore;setup?:SetupTarget}) {
  const store=props.store;
  const selected=signal<VendorName>(store.machineSettingsTarget()?.vendor??"claude");
  if (!props.setup) effect(()=>{
    const target=store.machineSettingsTarget();
    if(target?.section==="providers" && target.vendor) selected.set(target.vendor);
  });
  const vendor=props.setup?.vendor??selected;
  const name=(text:string)=>text.replaceAll("{{vendor}}",providerLabel(vendor()));
  const target=computed(()=>{
    if (props.setup) {
      const id=props.setup.machineId();
      return id && id===store.daemonInfo()?.machineId?{id,origin:"local"} as const:undefined;
    }
    const r=store.machineSettingsTarget();
    if (!r || r.section!=="providers") return;
    if (r.relay ? r.relay.url!==store.relayUrl() || r.relay.accountId!==store.relayAccountId()
      : !store.daemonInfo()?.machineId || (r.machineId!=="local" && r.machineId!==store.daemonInfo()?.machineId)) return;
    const origin:"relay"|"local"=r.relay?"relay":"local";
    return {id:store.modelSettingsKey(origin,r.machineId),origin} as const;
  });
  const programs=providerPrograms(store,target,vendor);
  const editor=modelSettings(programs);
  const authBusy=signal(false);
  const setup=props.setup;
  if (setup) {
    effect(()=>setup.onBusy(authBusy() || programs.writing() || programs.reading() || editor.busy()==="write"));
    cleanup(()=>setup.onBusy(false));
    let revision=untracked(setup.refresh);
    effect(()=>{
      const next=setup.refresh();
      if (next!==revision) {
        revision=next;
        untracked(programs.read);
      }
    });
    effect(()=>{
      const parsed=MachineProvidersResult.safeParse(programs.providerReply());
      const rows=parsed.success && target() && !programs.error()?parsed.data.providers:undefined;
      untracked(()=>setup.onRead(rows));
    });
  }
  const hasProgram=computed(()=>!!target());
  const entries=editor.entries;
  const off=()=>store.settings().hiddenModelSources[vendor()]??[];
  const hidden=()=>store.settings().hiddenModels[target()?.id??""]?.[vendor()]??[];
  const shown=computed(()=>entries().filter(e=>!hidden().includes(e.key) &&
    (!e.tags.length || e.tags.some(tag=>!off().includes(tag)))));
  function toggle(tag:ModelSourceTag) {
    if (!target()) return;
    const next=MODEL_SOURCE_TAGS.filter(item=>off().includes(item)!==(item===tag));
    store.updateSettings({hiddenModelSources:{...store.settings().hiddenModelSources,[vendor()]:next}});
  }
  function change(ids:readonly string[]) {
    const host=target();
    if (host) store.updateSettings({hiddenModels:withHiddenModels(store.settings().hiddenModels,host.id,vendor(),ids)});
  }
  return <View class="gap-3">
    {!setup?<View class="flex-row flex-wrap gap-1">
      {vendors.map(v=><Button testID={"models-"+v} selected={vendor()===v} onPress={()=>selected.set(v)}
        class="flex-row gap-1.5 px-2 py-1.5 items-center hover:bg-accent selected:bg-accent rounded-md">
        <ProviderIcon vendor={v} working={store.providerWorking(target()?.origin??"local",target()?.id,v)}/>
        <Text class="text-xs text-foreground font-medium">{providerLabel(v)}</Text>
      </Button>)}
    </View>:null}
    {EXPERIMENTAL_VENDORS.has(vendor())?<View class="flex-row items-start gap-2">
      <ExperimentalBadge store={store}/>
      <Text class="flex-1 text-xs text-muted-foreground">{experimentalVendor(store.settings().locale,providerLabel(vendor()))}</Text>
    </View>:null}
    {hasProgram()?<ProviderExecutableSection state={programs}/>:null}
    {programs.error() && !programs.program()?<View class="gap-2">
      <Text role="alert" class="text-xs text-destructive">{machine.providers.readFailed.replace("{{message}}",programs.error)}</Text>
      <Button class="self-start px-2 py-1 rounded border border-border" testID="provider-retry" onPress={programs.read}>
        <Text class="text-xs text-foreground">{machine.providers.retry}</Text>
      </Button>
    </View>:null}
    {target() && programs.loaded() && vendor()!=="gemini" && !programs.blocked()?<ProviderAccounts store={store} host={target()!} vendor={vendor()}
      checking={programs.writing() || programs.program()?.state==="checking"}/>:null}
    {!target()?<Text class="text-xs text-muted-foreground">Waiting for this machine to connect.</Text>:
    programs.blocked()?<Text class="text-xs text-muted-foreground">{name(machine.providers.executable.configureFirst)}</Text>:
    <View class="bg-card rounded-md border border-border p-3 gap-2">
      {programs.loaded()?<ProviderAuth state={programs} onBusy={setup?value=>authBusy.set(value):undefined}/>:null}
      <ModelHeading editor={editor}/>
      {entries().length?<View class="flex-row flex-wrap gap-1.5 items-center">
        <Text class="text-xs text-muted-foreground">{t.sourceFilterLabel}</Text>
        {MODEL_SOURCE_TAGS.filter(tag=>entries().some(e=>e.tags.includes(tag))).map(tag=>
          <Button testID={"source-"+tag} tooltip={hint(name(tips[tag]))} selected={!off().includes(tag)}
            class="px-2 py-1 rounded-full border border-border selected:bg-accent hover:bg-muted" onPress={()=>toggle(tag)}>
            <Text class={off().includes(tag)?"text-xs text-muted-foreground":"text-xs font-medium text-foreground"}>
              {(off().includes(tag)?"":"✓ ")+labels[tag]}
            </Text>
          </Button>)}
      </View>:null}
      {shown().length?shown().map(entry=>{
        const family=modelFamily(entry.key);
        const badge=entry.key!=="default" && !entry.tags.includes("cli") && family!==vendor();
        return <View class="py-2 border-t border-divider flex-row items-center gap-2">
          <View class="flex-1 gap-1">
            <Text class="text-xs font-medium text-foreground">{entry.label}</Text>
            {entry.label!==entry.shownId?<Text class="text-xs font-mono text-muted-foreground">{entry.shownId}</Text>:null}
            <View class="flex-row flex-wrap gap-1">
              {[...entry.tags.map(tag=>labels[tag]),...(badge?[badges[family??"other"]]:[]),...(entry.longContext?["1M"]:[])]
                .map(label=><Text class="text-[11px] text-muted-foreground bg-accent rounded px-1">{label}</Text>)}
            </View>
          </View>
          {entry.customIds.length?<Button testID={"remove-"+entry.customIds[0]} disabled={editor.disabled()}
            class="rounded hover:bg-accent px-2 py-1" onPress={()=>editor.remove(entry.customIds)}>
            <Text class="text-xs text-destructive">{t.remove}</Text>
          </Button>:null}
          {canHideModel(entry)?<Button testID={"hide-"+entry.key} tooltip={hint(name(t.hideTitle))}
            class="rounded hover:bg-accent px-2 py-1" onPress={()=>change([...hidden(),entry.key])}>
            <Text class="text-xs text-muted-foreground">{t.hide}</Text>
          </Button>:null}
        </View>;
      }):<Text class="text-xs text-muted-foreground">{entries().length?t.filterEmpty:name(t.listEmpty)}</Text>}
      {hidden().length?<View class="gap-2 pt-2 border-t border-divider">
        <Text class="text-sm text-foreground font-semibold">{t.hiddenHeading.replace("{{count}}",String(hidden().length))}</Text>
        <Text class="text-xs text-muted-foreground">{name(t.hiddenLead)}</Text>
        {hidden().map(key=><View class="flex-row gap-2 items-center">
          <Text class="flex-1 text-xs font-mono text-muted-foreground">{key}</Text>
          <Button testID={"restore-"+key} class="rounded hover:bg-accent px-2 py-1"
            onPress={()=>change(hidden().filter(id=>id!==key))}><Text class="text-xs text-foreground">{t.restore}</Text></Button>
        </View>)}
      </View>:null}
      <CustomModels editor={editor}/>
    </View>}
  </View>;
}
