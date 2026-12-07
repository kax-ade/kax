import type {
  FileStatusEntry,
  MachineInfo,
  MachinePermission,
  MachinePluginBrokenMsg,
  MachinePluginStateMsg,
  MachinePluginUnreadableMsg,
  PluginScopeLevelMsg,
  NodeRuntimeResolutionMsg,
  MachinePromptEnhancementResultMsg,
  MachineComputerUseResultMsg,
  OrgTree,
  PresenceViewer,
  ProjectInfo,
  SessionEventMsg,
  SessionSummary,
  VendorUnavailable,
  Viewer,
  WorkspaceRole,
  WorkspaceTrustMode,
  WorkspaceVisibility,
  WorktreeInfo,
  WorktreeStatus,
} from "@cadre/protocol";
import type { TransportInfo } from "@cadre/transport/client";
// One rule for "are these the same relay", shared with the enrolment surfaces: a binding stores
// whatever URL the enrolment used and a membership stores whatever it was saved with, so comparing
// them raw is how one box gets treated as two machines.
import { sameRelay } from "../daemon/enrolment.js";

/**
 * What `session.history` has fetched for one session, and where the next page starts.
 *
 * **A space of its own rather than a prepend into {@link RelayContext.transcripts}**, and that is
 * the whole reason this exists. A history event's `seq` is a transcript **byte offset**; a live
 * event's counts up from 0 through the replay ring. The two are not comparable as numbers -- a
 * record 5,000 bytes into the file carries `seq: 5000`, which `insertBySeq` would file *after*
 * every live event the client holds. Renumbering was the alternative and is rejected upstream: the
 * client derives a message id from `seq` (`components/transcript/convert.ts`), so renumbering on
 * every prepend churns every id, remounts the transcript, and throws away the scroll anchoring that
 * scroll-up exists to preserve.
 *
 * So the two are kept apart and concatenated at the point of use -- history first, because that is
 * what "history" means -- and each stays internally ordered by its own key.
 */
export interface SessionHistorySlice {
  /** Oldest first. Grows at the **front** as the reader pages further back. */
  events: SessionEventMsg[];
  /** Opaque; feed back as `session.history`'s `before`. Absent once the start is reached. */
  cursor?: string;
  /**
   * More transcript remains below what is held -- **and therefore the oldest event held opens
   * mid-conversation**, which is what the seam bar reads. See `SessionPanel`'s `historySeam` for
   * why one field answers both questions and what would split them again.
   */
  hasMore: boolean;
  /**
   * What the held events cost, approximately, in bytes: the sum of each event's JSON length when it
   * was folded in. What the budgets in `store/historyBudget.ts` are measured against. Absent reads
   * as `0`.
   */
  bytes?: number;
  /**
   * The per-session budget stopped the reading before the start of the conversation: `hasMore` is
   * still true, and nothing will fetch further back. Distinct from `hasMore` because "there is more
   * and it will be read" and "there is more and this client will not hold it" are different answers
   * to "may an older plan exist".
   */
  capped?: boolean;
  /**
   * The global budget dropped this session's events to make room for a session viewed more
   * recently. The slice is a tombstone (`events: []`, `hasMore: true`) so the background reader does
   * not fetch it straight back; opening the session again clears it.
   */
  evicted?: boolean;
  /** When this session was last opened, for the global budget's least-recently-viewed eviction. */
  viewedAt?: number;
}

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
/**
 * Whether the **relay** behind a context can be reached — a different question from
 * {@link ConnectionState}, which is about the transport engine.
 *
 * The two came apart because a fan-out reports `connected` the instant its pool is built
 * (`MultiMachineTransport.connect()` is a no-op, and members join afterwards), so a relay workspace
 * whose relay was down showed a green dot for the life of the window while every command it sent was
 * dropped. This is the axis the offline bar, the snapshot seeding and the relay-only gating read;
 * `connection` keeps saying what the engine is doing.
 *
 * `unknown` is the initial value and is deliberately not a synonym for `offline`: a boot that put the
 * bar up for the length of one HTTP round trip would show it on every launch. Only the relay registry
 * writes this - it is the one per-relay component that holds both halves of the answer, an HTTP
 * snapshot and a long-lived socket (`relay/registry.ts`).
 */
export type RelayReachability = "unknown" | "online" | "offline";
/**
 * The key a context is pooled under: `"local"`, or a {@link JoinedServer.serverId}.
 *
 * It used to be the relay url, which made "a context" and "a relay" the same thing and put a
 * ceiling of one membership per relay on the whole client (spec decision **D3**). A person can be
 * on one server under two identities, so the key is the *membership* now and the relay it is bound
 * to is a field of it. Nothing here parses the id: it is opaque, and `selectActiveEndpoint` asks
 * the server (or the context) for an address rather than reading one out of the key.
 */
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
/**
 * A machine's plugin roster, as it stood at the last `machine.plugins.result`.
 *
 * Absent, not empty, until the first read lands -- exactly the distinction `unavailable` draws for
 * `daemon.info`: an empty array would claim "this machine ships no plugins", which is
 * indistinguishable from "nobody has asked yet" and would let the Plugins settings page and the
 * session header's action row render nothing rather than a loading state.
 */
/**
 * What else one `machine.plugins.result` said beside the roster: what the daemon can do with it,
 * and which package directories it could not load.
 */
export interface MachinePluginCapability {
  supportsProjectContext?: boolean;
  supportedLevels?: PluginScopeLevelMsg[];
  /** Package directories the daemon found and refused, each with its reason. See `MachineRow.pluginsBroken`. */
  broken?: readonly MachinePluginBrokenMsg[];
  /** Entries the *reader* of this roster could not read. See `MachineRow.pluginsUnreadable`. */
  unreadable?: readonly MachinePluginUnreadableMsg[];
  /** Plugin ids with an install still running. See `MachineRow.pluginsInstalling`. */
  installing?: readonly string[];
}

