import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Switch } from "nsh/base";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { project } from "../../../../packages/client/src/i18n/catalogs/en/project";
import { settings } from "../../../../packages/client/src/i18n/catalogs/en/settings";
import { MACHINE_SESSION_PAGE_SIZES, type MachineSessionView } from "../../../../packages/client/src/store/machineSessionView";
import type { KaxStore } from "../../store";
import { chatView } from "../../sessionView";
import { WorkspaceGeneral } from "./WorkspaceGeneral";
import { WorkspaceMembers } from "./WorkspaceMembers";
import { WorkspaceInvite } from "./WorkspaceInvite";
import { WorkspaceArchives } from "./WorkspaceArchives";
import { WorkspaceMachines } from "./WorkspaceMachines";
import { canManageWorkspace } from "../../workspaceTrust";

const labels = workspace.section;
const choices = project.machineSwitcher;

function ViewSettings(props:{store:KaxStore}) {
  const store = props.store;
  const chosen = signal("");
  const machines = () => {
    const {remote, filter, workspace, accountId} = store.workspaceTarget();
    if (!remote) {
      const id = store.daemonInfo()?.machineId;
      return id ? [id] : [];
    }
    if (store.relayAccountId() !== accountId) return [];
    if (!workspace) return [filter];
    if (store.shared.selected() !== workspace) return [];
    return [...new Set(store.projects().flatMap(p => p.machineId ? [p.machineId] : []))];
  };
  const machine = () => machines().includes(chosen()) ? chosen() : machines()[0] ?? "";
  const view = () => chatView(store, machine());
  function change(patch:Partial<MachineSessionView>) {
    const id = machine();
    if (!id) return;
    store.updateSettings({machineSessionViews:{...store.settings().machineSessionViews,[id]:{...view(),...patch}}});
  }
  function pick<K extends keyof MachineSessionView>(key:K,label:string,values:[MachineSessionView[K],string][]) {
    return <View class="gap-2">
      <Text class="text-sm text-foreground font-medium">{label}</Text>
      <View class="flex-row flex-wrap gap-1">
        {values.map(([value,text])=><Button testID={`view-${key}-${value}`} onPress={()=>change({[key]:value})}
          class={"h-8 rounded-md px-3 justify-center "+(view()[key]===value?"bg-primary":"bg-muted hover:bg-accent")}>
          <Text class={"text-xs "+(view()[key]===value?"text-primary-foreground":"text-foreground")}>{text}</Text>
        </Button>)}
      </View>
    </View>;
  }
  return <View class="gap-4">
    <View class="flex-row items-center gap-3">
      <Text class="text-sm flex-1 text-foreground">{settings.appearance.showAutomated}</Text>
      <Switch accessibilityLabel={settings.appearance.showAutomated} checked={store.settings().showAutomatedSessions}
        trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
        thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
        onChange={e=>store.updateSettings({showAutomatedSessions:e.checked})}/>
    </View>
    {machine() ? <View class="gap-4 border-t border-divider pt-4">
      {machines().length === 1 ?
        <Text class="text-sm text-foreground font-semibold">{store.machineDisplayName(machine(),store.workspaceTarget().remote ? "relay" : "local")}</Text> :
        <View class="flex-row flex-wrap gap-1">{machines().map(id =>
          <Button class={"rounded-md px-3 h-8 justify-center " + (machine() === id ? "bg-accent" : "bg-muted")}
            onPress={() => chosen.set(id)}>
            <Text class="text-sm text-foreground">{store.machineDisplayName(id,"relay")}</Text>
          </Button>
        )}</View>}
      {pick("groupBy",choices.groupBy,[["project",choices.groupByProject],["folder",choices.groupByFolder]])}
      <Text class="text-xs text-muted-foreground">{choices.groupByHint}</Text>
      {pick("sort",choices.sortBy,[["activity",choices.sortActivity],["created",choices.sortCreated]])}
      {pick("window",choices.show,[["7d",session.chatList.window7d],["1m",session.chatList.window1m],["all",session.chatList.windowAll]])}
      {pick("pageSize",choices.batch,MACHINE_SESSION_PAGE_SIZES.map(n=>[n,String(n)]))}
    </View> : null}
  </View>;
}

