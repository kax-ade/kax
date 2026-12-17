import { keyLabel } from "../keybindings";
import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import { catalogUpdates } from "../catalog";
import { machineCatalog, sidebarCatalog } from "../locale";
import { NewWorkspaceDialog } from "./NewWorkspaceDialog";
import { EngineNotice } from "./EngineNotice";
import { AppUpdateNotice } from "./AppUpdateNotice";
import { Button, Menu, MenuItem, MenuSeparator, Tooltip } from "nsh/base";
import { currentWindow } from "nsh/desktop";
import type { KaxStore } from "../store";
import { Icon, KaxLogo, MenuCheck } from "../ui/icons";
import {
  EYEBROW,
  ICON_BTN_24,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  MENU_SEP_CLASS,
  navRowClass,
  TOOLTIP_CLASS,
} from "../ui/tokens";
import { localBinding } from "../sessionView";
import { MachineAccessMark } from "./MachineAccess";
import { MachineBadges, MachineStatusDot } from "./MachineRowMarks";
import { ChatList } from "./ChatList";
import { BulkDone } from "./BulkDone";
import { spawn } from "../../../packages/client/src/i18n/catalogs/en/spawn";

/**
 * Floating Sidebar card matching Tauri's `SessionSidebarFrame` + `SidebarHead` +
 * `MachineSwitcher` + `WorkspaceNav` + `PROJECTS` heading + `ChatList` 1:1.
 */