export type MachineRow = MachineInfo & {
  unavailable?: VendorUnavailable[];
  plugins?: readonly MachinePluginStateMsg[];
  /** Older daemons' one capability bit; superseded by `supportedLevels`. */
  supportsProjectContext?: boolean;
  /** The plugin scope levels the daemon serves a call at, as it advertised them. Absent on older daemons. */
  supportedLevels?: PluginScopeLevelMsg[];
  /**
   * Package directories the daemon could not load, from the same result as `plugins`: a manifest
   * that failed to parse, an unsupported engine range, a missing entry file. Reported so the Store
   * can name them rather than let a package a person installed vanish without a word. Absent until
   * a roster lands; empty when every directory loaded.
   */
  pluginsBroken?: readonly MachinePluginBrokenMsg[];
  /**
   * Entries a reader could not read, from the same result as `plugins`: a contribution kind newer
   * than this build, a manifest that will not parse. The counterpart of `pluginsBroken` -- that one
   * is a package the *daemon* refused, this one an entry the *client* refused -- and the Store shows
   * both in one list, because to a person they are one fact: a plugin that is not there.
   *
   * Absent until a roster lands; empty when everything in it was readable. A roster read strictly
   * (by a build that predates the tolerant reader) never fills it.
   */
  pluginsUnreadable?: readonly MachinePluginUnreadableMsg[];
  /**
   * Plugin ids the daemon still has an install running for, from the same result as `plugins`. What
   * the Store draws a spinner against, with that plugin's actions disabled.
   *
   * Goes with `plugins` in every direction, including *away*: a roster that is cleared clears this
   * too, because a machine whose connection dropped mid-install would otherwise keep a spinner
   * turning forever against an install nobody can report the end of.
   */
  pluginsInstalling?: readonly string[];
  pluginsError?: string;
  /**
   * Which Node the daemon would run a plugin service with, from the last `machine.node.result`
   * heard for this machine. Absent until one arrives, for the reason `plugins` is: "not asked yet"
   * must not read as "no Node".
   */
  nodeRuntime?: NodeRuntimeResolutionMsg;
  /**
   * The machine's prompt-enhancement settings and whether it can run one now (#1001), from the last
   * `machine.promptEnhancement.result` heard for it -- including another window's write, which the
   * daemon broadcasts. Absent until one arrives: "not asked yet" must not hide or show the
   * composer's Enhance action on a guess.
   */
  promptEnhancement?: PromptEnhancementSnapshot;
  /**
   * The machine's computer use, from the last `machine.computerUse.result` heard for it --
   * including another window's switch or install, which the daemon broadcasts. Absent until one
   * arrives.
   */
  computerUse?: ComputerUseSnapshot;
};

/** One reading of a machine's computer use: the result frame minus its envelope. */
export type ComputerUseSnapshot = Pick<MachineComputerUseResultMsg, "resolution" | "enabled" | "installing" | "active">;

/** One reading of a machine's prompt-enhancement settings: the result frame minus its envelope. */
export type PromptEnhancementSnapshot = Pick<
  MachinePromptEnhancementResultMsg,
  "settings" | "version" | "ready" | "blocked" | "planReview" | "ideaChat"
>;

/**
 * How far `GET /machines/access` has got for one context — the thing an empty map cannot say.
 *
 * - `unasked` — nothing has been attempted. The permanent state of the **local** context, which has
 *   no relay to ask, and the state of a relay context between being built and connecting.
 * - `pending` — the **first** fetch is in flight. Optimism belongs to this state and to no other: an
 *   owner must not be told they lack access for the length of one request. Reachable only from
 *   `unasked`, so a retry after a failure does not re-enter it — optimism is justified by ignorance,
 *   and after a failure the client is no longer ignorant.
 * - `loaded` — an answer landed. The map is then the whole truth for this context, so a machine
 *   *missing* from it is one the relay declined to speak about rather than one you may write to.
 * - `failed` — the last attempt threw and none has ever landed. Distinguishable from `pending`,
 *   which is the entire point: before this the two were the same empty map (#439).
 *
 * A failure *after* a success stays `loaded` and keeps the stale answer, which is what
 * `refreshMachineAccess` has always done and still the right call: a fetch that failed is not
 * evidence the answer changed, and the last known permission beats no permission.
 */
