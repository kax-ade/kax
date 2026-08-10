import { createStore, type StoreApi } from "zustand/vanilla";
import type { MachineDialFailure, TransportInfo } from "@cadre/transport/client";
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

export interface KeyBindings { navBack: string; navForward: string }

/**
 * A command of this session's that did not take effect.
 *
 * Two causes, one slot. It began as "a command that never left the client" - `engine.send` reports
 * non-delivery, and this is where that report is kept so a human can see it - and PTY mode adds the
 * other half: a write the daemon **received and refused**. §7.2 R3 puts lease enforcement in
 * `cadred`, so a keystroke sent while somebody else holds the turn is answered by name and reaches
 * no process. Both are "you did something and nothing happened", both need the same dismissable
 * notice in the same place, and splitting them would mean two mechanisms for one sentence.
 *
 * It carries the **draft** for the case that matters most: assistant-ui clears its composer on
 * submit, so without the text here a message typed into a dead connection is gone with no copy
 * anywhere - which is the failure this exists to stop. A refusal carries a `reason` instead: the
 * daemon's own words, which are written to be read.
 *
 * Held **per session**, and that is not tidiness. A single slot makes one session's successful send
 * erase another's only surviving draft, and one session's failure overwrite another's - so the
 * mechanism that exists to stop text disappearing would be the thing that lost it.
 */
export interface SendFailure {
  sessionId: string;
  /** What did not take effect, in the user's terms ("Your message", "Your keystrokes"). */
  what: string;
  /** The exact text that was typed, when there was one. */
  draft?: string;
  /**
   * Why, when the daemon said. Present exactly for a command that *was* delivered and refused;
   * absent means it never left, which is the only case the connection can be blamed for.
   */
  reason?: string;
}

export const DEFAULT_KEYBINDINGS: KeyBindings = { navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" };

/**
 * The stacked sections of the sidebar, in render order. Adding a third is a new member here plus
 * one entry in `SIDEBAR_SECTIONS` (components/sidebar-sections.tsx) - the rail renders one toggle
 * per registry entry and the sidebar renders one body per visible entry, so neither has a list to
 * grow by hand.
 */
export type SidebarSectionId = "chat" | "explorer";
export type SidebarSections = Record<SidebarSectionId, boolean>;

/** Both sections visible: a first run should show the whole sidebar, not an empty column. */
export const DEFAULT_SIDEBAR_SECTIONS: SidebarSections = { chat: true, explorer: true };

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
  relayAccounts: PersistedRelayAccount[];
  pinnedWorkspaces: PinnedWorkspace[];
  contexts: Map<ContextId, RelayContext>;
  active: ActiveScope;
  /** Context id restored at boot (§4.5). Only the id is persisted; the workspace comes from pins. */
  lastContextId?: string;
  /** Which sidebar sections are shown. Persisted alongside `lastContextId`. */
  sidebarSections: SidebarSections;
  /**
   * The project the window is scoped to - a `ProjectEntry.key`, so either a registered project id
   * or a `cwd:` key for a directory inferred from session cwds. Persisted like `lastContextId`;
   * an unknown key simply falls back to the first entry rather than emptying the list.
   */
  activeProjectKey?: string;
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
  /** Per session, the last command that could not be handed to a transport. See {@link SendFailure}. */
  sendFailures: Map<string, SendFailure>;
  /**
   * Machines the fan-out cannot reach, keyed by `machineId`.
   *
   * Not part of `MachineInfo` and not per context, for the same reason `sendFailures` is not: this
   * is what *this client's* pool found, not what the registry says. The registry reports a machine
   * whose daemon is heartbeating as `online`, and it can be right while our own dial into it keeps
   * failing - so the two answers are kept apart rather than one overwriting the other. A row that
   * draws an online dot for a machine whose commands are being dropped is the defect this exists to
   * make visible.
   */
  machineDialFailures: Map<string, MachineDialFailure>;
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  availableThemes: Theme[];
  dockLayout?: unknown;
  keybindings: KeyBindings;
  org: OrgTree | undefined;

  setConnection(state: ConnectionState, error?: string, contextId?: ContextId): void;
  setTransportMode(info?: TransportInfo, contextId?: ContextId): void;
  setActiveSession(sessionId: string | undefined): void;
  /** Record (or, with no `failure`, clear) this session's undelivered command. */
  setSendFailure(sessionId: string, failure?: SendFailure): void;
  /** Drop every recorded failure - what a deliberate disconnect and a fresh connection do. */
  clearSendFailures(): void;
  /** Record (or, with no `failure`, clear) a machine the pool cannot reach. */
  setMachineDialFailure(machineId: string, failure?: MachineDialFailure): void;
  /** Forget every unreachable machine - what tearing the pool down does. */
  clearMachineDialFailures(): void;
  setDaemonUrl(url: string): void;
  setUserId(userId: string): void;
  setName(name: string): void;
  addRelayAccount(account: PersistedRelayAccount): void;
  removeRelayAccount(relayUrl: string): void;
  ensureContextForAccount(account: PersistedRelayAccount): void;
  pinWorkspace(pin: PinnedWorkspace): void;
  unpinWorkspace(pin: PinnedWorkspace): void;
  upsertContext(ctx: RelayContext): void;
  patchContext(contextId: ContextId, mutate: (ctx: RelayContext) => void): void;
  removeContext(contextId: ContextId): void;
  setActiveScope(scope: ActiveScope): void;
  setMachines(machines: MachineInfo[], contextId?: ContextId): void;
  applyRegistryEvent(event: RegistryEvent, contextId?: ContextId): void;
  removeMachineSessions(machineId: string, contextId?: ContextId): void;
  removeMachineProjects(machineId: string, contextId?: ContextId): void;
  setThemeId(id: string): void;
  setThemeMode(mode: ThemeMode): void;
  setFonts(fonts: FontSelection): void;
  setAvailableThemes(themes: Theme[]): void;
  setDockLayout(layout: unknown): void;
  applyEvent(event: DaemonEventMsg, contextId?: ContextId): void;

  setKeybindings(bindings: KeyBindings): void;
  setSidebarSection(id: SidebarSectionId, visible: boolean): void;
  setActiveProjectKey(key: string | undefined): void;
  setOrgTree(tree: OrgTree | undefined, contextId?: ContextId): void;
  applyOrgEvent(event: OrgEvent, contextId?: ContextId): void;
}

