import { DockviewReact, type DockviewReadyEvent } from "dockview";
import { dockComponents, dockviewHost } from "../dock/panels.js";
import { createDockController, type DockController } from "../dock/controller.js";
import { useStoreApi } from "../react/context.js";
import { DockTab } from "../dock/DockTab.js";

// Reached through dynamic imports so that merely rendering the dock in a jsdom
// test never pulls the VS Code service graph in behind it.
async function announceDock(controller: DockController): Promise<void> {
  const { setDockController } = await import("../workbench/services.js");
  setDockController(controller);
}

async function failPanelId(panelId: string): Promise<void> {
  const { failPanel } = await import("../workbench/registry.js");
  failPanel(panelId);
}

export function DockArea({ onReady }: { onReady: (controller: DockController) => void }) {
  const store = useStoreApi();

  function handleReady(event: DockviewReadyEvent) {
    const api = event.api;
    const saved = store.getState().dockLayout;
    if (saved) {
      try { api.fromJSON(saved as Parameters<typeof api.fromJSON>[0]); }
      catch { /* corrupt/incompatible layout - start fresh */ }
    }
    api.onDidLayoutChange(() => {
      try { store.getState().setDockLayout(api.toJSON()); }
      catch { /* ignore serialization errors */ }
    });
    const controller = createDockController(dockviewHost(api));
    // Drive the controller from dockview events by ANY path - including the native
    // tab close button (which bypasses the controller) and layout restore. Add re-titles
    // for disambiguation; remove prunes nav history then re-titles; activation feeds the
    // MRU group order and nav history.
    api.onDidAddPanel(() => controller.relabel());
    api.onDidRemovePanel((panel) => {
      controller.recordRemoval(panel.id);
      // A panel removed before its editor registered would otherwise leave an
      // openEditor waiter pending forever. See the workbench design doc 4.3.
      void failPanelId(panel.id);
    });
    api.onDidActivePanelChange((panel) => controller.recordActivation(panel?.id));
    // The bridge queues file-open requests until this resolves, so it must be
    // told about the controller however the dock came to exist.
    void announceDock(controller);
    onReady(controller);
  }

  return <DockviewReact className="dockview-theme-cadre h-full" components={dockComponents} defaultTabComponent={DockTab} onReady={handleReady} />;
}