export type MachineAccessStatus = "unasked" | "pending" | "loaded" | "failed";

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
  /**
   * The relay this context talks to, copied from the server when the context is built.
   *
   * Needed because `contextId` stopped being an address: `selectActiveEndpoint` has to be able to
   * name the relay of a context whose server has been left from under it, and by then there is no
   * membership left to ask. Absent on the local context, which has `daemonUrl` instead.
   */
  relayUrl?: string;
  identity?: ContextIdentity;
  org?: OrgTree;
  orgStale?: boolean;
  connection: ConnectionState;
  connectionError?: string;
  /** See {@link RelayReachability}. `"unknown"` for the local context, which has no relay. */
  relayReachability: RelayReachability;
  /**
   * Epoch ms of the **first** `offline` in the current outage; cleared on `online`.
   *
   * Stamped once rather than per event, because the registry socket reports a failure per backoff
   * attempt and re-stamping would make an outage look like it started seconds ago however long it
   * has really been running.
   */
  relayOfflineSince?: number;
  /**
   * Machines in {@link machines} that came from a **persisted snapshot**, or that were live until the
   * relay went away — either way, rows nothing can confirm right now.
   *
   * A seeded row is a report rather than an offer: its capabilities are as old as the snapshot, there
   * is no owner to ask, and the fan-out must not dial it (there is no relay to dial through). Cleared
   * wholesale by `setMachines`, because a live roster supersedes every seeded fact in one answer —
   * and a machine still absent from that answer is *gone*, which a row-by-row merge could not say.
   *
   * Deliberately not in `CONTEXT_MAPS`: it is a `Set`, and that list's copy-on-read builds a `Map`.
   * Replaced wholesale by its writers, exactly as {@link machineManage} is.
   */
  seededMachines: Set<string>;
  /** When the seeded/stale data was recorded, for the offline bar's "as of" line. */
  snapshotTakenAt?: number;
  transportMode?: TransportInfo;
  sessions: Map<string, SessionSummary>;
  projects: Map<string, ProjectInfo>;
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  worktreeFiles: Map<string, FileStatusEntry[]>;
  machines: Map<string, MachineRow>;
  /**
   * What *this* user may do on each machine, straight from `GET /machines/access`.
   *
   * Kept apart from {@link MachineRow} on purpose. A row is what the relay says about the machine
   * and reaches every viewer in the same broadcast; this is what the relay says about the viewer,
   * and folding it into the row would mean either a per-viewer broadcast payload or a field that is
   * true only for whoever received the frame first.
   *
   * A machine absent from the map is one whose access has not been fetched, which is why the badge
   * renders nothing rather than "no access" for it: the local context never fetches at all, and a
   * reconnect has a window before the answer lands. Guessing `none` there would put a "no access"
   * badge on every machine for a moment on every connect, and permanently on the machine the user
   * is sitting at.
   *
   * Never cleared by a failed refresh. A fetch that fails is not evidence the answer changed, and
   * the last known permission is a better badge than none -- the same reasoning `refreshOrgTree`
   * records for keeping a stale tree.
   */
  machineAccess: Map<string, MachinePermission>;
  /**
   * **Which of this user's own machines are shared**, from the same `GET /machines/access` answer.
   *
   * Only the machines the caller *owns* have an entry: the relay omits the member for anybody else,
   * because the sharing switch is not theirs to see or set. So an absent machine means either "not
   * yours" or "not asked yet", and both come to the same thing for the one reader there is — no
   * toggle is drawn, and the permission glyph keeps the row.
   *
   * A second map rather than widening {@link RelayContext.machineAccess} to a record, because the
   * two answer different questions and nearly every reader wants only the first. Filled by the same
   * `setMachineAccess` call, so there is no ordering in which one has landed and the other has not.
   */
  machineSharing: Map<string, boolean>;
  /**
   * The machine ids this caller may **administer** — today, rename.
   *
   * A set beside the permission map rather than a fourth value in it, for the reason the schema
   * gives: `permission` says what you may do *with* a machine and this says whether you may change
   * facts *about* it, and the two are not rungs of one ladder. A machine absent from this set is
   * one the relay did not say `manage` for, which includes every relay too old to have the field —
   * and such a relay has no rename route either, so refusing is right in both cases.
   *
   * Filled by the same fetch and cleared by nothing, exactly as the map beside it.
   */
  machineManage: Set<string>;
  /**
   * How far `GET /machines/access` has got for this context. See {@link MachineAccessStatus}.
   *
   * Separate from the map because an empty map answers two different questions the same way, and
   * that ambiguity was a permission bug: "the relay refused you" and "nobody has asked the relay"
   * both arrived as `undefined`, the settings pages read `undefined` as permission to edit, and a
   * viewer with `read` on somebody else's machine was offered controls the daemon then refused.
   * A status beside the map is what lets a *failed* fetch be a state rather than a silence.
   */
  machineAccessStatus: MachineAccessStatus;
  presence: Map<string, PresenceViewer[]>;
  /**
   * Outstanding @-mentions per session: `sessionId` -> (`userId` -> count).
   *
   * Pushed by the daemon on change (`mention.state`) rather than derived from `transcripts`, and the
   * reason is that a badge exists for a session the reader is **not** looking at: this client only
   * has the events of sessions with an open panel (`attachCounts`), which is precisely the set that
   * needs no badge. An absent session, an absent user, and a zero all mean the same thing --
   * `pendingFor` is the one place that says so.
   */
  mentions: Map<string, Record<string, number>>;
  /** See {@link SessionState.knownUsers} - everyone this context can put a name to. */
  knownUsers: Map<string, { userId: string; name: string }>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
  /** See {@link SessionHistorySlice} - paged-in history, kept apart from the live stream. */
  history: Map<string, SessionHistorySlice>;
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

/**
 * A relay the user has joined, and who they are on it.
 *
 * **"Server" is the user's word for a relay you have joined.** `relayUrl` keeps its name - that is
 * the wire address, and what `relay/*.ts`, `@cadre/transport` and the protocol call it. A
 * `JoinedServer` is a *membership*, not a host: two of them can share one `relayUrl` (you can hold
 * two identities on one server), so `serverId` keys a membership.
 *
 * There is no such thing as an account here. The local workspace needs no identity at all and has
 * no `JoinedServer`; joining a server is what mints one.
 */
