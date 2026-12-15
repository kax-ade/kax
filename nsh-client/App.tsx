import { cleanup, computed, effect, mount, Storage, untracked, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { currentWindow, Window } from "nsh/desktop";
import { CommandPalette } from "./src/components/CommandPalette";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { WorkspaceDialogHost, WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";
import { PluginsModal } from "./src/components/PluginsModal";
import { ReferenceColumn } from "./src/components/ReferenceColumn";
import { DesktopPet } from "./src/components/DesktopPet";
import { SessionColumn } from "./src/components/SessionColumn";
import { SettingsModal } from "./src/components/SettingsModal";
import { LaunchNotes } from "./src/components/ReleaseNotes";
import { ProjectSettings } from "./src/components/pages/ProjectSettings";
import { Sidebar } from "./src/components/Sidebar";
import { WorkspaceRail } from "./src/components/WorkspaceRail";
import { setupDesktopIntegration } from "./src/desktop";
import "./src/fonts";
import { createKaxStore } from "./src/store";
import { shouldStackReference } from "./src/workspace";
import { RelayOfflineBar } from "./src/components/RelayOfflineBar";
import { SyncNotices } from "./src/components/SyncPane";
import { RelayAuthRequired } from "./src/components/RelayAuthRequired";
import { EnginePanel } from "./src/components/EnginePanel";
import { PaneBoundary } from "./src/components/PaneBoundary";
import { WorkbenchProblems } from "./src/components/WorkbenchProblems";
import { UPDATE_INTERVAL } from "./src/updates";
import { DAEMON_POLL_INTERVAL_MS } from "../packages/client/src/daemon/status";

const RAIL_WIDTH = 60;

export function KaxApp() {
  const store = createKaxStore(undefined,undefined,Storage);
  cleanup(store.sync.watch());
  void store.inbox.load(Storage);
  let bootAttempted = false;

  setupDesktopIntegration(store);

  effect(() => {
    if (!bootAttempted) {
      bootAttempted = true;
      void store.loadSettings();
    }
  });

  let bootConnected=false;
  effect(()=>{
    if(!store.settingsLoaded()) return;
    const timer=setInterval(()=>void store.updates.check("timer"),UPDATE_INTERVAL);
    untracked(()=>void store.updates.check("launch"));
    return ()=>clearInterval(timer);
  });
  let setupOwned=false;
  let routedToSettings=false;
  effect(()=>{
    if (!store.settingsLoaded() || store.settings().daemonAddress) return;
    const first=setTimeout(()=>void store.engine.poll(),0);
    const timer=setInterval(()=>void store.engine.poll(),DAEMON_POLL_INTERVAL_MS);
    return ()=>{clearTimeout(first);clearInterval(timer);};
  });
  effect(()=>{
    if (bootConnected || !store.settingsLoaded()) return;
    bootConnected=true;
    store.considerQuickSetup();
    setupOwned=store.setupOpen();
    if (store.connectionState()==="disconnected") {
      const managed=!store.settings().daemonAddress;
      void store.connect().then(()=>{
        if (!managed || store.settings().daemonAddress) return;
        if (store.connectionState()==="error")
          return store.engine.boot(()=>!store.settings().daemonAddress && store.connectionState()==="error");
      });
    }
  });
  effect(()=>{
    if (routedToSettings || setupOwned || !store.engineBlocked() || store.settings().daemonAddress ||
        store.engine.checking() || store.engine.busy() || store.engine.failure()) return;
    const status=store.engine.status();
    if (status?.state!=="stopped" || status.canStart!==false || status.error) return;
    routedToSettings=true;
    if (!store.setupOpen() && !store.settingsOpen() && !store.machineSettingsTarget())
      store.openMachineSettings(store.daemonInfo()?.machineId || "local","daemon","local");
  });

  return <PaneBoundary label="the workspace" render={()=><Workspace store={store}/>}/>;
}

function Workspace(props:{store:ReturnType<typeof createKaxStore>}) {
  const store=props.store;
  const chatTarget=()=>JSON.stringify([store.draftMode(),store.selectedSessionId()]);
  const refTarget=()=>store.activeReferenceTab()?.id;
  const sidebarWidth = () => store.settings().sidebarWidth;
  const isMaximized = () => currentWindow()?.state()?.mode === "maximized";

  // Below 1200px workspace width, Reference stacks ABOVE Session.
  const isStacked = computed(() => {
    const sbW = store.sidebarHidden() ? 0 : sidebarWidth();
    const rail = store.settings().railAutoHide ? 0 : RAIL_WIDTH + 6;
    const wsWidth = Math.max(0, windowSize().width - rail - sbW
      - (isMaximized() ? 6 : 12) - (sbW ? 6 : 0));
    return shouldStackReference(wsWidth);
  });

  const workspaceArea = () => (
    <View class="flex-1 relative bg-background">
      <RelayOfflineBar store={store}/>
      <SyncNotices store={store}/>
      {store.requiresRelayAuth() ? <RelayAuthRequired store={store}/> : store.activeWorkspacePage() !== null ? (
        <PaneBoundary label="this page" target={store.activeWorkspacePage} render={()=><WorkspacePageHost store={store}/>}/>
      ) : !store.hasReferenceColumn() ? (
        /* I3: With no reference tabs open, Session takes 100% width. */
        <PaneBoundary label="this chat" target={chatTarget} render={()=><SessionColumn store={store}/>}/>
      ) : isStacked() ? (
        /* Stacked (< 1200px): Reference on TOP, Session on BOTTOM. */
        <ResizablePanelGroup
          axis="vertical"
          class="flex-1"
          handleClass="bg-transparent h-[6px] group-hover:bg-primary/40"
        >
          <ResizablePanel minSize={220}>
            <PaneBoundary label="the reference pane" target={refTarget} render={()=><ReferenceColumn store={store}/>}/>
          </ResizablePanel>
          <ResizablePanel minSize={240}>
            <PaneBoundary label="this chat" target={chatTarget} render={()=><SessionColumn store={store}/>}/>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        /* Wide (>= 1200px): Session on LEFT (I1), Reference on RIGHT (I2). */
        <ResizablePanelGroup
          axis="horizontal"
          class="flex-1"
          handleClass="bg-transparent w-[6px] group-hover:bg-primary/40"
        >
          <ResizablePanel minSize={380}>
            <PaneBoundary label="this chat" target={chatTarget} render={()=><SessionColumn store={store}/>}/>
          </ResizablePanel>
          <ResizablePanel size={560} minSize={320}>
            <PaneBoundary label="the reference pane" target={refTarget} render={()=><ReferenceColumn store={store}/>}/>
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
      {store.engineBlocked()?<EnginePanel store={store}/>:null}
    </View>
  );

  return (
    <View
      class={
        isMaximized()
          ? "flex-1 bg-background flex-row pl-1.5 pb-1.5 gap-1.5"
          : "flex-1 bg-background flex-row p-1.5 gap-1.5"
      }
    >
      {/* Far-left 60px transparent Workspace Rail (`AppShell.tsx:940`) */}
      <WorkspaceRail store={store} />

      {store.sidebarHidden() ? (
        workspaceArea()
      ) : (
        <ResizablePanelGroup
          axis="horizontal"
          class="flex-1"
          handleClass="bg-transparent w-[6px] group-hover:bg-primary/40"
        >
          <ResizablePanel
            size={sidebarWidth()}
            minSize={240}
            maxSize={560}
            fixed
            onResize={(e) => store.updateSettings({ sidebarWidth: e.size })}
          >
            <PaneBoundary label="the sidebar" render={()=><Sidebar store={store}/>}/>
          </ResizablePanel>

          <ResizablePanel minSize={380}>
            {/* The native splitter occupies one pixel of the six-pixel gutter. */}
            <View class="flex-1 pl-[5px]">{workspaceArea()}</View>
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {/* Native Dialog Overlays */}
      <DesktopPet store={store}/>
      <WorkbenchProblems problems={store.problems}/>
      <WorkspaceDialogHost store={store}/>
      <CommandPalette store={store} />
      <SettingsModal store={store} />
      {store.projectDialog() ? <ProjectSettings store={store} /> : null}
      <MachineSettingsDialog store={store} />
      <PluginsModal store={store} />
      <LaunchNotes store={store} />
    </View>
  );
}

mount(() => (
  <Window
    id="main"
    title="Kax"
    titleBar={{ style: "hidden", height: 40 }}
    defaultSize={{ width: 1440, height: 880 }}
    minSize={{ width: 800, height: 500 }}
    defaultPosition="center"
    restoreBounds
  >
    {()=><PaneBoundary label="the app" render={KaxApp}/>}
  </Window>
));