function Connection(props:{store:KaxStore}) {
  const store = props.store;
  const target = store.workspaceTarget;
  const busy = signal(false);
  const failure = signal<{owner:ReturnType<typeof target>; message:string} | null>(null);
  const matches = () => !target().remote || (!!target().accountId &&
    store.relayAccountId() === target().accountId && store.relayUrl() === target().url);
  const state = () => !target().remote ? store.connectionState() : matches() ? store.relayState() : "disconnected";
  const status = () => target().remote && matches() && store.relayReconnecting() ? "Reconnecting" :
    {connected:"Connected",connecting:"Connecting",disconnected:"Disconnected",error:"Connection failed"}[state()];
  const account = () => store.relayAccounts().find(a =>
    a.accountId === target().accountId && a.relayUrl === target().url && !a.signedOut);
  const choose = () => target().remote && store.relayState() !== "connecting" &&
    (store.relayState() === "connected" ? !matches() : !account());
  const endpoint = () => target().remote ? target().url || target().name : store.daemonUrl() || "Local";
  const error = () => state() === "connected" || state() === "connecting" ? null :
    (failure()?.owner === target() && failure()?.message) ||
    (!target().remote ? store.connectionError() : matches() ? store.relayError() : null);
  const blocked = () => busy() || (target().remote ? store.relayState() : store.connectionState()) === "connecting";
  const peer=signal(false);
  effect(()=>{
    if (!target().remote || state()!=="connected") return;
    const read=()=>peer.set(store.peerConnected());
    read();
    const timer=setInterval(read,1000);
    return ()=>clearInterval(timer);
  });
  const transport=()=>!target().remote?"Direct":peer()?"P2P":"Relay";
  const color = () => ({connected:"bg-ok",connecting:"bg-warn",error:"bg-destructive",disconnected:"bg-muted-foreground"})[state()];
  async function toggle() {
    if (blocked()) return;
    if (choose()) return store.openSettings("account");
    busy.set(true);
    const owner = target();
    failure.set(null);
    try {
      if (target().remote) {
        if (state() === "connected") await store.disconnectRelay();
        else if (account()) await store.connectRelay(account()!.accountId);
      } else if (state() === "connected") await store.disconnect();
      else await store.connect();
    } catch (err) {
      failure.set({owner, message:err instanceof Error ? err.message : String(err)});
    } finally {
      busy.set(false);
    }
  }
  return <View class="gap-3">
    <View class="flex-row flex-wrap items-center gap-2">
      <View class={"w-2.5 h-2.5 rounded-full "+color()}/>
      <Text class="text-sm text-foreground font-medium" accessibilityLiveRegion="polite">{status()}</Text>
      {state()==="connected"?<View testID="workspace-transport" accessible
        accessibilityLabel={"Transport: "+transport()} class="bg-accent rounded px-1.5 py-0.5">
        <Text class="text-xs text-muted-foreground">{transport()}</Text>
      </View>:null}
    </View>
    <Text class="font-mono text-xs text-muted-foreground">{endpoint()}</Text>
    {choose() ? <Text class="text-xs text-warn">{account() ? "Another account is active." : "not joined"}</Text> : null}
    <Button testID="workspace-toggle-connection" class="h-8 px-3 self-start justify-center rounded-md bg-muted hover:bg-accent"
      disabled={blocked()} onPress={()=>void toggle()}>
      <Text class="text-xs text-foreground">{choose()?"Choose account":state()==="connected"?"Disconnect":"Connect"}</Text>
    </Button>
    {error() ? <Text role="alert" class="text-xs text-destructive">{error()}</Text> : null}
  </View>;
}