export interface JoinedServer {
  /**
   * This membership's identity *in this client* - the key its context is pooled under, its pins are
   * filed under, and `lastContextId` names.
   *
   * Opaque on purpose. The relay does not issue one yet, so {@link deriveServerId} mints it from
   * the pair that does identify a membership - the server and the user on it - and the moment the
   * backend hands out real ids this is where they go, with nothing else to change. What must not
   * come back is keying on `relayUrl`: that is how two identities on one server ended up sharing a
   * context, an org tree and a transcript pool.
   */
  serverId: string;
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

/**
 * The workspace a server was last left on, and the rail's offline fallback for it.
 *
 * The rail lists what the *server* offers (`org.workspaces`); a pin is what it falls back to when
 * that server is known but not connected, and what `selectScopeForServer` restores on boot or on a
 * switch. Per membership rather than per relay: two identities on one server are members of
 * different workspaces, so a relay-keyed pin would show each of them the other's rail entries and
 * switch into a workspace the active identity cannot open.
 */
export interface PinnedWorkspace {
  serverId: string;
  workspaceId: string;
  /**
   * The workspace's name, as the roster last reported it.
   *
   * The pin is the *offline* fallback, so the id alone made it a fallback that could not do the one
   * job it exists for: `WorkspaceRail` renders `initials(name)`, every relay id is a cuid, and every
   * cuid begins `cm` - so a disconnected rail drew a column of identical "CM" bubbles, one per
   * workspace, titled with the id. Carrying the last-known name is what lets a rail nobody is
   * connected to still say which workspace is which.
   *
   * Optional because a pin written before this existed has no name, and because a workspace pinned
   * on a server this client has never had a roster from has no name to carry. Both fall back to the
   * id, which is where every pin used to be.
   */
  name?: string;
}

/**
 * The id for a membership, until the relay issues one.
 *
 * Derived rather than random so that it is stable across restarts and across a re-join: a
 * membership *is* a user on a server, so `addServer` can recognise the same one arriving again and
 * update it in place instead of minting a second row beside it. `#` is a separator that cannot
 * occur in the `userId` half; it is never parsed back out.
 */
export function deriveServerId(server: { relayUrl: string; userId: string }): string {
  return `${server.relayUrl}#${server.userId}`;
}

/**
 * Whether two stored rows are the **same account reached at two addresses**.
 *
 * # The defect this answers
 *
 * `deriveServerId` keys a membership on `relayUrl + userId`, so one relay account reached at two
 * URLs becomes two local accounts. Observed on a real machine: two rows with the *same* `userId` and
 * the *same* `recoveryPublicKey`, one for `http://localhost:3000` and one for
 * `http://localhost:8880` — a vite dev port and the gateway in front of the same services — the
 * second with `usk: null`. A URL difference alone manufactured a duplicate identity, and the
 * duplicate was the half-identity: two rows in account settings, two contexts, two transcript
 * pools, and only one of them able to open anything.
 *
 * # Why the test is `userId` *and* the recovery key, and not either alone
 *
 * `userId` alone is not enough. It is a relay-minted cuid, so a second relay is free to mint or
 * simply *claim* any id it likes, and matching on it would let one relay's answer be folded into
 * another's row. Adding the recovery public key raises the bar to "and it knows that account's
 * long-term public key", which is a fact about the account rather than a label the relay chose.
 *
 * The recovery key alone is not enough either: it is `User.recoveryPublicKey`, unique per *user*,
 * and reading it as an identity on its own would merge two rows that agreed about a key and not
 * about who holds it.
 *
 * # What this deliberately does not claim
 *
 * It is not proof. A relay that already knows another account's `userId` and public root can answer
 * with both and be treated as that account by a client whose user signed in to it. What that buys is
 * **local** — this client's pins, its restored context and its transcript pool for that membership.
 * It buys no key material in either direction: nothing is read out of the victim row, and `addServer`
 * refuses to let an incoming row blank a stored root, so the merge cannot be used to destroy one
 * either. Raised in review, where the *destroy* half was real until that guard was added.
 *
 * It is the same trust decision `findExistingIdentity` already makes when it inherits a root across
 * URLs, stated once here instead of twice — though this diff does widen its consequences from one
 * sign-in to a persistent row. The alternative that would be proof is a relay-issued identity, which
 * needs a relay change and a migration of every stored `serverId`.
 *
 * An **empty or absent** recovery key never matches. A row that holds none has not been through
 * provisioning, so there is nothing to compare and nothing to gain by guessing.
 */
export function sameAccount(
  a: { userId: string; recoveryPublicKey?: string },
  b: { userId: string; recoveryPublicKey?: string },
): boolean {
  if (a.userId !== b.userId) return false;
  const key = a.recoveryPublicKey ?? "";
  return key !== "" && key === (b.recoveryPublicKey ?? "");
}

/** What {@link collapseDuplicateIdentities} rewrote, or the input unchanged. */
export interface CollapsedIdentities {
  servers: JoinedServer[];
  pinnedWorkspaces: PinnedWorkspace[];
  lastContextId?: string;
  /** True when anything moved, so the caller knows to write the settings blob back. */
  collapsed: boolean;
}

/**
 * Fold rows that are one account reached at two addresses into one row.
 *
 * # Why this exists beside the `addServer` match rather than instead of it
 *
 * `addServer` stops a *new* duplicate being written, and it is the fix going forward. It cannot help
 * a machine that already has one: the pair is already on disk, and signing in on either address
 * would update one row and leave the other sitting beside it forever. So this runs once at load, as
 * the fifth of `loadSettings`' upgrades, and the write-back retires it.
 *
 * # The survivor is the row that holds the root
 *
 * Not the first, and not the most recently used. A duplicate pair is asymmetric in exactly one way
 * that matters — one of them can open the account's archives and the other cannot — and keeping the
 * wrong one would turn a cosmetic duplicate into an actual loss of reach. When both hold a root, or
 * neither does, the first in list order wins, which is stable across boots because the list order is.
 *
 * # Pins and `lastContextId` move with it
 *
 * The dropped row's `serverId` is what its pins and a restored context are filed under, so dropping
 * the row without rewriting them would silently orphan every workspace that address had pinned —
 * the same failure `addServer` avoids by keeping the *stored* id when it merges. A pin that would
 * collide with one the survivor already has is discarded rather than duplicated: two rows for one
 * `(serverId, workspaceId)` is a rail that draws the same workspace twice.
 *
 * `relayUrl` is the survivor's own and is not rewritten. Which address the user would rather reach
 * the account at is not knowable from stored data, and the survivor's is at least the one whose
 * material is known to work.
 *
 * # What the dropped row takes with it, and why that is not a loss
 *
 * Its `(publicKey, secretKey, deviceId)` triple: a *second device registration* for this machine on
 * the same relay, because a sign-in mints a fresh device keypair. Raised in review as key loss, and
 * it is worth being precise about. Key grants are sealed per device, so grants addressed to the
 * dropped device are abandoned — but the survivor holds its own registration, is sealed to on the
 * same terms, and can open everything it needs. Nothing becomes unreachable; one of two equivalent
 * doors is closed, which is what collapsing two rows into one *means*.
 *
 * The triple is never split. Each branch below carries one row's `publicKey`, `secretKey` and
 * `deviceId` together — mixing a `serverId` from one with a device key from another would produce a
 * membership that authenticates as a device the relay files under a different id, which is a
 * failure with no good error message.
 */
export function collapseDuplicateIdentities(
  servers: JoinedServer[],
  pinnedWorkspaces: PinnedWorkspace[],
  lastContextId?: string,
): CollapsedIdentities {
  /** Dropped `serverId` -> the survivor's. Empty when there is nothing to collapse. */
  const remap = new Map<string, string>();
  const kept: JoinedServer[] = [];

  for (const server of servers) {
    const survivor = kept.find((existing) => sameAccount(existing, server));
    if (survivor === undefined) {
      kept.push(server);
      continue;
    }
    /*
     * Which of the two survives, decided now that both are in hand.
     *
     * `||` rather than `??`, and that is a defect this had. Raised in review: `usk ?? recoverySecretKey`
     * stops at an **empty string**, so a row carrying `usk: ""` beside a real `recoverySecretKey`
     * read as rootless and could be dropped in favour of a genuinely empty one -- discarding the
     * only copy of the account root. `serverFromAccount` maps `""` to `undefined` so the machine
     * store cannot produce that shape, but the `localStorage` blob is a *cast* rather than a parse,
     * so a legacy or hand-edited document can. This is a presence test, so `||` is what it wants;
     * the `??` readers elsewhere are picking a *value* and reject `""` at the next step.
     */
    const holdsRoot = (row: JoinedServer): boolean => Boolean(row.usk || row.recoverySecretKey);
    if (!holdsRoot(survivor) && holdsRoot(server)) {
      // The later row is the one that can open things, so it takes over -- carrying the *earlier*
      // row's id, so that pins already filed under the survivor do not have to move.
      const promoted = { ...server, serverId: survivor.serverId };
      kept[kept.indexOf(survivor)] = promoted;
      remap.set(server.serverId, survivor.serverId);
      continue;
    }
    remap.set(server.serverId, survivor.serverId);
  }

  if (remap.size === 0) {
    return { servers, pinnedWorkspaces, lastContextId, collapsed: false };
  }

  const seen = new Set<string>();
  const pins: PinnedWorkspace[] = [];
  for (const pin of pinnedWorkspaces) {
    const serverId = remap.get(pin.serverId) ?? pin.serverId;
    const key = `${serverId} ${pin.workspaceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pins.push({ ...pin, serverId });
  }

  return {
    servers: kept,
    pinnedWorkspaces: pins,
    lastContextId: lastContextId === undefined ? undefined : remap.get(lastContextId) ?? lastContextId,
    collapsed: true,
  };
}

/**
 * Where switching to a server lands: the server, plus the workspace it was last left on.
 *
 * Shared by `bootConnect` and the server switcher so that restoring a server and choosing it from
 * the menu cannot drift apart. `undefined` when no such server is persisted - the "treat an
 * unresolvable id as absent" rule boot has always applied, and what the switcher needs when a row
 * outlives the membership behind it: a menu rendered from one snapshot and clicked after leaving
 * that server removed the row. (Another *window* leaving is not this case and is not handled
 * anywhere - settings are read once at construction and no `storage` event is listened for.)
 *
 * A missing `workspaceId` is legal, not a failure: the sidebar falls back to `org.workspaces[0]`.
 */
export function selectScopeForServer(
  state: { servers: JoinedServer[]; pinnedWorkspaces: PinnedWorkspace[] },
  serverId: ContextId,
): ActiveScope | undefined {
  if (!state.servers.some((server) => server.serverId === serverId)) return undefined;
  const workspaceId = state.pinnedWorkspaces.find((pin) => pin.serverId === serverId)?.workspaceId;
  return workspaceId === undefined ? { contextId: serverId } : { contextId: serverId, workspaceId };
}

export interface ActiveProjection {
  connection: ConnectionState;
  connectionError?: string;
  /** See {@link RelayReachability}. */
  relayReachability: RelayReachability;
  /** See {@link RelayContext.relayOfflineSince}. */
  relayOfflineSince?: number;
  /** See {@link RelayContext.seededMachines}. */
  seededMachines: Set<string>;
  /** See {@link RelayContext.snapshotTakenAt}. */
  snapshotTakenAt?: number;
  transportMode?: TransportInfo;
  org: OrgTree | undefined;
  sessions: Map<string, SessionSummary>;
  projects: Map<string, ProjectInfo>;
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  worktreeFiles: Map<string, FileStatusEntry[]>;
  machines: Map<string, MachineRow>;
  /** See {@link RelayContext.machineAccess}. */
  machineAccess: Map<string, MachinePermission>;
  /** See {@link RelayContext.machineSharing}. */
  machineSharing: Map<string, boolean>;
  /** See {@link RelayContext.machineManage}. */
  machineManage: Set<string>;
  /** See {@link RelayContext.machineAccessStatus}. */
  machineAccessStatus: MachineAccessStatus;
  /**
   * Whether the active context reaches its machines **through a relay**.
   *
   * Projected rather than left to the readers, because the alternative is every caller reaching into
   * `contexts.get(active.contextId)?.kind` for itself. It is the same test
   * {@link selectActiveEndpoint} makes, character for character, so the two cannot disagree about
   * what "local" means.
   *
   * It is what keeps a relay failure off the machine the user is sitting at: there is no
   * `GET /machines/access` in a local context, so a missing answer there is not a missing answer,
   * and gating local settings on one would make a direct-daemon client unusable to protect a write
   * nothing was going to refuse.
   */
  relayScoped: boolean;
  presence: Map<string, PresenceViewer[]>;
  /**
   * Outstanding @-mentions per session: `sessionId` -> (`userId` -> count).
   *
   * Pushed by the daemon on change (`mention.state`) rather than derived from `transcripts`, and the
   * reason is that a badge exists for a session the reader is **not** looking at: this client only
   * has the events of sessions with an open panel (`attachCounts`), which is precisely the set that
   * needs no badge. An absent session, an absent user, and a zero all mean the same thing --
   * `pendingFor` is the one place that says so.
   */
  mentions: Map<string, Record<string, number>>;
  /** See {@link SessionState.knownUsers} - everyone this context can put a name to. */
  knownUsers: Map<string, { userId: string; name: string }>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
  /** See {@link SessionHistorySlice} - paged-in history, kept apart from the live stream. */
  history: Map<string, SessionHistorySlice>;
  /** See {@link RelayContext.liveEventAt}. */
  liveEventAt: Map<string, string>;
}

export function emptyContext(kind: "relay" | "local", contextId: ContextId): RelayContext {
  return {
    contextId,
    kind,
    connection: "disconnected",
    relayReachability: "unknown",
    seededMachines: new Set<string>(),
    sessions: new Map<string, SessionSummary>(),
    projects: new Map<string, ProjectInfo>(),
    worktrees: new Map<string, WorktreeInfo[]>(),
    worktreeStatuses: new Map<string, WorktreeStatus>(),
    worktreeFiles: new Map<string, FileStatusEntry[]>(),
    machines: new Map<string, MachineRow>(),
    machineAccess: new Map<string, MachinePermission>(),
    machineSharing: new Map<string, boolean>(),
    machineManage: new Set<string>(),
    machineAccessStatus: "unasked",
    presence: new Map<string, PresenceViewer[]>(),
    mentions: new Map<string, Record<string, number>>(),
    knownUsers: new Map<string, { userId: string; name: string }>(),
    turns: new Map<string, { holder: Viewer | null; expiresAt: string | null }>(),
    transcripts: new Map<string, SessionEventMsg[]>(),
    history: new Map<string, SessionHistorySlice>(),
    liveEventAt: new Map<string, string>(),
  };
}

export function projectActive(contexts: Map<ContextId, RelayContext>, active: ActiveScope): ActiveProjection {
  const context = contexts.get(active.contextId);

  if (!context) {
    return {
      connection: "disconnected",
      /*
        `unknown`, not `offline`. There is no relay context here at all, so there is nothing to be
        disconnected *from* - and claiming otherwise would put the offline bar over a client that
        dials `daemonUrl` (`selectActiveEndpoint` says so), which is the same mistake `relayScoped`
        below exists to prevent.
      */
      relayReachability: "unknown",
      seededMachines: new Set<string>(),
      org: undefined,
      sessions: new Map<string, SessionSummary>(),
      projects: new Map<string, ProjectInfo>(),
      worktrees: new Map<string, WorktreeInfo[]>(),
      worktreeStatuses: new Map<string, WorktreeStatus>(),
      worktreeFiles: new Map<string, FileStatusEntry[]>(),
      machines: new Map<string, MachineRow>(),
      machineAccess: new Map<string, MachinePermission>(),
      machineSharing: new Map<string, boolean>(),
      machineManage: new Set<string>(),
      machineAccessStatus: "unasked",
      /*
        A context id with no context dials `daemonUrl` (`selectActiveEndpoint` says so), so it is
        local, and treating it as relay-scoped would lock a direct-daemon client's own settings on
        a store condition that has nothing to do with permissions.
      */
      relayScoped: false,
      presence: new Map<string, PresenceViewer[]>(),
      mentions: new Map<string, Record<string, number>>(),
      knownUsers: new Map<string, { userId: string; name: string }>(),
      turns: new Map<string, { holder: Viewer | null; expiresAt: string | null }>(),
      transcripts: new Map<string, SessionEventMsg[]>(),
    history: new Map<string, SessionHistorySlice>(),
      liveEventAt: new Map<string, string>(),
    };
  }

  return {
    connection: context.connection,
    connectionError: context.connectionError,
    relayReachability: context.relayReachability,
    relayOfflineSince: context.relayOfflineSince,
    seededMachines: context.seededMachines,
    snapshotTakenAt: context.snapshotTakenAt,
    transportMode: context.transportMode,
    org: context.org,
    sessions: context.sessions,
    projects: context.projects,
    worktrees: context.worktrees,
    worktreeStatuses: context.worktreeStatuses,
    worktreeFiles: context.worktreeFiles,
    machines: context.machines,
    machineAccess: context.machineAccess,
    machineSharing: context.machineSharing,
    machineManage: context.machineManage,
    machineAccessStatus: context.machineAccessStatus,
    relayScoped: context.kind === "relay",
    presence: context.presence,
    mentions: context.mentions,
    knownUsers: context.knownUsers,
    turns: context.turns,
    transcripts: context.transcripts,
    history: context.history,
    liveEventAt: context.liveEventAt,
  };
}

/** What the active context connects *to*. See {@link selectActiveEndpoint}. */
export interface ActiveEndpoint {
  kind: "relay" | "local";
  /** The address to name: `daemonUrl` locally, the relay url in a relay context. */
  url: string;
  /** Relay only: the context has no persisted membership, so nothing can dial it until one exists. */
  notJoined: boolean;
}

/**
 * The endpoint the **active** context talks to, which is the only endpoint worth naming on screen.
 *
 * The retired `ConnectionBar` header labelled itself with `daemonUrl` from every context, so a relay
 * workspace whose
 * connection had dropped reported the address of a local daemon that had nothing to do with it -
 * sending a reader to check a process that was not the thing that failed (§7.2 of the local-mode UX
 * spec). The active context decides, exactly as it decides which dial `connectActive` takes.
 *
 * The test is `contexts.get(active.contextId)?.kind === "relay"`, character for character the one
 * `connectActive` dials on - not a second notion of "active" that could disagree with it. That is
 * what settles the states which are not simply local-or-relay:
 *
 * - **a relay context whose server was left.** `removeServer` drops the membership and its pins but
 *   leaves the context, so a relay context can outlive the membership behind it (the case
 *   `selectRequiresRelayAuth` and `MachinesSection` also defend). The endpoint is still that relay -
 *   read off `RelayContext.relayUrl`, which the context keeps for exactly this moment, since the
 *   context id is a `serverId` and not an address - but the reason it will not connect is the
 *   missing membership, so `notJoined` says so rather than letting the relay take the blame;
 * - **a server with no pinned workspace.** The endpoint does not depend on a workspace, so this is
 *   an ordinary relay endpoint;
 * - **a context id with no context**, a store condition `projectActive` also tolerates. There is no
 *   relay context, so `connectActive` opens a socket to `daemonUrl` - and the bar names what the
 *   press would dial. Inferring "relay" from the shape of the id instead would put the label and the
 *   button back into disagreement, which is the whole defect §7.2 describes.
 */
export function selectActiveEndpoint(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  servers: JoinedServer[];
  daemonUrl: string;
}): ActiveEndpoint {
  const contextId = state.active.contextId;
  const context = state.contexts.get(contextId);
  if (context?.kind !== "relay") {
    return { kind: "local", url: state.daemonUrl, notJoined: false };
  }
  const server = state.servers.find((candidate) => candidate.serverId === contextId);
  return {
    kind: "relay",
    // The membership first, then the context's own copy for a server that was left. The id itself is
    // the last resort and not an address - a context built by hand (a test, a scenario) can lack a
    // `relayUrl`, and naming the key is still better than naming nothing.
    url: server?.relayUrl ?? context.relayUrl ?? contextId,
    notJoined: server === undefined,
  };
}

/**
 * The **address** of the active relay context, for the surfaces that need one rather than a label.
 *
 * Separate from {@link selectActiveEndpoint} because that one always answers - it falls back to the
 * context id, which is fine for a caption and wrong for anything that will be parsed as a url or
 * signed in to. `RelayAuthRequired` pre-fills the sign-in dialog with this, and a `serverId` getting
 * through there (`https://relay.test#u-1`) would be stored as a *different* relay from the one the
 * user is already on, splitting one server into two. So: the membership's relay, then the context's
 * own copy for a relay whose server was left, then `undefined` - never the key.
 */
export function selectActiveRelayUrl(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  servers: JoinedServer[];
}): string | undefined {
  const context = state.contexts.get(state.active.contextId);
  if (context?.kind !== "relay") return undefined;
  const server = state.servers.find((candidate) => candidate.serverId === state.active.contextId);
  return server?.relayUrl ?? context.relayUrl;
}

/** The scope the window is in, named. See {@link selectActiveWorkspace}. */
export interface ActiveWorkspace {
  /** Absent in a local context, and in a relay context with nothing to name yet. */
  workspaceId?: string;
  /** Always a word to show: the workspace's name, `"Local"`, an id, or `"No workspace"`. */
  name: string;
  /** The caller's effective role, from the org tree. Absent when the tree has not landed. */
  role?: WorkspaceRole;
  /** ISO, from the org tree. Absent for `Local` and for the pinned fallback. */
  createdAt?: string;
  /** True for the direct-daemon context, which has no workspace and therefore nothing to manage. */
  local: boolean;
  /**
   * Who the workspace trusts with its sessions, from the org tree. Absent for `Local`, for the
   * pinned fallback, and from a relay that predates the field - read those through
   * `workspaceTrustMode`, which says `trusted`.
   */
  trustMode?: WorkspaceTrustMode;
  visibility?: WorkspaceVisibility;
  description?: string;
}

/**
 * The workspace the window is in - the thing the sidebar's dropdown is titled with, and the scope
 * every management control on `WorkspaceSettingsPage` and `MembersPage` acts on.
 *
 * The `find(workspaceId) ?? workspaces[0]` fallback is **deliberately the same rule** `indexOrg`
 * (`components/session-list.ts`) resolves the active workspace by. Two rules would let the sidebar
 * name one workspace while the chat list below it listed another's projects, and the settings page
 * would then rename or invite into whichever of the two it happened to read.
 *
 * `role` is the caller's *effective* role as the relay computed it (`OrgWorkspaceNode.role`), so the
 * management gate derived from it agrees with `org.CanManage` on the server rather than guessing.
 * When the tree has not arrived there is no role, which reads as "cannot manage" - the safe answer,
 * and the one the relay's concealed 401 would give anyway.
 *
 * Falls back to the pins for a known-but-disconnected server, for the reason `workspacesOn` in
 * `WorkspaceRail` gives: a blank title is indistinguishable from a server with no workspaces at all.
 * It reads `PinnedWorkspace.name` for the same reason that one does, and this is the site where
 * naming a pin by its id hurt most - `ProjectSwitcher` puts this name in the window's title, so a
 * relay that has not answered yet titled the whole window with a cuid.
 */
export function selectActiveWorkspace(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  pinnedWorkspaces: PinnedWorkspace[];
}): ActiveWorkspace {
  const context = state.contexts.get(state.active.contextId);
  if (context?.kind !== "relay") return { name: "Local", local: true };

  const workspaces = context.org?.workspaces;
  if (workspaces && workspaces.length > 0) {
    const node =
      workspaces.find((candidate) => candidate.workspaceId === state.active.workspaceId) ?? workspaces[0];
    return {
      workspaceId: node.workspaceId,
      name: node.name,
      role: node.role,
      createdAt: node.createdAt,
      local: false,
      trustMode: node.trustMode,
      visibility: node.visibility,
      description: node.description,
    };
  }

  const pin =
    state.pinnedWorkspaces.find(
      (candidate) =>
        candidate.serverId === state.active.contextId && candidate.workspaceId === state.active.workspaceId,
    ) ?? state.pinnedWorkspaces.find((candidate) => candidate.serverId === state.active.contextId);
  if (pin) return { workspaceId: pin.workspaceId, name: pin.name ?? pin.workspaceId, local: false };
  return { name: "No workspace", local: false };
}

export function selectActiveServer(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  servers: JoinedServer[];
}): JoinedServer | undefined {
  const context = state.contexts.get(state.active.contextId);
  if (!context || context.kind !== "relay") return undefined;
  return state.servers.find((server) => server.serverId === state.active.contextId);
}

