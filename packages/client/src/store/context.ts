import type {
  FileStatusEntry,
  MachineInfo,
  OrgTree,
  PresenceViewer,
  ProjectInfo,
  SessionEventMsg,
  SessionSummary,
  VendorUnavailable,
  Viewer,
  WorktreeInfo,
  WorktreeStatus,
} from "@cadre/protocol";
import type { TransportInfo } from "@cadre/transport/client";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
export type ContextId = string;

/**
 * A machine on the roster: what the wire says about it, plus the one diagnostic only a **local**
 * daemon carries.
 *
 * `daemon.info.result` reports `unavailable` - the supported vendors this machine cannot launch,
 * each with the resolver's own sentence - and `MachineInfo` deliberately does not (protocol's
 * `VendorUnavailable`: a relay client picking a remote machine only needs `capabilities` to have
 * stopped claiming the vendor). So the field is optional here in exactly the way it is on the wire:
 * present for the machine the user is sitting at, absent for the rest.
 *
 * It is kept because dropping it is what made a surface guess. `capabilities` says *that* a vendor
 * cannot run here; this says *why*, in words that name the executable and the fix, and a client that
 * throws it away has to invent a reason - which is how the terminal notes came to blame `node-pty`
 * for a CLI that was never installed.
 */
export type MachineRow = MachineInfo & { unavailable?: VendorUnavailable[] };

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
  machines: Map<string, MachineRow>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
  /**
   * Per session, the newest event timestamp this client is willing to treat as evidence of activity
   * - its record of which of the events it holds are **witnesses**. See `lastActivityAt`.
   *
   * Written when an event *arrives*, because that is the only moment its provenance is knowable. A
   * mirror's events are stamped with the clock at the instant the tailer *read* the line, so a first
   * attach replays a week-old conversation as events that all claim "now"; they are not evidence of
   * anything, and a take-over that makes the session `alive` afterwards must not turn them into
   * evidence retroactively (#206). Asking the state *now* did exactly that.
   *
   * Three rules keep an entry honest, all in `applyEvent`: the session must be `alive` when the
   * event lands, the event must be past the roster's `lastSeq` (so a replay the roster has already
   * accounted for cannot contribute), and the event must not already be held. And one rule keeps a
   * *mistaken* entry from being permanent: a later roster snapshot showing the session not alive
   * retracts it. See `retractable`.
   */
  liveEventAt: Map<string, string>;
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
  machines: Map<string, MachineRow>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
  /** See {@link RelayContext.liveEventAt}. */
  liveEventAt: Map<string, string>;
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
    machines: new Map<string, MachineRow>(),
    presence: new Map<string, PresenceViewer[]>(),
    turns: new Map<string, { holder: Viewer | null; expiresAt: string | null }>(),
    transcripts: new Map<string, SessionEventMsg[]>(),
    liveEventAt: new Map<string, string>(),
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
      machines: new Map<string, MachineRow>(),
      presence: new Map<string, PresenceViewer[]>(),
      turns: new Map<string, { holder: Viewer | null; expiresAt: string | null }>(),
      transcripts: new Map<string, SessionEventMsg[]>(),
      liveEventAt: new Map<string, string>(),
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
    liveEventAt: context.liveEventAt,
  };
}

/** What the active context connects *to*. See {@link selectActiveEndpoint}. */
export interface ActiveEndpoint {
  kind: "relay" | "local";
  /** The address to name: `daemonUrl` locally, the relay url in a relay context. */
  url: string;
  /** Relay only: the context has no persisted account, so nothing can dial it until one exists. */
  signedOut: boolean;
}

/**
 * The endpoint the **active** context talks to, which is the only endpoint worth naming on screen.
 *
 * `ConnectionBar` labelled itself with `daemonUrl` from every context, so a relay workspace whose
 * connection had dropped reported the address of a local daemon that had nothing to do with it -
 * sending a reader to check a process that was not the thing that failed (§7.2 of the local-mode UX
 * spec). The active context decides, exactly as it decides which dial `connectActive` takes.
 *
 * The test is `contexts.get(active.contextId)?.kind === "relay"`, character for character the one
 * `connectActive` dials on - not a second notion of "active" that could disagree with it. That is
 * what settles the states which are not simply local-or-relay:
 *
 * - **a relay context whose account was signed out.** `removeRelayAccount` drops the account and its
 *   pins but leaves the context, so a relay context can outlive its sign-in (the case
 *   `selectRequiresRelayAuth` and `RelayControls` also defend). The endpoint is still that relay -
 *   the context id *is* the relay url, since `ensureContextForAccount` keys by `relayUrl` - but the
 *   reason it will not connect is the missing account, so `signedOut` says so rather than letting
 *   the relay take the blame;
 * - **an account with no pinned workspace.** The endpoint does not depend on a workspace, so this is
 *   an ordinary relay endpoint;
 * - **a context id with no context**, a store condition `projectActive` also tolerates. There is no
 *   relay context, so `connectActive` opens a socket to `daemonUrl` - and the bar names what the
 *   press would dial. Inferring "relay" from the shape of the id instead would put the label and the
 *   button back into disagreement, which is the whole defect §7.2 describes.
 */
export function selectActiveEndpoint(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  relayAccounts: PersistedRelayAccount[];
  daemonUrl: string;
}): ActiveEndpoint {
  const contextId = state.active.contextId;
  if (state.contexts.get(contextId)?.kind !== "relay") {
    return { kind: "local", url: state.daemonUrl, signedOut: false };
  }
  return {
    kind: "relay",
    url: contextId,
    signedOut: !state.relayAccounts.some((account) => account.relayUrl === contextId),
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
 * The machine this GUI runs on.
 *
 * There is no such field in the store, so it is derived: the "local" context is
 * the direct daemon connection, i.e. this machine by construction, and cadred
 * names its machine "local" unless started with an explicit id
 * (`packages/cli/src/host.ts`). The id the daemon actually advertises is
 * preferred when it advertises exactly one - that is the id every `fs.*` command
 * and every `SessionSummary.machineId` is stamped with.
 *
 * **`undefined`, never a guess.** A local daemon fronting several machines (the
 * fan-out transport) cannot say which of them the user is sitting at, and
 * neither can a client with no local context at all. The answer is then "not
 * known" rather than the plausible-looking `"local"` a caller could go on to
 * *match a session against* - cadred names its own machine `"local"` by default
 * (`packages/cli/src/host.ts`), so a matchable fallback is one id collision away
 * from attributing somebody else's typing to the reader. Callers that merely
 * need a default to address the filesystem seam with can supply one; callers
 * deciding authorship must treat `undefined` as "no".
 */
export function selectLocalMachineId(state: { contexts: Map<ContextId, RelayContext> }): string | undefined {
  const advertised = [...(state.contexts.get("local")?.machines.keys() ?? [])];
  return advertised.length === 1 ? advertised[0] : undefined;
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