export function WorkspaceSettingsPage(props:{store:KaxStore}) {
  const store = props.store;
  const compact = signal(false);
  const active = () => {
    const target = store.workspaceTarget();
    if (!target.workspace || target.workspace !== store.shared.selected() ||
        target.accountId !== store.relayAccountId() || target.url !== store.relayUrl()) return;
    return store.shared.workspaces().find(w => w.workspaceId === target.workspace);
  };
  type Section = "view"|"connection"|"general"|"members"|"invite"|"archives"|"machines";
  const chosen = signal<Section | null>(null);
  effect(()=>{chosen.set(store.workspaceTarget().invite?"invite":store.workspaceTarget().machines?"machines":null);});
  const section = computed(() => !active() && chosen() !== "connection" ? "view" : chosen() ?? "general");
  const generalTarget = computed(() => section() === "general" ? store.workspaceTarget() : null);
  const memberTarget = computed(() => section() === "members" ? store.workspaceTarget() : null);
  const inviteTarget = computed(() => section() === "invite" ? store.workspaceTarget() : null);
  const archivesTarget = computed(() => section() === "archives" ? store.workspaceTarget() : null);
  const inviting = computed(() => !!active() && canManageWorkspace(active()!));
  function item(id: Section) {
    return <Button testID={"workspace-nav-"+id}
      class={"h-7 px-2 justify-center rounded-md "+(section()===id?"bg-background":"hover:bg-background/60")}
      onPress={()=>chosen.set(id)}>
      <Text class="text-xs font-medium text-foreground">{labels[id]}</Text>
    </Button>;
  }
  return <View class="flex-1 flex-row" onLayout={e=>compact.set(e.bounds.size.width<640)}>
    <Scroll class={(compact()?"w-28":"w-44")+" bg-accent"} contentClass="p-2 gap-1">
      <Text class="truncate px-2 pb-2 text-sm font-semibold text-foreground">{active()?.name ?? store.workspaceTarget().name}</Text>
      <Text class="text-xs text-muted-foreground px-2">{labels.local}</Text>
      {item("view")}
      {item("connection")}
      {active() ? <View class="border-t border-divider pt-2 mt-2 gap-1">
        <Text class="text-xs text-muted-foreground px-2">{labels.remote}</Text>
        {item("general")}
        {item("invite")}
        {item("machines")}
        {item("archives")}
        {item("members")}
      </View> : null}
    </Scroll>
    <View class="flex-1 min-w-0">
      <Text class="text-sm font-medium text-foreground px-4 py-2">{labels[section()]}</Text>
      {section()==="machines" ? <Scroll class="flex-1" contentClass="p-4">
        {store.relayState()==="connected" || (store.outage.cached() && store.remoteMachines().length) ? <WorkspaceMachines store={store}/> :
          <Text class="text-xs text-muted-foreground">Reconnect to view machines.</Text>}
      </Scroll> :
      archivesTarget() ? <Scroll class="flex-1" contentClass="p-4">
        {store.relayState()==="connected" ? <WorkspaceArchives store={store}/> :
          <Text class="text-xs text-muted-foreground">Reconnect to view workspace archives.</Text>}
      </Scroll> : inviteTarget() ? <Scroll class="flex-1" contentClass="p-4 gap-2">
        <Text class="text-sm text-foreground font-medium">{"Invite someone to "+(active()?.name ?? "")}</Text>
        {inviting() ? <WorkspaceInvite store={store}/> :
          <Text class="text-xs text-muted-foreground">Only the workspace owner and admins can invite people. Ask one of them for a link.</Text>}
      </Scroll> : memberTarget() ? <Scroll class="flex-1" contentClass="p-4">
        {store.relayState() === "connected" ? <WorkspaceMembers store={store}/> :
          <Text class="text-xs text-muted-foreground">Reconnect to view workspace members.</Text>}
      </Scroll> : generalTarget() ? <Scroll class="flex-1" contentClass="p-4">
        <WorkspaceGeneral store={store}/>
      </Scroll> : section()==="view" ? <Scroll class="flex-1" contentClass="p-4"><ViewSettings store={store}/></Scroll> :
        <Scroll class="flex-1" contentClass="p-4"><Connection store={store}/></Scroll>}
    </View>
  </View>;
}
