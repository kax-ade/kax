import { computed, effect, signal, Text, View } from "nsh";
import type { packageActions } from "../../pluginInstall";
import { PluginPackageDirectory } from "../../../../packages/protocol/src/plugins";
import { Button, Dialog } from "nsh/base";
import { sidebarCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import { SECTION_LABEL } from "../../ui/tokens";

const card="rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 gap-1";
const hint="text-xs text-muted-foreground";
const limit=20;

export function PluginFailures(props:{actions:ReturnType<typeof packageActions>;store:KaxStore;machine:string;name:string}){
  const t=computed(()=>sidebarCatalog(props.store.settings().locale).workspace.pluginStore);
  const details=()=>props.store.pluginDetails(props.machine);
  const pending=signal<{directory:string;snapshot:ReturnType<typeof details>;machine:string;context:string}|null>(null);
  const blocked=()=>props.actions.disabled() || props.actions.switchingBlocked();
  const context=()=>props.store.pluginContext(props.machine===(props.store.daemonInfo()?.machineId||"local")?"local":"relay");
  const valid=()=>{
    const prompt=pending();
    return prompt && prompt.machine===props.machine && prompt.context===context() && prompt.snapshot===details() && !blocked();
  };
  effect(()=>{if(pending() && !valid())pending.set(null);});
  function confirm(){
    const prompt=pending();
    if(!prompt || !valid())return;
    pending.set(null);
    props.actions.deleteBroken(prompt.directory);
  }
  const expanded=signal("");
  const broken=()=>details()?.broken??[];
  const unreadable=()=>details()?.unreadable??[];
  const hidden=()=>unreadable().length-limit;
  const more=()=>expanded()===props.machine?0:broken().length-limit;
  function reason(kind:string){
    switch(kind){
      case "missing-file":return t().unreadableMissingFile;
      case "malformed-manifest":return t().unreadableMalformedManifest;
      case "incompatible-engines":return t().unreadableIncompatibleEngines;
      case "unknown-contribution":return t().unreadableUnknownContribution;
      default:return t().unreadableOther;
    }
  }
  return <View>
    {broken().length || unreadable().length?<View class="gap-2">
      <Text class={SECTION_LABEL}>{t().notLoaded}</Text>
      <Text class={hint}>{t().notLoadedLead.replace("{{machine}}",()=>props.name)}</Text>
      {unreadable().slice(0,limit).map(row=><View class={card}>
        <Text class="text-xs text-foreground font-medium">{row.name??row.pluginId??t().unreadableUnknown}</Text>
        <Text class={hint}>{reason(row.reason)}</Text>
        {row.name && row.pluginId?<Text class={hint+" font-mono"}>{row.pluginId}</Text>:null}
      </View>)}
      {hidden()>0?<Text testID="plugin-store-unreadable-more" class={hint}>
        {(hidden()===1?t().unreadableMore_one:t().unreadableMore_other).replace("{{count}}",String(hidden()))}
      </Text>:null}
      {broken().slice(0,more()>0?limit:undefined).map(row=><View class={card}>
        <Text class="text-xs font-mono text-foreground">{row.directory}</Text>
        {row.category?<Text class={hint}>{reason(row.category)}</Text>:null}
        <Text class={hint+" font-mono"}>{row.reason}</Text>
        <Button testID={"broken-remove-"+row.directory} class="self-start px-2 py-1 rounded hover:bg-accent disabled:opacity-50"
          accessibilityLabel={t().packageDeleteDirectoryAria.replace("{{directory}}",()=>row.directory)}
          disabled={blocked() || !PluginPackageDirectory.safeParse(row.directory).success}
          onPress={()=>pending.set({machine:props.machine,directory:row.directory,snapshot:details(),context:context()})}>
          <Text class="text-xs text-destructive">{t().packageDeleteDirectory}</Text>
        </Button>
      </View>)}
      {more()>0?<Button testID="plugin-store-broken-more" onPress={()=>expanded.set(props.machine)}
        class="rounded px-2 py-1 hover:bg-accent self-start">
        <Text class="text-xs text-foreground">{(more()===1?t().brokenMore_one:t().brokenMore_other).replace("{{count}}",String(more()))}</Text>
      </Button>:null}
    </View>:null}
    {valid()?<Dialog open accessibilityLabel={t().packageDeleteTitle} backdropClass="bg-black/50"
      class="m-auto w-[420px] max-w-[92%] bg-background shadow-lg p-5 rounded-xl gap-4"
      onOpenChange={e=>{if(!e.open)pending.set(null);}}>
      <Text class="text-base font-semibold text-foreground">{t().packageDeleteTitle}</Text>
      <Text class="text-sm text-foreground">{t().packageDeleteDirectoryBody.replace("{{directory}}",()=>pending()?.directory??"").replace("{{machine}}",()=>props.name)}</Text>
      <View class="flex-row justify-end gap-2">
        <Button testID="broken-cancel" class="rounded px-3 py-2 hover:bg-accent" onPress={()=>pending.set(null)}>
          <Text class="text-xs text-foreground">{t().packageDeleteCancel}</Text>
        </Button>
        <Button testID="broken-confirm" class="rounded px-3 py-2 bg-destructive" onPress={confirm}>
          <Text class="text-xs text-white">{t().packageDeleteConfirm}</Text>
        </Button>
      </View>
    </Dialog>:null}
  </View>;
}
