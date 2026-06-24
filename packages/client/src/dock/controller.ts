import type { DockHost } from "./host.js";
import { fileTabLabels } from "./labels.js";

export const SESSION_PANEL_PREFIX = "session:";
export const sessionPanelId = (sessionId: string): string => `${SESSION_PANEL_PREFIX}${sessionId}`;
export const filePanelId = (path: string): string => `file:${path}`;

export interface DockController {
  openSession(sessionId: string): void;
  closeSession(sessionId: string): void;
  openFile(sessionId: string, path: string): void;
  closeTab(id: string): void;
  /** Recompute file-tab titles (basename when unique, disambiguated on clash). */
  relabel(): void;
  /** Record that a panel became active (drives MRU group order + nav history). */
  recordActivation(panelId: string | undefined): void;
  /** Record that a panel was removed (prunes it from nav history). */
  recordRemoval(panelId: string): void;
  back(): void;
  forward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  host: DockHost;
}

export function createDockController(host: DockHost): DockController {
  const pathOf = (p: { id: string; params: Record<string, unknown> }) =>
    String((p.params as { path?: string }).path ?? p.id.slice(5));

  let mruGroups: string[] = [];
  let entries: string[] = [];
  let cursor = -1;
  let navigating = false;

  function relabel() {
    const filePanels = host.panels().filter((p) => p.id.startsWith("file:"));
    const labels = fileTabLabels(filePanels.map(pathOf));
    for (const p of filePanels) {
      const label = labels.get(pathOf(p));
      if (label) p.setTitle(label);
    }
  }

  function recordActivation(panelId: string | undefined) {
    if (!panelId) return;
    // MRU updates even during navigation: back/forward changes which dock is
    // focused, so the next opened file should land in the dock you landed on.
    const gid = host.groupIdOf(panelId);
    if (gid) mruGroups = [gid, ...mruGroups.filter((g) => g !== gid)];
    if (navigating) return;
    // Dedup guard is the real protection against echoed activations: back/forward
    // re-activate entries[cursor], so the echo equals the current entry regardless
    // of whether dockview delivers the event sync or async. `navigating` is a hint.
    if (entries[cursor] === panelId) return;
    entries = [...entries.slice(0, cursor + 1), panelId];
    cursor = entries.length - 1;
  }

  function recordRemoval(panelId: string) {
    let newCursor = cursor;
    const next: string[] = [];
    entries.forEach((e, i) => {
      if (e === panelId) { if (i <= cursor) newCursor--; }
      else next.push(e);
    });
    entries = next;
    cursor = Math.max(-1, Math.min(newCursor, entries.length - 1));
    relabel();
  }

  function activateCurrent() {
    const id = entries[cursor];
    const panel = host.getPanel(id);
    if (!panel) return;
    navigating = true;
    panel.setActive();
    navigating = false;
  }

  return {
    host,
    openSession(sessionId) {
      const id = sessionPanelId(sessionId);
      const existing = host.getPanel(id);
      if (existing) { existing.setActive(); return; }
      host.addPanel({ id, component: "session", params: { sessionId }, title: "Session" }).setActive();
    },
    closeSession(sessionId) {
      const id = sessionPanelId(sessionId);
      host.removePanel(id);
      recordRemoval(id);
    },
    openFile(sessionId, path) {
      const id = filePanelId(path);
      const existing = host.getPanel(id);
      if (existing) { existing.setActive(); return; }
      const title = path.split("/").pop() ?? path;
      const sessionGroups = new Set(
        host.panels()
          .filter((p) => p.id.startsWith(SESSION_PANEL_PREFIX))
          .map((p) => host.groupIdOf(p.id))
          .filter((g): g is string => !!g),
      );
      const live = new Set(host.groupIds());
      const target = mruGroups.find((g) => !sessionGroups.has(g) && live.has(g));
      const position = target
        ? ({ referenceGroup: target, direction: "within" } as const)
        : ({ direction: "right" } as const);
      host.addPanel({ id, component: "file", params: { sessionId, path }, title, position }).setActive();
      relabel();
    },
    closeTab(id) { host.removePanel(id); recordRemoval(id); },
    relabel,
    recordActivation,
    recordRemoval,
    back() {
      if (cursor <= 0) return;
      cursor--;
      activateCurrent();
    },
    forward() {
      if (cursor >= entries.length - 1) return;
      cursor++;
      activateCurrent();
    },
    canGoBack: () => cursor > 0,
    canGoForward: () => cursor >= 0 && cursor < entries.length - 1,
  };
}
