import { cleanup, effect, keymap, platform, Scroll, signal, Text, untracked, View } from "nsh";
import { SandboxSection } from "./SandboxSection";
import { DaemonAddress } from "./DaemonAddress";
import { Button, Dialog } from "nsh/base";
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

  return <Dialog open testID="quick-setup" accessibilityLabel={t().full} backdropClass="bg-black/50"
    class="m-auto w-[900px] max-w-[96%] h-[680px] max-h-[94%] rounded-lg bg-background border border-border overflow-hidden">
    <View class="p-3 border-b border-divider flex-row items-center gap-2 flex-wrap">
      {pages.map((p,i)=><Button testID={"setup-step-"+p} class={smallButton+(page()===p?" bg-row-selected":"")}
        disabled={busy() || !selectable(p)} selected={page()===p} onPress={()=>navigate(p)}>
        <Text class="text-xs text-foreground">{(done()[p] && (p!=="import" || visited())?"✓":i+1)+"  "+t()[p]}</Text>
      </Button>)}
      <View class="flex-1"/>
      <Button testID="setup-later" class={smallButton} disabled={mutating()} onPress={()=>close()}>
        <Text class="text-xs text-foreground">{t().later}</Text>
      </Button>
    </View>
    <View class="px-6 pt-4 gap-1">
      <Text class="text-foreground text-lg font-semibold">{t()[page()]}</Text>
      <Text class="text-muted-foreground text-xs">{t()[`${page()}Lead` as const]}</Text>
      {checking()?<Text class="text-xs text-muted-foreground">{t().checking}</Text>:null}
      {error() || !selectable(page())?<View class="flex-row gap-2 items-center">
        <Text class="text-xs text-destructive flex-1" role="alert">{error() || t().prerequisite}</Text>
        <Button class={smallButton} disabled={busy()} onPress={()=>check()}><Text class="text-xs text-foreground">{t().refresh}</Text></Button>
      </View>:null}
    </View>
    {page()!=="import"?<Scroll class="flex-1" contentClass="gap-4 p-6">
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
      {page()==="agent"?<View class="gap-3">
        <View class="gap-2 flex-row flex-wrap" role="radiogroup">
        {vendors.map(v=><Button role="radio" accessibilityState={{checked:vendor()===v}} disabled={busy()}
          testID={"setup-agent-"+v} class={"rounded-md flex-row gap-2 p-3 flex-1 items-center border border-border hover:bg-accent "+(vendor()===v?"bg-row-selected":"")}
          onPress={()=>vendor.set(v)}>
          <ProviderIcon vendor={v} working={store.providerWorking("local",machineId(),v)}/>
          <View class="gap-0.5 items-start">
            <Text class="text-sm text-foreground">{providerLabel(v)}</Text>
            {EXPERIMENTAL_VENDORS.has(v)?<ExperimentalBadge store={store}/>:null}
          </View>
          <Text class="text-xs text-muted-foreground flex-1">{status(v).reason || ({
            verified:t().authenticated,configured:t().installed,missing:t().missing,unknown:machine().capabilities.includes(v)?t().unknown:t().missing,
            broken:actions().failed,"no-credential":actions().missing,
          })[status(v).state]}</Text>
        </Button>)}
        </View>
        <Button class={smallButton+" self-start"} disabled={busy()} onPress={()=>refresh.update(n=>n+1)}><Text class="text-xs text-foreground">{t().refresh}</Text></Button>
        {machineId()?<ProviderModels store={store} setup={setup}/>:null}
      </View>:null}
    </Scroll>:null}
    {visited()?<View class={page()==="import"?"flex-1":"hidden"}><LocalImport store={store} setup
      locked={()=>checking() || page()!=="import" || !machineId()}/></View>:null}
    <View class="flex-row gap-2 items-center p-4 border-t border-divider">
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
  </Dialog>;
}
