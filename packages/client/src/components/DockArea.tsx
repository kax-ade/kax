import { DockviewReact, type DockviewReadyEvent } from "dockview";
import { dockComponents, dockviewHost } from "../dock/panels.js";
import { createDockController, type DockController } from "../dock/controller.js";
import { useStoreApi } from "../react/context.js";
import { DockTab } from "../dock/DockTab.js";

export function DockArea({ onReady }: { onReady: (controller: DockController) => void }) {
  const store = useStoreApi();

  function handleReady(event: DockviewReadyEvent) {
    const api = event.api;
    const saved = store.getState().dockLayout;
    if (saved) {
      try { api.fromJSON(saved as Parameters<typeof api.fromJSON>[0]); }
      catch { /* corrupt/incompatible layout — start fresh */ }
    }
    api.onDidLayoutChange(() => {
      try { store.getState().setDockLayout(api.toJSON()); }
      catch { /* ignore serialization errors */ }
    });
    const controller = createDockController(dockviewHost(api));
    // Drive the controller from dockview events by ANY path — including the native
    // tab close button (which bypasses the controller) and layout restore. Add re-titles
    // for disambiguation; remove prunes nav history then re-titles; activation feeds the
    // MRU group order and nav history.
    api.onDidAddPanel(() => controller.relabel());
    api.onDidRemovePanel((panel) => controller.recordRemoval(panel.id));
    api.onDidActivePanelChange((panel) => controller.recordActivation(panel?.id));
    onReady(controller);
  }

  return <DockviewReact className="dockview-theme-cadre h-full" components={dockComponents} defaultTabComponent={DockTab} onReady={handleReady} />;
}
