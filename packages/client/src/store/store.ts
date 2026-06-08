import { createStore, type StoreApi } from "zustand/vanilla";
import type { DaemonEventMsg, SessionEventMsg, SessionSummary } from "@cadre/protocol";
import type { Theme, ThemeMode } from "../theme/schema.js";
import { DEFAULT_FONTS, type FontSelection } from "../theme/fonts.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export interface SessionState {
  daemonUrl: string;
  userId: string;
  connection: ConnectionState;
  connectionError?: string;
  sessions: Map<string, SessionSummary>;
  transcripts: Map<string, SessionEventMsg[]>;
  activeSessionId?: string;
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  availableThemes: Theme[];
  dockLayout?: unknown;

  setConnection(state: ConnectionState, error?: string): void;
  setActiveSession(sessionId: string | undefined): void;
  setDaemonUrl(url: string): void;
  setUserId(userId: string): void;
  setThemeId(id: string): void;
  setThemeMode(mode: ThemeMode): void;
  setFonts(fonts: FontSelection): void;
  setAvailableThemes(themes: Theme[]): void;
  setDockLayout(layout: unknown): void;
  applyEvent(event: DaemonEventMsg): void;
}

const STORAGE_KEY = "cadre.settings";

interface PersistedSettings {
  daemonUrl: string;
  userId: string;
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  dockLayout?: unknown;
}

function loadSettings(): PersistedSettings {
  const fallback: PersistedSettings = {
    daemonUrl: "ws://127.0.0.1:7878",
    userId: `gui-${Math.random().toString(36).slice(2, 8)}`,
    themeId: "quiet-editorial",
    themeMode: "system",
    fonts: DEFAULT_FONTS,
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<PersistedSettings>) };
  } catch {
    return fallback;
  }
}

function saveSettings(s: PersistedSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* ignore quota / disabled storage */
  }
}

function currentSettings(get: () => SessionState): PersistedSettings {
  const s = get();
  return { daemonUrl: s.daemonUrl, userId: s.userId, themeId: s.themeId, themeMode: s.themeMode, fonts: s.fonts, dockLayout: s.dockLayout };
}

function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  if (list.some((e) => e.seq === event.seq)) return list;
  const next = [...list, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

export function createSessionStore(): StoreApi<SessionState> {
  const initial = loadSettings();
  return createStore<SessionState>((set, get) => ({
    daemonUrl: initial.daemonUrl,
    userId: initial.userId,
    themeId: initial.themeId,
    themeMode: initial.themeMode,
    fonts: initial.fonts,
    dockLayout: initial.dockLayout,
    availableThemes: [],
    connection: "disconnected",
    sessions: new Map(),
    transcripts: new Map(),
    activeSessionId: undefined,

    setConnection: (state, error) => set({ connection: state, connectionError: error }),
    setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),
    setDaemonUrl: (url) => { set({ daemonUrl: url }); saveSettings(currentSettings(get)); },
    setUserId: (userId) => { set({ userId }); saveSettings(currentSettings(get)); },
    setThemeId: (id) => { set({ themeId: id }); saveSettings(currentSettings(get)); },
    setThemeMode: (mode) => { set({ themeMode: mode }); saveSettings(currentSettings(get)); },
    setFonts: (fonts) => { set({ fonts }); saveSettings(currentSettings(get)); },
    setAvailableThemes: (themes) => set({ availableThemes: themes }),
    setDockLayout: (layout) => { set({ dockLayout: layout }); saveSettings(currentSettings(get)); },

    applyEvent: (event) =>
      set((prev) => {
        switch (event.type) {
          case "session.list.result": {
            const sessions = new Map<string, SessionSummary>();
            for (const s of event.sessions) sessions.set(s.sessionId, s);
            return { sessions };
          }
          case "session.lifecycle": {
            const sessions = new Map(prev.sessions);
            sessions.set(event.sessionId, event.summary);
            return { sessions };
          }
          case "session.event": {
            const transcripts = new Map(prev.transcripts);
            const current = transcripts.get(event.sessionId) ?? [];
            transcripts.set(event.sessionId, insertBySeq(current, event));
            return { transcripts };
          }
          default:
            return {};
        }
      }),
  }));
}