/**
 * The server the rail and the corner are **showing**, which is not always the server you are on.
 *
 * {@link selectActiveServer} answers `undefined` for a local context by construction, and that is
 * correct for every question about *identity* - who this window is connected as, which relay signs
 * its requests, whether the auth gate applies. It was also, wrongly, the answer the rail and the
 * corner rendered from: stepping onto Local unchecked the account in the menu, replaced its initial
 * with `@`, and emptied the entire workspace stack. The one machine-local place in the app was
 * reached at the price of losing sight of the server you are a member of.
 *
 * So this is a separate question with a separate answer: the active server if there is one, then the
 * last membership the window was scoped to (`lastServerId`, which unlike `lastContextId` never
 * records `"local"` - that is the whole point of it), then any membership at all. `undefined` only
 * when nothing has been joined, which is the one case where there genuinely is no account to show.
 *
 * **Never use this where the code means "who am I connected as".** Signing a request, opening the
 * registry socket, or deciding `selectViewerUserId` with a server this window is not talking to is
 * how a local session's authorship gets attributed to a relay identity.
 */
export function selectRailServer(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  servers: JoinedServer[];
  lastServerId?: string;
}): JoinedServer | undefined {
  return selectActiveServer(state)
    ?? state.servers.find((server) => server.serverId === state.lastServerId)
    ?? state.servers[0];
}

