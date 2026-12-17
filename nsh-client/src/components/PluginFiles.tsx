import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import { sidebarCatalog } from "../locale";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { PluginIcon } from "../ui/PluginIcon";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../ui/tokens";

export function filesChooser(store:KaxStore,source:"store"|"pin",machine:()=>string,blocked:()=>boolean) {
  const copy=()=>sidebarCatalog(store.settings().locale);
  const chooser=signal("");
  const targets=computed(()=>source==="store"?store.storeFileTargets(machine()):store.pinnedFiles()?.targets??[]);
  const context=()=>JSON.stringify([machine(),store.pluginContext(machine()===(store.daemonInfo()?.machineId || "local")?"local":"relay"),
    store.selectedSessionId(),store.draftMode(),targets().map(tab=>tab.id)]);
  effect(()=>{if (chooser() && (blocked() || chooser()!==context())) chooser.set("");});
  function choose(id:string) {
    if (blocked() || chooser()!==context()) return;
    chooser.set("");
    store.openProjectFiles(machine(),id,source);
  }
  function open() {
    if (blocked()) return;
    const choices=targets();
    if (choices.length===1) store.openProjectFiles(machine(),choices[0].id,source);
    else if (choices.length>1) chooser.set(context());
  }
  function Picker() {
    return <>{chooser()?<Dialog open accessibilityLabel={copy().workspace.pluginSidebar.chooseTarget} backdropClass="bg-black/50"
      class="m-auto w-[440px] max-w-[92%] h-[360px] max-h-[90%] p-5 gap-3 rounded-xl shadow-lg bg-background"
      onOpenChange={e=>{if (!e.open) chooser.set("");}}>
      <Text class="text-base font-semibold text-foreground">{copy().workspace.pluginSidebar.chooseTarget}</Text>
      <Text class="text-sm text-muted-foreground">{store.filesEditor(machine())?.title || copy().session.sessionHeader.files}</Text>
      <Scroll class="flex-1" contentClass="gap-1">
        {targets().map((tab,i)=><Button testID={"plugin-target-"+i}
          class="p-2 gap-1 rounded-md hover:bg-row-hover" onPress={()=>choose(tab.id)}>
          <Text class="text-sm font-medium text-foreground">{store.machineDisplayName(machine())}</Text>
          <Text class="text-xs text-muted-foreground">{tab.root}</Text>
        </Button>)}
      </Scroll>
      <Button class="self-end px-3 py-1.5 rounded-md hover:bg-row-hover" onPress={()=>chooser.set("")}>
        <Text class="text-sm text-foreground">{copy().workspace.pluginSidebar.cancel}</Text>
      </Button>
    </Dialog>:null}</>;
  }
  return {targets,open,Picker};
}

export function PinnedPluginBand(props:{store:KaxStore}) {
  const store=props.store;
  const copy=()=>sidebarCatalog(store.settings().locale);
  const labels=()=>copy().session.chatList;
  const pin=store.pinnedFiles;
  const visible=computed(()=>!!pin());
  const icons=new Map<string,string>();
  const {open,Picker}=filesChooser(store,"pin",()=>pin()?.host??"",()=>!!store.workspaceDialog());
  return <>{visible()?<View class="mb-1" accessibilityLabel={labels().pinnedPluginsAria}>
    <View class="flex-row items-center gap-1 px-2 pt-1">
      <Icon name="pin" size={10} tone="muted"/>
      <Text class="text-muted-foreground text-[11px] font-medium">{labels().pinnedPluginsHeading}</Text>
    </View>
    <View class="group rounded-md hover:bg-row-hover flex-row items-center">
      <Button testID="pinned-files" class="flex-row flex-1 items-center gap-2 py-1.5 pl-2 disabled:opacity-50"
        accessibilityLabel={copy().workspace.pluginStore.openAria.replace("{{plugin}}",()=>pin()!.title)}
        disabled={!pin()!.targets.length} onPress={open}>
        <PluginIcon compact manifest={pin()!.plugin.manifest} machine={pin()!.host} file={pin()!.plugin.iconFile}
          cache={icons} store={store} refresh={()=>0}/>
        <Text class="flex-1 text-xs text-foreground truncate">{pin()!.title}</Text>
      </Button>
      <Button testID="unpin-files" accessibilityLabel={labels().unpinPlugin}
        class={ICON_BTN_24+" mr-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100"}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().unpinPlugin}</Text></Tooltip>}
        onPress={()=>store.setFilesPinned(pin()!.host,false)}>
        <Icon name="pin" size={12} tone="muted"/>
      </Button>
    </View>
    <Picker/>
  </View>:null}</>;
}
