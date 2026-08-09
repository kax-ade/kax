import type {
  FileStatusEntry,
  MachineInfo,
  OrgTree,
  PresenceViewer,
  ProjectInfo,
  SessionEventMsg,
  SessionSummary,
  Viewer,
  WorktreeInfo,
  WorktreeStatus,
} from "@cadre/protocol";
import type { TransportInfo } from "@cadre/transport/client";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
export type ContextId = string;

export interface ContextIdentity {
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  deviceId?: string;
  usk?: string;
  recoverySecretKey?: string;
  recoveryPublicKey?: string;
  accessToken?: string;
  refreshToken?: string;
  relayOnly?: boolean;
}

export interface RelayContext {
  contextId: ContextId;
  kind: "relay" | "local";
  identity?: ContextIdentity;
  org?: OrgTree;
  orgStale?: boolean;
  connection: ConnectionState;
  connectionError?: string;
  transportMode?: TransportInfo;
  sessions: Map<string, SessionSummary>;
  projects: Map<string, ProjectInfo>;
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  worktreeFiles: Map<string, FileStatusEntry[]>;
  machines: Map<string, MachineInfo>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
}

export interface ActiveScope {
  contextId: ContextId;
  workspaceId?: string;
}

export interface PersistedRelayAccount {
  relayUrl: string;
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  deviceId?: string;
  usk?: string;
  recoverySecretKey?: string;
  recoveryPublicKey?: string;
  refreshToken?: string;
  relayOnly?: boolean;
}

export interface PinnedWorkspace {
  relayUrl: string;
  workspaceId: string;
}

export interface ActiveProjection {
  connection: ConnectionState;
  connectionError?: string;
  transportMode?: TransportInfo;
  org: OrgTree | undefined;
  sessions: Map<string, SessionSummary>;
  projects: Map<string, ProjectInfo>;
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  worktreeFiles: Map<string, FileStatusEntry[]>;
  machines: Map<string, MachineInfo>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
}

export function emptyContext(kind: "relay" | "local", contextId: ContextId): RelayContext {
  return {
    contextId,
    kind,
    connection: "disconnected",
    sessions: new Map<string, SessionSummary>(),
    projects: new Map<string, ProjectInfo>(),
    worktrees: new Map<string, WorktreeInfo[]>(),
    worktreeStatuses: new Map<string, WorktreeStatus>(),
    worktreeFiles: new Map<string, FileStatusEntry[]>(),
    machines: new Map<string, MachineInfo>(),
    presence: new Map<string, PresenceViewer[]>(),
    turns: new Map<string, { holder: Viewer | null; expiresAt: string | null }>(),
    transcripts: new Map<string, SessionEventMsg[]>(),
  };
}

export function projectActive(contexts: Map<ContextId, RelayContext>, active: ActiveScope): ActiveProjection {
  const context = contexts.get(active.contextId);

  if (!context) {
    return {
      connection: "disconnected",
      org: undefined,
      sessions: new Map<string, SessionSummary>(),
      projects: new Map<string, ProjectInfo>(),
      worktrees: new Map<string, WorktreeInfo[]>(),
      worktreeStatuses: new Map<string, WorktreeStatus>(),
      worktreeFiles: new Map<string, FileStatusEntry[]>(),
      machines: new Map<string, MachineInfo>(),
      presence: new Map<string, PresenceViewer[]>(),
      turns: new Map<string, { holder: Viewer | null; expiresAt: string | null }>(),
      transcripts: new Map<string, SessionEventMsg[]>(),
    };
  }

  return {
    connection: context.connection,
    connectionError: context.connectionError,
    transportMode: context.transportMode,
    org: context.org,
    sessions: context.sessions,
    projects: context.projects,
    worktrees: context.worktrees,
    worktreeStatuses: context.worktreeStatuses,
    worktreeFiles: context.worktreeFiles,
    machines: context.machines,
    presence: context.presence,
    turns: context.turns,
    transcripts: context.transcripts,
  };
}

export function selectActiveRelayAccount(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  relayAccounts: PersistedRelayAccount[];
}): PersistedRelayAccount | undefined {
  const context = state.contexts.get(state.active.contextId);
  if (!context || context.kind !== "relay") return undefined;
  return state.relayAccounts.find((account) => account.relayUrl === state.active.contextId);
}

/**
 * The id the *daemon* knows this client by - i.e. the one a `user_message` this client sent comes
 * back stamped with, and therefore the only id a transcript can compare an author against to
 * decide "this turn is mine".
 *
 * Two sources, because there are two: `client.hello` announces the relay account's `userId` in a
 * relay context (`connectRelay`/`connectRelayFanout`) and the persisted local `userId` otherwise
 * (`connect`). Preferring the relay account is what makes a shared session attribute correctly -
 * the local id is a per-install `gui-xxxxxx` that no other participant has ever seen.
 */
export function selectViewerUserId(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  relayAccounts: PersistedRelayAccount[];
  userId: string;
}): string {
  return selectActiveRelayAccount(state)?.userId ?? state.userId;
}

/**
 * Does the *active context* need a relay login before the app is usable?
 *
 * Deliberately not "is there an active relay account" (`selectActiveRelayAccount`): a local
 * context has no relay account by construction and must not be gated behind a login. True in
 * exactly two cases:
 *
 * 1. the active context is a relay whose account is not persisted (sign-out race, or a restored
 *    `lastContextId` naming a relay whose account was purged);
 * 2. the target has no local daemon (the web build) and no account exists at all - there is no
 *    usable app behind the gate, so the first-run login gate is preserved.
 *
 * A missing context returns false: that is a store condition, not an auth problem, and must not
 * resurrect a permanent overlay.
 */
export function selectRequiresRelayAuth(
  state: {
    active: ActiveScope;
    contexts: Map<ContextId, RelayContext>;
    relayAccounts: PersistedRelayAccount[];
  },
  options: { hasLocalDaemon: boolean },
): boolean {
  const context = state.contexts.get(state.active.contextId);
  if (!context) return false;
  if (context.kind === "relay") {
    return !state.relayAccounts.some((account) => account.relayUrl === state.active.contextId);
  }
  return !options.hasLocalDaemon && state.relayAccounts.length === 0;
}