/**
 * The id the *daemon* knows this client by - i.e. the one a `user_message` this client sent comes
 * back stamped with, and therefore the only id a transcript can compare an author against to
 * decide "this turn is mine".
 *
 * Two sources, because there are two: `client.hello` announces the server's `userId` in a
 * relay context (`connectRelay`/`connectRelayFanout`) and the persisted local `userId` otherwise
 * (`connect`). Preferring the server is what makes a shared session attribute correctly -
 * the local id is a per-install `gui-xxxxxx` that no other participant has ever seen.
 */
export function selectViewerUserId(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  servers: JoinedServer[];
  userId: string;
}): string {
  return selectActiveServer(state)?.userId ?? state.userId;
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
 * Deliberately not "is there an active server" (`selectActiveServer`): a local context has no
 * membership by construction and must not be gated behind a login. True in exactly two cases:
 *
 * 1. the active context is a relay whose membership is not persisted (a leave race, or a restored
 *    `lastContextId` naming a relay whose membership was purged);
 * 2. the target has no local daemon (the web build) and no server has been joined at all - there is
 *    no usable app behind the gate, so the first-run login gate is preserved.
 *
 * A missing context returns false: that is a store condition, not an auth problem, and must not
 * resurrect a permanent overlay.
 */
export function selectRequiresRelayAuth(
  state: {
    active: ActiveScope;
    contexts: Map<ContextId, RelayContext>;
    servers: JoinedServer[];
  },
  options: { hasLocalDaemon: boolean },
): boolean {
  const context = state.contexts.get(state.active.contextId);
  if (!context) return false;
  if (context.kind === "relay") {
    return !state.servers.some((server) => server.serverId === state.active.contextId);
  }
  return !options.hasLocalDaemon && state.servers.length === 0;
}

/**
 * **The relay behind the active context cannot be reached right now.**
 *
 * The single gate every relay-only surface reads, so a control added later has one thing to ask
 * rather than a condition to re-derive. There are a dozen such surfaces - sharing, invites, members,
 * archives, fork-resume, rename, enrolment, recovery - and the way they drift is each holding its own
 * version of this test.
 *
 * The `kind === "relay"` half is load-bearing, not defensive: it is the same rule
 * {@link ActiveProjection.relayScoped} states, and it is what keeps a relay outage off the machine
 * the user is sitting at. A local context has no relay, so it can never be offline from one, and
 * disabling its controls to protect a write nothing was going to refuse is precisely the failure the
 * local-mode spec was written to remove.
 */
export function selectRelayOffline(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
}): boolean {
  const context = state.contexts.get(state.active.contextId);
  return context?.kind === "relay" && context.relayReachability === "offline";
}

