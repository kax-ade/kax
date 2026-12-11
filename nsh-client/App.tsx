import { computed, effect, mount, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Window } from "nsh/desktop";
import { CommandPalette } from "./src/components/CommandPalette";
import { PluginsModal } from "./src/components/PluginsModal";
import { ReferenceColumn } from "./src/components/ReferenceColumn";
import { SessionColumn } from "./src/components/SessionColumn";
import { SettingsModal } from "./src/components/SettingsModal";
import { Sidebar } from "./src/components/Sidebar";
import { WorkspaceRail } from "./src/components/WorkspaceRail";
import { setupDesktopIntegration } from "./src/desktop";
import { createKaxStore } from "./src/store";
import { shouldStackReference } from "./src/workspace";

const RAIL_WIDTH = 60;

export function KaxApp() {
  const store = createKaxStore();
  let bootAttempted = false;

  setupDesktopIntegration(store);

  effect(() => {
    if (!bootAttempted) {
      bootAttempted = true;
      void store.loadSettings();
      void store.connect();
    }
  });

  const sidebarWidth = () => store.settings().sidebarWidth;

  // Below 1200px workspace width, Reference stacks ABOVE Session.
  const isStacked = computed(() => {
    const wsWidth = Math.max(0, windowSize().width - RAIL_WIDTH - sidebarWidth());
    return shouldStackReference(wsWidth);
  });

  return (
    <View class="flex-1 bg-background flex-row">
      {/* Far-left 60px Workspace Rail (matching Tauri WorkspaceRail) */}
      <WorkspaceRail store={store} />

      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1"
        handleClass="bg-transparent w-[4px] group-hover:bg-primary/40"
      >
        <ResizablePanel
          size={sidebarWidth()}
          minSize={220}
          maxSize={420}
          fixed
          onResize={(e) => store.updateSettings({ sidebarWidth: e.size })}
        >
          <Sidebar store={store} />
        </ResizablePanel>

        {/* Unified Session + Reference Workspace */}
        <ResizablePanel minSize={420}>
          <View class="flex-1 p-1.5 bg-background">
            {!store.hasReferenceColumn() ? (
              /* I3: With no reference tabs open, Session takes 100% width. */
              <SessionColumn store={store} />
            ) : isStacked() ? (
              /* Stacked (< 1200px): Reference on TOP, Session on BOTTOM. */
              <ResizablePanelGroup
                axis="vertical"
                class="flex-1 gap-1.5"
                handleClass="bg-transparent h-[6px] group-hover:bg-primary/40"
              >
                <ResizablePanel minSize={220}>
                  <ReferenceColumn store={store} />
                </ResizablePanel>
                <ResizablePanel minSize={240}>
                  <SessionColumn store={store} />
                </ResizablePanel>
              </ResizablePanelGroup>
            ) : (
              /* Wide (>= 1200px): Session on LEFT (I1), Reference on RIGHT (I2). */
              <ResizablePanelGroup
                axis="horizontal"
                class="flex-1 gap-1.5"
                handleClass="bg-transparent w-[6px] group-hover:bg-primary/40"
              >
                <ResizablePanel minSize={380}>
                  <SessionColumn store={store} />
                </ResizablePanel>
                <ResizablePanel size={560} minSize={320}>
                  <ReferenceColumn store={store} />
                </ResizablePanel>
              </ResizablePanelGroup>
            )}
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>

      {/* Native Dialog Overlays */}
      <CommandPalette store={store} />
      <SettingsModal store={store} />
      <PluginsModal store={store} />
    </View>
  );
}

mount(() => (
  <Window
    id="main"
    title="Kax"
    defaultSize={{ width: 1440, height: 880 }}
    minSize={{ width: 800, height: 500 }}
    defaultPosition="center"
    restoreBounds
  >
    {KaxApp}
  </Window>
));
