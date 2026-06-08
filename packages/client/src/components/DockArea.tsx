import { DockviewReact, type DockviewReadyEvent } from "dockview";
import { dockComponents, dockviewHost } from "../dock/panels.js";
import { createDockController, type DockController } from "../dock/controller.js";

export function DockArea({ onReady }: { onReady: (controller: DockController) => void }) {
  function handleReady(event: DockviewReadyEvent) {
    onReady(createDockController(dockviewHost(event.api)));
  }
  return <DockviewReact className="dockview-theme-cadre h-full" components={dockComponents} onReady={handleReady} />;
}