const STORAGE_KEY = "cadre.settings";

interface PersistedSettings {
  daemonUrl: string;
  userId: string;
  name: string;
  lastContextId?: string;
  relayAccounts: PersistedRelayAccount[];
  pinnedWorkspaces: PinnedWorkspace[];
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  dockLayout?: unknown;
  keybindings: KeyBindings;
  sidebarSections: SidebarSections;
  activeProjectKey?: string;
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
    keybindings: DEFAULT_KEYBINDINGS,
    sidebarSections: DEFAULT_SIDEBAR_SECTIONS,
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Omit<PersistedSettings, "relayAccounts" | "pinnedWorkspaces">> & {
      pinnedWorkspaces?: unknown;
      relayAccounts?: unknown;
      relayUser?: unknown;
      workspaces?: unknown;
      legacyMigratedAt?: unknown;
    };
    const relayAccounts = Array.isArray(parsed.relayAccounts)
      ? parsed.relayAccounts as PersistedRelayAccount[]
      : isRelayUser(parsed.relayUser)
        ? [{
            relayUrl: parsed.relayUser.relayUrl,
            userId: parsed.relayUser.userId,
            publicKey: parsed.relayUser.publicKey,
            secretKey: parsed.relayUser.secretKey,
            displayName: parsed.relayUser.displayName,
            relayOnly: parsed.relayUser.relayOnly,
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
      legacyMigratedAt: _parsedLegacyMigratedAt,
      ...persistedFields
    } = parsed;
    const settings = {
      ...fallback,
      ...persistedFields,
      relayAccounts,
      pinnedWorkspaces,
      // Merged, not replaced: settings written before a section existed carry no flag for it, and
      // spreading a partial record straight in would leave that section `undefined` (hidden).
      sidebarSections: { ...DEFAULT_SIDEBAR_SECTIONS, ...(persistedFields.sidebarSections ?? {}) },
    };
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
    lastContextId: s.lastContextId,
    relayAccounts: s.relayAccounts,
    pinnedWorkspaces: s.pinnedWorkspaces,
    themeId: s.themeId,
    themeMode: s.themeMode,
    fonts: s.fonts,
    dockLayout: s.dockLayout,
    keybindings: s.keybindings,
    sidebarSections: s.sidebarSections,
    activeProjectKey: s.activeProjectKey,
  };
}

/** Value equality for {@link TransportInfo}; see `setTransportMode` for why identity will not do. */
function sameTransportInfo(a: TransportInfo | undefined, b: TransportInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode && a.relayOnly === b.relayOnly;
}