/**
 * **Which relay-minted machine id names the box this window is running on**, on the active relay.
 *
 * The same answer `useThisMachineId` draws its badge from, in a form the *controller* can read: the
 * fan-out reconciler is not a component and cannot call a hook. Kept here rather than duplicated so
 * the badge and the offline bypass cannot disagree about which row is the reader's own machine.
 *
 * A daemon can have multiple bindings on one relay. Prefer the current workspace, and use the
 * current membership's roster to disambiguate when more than one binding could serve it.
 *
 * `undefined` for the local context, and `undefined`
 * whenever the daemon has not answered, is too old to report bindings, or is not enrolled with this
 * relay. That costs a feature rather than inventing one: a guess here would point a loopback socket
 * at somebody else's machine id, and every session it listed would be filed under their row.
 */
export function selectBoundLocalMachineId(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  daemonBindings?: readonly { relayUrl: string; machineId: string; workspaceId?: string }[];
}): string | undefined {
  const context = state.contexts.get(state.active.contextId);
  if (context?.kind !== "relay") return undefined;
  const relayUrl = context.relayUrl;
  if (relayUrl === undefined) return undefined;
  const bindings = state.daemonBindings?.filter((binding) => sameRelay(binding.relayUrl, relayUrl)) ?? [];
  const workspaceId = state.active.workspaceId ?? context.org?.workspaces[0]?.workspaceId;
  const compatible = bindings.filter((binding) =>
    workspaceId === undefined || binding.workspaceId === undefined || binding.workspaceId === workspaceId);
  // A populated roster is evidence of membership. Only fall back to daemon bindings alone on
  // cold offline boot, which can legitimately have no roster to match against yet.
  const eligible = context.machines.size === 0 ? compatible : compatible.filter((binding) =>
    context.machines.has(binding.machineId));
  const exact = workspaceId === undefined ? [] : eligible.filter((binding) => binding.workspaceId === workspaceId);
  const matches = exact.length > 0 ? exact : eligible;
  return matches.length === 1 ? matches[0]?.machineId : undefined;
}

