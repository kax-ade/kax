import { createStore, type StoreApi } from "zustand/vanilla";
import type { TransportInfo } from "@cadre/transport/client";
import type {
  DaemonEventMsg,
  FileStatusEntry,
  MachineInfo,
  OrgEvent,
  OrgTree,
  PresenceViewer,
  ProjectInfo,
  RegistryEvent,
  SessionEventMsg,
  SessionSummary,
  Viewer,
  WorktreeInfo,
  WorktreeStatus,
} from "@cadre/protocol";
import {
  emptyContext,
  projectActive,
  type ActiveScope,
  type ConnectionState,
  type ContextId,
  type PersistedRelayAccount,
  type PinnedWorkspace,
  type RelayContext,
} from "./context.js";
import type { Theme, ThemeMode } from "../theme/schema.js";
import { DEFAULT_FONTS, type FontSelection } from "../theme/fonts.js";

export type { ConnectionState } from "./context.js";

export interface ProjectRef { machineId: string; projectId: string }
export interface Workspace { id: string; name: string; projectRefs: ProjectRef[] }

export interface KeyBindings { navBack: string; navForward: string }

export const DEFAULT_KEYBINDINGS: KeyBindings = { navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" };

export interface OrgState {
  org: OrgTree | undefined;
  setOrgTree(tree: OrgTree | undefined, contextId?: ContextId): void;
  applyOrgEvent(event: OrgEvent, contextId?: ContextId): void;
}

export interface RelayUser {
  relayUrl: string;
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  relayOnly?: boolean;
}

export interface SessionState {
  daemonUrl: string;
  userId: string;
  name: string;
  relayUser?: RelayUser;
  relayAccounts: PersistedRelayAccount[];
  pinnedWorkspaces: PinnedWorkspace[];
  contexts: Map<ContextId, RelayContext>;
  active: ActiveScope;
  connection: ConnectionState;
  connectionError?: string;
  transportMode?: TransportInfo;
  sessions: Map<string, SessionSummary>;
  projects: Map<string, ProjectInfo>;
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  worktreeFiles: Map<string, FileStatusEntry[]>;
  machines: Map<string, MachineInfo>;
  transcripts: Map<string, SessionEventMsg[]>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  activeSessionId?: string;
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  availableThemes: Theme[];
  dockLayout?: unknown;
  workspaces: Workspace[];
  activeWorkspaceId?: string;
  legacyMigratedAt?: number;
  keybindings: KeyBindings;
  org: OrgTree | undefined;

  setConnection(state: ConnectionState, error?: string, contextId?: ContextId): void;
  setTransportMode(info?: TransportInfo, contextId?: ContextId): void;
  setActiveSession(sessionId: string | undefined): void;
  setDaemonUrl(url: string): void;
  setUserId(userId: string): void;
  setName(name: string): void;
  setRelayUser(user: RelayUser | undefined): void;
  addRelayAccount(account: PersistedRelayAccount): void;
  removeRelayAccount(relayUrl: string): void;
  pinWorkspace(pin: PinnedWorkspace): void;
  unpinWorkspace(pin: PinnedWorkspace): void;
  upsertContext(ctx: RelayContext): void;
  patchContext(contextId: ContextId, mutate: (ctx: RelayContext) => void): void;
  removeContext(contextId: ContextId): void;
  setActiveScope(scope: ActiveScope): void;
  setMachines(machines: MachineInfo[], contextId?: ContextId): void;
  applyRegistryEvent(event: RegistryEvent, contextId?: ContextId): void;
  removeMachineSessions(machineId: string, contextId?: ContextId): void;
  setThemeId(id: string): void;
  setThemeMode(mode: ThemeMode): void;
  setFonts(fonts: FontSelection): void;
  setAvailableThemes(themes: Theme[]): void;
  setDockLayout(layout: unknown): void;
  applyEvent(event: DaemonEventMsg, contextId?: ContextId): void;

  createWorkspace(name: string): string;
  renameWorkspace(id: string, name: string): void;
  deleteWorkspace(id: string): void;
  assignProject(ref: ProjectRef, workspaceId: string | null): void;
  setLegacyWorkspaces(workspaces: Workspace[]): void;
  setLegacyMigratedAt(timestamp: number): void;
  setActiveWorkspace(id: string | undefined): void;
  setKeybindings(bindings: KeyBindings): void;
  setOrgTree(tree: OrgTree | undefined, contextId?: ContextId): void;
  applyOrgEvent(event: OrgEvent, contextId?: ContextId): void;
}

const STORAGE_KEY = "cadre.settings";

interface PersistedSettings {
  daemonUrl: string;
  userId: string;
  name: string;
  relayUser?: RelayUser;
  relayAccounts: PersistedRelayAccount[];
  pinnedWorkspaces: PinnedWorkspace[];
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  dockLayout?: unknown;
  workspaces: Workspace[];
  legacyMigratedAt?: number;
  keybindings: KeyBindings;
}

function isProjectRef(value: unknown): value is ProjectRef {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.machineId === "string" && typeof candidate.projectId === "string";
}

function migrateWorkspaces(value: unknown): Workspace[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const workspace = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    return {
      id: typeof workspace.id === "string" ? workspace.id : "",
      name: typeof workspace.name === "string" ? workspace.name : "",
      projectRefs: Array.isArray(workspace.projectRefs) ? workspace.projectRefs.filter(isProjectRef) : [],
    };
  });
}