export function Sidebar(props: { store: KaxStore }) {
  const { store } = props;
  const copy=computed(()=>sidebarCatalog(store.settings().locale));
  const showCreate=signal(false);
  const connected=()=>store.relayState()==="connected" && !!store.relayUrl();
  effect(()=>{
    store.relayAccountId();
    store.relayUrl();
    store.relayState();
    showCreate.set(false);
  });

  const isThisMachineSelected = () =>
    store.machineFilter() === "all" || store.machineFilter() === "local";

  const localMachineId = () => store.daemonInfo()?.machineId || "local";
  const chatHost=store.sidebarMachine;
  const localBlocked=()=>!store.shared.selected() && isThisMachineSelected() && store.connectionState()!=="connected";
  const updates=computed(()=>{
    const host=chatHost(), catalog=store.catalog.snapshot(), machines=store.machinePlugins();
    if (!host || !catalog?.ok || !Object.hasOwn(machines,host.machineId)) return 0;
    const info=store.daemonInfo();
    const version=host.machineId===(info?.machineId || "local")?info?.kaxVersion:undefined;
    return catalogUpdates(machines[host.machineId]!,catalog.entries,version).size;
  });
  const settingsReason=()=>localBlocked()?copy().workspace.nav.needsEngine:!chatHost()?copy().workspace.nav.machineSettingsNoMachine:undefined;
  const currentSettings=()=>{
    const target=store.machineSettingsTarget();
    const host=chatHost();
    return !!target && !!host && target.machineId===host.machineId && !!target.relay===(host.origin==="relay");
  };
  const noHost=()=>store.relayState()==="connected"?copy().project.machineSwitcher.noMachines:copy().project.machineSwitcher.notConnected;
  const here=()=>chatHost()?.origin==="local" || (!!chatHost() && localBinding(store)===chatHost()?.machineId);
  const scope=computed(()=>{
    const host=chatHost();
    const workspace=store.shared.selected() || (host?.origin==="relay"?
      store.sidebarHosts().find(m=>m.machineId===host.machineId)?.workspaceId:undefined);
    const name=workspace?store.shared.workspaces().find(w=>w.workspaceId===workspace)?.name ?? workspace:
      host?.origin==="local"?copy().project.workspaceRail.localTitle:copy().noWorkspace;
    if(!host) return name;
    const badge=here()?" ("+copy().session.chatList.thisMachineBadge+")":"";
    return (host.origin==="local" && name===host.name?"":name+" - ")+host.name+badge;
  });
  const machineHint=(name:string,placement:"top"|"bottom"="top")=><Tooltip placement={placement} class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{name}</Text></Tooltip>;
  const liveness=(id:string,online?:boolean)=>online===undefined || store.outage.cached()?copy().session.chatList.machineLivenessUnknown:
    store.dialFailures()[id]?.reason || (online?copy().project.machineSwitcher.online:copy().project.machineSwitcher.offline);
  const accessLabel=(id:string)=>{
    const labels=machineCatalog(store.settings().locale);
    const shared=store.shared.sharing().get(id);
    if(shared!==undefined) return shared?labels.sharing.stateShared:labels.sharing.statePrivate;
    const access=store.shared.machineAccess(id);
    return access==="write" || access==="read" || access==="none"?labels.access[access]:"";
  };
  const selectLabel=(name:string)=>copy().project.machineSwitcher.selectMachineAria.replace("{{name}}",()=>name);
  const chatLabel=()=>chatHost()?copy().project.projectActions.newChatTitle.replace("{{machine}}",()=>chatHost()!.name):
    copy().workspace.nav.newChatNoMachine;

  const macTrafficInset = () =>
    platform.os === "macos" ? (currentWindow()?.titleBar()?.left ?? 72) : 0;

  return (
    <View
      testID="session-sidebar"
      class="flex-1 rounded-lg bg-card overflow-hidden flex-col"
    >
      {showCreate()?<NewWorkspaceDialog store={store} close={()=>showCreate.set(false)}/>:null}
      {/* Row 1: 40px SidebarHead — ChatListToggle + KaxLogo lockup + window drag spacer */}
      <View
        class="h-10 px-2 flex-row items-center"
        style={macTrafficInset() > 0 ? { paddingLeft: macTrafficInset() } : undefined}
      >
        <Button
          testID="sidebar-collapse-btn"
          accessibilityLabel={copy().project.workspaceRail.hideSidebarAria}
          tooltip={
            <Tooltip placement="bottom" offset={6} class={TOOLTIP_CLASS}>
              <Text class="text-popover-foreground text-xs">{copy().project.workspaceRail.hideSidebarTitle+" ("+keyLabel(store.settings(),"toggleSidebar")+")"}</Text>
            </Tooltip>
          }
          class={ICON_BTN_24}
          onPress={() => store.toggleSidebar()}
        >
          <Icon name="panelLeft" size={15} tone="muted" />
        </Button>

        <View
          class="flex-1 h-full pl-2 justify-center"
          desktop={{ windowDrag: true }}
        >
          <KaxLogo height={20} />
        </View>
      </View>

      {/* Row 2: MachineSwitcher dropdown + trailing Search button (`MachineSwitcher.tsx`) */}
      <View class="px-2 pb-2 flex-row items-center gap-1">
        <Menu
          placement="bottom"
          align="start"
          offset={4}
          popupClass={`w-72 ${MENU_POPUP_CLASS}`}
          trigger={
            <Button
              testID="machine-switcher-btn"
              accessibilityLabel={copy().project.machineSwitcher.trigger} accessibilityDescription={scope()}
              tooltip={machineHint(scope(),"bottom")}
              class="flex-1 px-2 py-1.5 rounded-md bg-background hover:bg-accent flex-row items-center gap-2"
            >
              <View class="w-3 h-3 shrink-0 items-center justify-center">
                {chatHost()?.origin==="relay"?<MachineAccessMark store={store} machineId={chatHost()!.machineId}/>:null}
              </View>
              <Text class="text-foreground text-sm font-medium truncate flex-1">
                {chatHost()?.name ?? noHost()}
              </Text>
              {here() ? (
                <View class="px-1.5 py-0.5 rounded bg-accent">
                  <Text class="text-muted-foreground text-[10px] font-medium">
                    {copy().session.chatList.thisMachineBadge}
                  </Text>
                </View>
              ) : null}
              {chatHost()?.origin==="relay" && store.outage.cached() ?
                <Text class="text-[11px] px-1 rounded bg-accent text-muted-foreground">{copy().connection.relayOffline.cachedMark}</Text>:null}
              <Icon name="chevronsUpDown" size={14} tone="muted" />
            </Button>
          }
        >
          {/* Machine radio entries */}
          {store.shared.selected()?<Text class="px-2 py-1 text-xs text-muted-foreground truncate">
            {store.shared.workspaces().find(w=>w.workspaceId===store.shared.selected())?.name}
          </Text>:null}
          {!store.shared.selected()?<MenuItem
            testID="switcher-machine-local"
            accessibilityLabel={selectLabel(store.machineDisplayName(localMachineId(),"local"))}
            accessibilityDescription={copy().session.chatList.thisMachineBadge+", "+(store.connectionState()==="connected"?copy().project.machineSwitcher.online:copy().project.machineSwitcher.offline)}
            role="menuitemradio"
            checked={!store.shared.selected() && isThisMachineSelected()}
            class={MENU_ITEM_CLASS}
            onSelect={() => { store.switchWorkspace("local"); }}
          >
            <MenuCheck selected={!store.shared.selected() && isThisMachineSelected()} tone="foreground" />
            <View class="flex-1 flex-col">
              <Text class="text-popover-foreground text-sm font-medium truncate">
                {store.machineDisplayName(localMachineId(), "local")}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <Text class="text-muted-foreground text-xs">{copy().session.chatList.thisMachineBadge}</Text>
                <Text class="text-muted-foreground text-xs">·</Text>
                <Text class="text-muted-foreground text-xs">
                  {store.connectionState() === "connected" ? copy().project.machineSwitcher.online : copy().project.machineSwitcher.offline}
                </Text>
              </View>
            </View>
          </MenuItem>:null}
          {store.sidebarHosts().map((m) => {
            const active = chatHost()?.origin==="relay" && chatHost()?.machineId===m.machineId;
            return (
              <MenuItem
                testID={`switcher-machine-${m.machineId}`}
                role="menuitemradio"
                accessibilityLabel={selectLabel(m.name||m.machineId)}
                accessibilityDescription={[accessLabel(m.machineId),liveness(m.machineId,m.online),localBinding(store)===m.machineId?copy().session.chatList.thisMachineBadge:"",
                  store.outage.cached()?copy().connection.relayOffline.cachedMark:""].filter(Boolean).join(", ")}
                checked={active}
                class={MENU_ITEM_CLASS}
                onSelect={() => store.selectSidebarMachine(m.machineId)}
              >
                <MenuCheck selected={active} tone="foreground" />
                <View class="flex-1 flex-col">
                  <Text tooltip={machineHint(m.name||m.machineId)} class="text-popover-foreground text-sm font-medium truncate">
                    {m.name || m.machineId}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <MachineAccessMark store={store} machineId={m.machineId}/>
                    <MachineStatusDot store={store} machineId={m.machineId} online={m.online} compact/>
                    <Text class="text-muted-foreground text-xs shrink truncate">{liveness(m.machineId,m.online)}</Text>
                    <MachineBadges store={store} machineId={m.machineId} compact/>
                  </View>
                </View>
              </MenuItem>
            );
          })}

          <MenuSeparator class={MENU_SEP_CLASS} />

          <MenuItem
            testID="switcher-plugins-item"
            class={MENU_ITEM_CLASS}
            disabled={localBlocked()}
            accessibilityDescription={localBlocked()?copy().workspace.nav.needsEngine:undefined}
            onSelect={()=>{if (!localBlocked()) store.openPluginStore(chatHost()?.machineId ?? "");}}
          >
            <Icon name="puzzle" size={14} tone="muted" />
            <Text class="text-popover-foreground text-sm flex-1">{copy().workspace.pluginStore.title}</Text>
            {updates() > 0 ? (
              <View testID="plugin-update-badge" class="px-1.5 py-0.5 rounded-full bg-accent"
                accessibilityLabel={(updates()===1?copy().workspace.pluginStore.catalogUpdatesAria_one:
                  copy().workspace.pluginStore.catalogUpdatesAria_other).replace("{{count}}",String(updates()))}>
                <Text class="text-foreground text-[10px] font-medium">
                  {String(updates())}
                </Text>
              </View>
            ) : null}
          </MenuItem>

          <MenuItem
            testID="switcher-home-item"
            class={MENU_ITEM_CLASS}
            onSelect={() => store.openWorkspacePage("home")}
          >
            <Icon name="home" size={14} tone="muted" />
            <Text class="text-popover-foreground text-sm flex-1">
              {store.shared.selected() ? copy().workspace.page.startTitle : copy().workspace.page.homeTitle}
            </Text>
          </MenuItem>

          <MenuItem
            testID="switcher-workspace-settings-item"
            class={MENU_ITEM_CLASS}
            onSelect={()=>store.openWorkspacePage("workspaceSettings")}
          >
            <Icon name="settings" size={14} tone="muted"/>
            <Text class="text-popover-foreground text-sm flex-1">{copy().workspace.page.settingsTitle}</Text>
          </MenuItem>
          {connected() && store.shared.selected()?<MenuItem testID="switcher-invite" class={MENU_ITEM_CLASS}
            accessibilityLabel={copy().project.projectSwitcher.invitePeopleAria}
            onSelect={()=>store.openWorkspacePage("workspaceSettings",false,true)}>
            <Icon name="plus" size={14} tone="muted"/>
            <Text class="text-sm text-popover-foreground">{copy().project.projectSwitcher.invitePeople}</Text>
          </MenuItem>:null}
          <MenuItem
            testID="switcher-refresh-item"
            class={MENU_ITEM_CLASS}
            onSelect={() => {
              if (store.connectionState() === "connected") {
                store.refresh();
              } else {
                void store.connect();
              }
            }}
          >
            <Icon name="refresh" size={14} tone="muted" />
            <Text class="text-popover-foreground text-sm flex-1">
              {store.connectionState() === "connected" ? copy().refresh : copy().connectEngine}
            </Text>
          </MenuItem>
          {connected()?<MenuSeparator class={MENU_SEP_CLASS}/>:null}
          {connected()?<MenuItem testID="switcher-new-workspace" class={MENU_ITEM_CLASS}
            accessibilityLabel={copy().project.projectSwitcher.newWorkspaceAria}
            onSelect={()=>showCreate.set(true)}>
            <Text class="text-sm text-popover-foreground">{copy().project.projectSwitcher.newWorkspace}</Text>
          </MenuItem>:null}
        </Menu>

        <Button
          testID="sidebar-search-page-btn"
          accessibilityLabel={copy().workspace.nav.search}
          accessibilityState={{disabled:localBlocked()}}
          accessibilityDescription={localBlocked()?copy().workspace.nav.needsEngine:undefined}
          tooltip={
            <Tooltip placement="bottom" offset={6} class={TOOLTIP_CLASS}>
              <Text class="text-popover-foreground text-xs">{localBlocked()?copy().workspace.nav.needsEngine:copy().workspace.nav.search+" ("+keyLabel(store.settings(),"openSearch")+")"}</Text>
            </Tooltip>
          }
          class={
            localBlocked()?"w-8 h-8 rounded-md opacity-50 items-center justify-center":store.workspaceDialog() === "search"
              ? "w-8 h-8 rounded-md bg-accent items-center justify-center"
              : "w-8 h-8 rounded-md hover:bg-accent items-center justify-center"
          }
          onPress={() => {if (!localBlocked()) store.openWorkspacePage("search");}}
        >
          <Icon
            name="search"
            size={15}
            tone={store.workspaceDialog() === "search" ? "foreground" : "muted"}
          />
        </Button>
      </View>

      {store.spawnFailure()?<View role="alert" accessibilityLabel={spawn.spawnFailureNotice.ariaLabel}
        class="mx-2 mb-2 rounded-md bg-destructive/10 px-3 py-2 flex-row items-start gap-2">
        <Text class="flex-1 min-w-0 text-xs text-destructive">{spawn.spawnFailureNotice.noSession.replace("{{reason}}",
          ()=>store.spawnFailure()?.reason ?? "")}</Text>
        <Button testID="spawn-failure-dismiss" class="shrink-0 px-1 rounded hover:bg-accent" onPress={()=>store.spawnFailure.set(null)}>
          <Text class="text-xs text-foreground">{spawn.spawnFailureNotice.dismiss}</Text>
        </Button>
      </View>:null}

      {/* Row 3: Exact 3-row WorkspaceNav (`New chat`, `Machine settings`, `Archived`) */}
      <View class="px-2 pb-2 gap-0.5">
        <Button
          testID="new-chat-btn"
          class={navRowClass(store.draftMode() && store.activeWorkspacePage() === null)+(chatHost()?"":" opacity-50")}
          accessibilityLabel={chatHost()?chatLabel():copy().workspace.nav.newChat}
          accessibilityState={{disabled:!chatHost()}}
          accessibilityDescription={chatHost()?undefined:chatLabel()}
          tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{chatLabel()}</Text></Tooltip>}
          onPress={() => {
            const host=chatHost();
            if (host) store.openNewChatDraft(undefined,host.machineId,undefined,host.origin);
          }}
        >
          <Icon name="squarePen" size={14} tone="muted" />
          <Text class="text-foreground text-sm">{copy().workspace.nav.newChat}</Text>
        </Button>

        <Button
          testID="nav-machine-settings-btn"
          class={navRowClass(currentSettings())+(settingsReason()?" opacity-50":"")}
          accessibilityState={{disabled:!!settingsReason()}}
          accessibilityDescription={settingsReason()}
          tooltip={settingsReason()?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{settingsReason()}</Text></Tooltip>:undefined}
          onPress={()=>{
            const host=chatHost();
            if (!host || settingsReason()) return;
            if (currentSettings()) store.closeMachineSettings();
            else store.openMachineSettings(host.machineId,"general",host.origin);
          }}
        >
          <Icon name="settings" size={14} tone="muted" />
          <Text class="text-foreground text-sm">{copy().workspace.nav.machineSettings}</Text>
        </Button>

        <Button
          testID="nav-archived-btn"
          class={navRowClass(store.activeWorkspacePage() === "archived")+(localBlocked()?" opacity-50":"")}
          accessibilityState={{disabled:localBlocked()}}
          accessibilityDescription={localBlocked()?copy().workspace.nav.needsEngine:undefined}
          tooltip={localBlocked()?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{copy().workspace.nav.needsEngine}</Text></Tooltip>:undefined}
          onPress={()=>{
            if (localBlocked()) return;
            if (store.activeWorkspacePage()==="archived") store.closeWorkspacePage();
            else store.openWorkspacePage("archived");
          }}
        >
          <Icon name="archive" size={14} tone="muted" />
          <Text class="text-foreground text-sm flex-1">{copy().workspace.nav.archived}</Text>
        </Button>
      </View>

      <AppUpdateNotice updates={store.updates}/>
      {store.engineBlocked()?null:!store.settings().daemonAddress && store.engine.visible()?<EngineNotice store={store}/>:
      store.connectionState() !== "connected" && store.connectionState() !== "connecting" &&
        (!store.engine.notice() || store.engine.status()?.state==="running" || store.settings().daemonAddress) ? (
        <View class="mx-2 mb-2 px-2.5 py-2 rounded-md bg-background flex-row items-center justify-between gap-2">
          <Text class="text-muted-foreground text-xs flex-1">{copy().engineOffline}</Text>
          <Button
            testID="connect-btn"
            class="px-2 py-0.5 rounded bg-accent hover:bg-row-selected"
            onPress={() => void store.connect()}
          >
            <Text class="text-foreground text-xs font-medium">{copy().workspace.machines.connect}</Text>
          </Button>
        </View>
      ) : null}

      {/* Row 4: PROJECTS eyebrow heading with `...` menu and `+` button (`ChatList.tsx:176-220`) */}
      <View class="px-3 pt-2 pb-1 flex-row items-center gap-1">
        <Text class={`${EYEBROW} flex-1 truncate`}>{copy().session.chatList.heading.toUpperCase()}</Text>

        <Menu
          placement="bottom"
          align="end"
          offset={4}
          popupClass={`w-[300px] ${MENU_POPUP_CLASS}`}
          trigger={
            <Button
              testID="projects-menu-btn"
              accessibilityLabel={copy().session.chatList.projectsMenu}
              class={ICON_BTN_24}
            >
              <Icon name="moreHorizontal" size={14} tone="muted" />
            </Button>
          }
        >
          <MenuItem
            testID="projects-menu-open"
            class={MENU_ITEM_CLASS}
            onSelect={() => store.openWorkspacePage("projects")}
          >
            <Icon name="folder" size={14} tone="muted" />
            <Text class="text-popover-foreground text-sm">{copy().session.chatList.openProjects}</Text>
          </MenuItem>
          <MenuItem testID="chat-list-bulk-done" class={MENU_ITEM_CLASS} onSelect={store.filing.open}>
            <Icon name="archive" size={14} tone="muted"/>
            <Text class="text-popover-foreground text-sm">{copy().session.bulkDone.menuItem}</Text>
          </MenuItem>
          <MenuItem testID="projects-local-only" class={MENU_ITEM_CLASS} role="menuitemcheckbox"
            checked={store.settings().hideProjectsWithoutLocalFolder}
            onSelect={()=>store.updateSettings({hideProjectsWithoutLocalFolder:!store.settings().hideProjectsWithoutLocalFolder})}>
            <MenuCheck selected={store.settings().hideProjectsWithoutLocalFolder}/>
            <Text class="text-popover-foreground text-sm">{copy().session.chatList.hideProjectsWithoutLocalFolder}</Text>
          </MenuItem>
          <MenuItem
            testID="projects-menu-search"
            class={MENU_ITEM_CLASS}
            disabled={localBlocked()}
            accessibilityDescription={localBlocked()?copy().workspace.nav.needsEngine:undefined}
            onSelect={() => {if (!localBlocked()) store.openWorkspacePage("search");}}
          >
            <Icon name="search" size={14} tone="muted" />
            <Text class="text-popover-foreground text-sm">{copy().search}</Text>
          </MenuItem>
          <MenuSeparator class={MENU_SEP_CLASS} />
          <MenuItem
            testID="projects-menu-palette"
            class={MENU_ITEM_CLASS}
            onSelect={() => store.commandPaletteOpen.set(true)}
          >
            <Icon name="command" size={14} tone="muted" />
            <Text class="text-popover-foreground text-sm">{copy().palette}</Text>
          </MenuItem>
        </Menu>

        <Button
          testID="add-project-btn"
          accessibilityLabel={copy().session.chatList.addProject}
          tooltip={
            <Tooltip placement="bottom" offset={6} class={TOOLTIP_CLASS}>
              <Text class="text-popover-foreground text-xs">{copy().session.chatList.addProject}</Text>
            </Tooltip>
          }
          class={ICON_BTN_24}
          onPress={() => store.openWorkspacePage("newProject")}
        >
          <Icon name="plus" size={14} tone="muted" />
        </Button>
      </View>

      {/* Row 5: Scrollable project-grouped ChatList */}
      <BulkDone store={store}/>
      <Scroll class="flex-1" contentClass="px-1 pb-2">
        <ChatList store={store} />
      </Scroll>
    </View>
  );
}
