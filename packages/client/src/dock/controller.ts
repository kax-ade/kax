import type { DockHost } from "./host.js";

export const SESSION_PANEL_ID = "session";
export const filePanelId = (path: string): string => `file:${path}`;

export interface DockController {
  openSession(sessionId: string): void;
  openFile(sessionId: string, path: string): void;
  closeTab(id: string): void;
  host: DockHost;
}

export function createDockController(host: DockHost): DockController {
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
    },
    closeTab(id) { host.removePanel(id); },
  };
}