function isRelayUser(value: unknown): value is RelayUser {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.relayUrl === "string"
    && typeof candidate.userId === "string"
    && typeof candidate.publicKey === "string"
    && typeof candidate.secretKey === "string"
    && typeof candidate.displayName === "string"
    && (candidate.relayOnly === undefined || typeof candidate.relayOnly === "boolean");
}

function loadSettings(): PersistedSettings {
  const userId = `gui-${Math.random().toString(36).slice(2, 8)}`;
  const fallback: PersistedSettings = {
    daemonUrl: "ws://127.0.0.1:7878",
    userId,
    name: userId,
    themeId: "quiet-editorial",
    themeMode: "system",
    fonts: DEFAULT_FONTS,
    relayAccounts: [],
    pinnedWorkspaces: [],
    workspaces: [],
    keybindings: DEFAULT_KEYBINDINGS,
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Omit<PersistedSettings, "workspaces" | "relayAccounts" | "pinnedWorkspaces" | "relayUser">> & {
      pinnedWorkspaces?: unknown;
      relayAccounts?: unknown;
      relayUser?: unknown;
      workspaces?: unknown;
    };
    const legacyRelayUser = isRelayUser(parsed.relayUser) ? parsed.relayUser : undefined;
    const relayAccounts = Array.isArray(parsed.relayAccounts)
      ? parsed.relayAccounts as PersistedRelayAccount[]
      : legacyRelayUser
        ? [{
            relayUrl: legacyRelayUser.relayUrl,
            userId: legacyRelayUser.userId,
            publicKey: legacyRelayUser.publicKey,
            secretKey: legacyRelayUser.secretKey,
            displayName: legacyRelayUser.displayName,
            relayOnly: legacyRelayUser.relayOnly,
          }]
        : [];
    const pinnedWorkspaces = Array.isArray(parsed.pinnedWorkspaces)
      ? parsed.pinnedWorkspaces as PinnedWorkspace[]
      : [];
    const {
      pinnedWorkspaces: _parsedPinnedWorkspaces,
      relayAccounts: _parsedRelayAccounts,
      relayUser: _parsedRelayUser,
      workspaces: _parsedWorkspaces,
      ...persistedFields
    } = parsed;
    const settings: PersistedSettings = {
      ...fallback,
      ...persistedFields,
      relayAccounts,
      pinnedWorkspaces,
      workspaces: migrateWorkspaces(parsed.workspaces),
    };
    delete settings.relayUser;
    if (Object.prototype.hasOwnProperty.call(parsed, "relayUser")) {
      saveSettings(settings);
    }
    return settings;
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
  return {
    daemonUrl: s.daemonUrl,
    userId: s.userId,
    name: s.name,
    relayAccounts: s.relayAccounts,
    pinnedWorkspaces: s.pinnedWorkspaces,
    themeId: s.themeId,
    themeMode: s.themeMode,
    fonts: s.fonts,
    dockLayout: s.dockLayout,
    workspaces: s.workspaces,
    legacyMigratedAt: s.legacyMigratedAt,
    keybindings: s.keybindings,
  };
}

function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  // Dedupe by seq AND kind: real stream events have unique seqs, but out-of-band per-connection
  // errors (replyError/emitError) reuse seq 0, which must not collide with the seq-0 status event.
  if (list.some((e) => e.seq === event.seq && e.event.kind === event.event.kind)) return list;
  const next = [...list, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

function reproject(
  set: StoreApi<SessionState>["setState"],
  contexts: Map<ContextId, RelayContext>,
  active: ActiveScope,
): void {
  set({ contexts, ...projectActive(contexts, active) });
}

export function createSessionStore(): StoreApi<SessionState> {
  const initial = loadSettings();
  const localContext = emptyContext("local", "local");
  const contexts = new Map<ContextId, RelayContext>([["local", localContext]]);
  const active: ActiveScope = { contextId: "local" };
  const activeProjection = projectActive(contexts, active);

  return createStore<SessionState>((set, get) => ({
    daemonUrl: initial.daemonUrl,
    userId: initial.userId,
    name: initial.name,
    relayUser: undefined,
    relayAccounts: initial.relayAccounts,
    pinnedWorkspaces: initial.pinnedWorkspaces,
    contexts,
    active,
    themeId: initial.themeId,
    themeMode: initial.themeMode,
    fonts: initial.fonts,
    dockLayout: initial.dockLayout,
    workspaces: initial.workspaces,
    legacyMigratedAt: initial.legacyMigratedAt,
    keybindings: initial.keybindings,
    ...activeProjection,
    activeWorkspaceId: undefined,
    availableThemes: [],
    activeSessionId: undefined,

    setConnection: (state, error, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.connection = state;
        ctx.connectionError = error;
      });
    },
    setTransportMode: (transportMode, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.transportMode = transportMode;
      });
    },
    setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),
    setDaemonUrl: (url) => { set({ daemonUrl: url }); saveSettings(currentSettings(get)); },
    setUserId: (userId) => { set({ userId }); saveSettings(currentSettings(get)); },
    setName: (name) => { set({ name }); saveSettings(currentSettings(get)); },
    setRelayUser: (relayUser) => { set({ relayUser }); saveSettings(currentSettings(get)); },
    addRelayAccount: (account) => {
      set((s) => ({ relayAccounts: [...s.relayAccounts.filter((existing) => existing.relayUrl !== account.relayUrl), account] }));
      saveSettings(currentSettings(get));
    },
    removeRelayAccount: (relayUrl) => {
      set((s) => ({
        relayAccounts: s.relayAccounts.filter((account) => account.relayUrl !== relayUrl),
        pinnedWorkspaces: s.pinnedWorkspaces.filter((pin) => pin.relayUrl !== relayUrl),
      }));
      saveSettings(currentSettings(get));
    },
    pinWorkspace: (pin) => {
      if (!get().pinnedWorkspaces.some((existing) => existing.relayUrl === pin.relayUrl && existing.workspaceId === pin.workspaceId)) {
        set((s) => ({ pinnedWorkspaces: [...s.pinnedWorkspaces, pin] }));
      }
      saveSettings(currentSettings(get));
    },
    unpinWorkspace: (pin) => {
      set((s) => ({
        pinnedWorkspaces: s.pinnedWorkspaces.filter((existing) => !(existing.relayUrl === pin.relayUrl && existing.workspaceId === pin.workspaceId)),
      }));
      saveSettings(currentSettings(get));
    },
    upsertContext: (ctx) => {
      const contexts = new Map(get().contexts);
      contexts.set(ctx.contextId, ctx);
      reproject(set, contexts, get().active);
    },
    patchContext: (contextId, mutate) => {
      const current = get();
      const existing = current.contexts.get(contextId);
      if (!existing) return;
      const contexts = new Map(current.contexts);
      const next: RelayContext = {
        ...existing,
        sessions: new Map(existing.sessions),
        projects: new Map(existing.projects),
        worktrees: new Map(existing.worktrees),
        worktreeStatuses: new Map(existing.worktreeStatuses),
        worktreeFiles: new Map(existing.worktreeFiles),
        machines: new Map(existing.machines),
        presence: new Map(existing.presence),
        turns: new Map(existing.turns),
        transcripts: new Map(existing.transcripts),
      };
      mutate(next);
      contexts.set(contextId, next);
      reproject(set, contexts, current.active);
    },
    removeContext: (contextId) => {
      const contexts = new Map(get().contexts);
      contexts.delete(contextId);
      const active = get().active.contextId === contextId ? { contextId: "local" } : get().active;
      if (active !== get().active) set({ active });
      reproject(set, contexts, active);
    },
    setActiveScope: (active) => set({ active, ...projectActive(get().contexts, active) }),
    setMachines: (machines, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.machines = new Map<string, MachineInfo>(machines.map((machine): [string, MachineInfo] => [machine.machineId, machine]));
      });
    },
    applyRegistryEvent: (event, contextId) =>
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        switch (event.type) {
          case "registry.machine.online": {
            ctx.machines.set(event.machine.machineId, event.machine);
            break;
          }
          case "registry.machine.offline": {
            const current = ctx.machines.get(event.machineId);
            if (!current) break;
            ctx.machines.set(event.machineId, { ...current, online: false });
            break;
          }
          case "registry.session.upsert":
          case "registry.session.removed":
            break;
          default:
            break;
        }
      }),
    removeMachineSessions: (machineId, contextId) =>
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        const droppedSessionIds = [...ctx.sessions.values()]
          .filter((session) => session.machineId === machineId)
          .map((session) => session.sessionId);
        if (droppedSessionIds.length === 0) return;
        for (const sessionId of droppedSessionIds) {
          ctx.sessions.delete(sessionId);
          ctx.transcripts.delete(sessionId);
          ctx.presence.delete(sessionId);
          ctx.turns.delete(sessionId);
        }
      }),
    setThemeId: (id) => { set({ themeId: id }); saveSettings(currentSettings(get)); },
    setThemeMode: (mode) => { set({ themeMode: mode }); saveSettings(currentSettings(get)); },
    setFonts: (fonts) => { set({ fonts }); saveSettings(currentSettings(get)); },
    setAvailableThemes: (themes) => set({ availableThemes: themes }),
    setDockLayout: (layout) => { set({ dockLayout: layout }); saveSettings(currentSettings(get)); },

    createWorkspace: (name) => {
      const id = `ws-${Math.random().toString(36).slice(2, 9)}`;
      set((s) => ({ workspaces: [...s.workspaces, { id, name, projectRefs: [] }] }));
      saveSettings(currentSettings(get));
      return id;
    },
    renameWorkspace: (id, name) => {
      set((s) => ({ workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, name } : w)) }));
      saveSettings(currentSettings(get));
    },
    deleteWorkspace: (id) => {
      set((s) => ({ workspaces: s.workspaces.filter((w) => w.id !== id) }));
      saveSettings(currentSettings(get));
    },
    assignProject: (ref, workspaceId) => {
      set((s) => ({
        workspaces: s.workspaces.map((w) => {
          const without = w.projectRefs.filter((r) => !(r.machineId === ref.machineId && r.projectId === ref.projectId));
          return w.id === workspaceId ? { ...w, projectRefs: [...without, ref] } : { ...w, projectRefs: without };
        }),
      }));
      saveSettings(currentSettings(get));
    },
    setLegacyWorkspaces: (workspaces) => {
      set({ workspaces });
      saveSettings(currentSettings(get));
    },
    setLegacyMigratedAt: (legacyMigratedAt) => {
      set({ legacyMigratedAt });
      saveSettings(currentSettings(get));
    },
    setActiveWorkspace: (id) => set({ activeWorkspaceId: id }),
    setKeybindings: (bindings) => { set({ keybindings: bindings }); saveSettings(currentSettings(get)); },
    setOrgTree: (org, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.org = org;
      });
    },
    applyOrgEvent: (event, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        if (!ctx.org) return;
        switch (event.change) {
          case "workspace.removed":
            ctx.org = { workspaces: ctx.org.workspaces.filter((workspace) => workspace.workspaceId !== event.workspaceId) };
            break;
          case "workspace.created":
          case "project.created":
          case "project.removed":
          case "checkout.created":
          case "checkout.removed":
          case "member.changed":
            ctx.orgStale = true;
            break;
          default:
            break;
        }
      });
    },

    applyEvent: (event, contextId) => {
      switch (event.type) {
        case "session.list.result": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            for (const s of event.sessions) ctx.sessions.set(s.sessionId, s);
          });
          break;
        }
        case "session.lifecycle": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.sessions.set(event.sessionId, event.summary);
          });
          break;
        }
        case "project.list.result": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.projects = new Map<string, ProjectInfo>();
            for (const p of event.projects) ctx.projects.set(p.projectId, p);
          });
          break;
        }
        case "project.lifecycle": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            if (event.change === "removed") {
              ctx.projects.delete(event.project.projectId);
              ctx.worktrees.delete(event.project.projectId);
              return;
            }
            if (event.change === "health") {
              const current = ctx.projects.get(event.project.projectId);
              ctx.projects.set(event.project.projectId, current ? { ...current, health: event.project.health } : event.project);
              return;
            }
            ctx.projects.set(event.project.projectId, event.project);
          });
          break;
        }
        case "worktree.list.result": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.worktrees.set(event.projectId, [...event.worktrees]);
          });
          break;
        }
        case "worktree.lifecycle": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            const list = [...(ctx.worktrees.get(event.worktree.projectId) ?? [])];
            const idx = list.findIndex((w) => w.worktreeId === event.worktree.worktreeId);
            if (event.change === "removed") {
              if (idx >= 0) list.splice(idx, 1);
            } else if (idx >= 0) {
              list[idx] = event.worktree;
            } else {
              list.push(event.worktree);
            }
            ctx.worktrees.set(event.worktree.projectId, list);
          });
          break;
        }
        case "worktree.status": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.worktreeStatuses.set(event.worktreeId, event.status);
            if (event.files) {
              ctx.worktreeFiles.set(event.worktreeId, event.files);
            }
          });
          break;
        }
        case "session.event": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            const current = ctx.transcripts.get(event.sessionId) ?? [];
            ctx.transcripts.set(event.sessionId, insertBySeq(current, event));
          });
          break;
        }
        case "presence": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.presence.set(event.sessionId, event.viewers);
          });
          break;
        }
        case "turn": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.turns.set(event.sessionId, { holder: event.holder, expiresAt: event.expiresAt });
          });
          break;
        }
        default:
          break;
      }
    },
  }));
}