function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  // The ordinary case, and the only one on a live stream: an event newer than everything held.
  // The list is kept sorted, so a `seq` above the last one cannot duplicate an existing entry and
  // cannot land anywhere but the end - which is what lets both the scan and the sort be skipped.
  // A copy is still made: the array identity is what the transcript's conversion memo and React
  // key their work on, so appending in place would render nothing.
  const last = list[list.length - 1];
  if (last !== undefined && event.seq > last.seq) return [...list, event];

  // Dedupe by seq AND kind: real stream events have unique seqs, but out-of-band per-connection
  // errors (replyError/emitError) reuse seq 0, which must not collide with the seq-0 status event.
  if (list.some((e) => e.seq === event.seq && e.event.kind === event.event.kind)) return list;
  const next = [...list, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

/**
 * The context fields that are Maps, and therefore the ones `patchContext` would otherwise copy
 * nine at a time. Declared once so the draft's lazy copying and its materialization cannot drift.
 */
const CONTEXT_MAPS = [
  "sessions",
  "projects",
  "worktrees",
  "worktreeStatuses",
  "worktreeFiles",
  "machines",
  "presence",
  "turns",
  "transcripts",
] as const satisfies readonly (keyof RelayContext)[];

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
    lastContextId: initial.lastContextId,
    relayAccounts: initial.relayAccounts,
    pinnedWorkspaces: initial.pinnedWorkspaces,
    contexts,
    active,
    themeId: initial.themeId,
    themeMode: initial.themeMode,
    fonts: initial.fonts,
    dockLayout: initial.dockLayout,
    keybindings: initial.keybindings,
    sidebarSections: initial.sidebarSections,
    activeProjectKey: initial.activeProjectKey,
    ...activeProjection,
    availableThemes: [],
    activeSessionId: undefined,
    sendFailures: new Map<string, SendFailure>(),
    machineDialFailures: new Map<string, MachineDialFailure>(),

    setConnection: (state, error, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.connection = state;
        ctx.connectionError = error;
      });
    },
    setTransportMode: (transportMode, contextId) => {
      const target = contextId ?? get().active.contextId;
      // Written after **every** inbound event (`controller.ts`, `engine.onEvent`), and all three
      // transports answer `transportInfo()` with a fresh object literal - so without this every
      // streamed token published a new `transportMode` identity and re-rendered `ConnectionBar`.
      // Comparing the value rather than the reference is what makes the write idempotent.
      if (sameTransportInfo(get().contexts.get(target)?.transportMode, transportMode)) return;
      get().patchContext(target, (ctx) => {
        ctx.transportMode = transportMode;
      });
    },
    setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),
    setSendFailure: (sessionId, failure) => set((s) => {
      if (failure === undefined && !s.sendFailures.has(sessionId)) return s; // no needless notification
      const sendFailures = new Map(s.sendFailures);
      if (failure === undefined) sendFailures.delete(sessionId);
      else sendFailures.set(sessionId, failure);
      return { sendFailures };
    }),
    clearSendFailures: () => set((s) => (s.sendFailures.size === 0 ? s : { sendFailures: new Map() })),
    setMachineDialFailure: (machineId, failure) => set((s) => {
      // No needless notification: this is written from a transport callback that can repeat, and
      // `store.subscribe` drives the fan-out reconciler - a no-op write would re-enter it.
      const held = s.machineDialFailures.get(machineId);
      if (failure === undefined ? held === undefined : held === failure) return s;
      const machineDialFailures = new Map(s.machineDialFailures);
      if (failure === undefined) machineDialFailures.delete(machineId);
      else machineDialFailures.set(machineId, failure);
      return { machineDialFailures };
    }),
    clearMachineDialFailures: () => set((s) => (s.machineDialFailures.size === 0 ? s : { machineDialFailures: new Map() })),
    setDaemonUrl: (url) => { set({ daemonUrl: url }); saveSettings(currentSettings(get)); },
    setUserId: (userId) => { set({ userId }); saveSettings(currentSettings(get)); },
    setName: (name) => { set({ name }); saveSettings(currentSettings(get)); },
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
    ensureContextForAccount: (account) => {
      const current = get();
      if (current.contexts.has(account.relayUrl)) return;
      const context = emptyContext("relay", account.relayUrl);
      context.identity = {
        userId: account.userId,
        publicKey: account.publicKey,
        secretKey: account.secretKey,
        displayName: account.displayName,
        deviceId: account.deviceId,
        usk: account.usk,
        recoverySecretKey: account.recoverySecretKey,
        recoveryPublicKey: account.recoveryPublicKey,
        relayOnly: account.relayOnly,
      };
      const contexts = new Map(current.contexts);
      contexts.set(account.relayUrl, context);
      reproject(set, contexts, current.active);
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
    /**
     * Copy the context, but copy a Map only when the mutation actually reaches for it.
     *
     * Replacing all nine identities per patch is cheap in itself and expensive downstream: the
     * projection publishes every one of them, and consumers list them as memo dependencies.
     * `use-chat-list.ts` depends on `transcripts`, so a transcript line in **any** session used to
     * rebuild the chat list - which is child reconciliation, not the model build.
     *
     * `mutate` is handed a proxy that copies a Map the first time it is reached for and writes
     * through to the draft; the draft itself is a plain object that is never proxied or redefined,
     * which is what gets published. So a `session.event` replaces `transcripts` and leaves the
     * other eight identities alone, and no consumer ever sees anything but an ordinary context.
     */
    patchContext: (contextId, mutate) => {
      const current = get();
      const existing = current.contexts.get(contextId);
      if (!existing) return;
      const draft = { ...existing } as Record<string, unknown>;
      const pending = new Set<string>(CONTEXT_MAPS);
      /** Give up the shared Map and put this draft's own copy in its place. */
      const detach = (target: Record<string, unknown>, key: string | symbol): void => {
        if (typeof key !== "string" || !pending.delete(key)) return;
        target[key] = new Map(target[key] as Map<unknown, unknown>);
      };
      const view = new Proxy(draft, {
        get(target, key) {
          detach(target, key);
          return target[key as string];
        },
        set(target, key, value) {
          if (typeof key === "string") pending.delete(key);
          target[key as string] = value;
          return true;
        },
        // The two traps that would otherwise hand out the *shared* Map without `get` ever running:
        // a descriptor read (`{...ctx}` goes through `get`, but `Object.getOwnPropertyDescriptors`
        // does not) and a delete, which must retire the pending copy rather than leave one queued
        // to reappear as an empty Map on the next read.
        getOwnPropertyDescriptor(target, key) {
          detach(target, key);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        deleteProperty(target, key) {
          if (typeof key === "string") pending.delete(key);
          return Reflect.deleteProperty(target, key);
        },
      });
      mutate(view as unknown as RelayContext);
      const contexts = new Map(current.contexts);
      contexts.set(contextId, draft as unknown as RelayContext);
      reproject(set, contexts, current.active);
    },
    removeContext: (contextId) => {
      const contexts = new Map(get().contexts);
      contexts.delete(contextId);
      const active = get().active.contextId === contextId ? { contextId: "local" } : get().active;
      if (active !== get().active) set({ active, lastContextId: active.contextId });
      reproject(set, contexts, active);
      saveSettings(currentSettings(get));
    },
    setActiveScope: (active) => {
      set({ active, lastContextId: active.contextId, ...projectActive(get().contexts, active) });
      saveSettings(currentSettings(get));
    },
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
    /**
     * The projects analogue of `removeMachineSessions`: a machine leaving the pool takes its
     * projects with it, since nothing will refresh them and a stale row offers actions that cannot
     * reach anything. Worktrees are keyed by `projectId`, so they go too.
     */
    removeMachineProjects: (machineId, contextId) =>
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        const dropped = [...ctx.projects.values()]
          .filter((project) => project.machineId === machineId)
          .map((project) => project.projectId);
        if (dropped.length === 0) return;
        for (const projectId of dropped) {
          ctx.projects.delete(projectId);
          ctx.worktrees.delete(projectId);
        }
      }),
    setThemeId: (id) => { set({ themeId: id }); saveSettings(currentSettings(get)); },
    setThemeMode: (mode) => { set({ themeMode: mode }); saveSettings(currentSettings(get)); },
    setFonts: (fonts) => { set({ fonts }); saveSettings(currentSettings(get)); },
    setAvailableThemes: (themes) => set({ availableThemes: themes }),
    setDockLayout: (layout) => { set({ dockLayout: layout }); saveSettings(currentSettings(get)); },

    setKeybindings: (bindings) => { set({ keybindings: bindings }); saveSettings(currentSettings(get)); },
    setSidebarSection: (id, visible) => {
      set((s) => ({ sidebarSections: { ...s.sidebarSections, [id]: visible } }));
      saveSettings(currentSettings(get));
    },
    setActiveProjectKey: (key) => { set({ activeProjectKey: key }); saveSettings(currentSettings(get)); },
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
            // Merge per machine rather than replacing. `project.list` is broadcast to every pooled
            // client, so under fan-out each machine answers with only its own projects and a
            // wholesale replace left just the last responder's. The incoming batch names the
            // machines it speaks for, so drop only those and insert.
            const machineIds = new Set(event.projects.map((p) => p.machineId));
            for (const [projectId, project] of ctx.projects) {
              if (machineIds.has(project.machineId)) ctx.projects.delete(projectId);
            }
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
