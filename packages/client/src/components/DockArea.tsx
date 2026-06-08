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
    onReady(createDockController(dockviewHost(api)));
  }

  return <DockviewReact className="dockview-theme-cadre h-full" components={dockComponents} defaultTabComponent={DockTab} onReady={handleReady} />;
}
