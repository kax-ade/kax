import { cleanup, effect, keymap, windowSize, type ScrollRef, platform, Scroll, signal, Text, untracked, View } from "nsh";
import { SandboxSection } from "./SandboxSection";
import { DaemonAddress } from "./DaemonAddress";
import { Button, Dialog, Tooltip } from "nsh/base";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { WindowControls } from "./chrome/WindowControls";
import { MachineProvidersResult, type MachineProvidersResultMsg } from "../../../packages/protocol/src/events";
import { MachineNodeResult, type NodeRuntimeResolutionMsg } from "../../../packages/protocol/src/node-runtime";
import { agentStatus } from "../../../packages/client/src/components/home/setupSteps";
import { vendorSelectable } from "../../../packages/client/src/components/draft/vendorSelectable";
import { initialQuickSetupPage, quickSetupPages, type QuickSetupPage } from "../../../packages/client/src/store/quickSetup";
import { nodeRuntimeReady } from "../../../packages/client/src/components/settings/nodeSource";
import { settingsLabels, setupActions } from "../locale";
import type { KaxStore } from "../store";
import type { VendorName } from "../types";
import { AppearanceOptions } from "./SettingsModal";
import { NodeRuntimeSettings } from "./NodeRuntimeSettings";
import { LocalImport, smallButton } from "./pages/NewProjectPage";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import { ProviderModels } from "./ProviderModels";
import { EXPERIMENTAL_VENDORS } from "../../../packages/client/src/components/machine/sections";
import { ExperimentalBadge } from "./ExperimentalBadge";

const pages=quickSetupPages("full");
const vendors:VendorName[]=["claude","codex","gemini"];
export function QuickSetupButton(props:{store:KaxStore;source:"home"|"daemon"}) {
  const store=props.store;
  const t=()=>settingsLabels(store.settings().locale).quickSetup;
  return <Button testID={"setup-launch-"+props.source} class={smallButton+" self-start"}
    disabled={store.importing() || !!store.shared.selected()}
    onPress={()=>{store.closeMachineSettings();store.setupOpen.set(true);}}>
    <Text class="text-xs font-medium text-foreground">{["pending","deferred"].includes(store.settings().quickSetup.state)?t().resume:t().full}</Text>
  </Button>;
}

