import type { DockHost } from "./host.js";
import { fileTabLabels } from "./labels.js";

export const SESSION_PANEL_ID = "session";
export const filePanelId = (path: string): string => `file:${path}`;

export interface DockController {
  openSession(sessionId: string): void;
  openFile(sessionId: string, path: string): void;
  closeTab(id: string): void;
  /** Recompute file-tab titles (basename when unique, disambiguated on clash).
   * Exposed so the host can re-run it on native add/remove (e.g. the tab close button). */
  relabel(): void;
  host: DockHost;
}

export function createDockController(host: DockHost): DockController {
  const pathOf = (p: { id: string; params: Record<string, unknown> }) =>
    String((p.params as { path?: string }).path ?? p.id.slice(5));
  function relabel() {
    const filePanels = host.panels().filter((p) => p.id.startsWith("file:"));
    const labels = fileTabLabels(filePanels.map(pathOf));
    for (const p of filePanels) {
      const label = labels.get(pathOf(p));
      if (label) p.setTitle(label);
    }
  }
  return {
    host,
    openSession(sessionId) {
      const existing = host.getPanel(SESSION_PANEL_ID);
      if (existing) {
        if (existing.params.sessionId !== sessionId) existing.update({ sessionId });
        existing.setActive();
      } else {
        host.addPanel({ id: SESSION_PANEL_ID, component: "session", params: { sessionId }, title: "Session" }).setActive();
      }
    },
    openFile(sessionId, path) {
      const id = filePanelId(path);
      const existing = host.getPanel(id);
      if (existing) { existing.setActive(); return; }
      const title = path.split("/").pop() ?? path;
      host.addPanel({ id, component: "file", params: { sessionId, path }, title, position: { direction: "right" } }).setActive();
      relabel();
    },
    closeTab(id) { host.removePanel(id); relabel(); },
    relabel,
  };
}