/**
 * **Which machine, if any, this window may reach over its own loopback socket right now.**
 *
 * The whole routing rule, in one place, because it has two readers that must not disagree: the
 * pool's `clientFactory`, which decides what kind of client to build for a dial, and the fan-out
 * reconciler, which decides which machines to dial and which pooled member is on the wrong route.
 * When those two held their own copies of this condition, either could have said "loopback" while
 * the other said "relay" — and the member would then be dialled and immediately swapped, forever.
 *
 * `undefined` is the answer almost always: while the relay is reachable there is nothing to bypass,
 * and the relay path is the one that carries sender identity for shared sessions.
 */
export function selectLoopbackMachineId(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  daemonBindings?: readonly { relayUrl: string; machineId: string; workspaceId?: string }[];
}): string | undefined {
  return selectRelayOffline(state) ? selectBoundLocalMachineId(state) : undefined;
}

/**
 * **Whether this window offers anything remote** - servers, their workspaces, an account on one.
 *
 * The web build is a relay client and nothing else: without a local daemon there is no local mode to
 * fall back to, so it always answers yes. The desktop app answers whatever Settings › Experiments
 * says, which is off out of the box (see `SessionState.remoteFeaturesExperiment`). Components read it
 * through `useRemoteFeatures`; `bootConnect` reads it here, outside React.
 */
export function selectRemoteFeatures(
  state: { remoteFeaturesExperiment: boolean },
  options: { hasLocalDaemon: boolean },
): boolean {
  return !options.hasLocalDaemon || state.remoteFeaturesExperiment;
}