export function QuickSetup(props:{store:KaxStore}) {
  const store=props.store;
  const t=()=>settingsLabels(store.settings().locale).quickSetup;
  const saved=store.settings().quickSetup;
  const machineId=()=>store.connectionState()==="connected"?store.daemonInfo()?.machineId:undefined;
  const machine=()=>({
    capabilities:store.daemonInfo()?.capabilities?.filter((v):v is VendorName=>vendors.some(x=>v===x))??[],
    unavailable:store.daemonInfo()?.unavailable??[],
  });
  const page=signal<QuickSetupPage>("appearance");
  const vendor=signal<VendorName>(saved.vendor??"claude");
  const node=signal<NodeRuntimeResolutionMsg|undefined>(undefined);
  const providers=signal<MachineProvidersResultMsg["providers"]|undefined>(undefined);
  const refresh=signal(0);
  const providerBusy=signal(false);
  const setup={machineId,vendor,refresh,onRead:(rows:MachineProvidersResultMsg["providers"]|undefined)=>providers.set(rows),
    onBusy:(busy:boolean)=>providerBusy.set(busy)};
  const actions=()=>setupActions(store.settings().locale);
  const problem=signal<string|{key:"stale"|"completionChanged"}>("");
  const error=()=>{
    const value=problem();
    return typeof value==="string"?value:t()[value.key];
  };
  const checking=signal(false);
  const nodeBusy=signal(false);
  const sandboxBusy=signal(false);
  const visited=signal(false);
  const status=(v:VendorName)=>agentStatus(v,machine(),providers());
  const configured=(v:VendorName)=>machine().capabilities?.includes(v)===true &&
    ["verified","configured","broken"].includes(status(v).state);
  const done=()=>({appearance:true,engine:!!machineId(),node:nodeRuntimeReady(node()),
    agent:!!providers() && configured(vendor()),import:true});
  const firstMissing=()=>pages.find(p=>!done()[p]);
  const selectable=(p:QuickSetupPage)=>pages.slice(0,pages.indexOf(p)).every(before=>done()[before]);
  const mutating=()=>nodeBusy() || sandboxBusy() || providerBusy() || store.importing();
  const busy=()=>mutating() || checking();
  const canChat=()=>!firstMissing() && vendorSelectable(machine(),providers(),vendor()).selectable;
  let initialized=false;
  function navigate(next:QuickSetupPage) {
    page.set(next);
    if (next==="import") visited.set(true);
  }
  function close(finished=false,chat=false) {
    if (mutating()) return;
    store.updateSettings({quickSetup:{...saved,...(initialized?{lastPage:page(),vendor:vendor()}:{}),
      state:finished || saved.state==="completed"?"completed":"deferred"}});
    store.setupOpen.set(false);
    if (chat && finished && !store.shared.selected()) {
      if (!store.draftMode() || !store.draftText()) {
        store.openNewChatDraft(store.localProjects()[0]?.path,machineId(),undefined,"local");
        store.spawnVendor.set(vendor());
      } else store.activeWorkspacePage.set(null);
    }
  }

  type Check={id:string;node:string;providers:string;finish:boolean;chat:boolean;timer:ReturnType<typeof setTimeout>};
  let job:Check|undefined;
  function cancel() {
    if (job) clearTimeout(job.timer);
    job=undefined;
    checking.set(false);
  }
  cleanup(cancel);
  // Consume Escape before the native dialog tears down the active step during a write.
  cleanup(keymap.bind("escape",()=>close(),{when:"always",forFocus:true}));
  function check(finish=false,chat=false) {
    cancel();
    problem.set("");
    const id=machineId();
    if (!id) {
      if (page()!=="appearance" || (!initialized && saved.lastPage && saved.lastPage!=="appearance")) navigate("engine");
      return;
    }
    try {
      const runtime=store.machineNode("local",id,"read",null,null);
      const profiles=store.readSetupProviders(id);
      const timer=setTimeout(()=>{cancel();problem.set({key:"stale"});},20000);
      job={id,node:runtime,providers:profiles,finish,chat,timer};
      checking.set(true);
    } catch (cause) {problem.set(String(cause));}
  }
  cleanup(store.watchSetup((_,msg)=>{
    const current=job;
    if (!current || current.id!==machineId()) return;
    const part=msg.requestId===current.node?"node":msg.requestId===current.providers?"providers":undefined;
    if (!part || !msg.requestId) return;
    if (msg.type==="session.event") {
      const ev=msg.event as {kind?:string;data?:{message?:string}}|undefined;
      if (ev?.kind==="error") {cancel();problem.set(ev.data?.message || {key:"stale"});}
      return;
    }
    if (part==="node") {
      const answer=MachineNodeResult.safeParse(msg);
      if (!answer.success || answer.data.machineId!==current.id) return;
      node.set(answer.data.resolution);
    } else {
      const answer=MachineProvidersResult.safeParse(msg);
      if (!answer.success) return;
      providers.set(answer.data.providers);
    }
    current[part]="";
    if (current.node || current.providers) return;
    cancel();
    if (!initialized) {
      initialized=true;
      if (!saved.vendor) vendor.set(vendors.find(configured)??machine().capabilities?.[0]??"claude");
      if (page()==="appearance" || saved.lastPage) navigate(initialQuickSetupPage("full",done(),saved.lastPage));
    }
    if (current.finish) {
      if (firstMissing() || (current.chat && !canChat())) {
        navigate(firstMissing()??"agent");
        problem.set({key:"completionChanged"});
      } else close(true,current.chat);
    }
  }));
  let last:string|null|undefined=null;
  effect(()=>{
    const id=machineId();
    if (last===id) return;
    last=id;
    nodeBusy.set(false);
    node.set(undefined);
    providers.set(undefined);
    untracked(()=>{
      if (initialized && page()!=="appearance") navigate("engine");
      check();
    });
  });
  effect(()=>{if (store.shared.selected()) store.setupOpen.set(false);});

  const widths=signal<Record<string,number>>({});
  const stripWidth=signal(0);
  let steps:ScrollRef|undefined;
  let offset=0;
  effect(()=>{
    const active=page();
    const width=stripWidth();
    const sizes=widths();
    if(!steps || !width || !sizes[active])return;
    const left=pages.slice(0,pages.indexOf(active)).reduce((x,p)=>x+(sizes[p]??0)+8,0);
    const right=left+sizes[active]+16;
    if(left<offset || right>offset+width)
      steps.scrollTo({x:left<offset?left:Math.max(0,right-width),animated:false});
  });
  const sideBySide=()=>windowSize().width>=768;
  const wide=()=>windowSize().width>=640;
  const column=()=>wide()?"w-full max-w-[1024px] self-center px-10":"w-full px-6";
  return <Dialog open testID="quick-setup" accessibilityLabel={t().full} animation="none"
    onOpenChange={event=>{if(!event.open)close();}} class="w-full h-full bg-background overflow-hidden">
    <View testID="setup-toolbar" desktop={{windowDrag:true}} class="h-14 bg-card border-b border-divider flex-row items-center">
      {wide()?<Text class="mx-10 text-sm text-foreground font-semibold">{t().heading}</Text>:null}
      <Scroll horizontal ref={node=>{steps=node??undefined;}} testID="setup-steps"
        onLayout={e=>stripWidth.set(e.bounds.size.width)} onScroll={e=>{offset=e.offset.x;}}
        class="flex-1 h-full" contentClass="flex-row items-center gap-2 px-2" accessibilityLabel={t().title}>
        {pages.map((p,i)=><Button testID={"setup-step-"+p} class={smallButton+(page()===p?" bg-row-selected":"")}
          onLayout={e=>widths.update(prev=>({...prev,[p]:e.bounds.size.width}))}
          accessibilityLabel={t()[p]} disabled={busy() || !selectable(p)} selected={page()===p} onPress={()=>navigate(p)}>
          <Text class="text-xs text-foreground">{(done()[p] && (p!=="import" || page()==="import" || saved.state==="completed")?"✓":i+1)+"  "+t()[p]}</Text>
        </Button>)}
      </Scroll>
      <Button testID="setup-later" class="mx-4 h-8 w-8 rounded-md hover:bg-accent items-center justify-center"
        disabled={mutating()} onPress={()=>close()} accessibilityLabel={t().later}
        tooltip={<Tooltip placement="bottom" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t().later}</Text></Tooltip>}>
        <Icon name="x" size={16} tone="foreground"/>
      </Button>
      <View class="h-10 self-start"><WindowControls store={store}/></View>
    </View>
    <View class={column()+" pt-8 gap-1"}>
      <Text class="text-foreground text-lg font-semibold">{t()[page()]}</Text>
      <Text class="text-muted-foreground text-xs">{t()[`${page()}Lead` as const]}</Text>
      {checking()?<Text class="text-xs text-muted-foreground">{t().checking}</Text>:null}
      {error() || !selectable(page())?<View class="flex-row gap-2 items-center">
        <Text class="text-xs text-destructive flex-1" role="alert">{error() || t().prerequisite}</Text>
        <Button class={smallButton} disabled={busy()} onPress={()=>check()}><Text class="text-xs text-foreground">{t().refresh}</Text></Button>
      </View>:null}
    </View>
    {page()!=="import"?<Scroll class="flex-1" contentClass={column()+" gap-4 py-6"}>
      {page()==="appearance"?<AppearanceOptions store={store}/>:null}
      {page()==="engine"?<View class="gap-3">
        <Text class="text-sm text-foreground">{machineId()?actions().local+" · "+(store.daemonInfo()?.kaxVersion??""):store.connectionError()||settingsLabels(store.settings().locale).connection.nodeNoEngine}</Text>
        <Text class="text-xs text-muted-foreground">{t().process+": "+(store.daemonInfo()?.pid??"—")}</Text>
        <Text class="text-xs text-muted-foreground">{t().stateDirectory+": "+(store.daemonInfo()?.stateDir??store.lockSummary()?.stateDir??"—")}</Text>
        <Button class={smallButton+" self-start"} disabled={busy()} onPress={()=>machineId()?check():void store.connect()}>
          <Text class="text-xs text-foreground">{machineId()?t().refresh:actions().reconnect}</Text>
        </Button>
        <DaemonAddress store={store} setup/>
        {platform.os==="windows"?<SandboxSection store={store} onBusyChange={value=>sandboxBusy.set(value)}/>:null}
      </View>:null}
      {page()==="node"?<NodeRuntimeSettings store={store} request={{machineId:"local",machineName:"Local",section:"node"}}
        onChange={(resolution,pending)=>{if (resolution || !pending) node.set(resolution);nodeBusy.set(pending);}}/>:null}
      {page()==="agent"?<View class={sideBySide()?"gap-4 flex-row":"gap-4"}>
        <View class={sideBySide()?"w-[176px] gap-2":"gap-2"}>
        <View class="gap-1" role="radiogroup" accessibilityLabel={t().agent}>
        {vendors.map(v=><Button role="radio" accessibilityState={{checked:vendor()===v}} disabled={busy()}
          testID={"setup-agent-"+v} class={"rounded-md flex-row gap-2 p-2 items-start hover:bg-accent "+(vendor()===v?"bg-row-selected":"")}
          onPress={()=>vendor.set(v)}>
          <ProviderIcon vendor={v} working={store.providerWorking("local",machineId(),v)}/>
          <View class="gap-0.5 flex-1 items-start">
            <Text class="text-sm text-foreground">{providerLabel(v)}</Text>
            {EXPERIMENTAL_VENDORS.has(v)?<ExperimentalBadge store={store}/>:null}
          <Text class="text-xs text-muted-foreground">{status(v).reason || ({
            verified:t().authenticated,configured:t().installed,missing:t().missing,unknown:machine().capabilities.includes(v)?t().unknown:t().missing,
            broken:actions().failed,"no-credential":actions().missing,
          })[status(v).state]}</Text>
          </View>
        </Button>)}
        </View>
        <Button class={smallButton+" self-start"} disabled={busy()} onPress={()=>refresh.update(n=>n+1)}><Text class="text-xs text-foreground">{t().refresh}</Text></Button>
        </View>
        <View class={sideBySide()?"flex-1 gap-4 border-l border-divider pl-4":"gap-4"}>
          <Text class="text-sm font-semibold text-foreground">{providerLabel(vendor())}</Text>
          {machineId()?<ProviderModels store={store} setup={setup}/>:null}
        </View>
      </View>:null}
    </Scroll>:null}
    {visited()?<View class={page()==="import"?column()+" flex-1":"hidden"}><LocalImport store={store} setup
      locked={()=>checking() || page()!=="import" || !machineId()}/></View>:null}
    <View class="border-t border-divider">
    <View class={column()+" flex-row flex-wrap gap-2 items-center py-4"}>
      {page()!=="appearance"?<Button testID="setup-back" class={smallButton} disabled={busy()}
        onPress={()=>navigate(pages[pages.indexOf(page())-1])}><Text class="text-xs text-foreground">{t().back}</Text></Button>:null}
      <View class="flex-1"/>
      {page()==="import"?<>
        <Button testID="setup-finish" class={smallButton} disabled={busy() || !!firstMissing()} onPress={()=>check(true)}>
          <Text class="text-xs text-foreground">{t().workspace}</Text>
        </Button>
        {canChat()?<Button testID="setup-chat" class={smallButton} disabled={busy()} onPress={()=>check(true,true)}>
          <Text class="text-xs text-foreground">{store.draftText()?t().resumeDraft:actions().newChat}</Text>
        </Button>:null}
      </>:<Button testID="setup-next" class={smallButton} disabled={busy() || !done()[page()] || !selectable(page())}
        onPress={()=>navigate(pages[pages.indexOf(page())+1])}><Text class="text-xs text-foreground">{t().next}</Text></Button>}
    </View>
    </View>
  </Dialog>;
}
