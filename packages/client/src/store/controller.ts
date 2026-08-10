import type { StoreApi } from "zustand/vanilla";
import type {
  CheckoutCreateRequest,
  ClientCommandMsg,
  MachineInfo,
  OrgCheckoutInfo,
  OrgEvent,
  OrgProjectNode,
  OrgWorkspaceNode,
  ProjectInfo,
  Role,
  SpawnTargetMsg,
  Vendor,
} from "@cadre/protocol";
import { MultiMachineTransport, RelayTransportClient, createBrowserPeer } from "@cadre/transport/client";
import type { Engine } from "../engine/engine.js";
import { createDaemonFsClient, type DaemonFsClient } from "../fs/daemonClient.js";
import type { SendFailure, SessionState } from "./store.js";
import { selectActiveRelayAccount, type ActiveScope } from "./context.js";
import {
  createCheckout as createRelayCheckout,
  createOrgProject as createRelayOrgProject,
  createOrgWorkspace as createRelayOrgWorkspace,
  consumeWorkspaceInvite,
  deleteCheckout as deleteRelayCheckout,
  fetchOrgTree,
} from "../relay/org.js";

export interface Controller {
  connect(): Promise<void>;
  connectRelay(machineId: string): Promise<void>;
  connectRelayFanout(): Promise<void>;
  disconnect(): Promise<void>;
  switchContext(scope: ActiveScope): Promise<void>;
  disconnectContext(contextId: string): Promise<void>;
  spawn(machineId: string, vendor: Vendor, cwd: string): void;
  spawnTo(target: SpawnTargetMsg, vendor: Vendor, args: Record<string, unknown>, machineId?: string): void;
  openSession(sessionId: string): void;
  renameSession(sessionId: string, name: string): void;
  attach(sessionId: string): void;
  detach(sessionId: string): void;
  sendInput(sessionId: string, text: string): void;
  decide(sessionId: string, requestId: string, decision: "allow" | "deny"): void;
  takeover(sessionId: string): void;
  grantRole(sessionId: string, userId: string, role: Role): void;
  acquireTurn(sessionId: string): void;
  releaseTurn(sessionId: string): void;
  addProject(machineId: string, path: string): void;
  removeProject(projectId: string): void;
  reconnectProject(projectId: string): void;
  listProjects(): void;
  listWorktrees(projectId: string): void;
  createWorktree(projectId: string, ref: string, base?: string): void;
  removeWorktree(worktreeId: string, deleteRef?: boolean): void;
  mergeWorktree(worktreeId: string, into?: string): void;
  openReview(worktreeId: string): void;
  browseRoots(machineId: string, opts?: { signal?: AbortSignal }): Promise<{ home: string; roots: { name: string; path: string }[]; separator: string; scoped?: boolean }>;
  browseDir(machineId: string, path: string, opts?: { signal?: AbortSignal }): Promise<{ machineId: string; path: string; parent: string | null; entries: { name: string; path: string; isDir: boolean }[]; truncated?: boolean }>;
  addDaemonProject(machineId: string, path: string): Promise<{ projectId: string; path: string }>;
  createWorkspace(name: string): Promise<OrgWorkspaceNode>;
  joinWorkspace(code: string): Promise<void>;
  createOrgProject(workspaceId: string, name: string): Promise<OrgProjectNode>;
  createCheckout(projectId: string, body: CheckoutCreateRequest): Promise<OrgCheckoutInfo>;
  deleteCheckout(checkoutId: string): Promise<void>;
  /**
   * Release what this controller owns: the filesystem correlator it created, and with it that
   * correlator's subscription to the engine.
   *
   * Optional because a hand-written `Controller` in a test is not obliged to have anything to
   * release. Call it before building a second controller on the same engine - two live correlators
   * on one wire both see every event, and only their ids keep them apart.
   */
  dispose?(): void;
}

export interface ControllerOptions {
  fsTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Redial policy after a connection drops on its own. Test hook; the defaults are
   * {@link RECONNECT_BASE_MS} / {@link RECONNECT_MAX_MS}.
   */
  reconnect?: { baseMs?: number; maxMs?: number; enabled?: boolean };
  /**
   * The filesystem correlator. Defaults to one built on this controller's engine - the *same*
   * implementation the Explorer uses, which is the drift D1 set out to remove: the picker used to
   * browse over the protocol while the file tree browsed over Tauri.
   */
  fsClient?: DaemonFsClient;
}

/**
 * The one machine a local context has (§4.2.1). `machineId: "local"` is the daemon's own
 * default, so projects and sessions already carry it and no migration is needed. Written only
 * while the single direct connection is live, so `online` is always true; "the daemon is down"
 * is a connection state, rendered by `DaemonUnavailable`, not an offline machine row.
 * `lastSeenAt: ""` keeps scenarios and screenshots deterministic.
 */
export const LOCAL_MACHINE: MachineInfo = {
  machineId: "local",
  name: "This machine",
  online: true,
  lastSeenAt: "",
  capabilities: [],
};

/** The only string `TransportClient.connect()` ever rejects with; carries no diagnostic value. */
const EMPTY_TRANSPORT_ERROR = "websocket connection error";

/**
 * Redial backoff after a connection that was **working** goes away.
 *
 * Doubling from a second and capped at half a minute. The cap, not an attempt limit, is what makes
 * this bounded: a laptop that sleeps for an hour should find its daemon again on waking without the
 * user pressing anything, and one dial per 30 s is not a hot loop. Giving up entirely would trade
 * this defect for its mirror image - a client that is quietly disconnected forever.
 */
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

export function createController(store: StoreApi<SessionState>, engine: Engine, options: ControllerOptions = {}): Controller {
  const fsTimeoutMs = options.fsTimeoutMs ?? 10_000;
  // `idPrefix` is a *label*; the client appends its own random component, so two controllers on one
  // engine cannot mint the same correlation id. A supplied client belongs to its supplier and is
  // not disposed here.
  const ownedFsClient = options.fsClient ? undefined : createDaemonFsClient(engine, { timeoutMs: fsTimeoutMs, idPrefix: "cli-fs" });
  const fsClient = options.fsClient ?? ownedFsClient!;
  const fetchImpl = options.fetchImpl ?? fetch;
  let msgCounter = 0;
  let selectOnNextCreate = false;
  let fanoutTransport: MultiMachineTransport | undefined;
  let fanoutUnsubscribe: (() => void) | undefined;
  /** Released with {@link fanoutUnsubscribe}: see {@link scheduleFanoutRetry}. */
  let fanoutDialUnsubscribe: (() => void) | undefined;
  let fanoutRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let fanoutRetryAt: number | undefined;
  const pendingFanoutAdds = new Set<string>();

  /**
   * The sessions a panel is currently subscribed to, so they can be re-subscribed after a drop.
   *
   * The daemon forgets every attachment when a connection closes (`manager.ts`, `onDisconnect`) and
   * replays backlog only from `attach`. On the client side `SessionPanel`'s attach effect is keyed
   * on `known`, which does not flip when the socket dies - so nothing re-fires, and everything the
   * agent said while the connection was gone becomes a permanent hole in the transcript.
   *
   * **Counted, not a set.** The same session can legitimately be open in two editor groups
   * (`workbench/panes.tsx` says so explicitly), so two panels attach it and closing either one
   * detaches. A boolean membership would drop the session on the first close - telling the daemon
   * to stop sending to a connection the surviving panel is still reading, and leaving that panel
   * out of the reconnect replay.
   */
  const attachCounts = new Map<string, number>();

  /**
   * Sessions waiting to be re-attached, and the reason this is not simply done on `connected`.
   *
   * A fan-out reports "connected" the instant `MultiMachineTransport.connect()` resolves, which is
   * before any machine has joined it: an attach sent then is routed by `sessionMachine`, which is
   * empty, and dropped without a trace. The pool learns which machine owns which session from
   * `session.list.result`, and every connect path asks for that list - the direct daemon and the
   * single relay client from their connect, the pool once per machine it adds. So the list result
   * is the one signal that means "this connection can route this session", on all three transports.
   */
  const pendingResume = new Set<string>();

  /** Hand a command to the engine, and remember when it did not go. */
  function send(command: ClientCommandMsg, report?: { sessionId: string; failure: () => SendFailure }): boolean {
    const delivered = engine.send(command);
    if (!report) return delivered;
    // Scoped to the session that failed, in both directions. A single global slot would let one
    // session's successful send erase another session's only surviving draft.
    store.getState().setSendFailure(report.sessionId, delivered ? undefined : report.failure());
    return delivered;
  }

  function openSession(sessionId: string) {
    store.getState().setActiveSession(sessionId);
    // Deliberately not counted in `attachCounts`: the panel this opens calls `attach` on mount and
    // `detach` on unmount, and one paired source of truth is what keeps the count from drifting up
    // for sessions no panel is watching any more.
    engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
  }

  /**
   * The seq to resume a session's transcript from.
   *
   * `Session.buffered(fromSeq)` is **inclusive**, so this asks for the last event we already hold
   * again rather than for the next one. That is deliberate: `insertBySeq` de-duplicates on
   * (seq, kind), so a repeat costs nothing, while an off-by-one in the other direction is a line
   * of the conversation that no longer exists anywhere in the UI.
   */
  function resumeSeq(sessionId: string): number {
    const events = store.getState().transcripts.get(sessionId);
    if (!events || events.length === 0) return 0;
    let highest = 0;
    for (const event of events) if (event.seq > highest) highest = event.seq;
    return highest;
  }

  /**
   * Re-attach the sessions this list result proves the connection can now route.
   *
   * A session is only dropped from {@link pendingResume} once the attach has actually been handed
   * to a transport - `engine.send` reports that now, and a resume that vanished into a socket that
   * had already gone is the exact failure this whole path exists to fix.
   */
  function resumeAttachments(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) {
      if (!pendingResume.has(sessionId)) continue;
      if (engine.send({ type: "session.attach", sessionId, fromSeq: resumeSeq(sessionId) })) {
        pendingResume.delete(sessionId);
      }
    }
  }

  // -- redial ----------------------------------------------------------------

  const reconnectBaseMs = options.reconnect?.baseMs ?? RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnect?.maxMs ?? RECONNECT_MAX_MS;
  const reconnectEnabled = options.reconnect?.enabled ?? true;
  /** How to get back where we were. Set only by a connect that actually succeeded. */
  let lastConnect: (() => Promise<void>) | undefined;
  /**
   * Whether a live connection is currently *expected*. False while dialling, after a failed dial,
   * and after a deliberate disconnect - which is what keeps the engine's own "disconnected"
   * announcements (it emits one whenever a dial fails) from being mistaken for a connection lost
   * under us, and a Retry button from turning into a background retry loop.
   */
  let connectionExpected = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  /** Set by {@link Controller.dispose}: nothing may dial, schedule or claim success afterwards. */
  let disposed = false;

  function cancelReconnect(): void {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  function scheduleReconnect(): void {
    if (disposed || !reconnectEnabled || !lastConnect) return;
    cancelReconnect();
    const delay = Math.min(reconnectBaseMs * 2 ** reconnectAttempt, reconnectMaxMs);
    reconnectAttempt += 1;
    store.getState().setConnection("reconnecting", store.getState().connectionError);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void runReconnect();
    }, delay);
  }

  async function runReconnect(): Promise<void> {
    const dial = lastConnect;
    if (disposed || !dial) return;
    try {
      await dial();
    } catch {
      // The dial already wrote its own outcome into the store; the retry below is the answer here.
    }
    // `connectionExpected` is set by a dial that worked. Still false means still down. A dial that
    // was superseded while it was away lands here too and may schedule - which is why
    // `connectSucceeded` cancels: the winner's success has to be able to call off a timer a loser
    // set while it was in flight.
    if (!connectionExpected) scheduleReconnect();
  }

  /**
   * The engine's connection state, which is now the *only* place a connection lost under us can be
   * observed from. Optional on the interface (a hand-written `Engine` in a test need not have it),
   * so a missing subscription degrades to today's behaviour rather than throwing.
   */
  const unsubscribeStatus = engine.onStatusChange?.((status) => {
    if (disposed) return;
    if (status === "connected") {
      reconnectAttempt = 0;
      return;
    }
    if (status !== "disconnected" || !connectionExpected) return;
    // The connection went away without anybody asking: say so where the dot, the badge and the
    // Disconnect button are drawn from, name the reason, and start redialling.
    connectionExpected = false;
    for (const sessionId of attachCounts.keys()) pendingResume.add(sessionId);
    // The pool the engine has just let go must stop being fed. `reconcileFanout` is driven by a
    // store subscription, so without this a machine coming online during the backoff would be
    // added to a transport nothing is reading from - a second, invisible fan-out alongside the one
    // the redial builds.
    disposeFanoutReconciler();
    fanoutTransport = undefined;
    store.getState().setConnection("disconnected", engine.lastCloseReason?.());
    store.getState().setTransportMode(undefined);
    scheduleReconnect();
  });

  function disposeFanoutReconciler() {
    fanoutUnsubscribe?.();
    fanoutUnsubscribe = undefined;
    fanoutDialUnsubscribe?.();
    fanoutDialUnsubscribe = undefined;
    cancelFanoutRetry();
    pendingFanoutAdds.clear();
    // The unreachable set belongs to the pool being let go. Left behind, it would mark rows
    // unreachable for a transport that no longer exists - and the next pool starts from nothing
    // known, not from another pool's verdict.
    store.getState().clearMachineDialFailures();
  }

  function cancelFanoutRetry(): void {
    if (fanoutRetryTimer !== undefined) clearTimeout(fanoutRetryTimer);
    fanoutRetryTimer = undefined;
    fanoutRetryAt = undefined;
  }

  /**
   * Come back to an unreachable machine when its backoff window closes.
   *
   * Without this the only thing that ever retries a machine is the next store update, and a store
   * can go quiet for hours - so a machine that was briefly unreachable would stay out of the pool
   * until something unrelated happened to notify.
   *
   * One timer, held at the **earliest** outstanding deadline, and re-armed after it fires: a later
   * machine's window is still open when the earlier one's expires, and `addMachine` declines it
   * silently, so without {@link rearmFanoutRetry} that machine would have no timer at all and would
   * again wait for unrelated store traffic. Reconsidering every machine is not the same as
   * scheduling the next one.
   */
  function scheduleFanoutRetry(at: number): void {
    if (disposed) return;
    if (fanoutRetryTimer !== undefined && fanoutRetryAt !== undefined && fanoutRetryAt <= at) return;
    cancelFanoutRetry();
    fanoutRetryAt = at;
    fanoutRetryTimer = setTimeout(() => {
      fanoutRetryTimer = undefined;
      fanoutRetryAt = undefined;
      reconcileFanout();
      rearmFanoutRetry();
    }, Math.max(0, at - Date.now()));
  }

  /**
   * Arm the next window that is still in the future.
   *
   * The "still in the future" part is what keeps this from spinning: a machine being dialled *right
   * now* holds the window that has just expired, so including it would schedule a timer for a
   * moment already past, which would fire immediately, find the dial in flight and re-arm again.
   * The in-flight dial reports its own next window when it settles.
   */
  function rearmFanoutRetry(): void {
    const now = Date.now();
    let earliest: number | undefined;
    for (const failure of fanoutTransport?.machineDialFailures() ?? []) {
      if (failure.retryAfter <= now) continue;
      if (earliest === undefined || failure.retryAfter < earliest) earliest = failure.retryAfter;
    }
    if (earliest !== undefined) scheduleFanoutRetry(earliest);
  }

  function reconcileFanout() {
    const transport = fanoutTransport;
    if (!transport) return;
    const state = store.getState();
    const connected = new Set(transport.connectedMachines());
    for (const machine of state.machines.values()) {
      if (!machine.online || connected.has(machine.machineId) || pendingFanoutAdds.has(machine.machineId)) continue;
      // Asking on every store update is deliberate and no longer a hot loop: this runs for every
      // transcript line, and `addMachine` is the single place that decides whether a dial is due -
      // a machine inside its backoff window is declined there rather than dialled here. Guarding it
      // a second time from this side would only duplicate the rule, in the file that cannot enforce
      // it.
      pendingFanoutAdds.add(machine.machineId);
      void transport.addMachine(machine.machineId).finally(() => pendingFanoutAdds.delete(machine.machineId));
    }
    for (const machineId of connected) {
      const machine = state.machines.get(machineId);
      if (machine?.online) continue;
      pendingFanoutAdds.delete(machineId);
      transport.removeMachine(machineId);
      store.getState().removeMachineSessions(machineId);
      store.getState().removeMachineProjects(machineId);
    }
    // A machine the registry has stopped calling online is not "unreachable", it is gone - and the
    // loop above cannot reach it, because it never made it into the pool. Without this its dial
    // failure outlives it and the row keeps reporting a dial nobody is attempting any more.
    for (const failure of transport.machineDialFailures()) {
      if (state.machines.get(failure.machineId)?.online) continue;
      pendingFanoutAdds.delete(failure.machineId);
      transport.removeMachine(failure.machineId);
    }
  }

  function requestWorktrees(project: ProjectInfo) {
    if (project.vcs.capabilities.isolation !== "none") {
      engine.send({ type: "worktree.list", projectId: project.projectId });
    }
  }

  async function refreshOrgTree(): Promise<void> {
    const account = selectActiveRelayAccount(store.getState());
    if (!account) {
      store.getState().setOrgTree(undefined);
      return;
    }
    // Addressed to the account that asked, not to whatever is in front when the fetch lands.
    // `setOrgTree` defaults to the *current* active context, so a context switch during the
    // request filed a relay's workspaces under the local context - where the org sidebar would
    // then render for a daemon that has no org at all, and nothing would correct it.
    try {
      const tree = await fetchOrgTree(account, fetchImpl);
      store.getState().setOrgTree(tree, account.relayUrl);
    } catch {
      store.getState().setOrgTree(undefined, account.relayUrl);
    }
  }

  function requireActiveRelayAccount() {
    const account = selectActiveRelayAccount(store.getState());
    if (!account) throw new Error("no active relay context");
    store.getState().ensureContextForAccount(account);
    return account;
  }

  interface Pending<T> { resolve: (value: T) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }
  const pendingAdd = new Map<string, Pending<any>>();
  let reqCounter = 0;
  const nextRequestId = () => `cli-${Date.now().toString(36)}-${(++reqCounter).toString(36)}`;

  function settleAdd(requestId: string, payload: any) {
    const entry = pendingAdd.get(requestId);
    if (!entry) return;
    pendingAdd.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(payload);
  }

  engine.onEvent((event) => {
    const maybeOrgEvent = event as typeof event | OrgEvent;
    store.getState().applyEvent(event);
    store.getState().setTransportMode(engine.transportInfo());
    if (maybeOrgEvent.type === "org") {
      store.getState().applyOrgEvent(maybeOrgEvent);
      void refreshOrgTree();
    }
    if (event.type === "project.lifecycle" && event.change === "added" && event.requestId) {
      settleAdd(event.requestId, event.project);
    }
    if (event.type === "project.list.result") {
      for (const p of event.projects) requestWorktrees(p);
    }
    if (event.type === "project.lifecycle" && event.change === "added") {
      requestWorktrees(event.project);
    }
    if (event.type === "session.lifecycle" && event.change === "created" && selectOnNextCreate) {
      selectOnNextCreate = false;
      openSession(event.sessionId);
    }
    // The connection has proved it can route these sessions - see `pendingResume`. Under fan-out
    // one result speaks for one machine, so this runs per result rather than once per connect.
    if (event.type === "session.list.result" && pendingResume.size > 0) {
      resumeAttachments(event.sessions.map((session) => session.sessionId));
    }
  });

  /**
   * Connection attempts are not cancellable — `engine.connect` owns the socket and settles on its
   * own schedule — so each attempt instead claims a generation and writes state only while it is
   * still the newest. Without this, a slow attempt that is superseded (boot dialling the local
   * daemon while the user switches to a relay, a Retry pressed twice) reports its own outcome over
   * the winner's: a connected relay flips to `error` when the abandoned local socket finally
   * rejects. Bumped by every connect path and by `disconnectEngine`, so a disconnect also orphans
   * whatever is in flight.
   */
  let connectGeneration = 0;
  function beginConnectAttempt(): () => boolean {
    const mine = ++connectGeneration;
    // A dial in progress is not a live connection, and the engine announces "disconnected" from
    // inside a failed `connectWith` - so this has to be false before that can be heard, or a
    // failed dial would schedule a redial of its own on top of the one that started it.
    connectionExpected = false;
    cancelReconnect();
    return () => mine === connectGeneration;
  }

  /** Remember what worked, so an unexpected drop has something to dial. */
  function connectSucceeded(dial: () => Promise<void>): void {
    if (disposed) return;
    lastConnect = dial;
    connectionExpected = true;
    reconnectAttempt = 0;
    // A dial that lost a race can still schedule a redial on its way out (it sees
    // `connectionExpected` false because the winner had not finished yet). The winner's success is
    // the only place with the standing to call that timer off - without this it fires later and
    // tears down a connection that is working.
    cancelReconnect();
  }

  async function connectLocal(): Promise<void> {
    const isCurrent = beginConnectAttempt();
    const { daemonUrl, userId, name, setConnection } = store.getState();
    setConnection("connecting");
    try {
      await engine.connect(daemonUrl);
      if (!isCurrent()) return;
      connectSucceeded(connectLocal);
      setConnection("connected");
      store.getState().setMachines([LOCAL_MACHINE], "local");
      store.getState().setTransportMode(engine.transportInfo());
      engine.send({ type: "client.hello", userId, name });
      engine.send({ type: "session.list" });
      engine.send({ type: "project.list" });
    } catch (err) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : String(err);
      // Suppress the transport's one content-free rejection string so DaemonUnavailable can
      // split cleanly into "nothing is listening" (no reason) vs. a real, stated reason.
      setConnection("error", message === EMPTY_TRANSPORT_ERROR ? undefined : message);
      store.getState().setMachines([], "local");
    }
  }

  async function connectRelayMachine(machineId: string): Promise<void> {
    const isCurrent = beginConnectAttempt();
    store.getState().setConnection("connecting");
    try {
      // Inside the try, not before it. `requireActiveRelayAccount` throws when there is no relay
      // context, and outside the try that throw escapes every caller - all of which are `void`ed -
      // so `switchContext` left the app disconnected, on the new scope, showing no error and making
      // no attempt. It is a connection failure like any other and belongs in `setConnection`.
      const account = requireActiveRelayAccount();
      await engine.connectWith(new RelayTransportClient({
        relayUrl: account.relayUrl,
        machineId,
        identity: { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey },
        fetchImpl,
        peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        relayOnly: account.relayOnly,
      }));
      if (!isCurrent()) return;
      connectSucceeded(() => connectRelayMachine(machineId));
      store.getState().setConnection("connected");
      store.getState().setTransportMode(engine.transportInfo());
      engine.send({ type: "client.hello", userId: account.userId, name: account.displayName });
      engine.send({ type: "session.list" });
      engine.send({ type: "project.list" });
      void refreshOrgTree();
    } catch (err) {
      if (!isCurrent()) return;
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function connectRelayFanoutActive(): Promise<void> {
    const isCurrent = beginConnectAttempt();
    store.getState().setConnection("connecting");
    try {
      // Inside the try - see `connectRelayMachine`. This is the path `switchContext` takes when a
      // workspace is clicked, so the escaping throw was the one a user actually met.
      const account = requireActiveRelayAccount();
      disposeFanoutReconciler();
      const pool = new MultiMachineTransport({
        relayUrl: account.relayUrl,
        identity: { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey },
        clientHello: { userId: account.userId, name: account.displayName },
        fetchImpl,
        peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        relayOnly: account.relayOnly,
      });
      fanoutTransport = pool;
      await engine.connectWith(pool);
      if (!isCurrent()) return;
      connectSucceeded(connectRelayFanoutActive);
      store.getState().setConnection("connected");
      store.getState().setTransportMode(engine.transportInfo());
      fanoutUnsubscribe = store.subscribe(() => reconcileFanout());
      // Published where the machine rows are drawn from, and used to schedule the retry. An
      // unreachable machine that produced no signal at all is what let a green "online" dot sit
      // above a machine whose every command was being dropped.
      fanoutDialUnsubscribe = pool.onMachineDialChange(({ machineId, failure }) => {
        store.getState().setMachineDialFailure(machineId, failure);
        if (failure) scheduleFanoutRetry(failure.retryAfter);
      });
      reconcileFanout();
      void refreshOrgTree();
    } catch (err) {
      if (!isCurrent()) return;
      fanoutTransport = undefined;
      disposeFanoutReconciler();
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function disconnectEngine(): Promise<void> {
    beginConnectAttempt(); // orphan any attempt still in flight, and stand the redial down
    // Deliberate: there is nothing to get back to, and a pending redial would undo the disconnect
    // a second later.
    lastConnect = undefined;
    pendingResume.clear();
    store.getState().clearSendFailures();
    disposeFanoutReconciler();
    fanoutTransport = undefined;
    const wasLocal = store.getState().contexts.get(store.getState().active.contextId)?.kind === "local";
    await engine.disconnect();
    store.getState().setConnection("disconnected");
    store.getState().setTransportMode(undefined);
    if (wasLocal) store.getState().setMachines([], "local");
  }

  async function switchContext(scope: ActiveScope): Promise<void> {
    await disconnectEngine();
    store.getState().setActiveScope(scope);
    const account = store.getState().relayAccounts.find((candidate) => candidate.relayUrl === scope.contextId);
    if (account) store.getState().ensureContextForAccount(account);
    const context = store.getState().contexts.get(scope.contextId);
    if (context?.kind === "relay") await connectRelayFanoutActive();
    else await connectLocal();
  }

  return {
    connect: connectLocal,
    connectRelay: connectRelayMachine,
    connectRelayFanout: connectRelayFanoutActive,
    disconnect: disconnectEngine,
    switchContext,
    async disconnectContext(contextId) {
      if (store.getState().active.contextId === contextId) {
        await switchContext({ contextId: "local" });
      }
      store.getState().removeContext(contextId);
    },
    spawn(machineId, vendor, cwd) {
      selectOnNextCreate = true;
      engine.send({ type: "session.spawn", machineId, vendor, cwd, args: {} });
    },
    spawnTo(target, vendor, args, machineId) {
      selectOnNextCreate = true;
      // "local" (not "gui"): the daemon echoes command.machineId into the session summary, and
      // only "local" matches the synthesized local machine, so the session groups correctly.
      engine.send({ type: "session.spawn", machineId: machineId ?? "local", vendor, target, args });
    },
    openSession,
    renameSession(sessionId, name) {
      engine.send({ type: "session.rename", sessionId, name });
    },
    attach(sessionId) {
      attachCounts.set(sessionId, (attachCounts.get(sessionId) ?? 0) + 1);
      // `resumeSeq`, not 0: a panel that mounts while the connection is down attaches for real
      // only on the next connect, and by then the store may already hold part of the transcript.
      if (!engine.send({ type: "session.attach", sessionId, fromSeq: resumeSeq(sessionId) })) {
        // Nothing carried it, so this session is one the next live connection has to catch up.
        pendingResume.add(sessionId);
      }
    },
    detach(sessionId) {
      const remaining = (attachCounts.get(sessionId) ?? 0) - 1;
      if (remaining > 0) {
        // Another pane is still reading this session: `session.detach` is per *connection*, so
        // sending it here would stop the daemon feeding the panel that stayed open.
        attachCounts.set(sessionId, remaining);
        return;
      }
      attachCounts.delete(sessionId);
      pendingResume.delete(sessionId);
      engine.send({ type: "session.detach", sessionId });
    },
    sendInput(sessionId, text) {
      const { userId } = store.getState();
      send(
        { type: "session.input", sessionId, userId, text, clientMsgId: `${userId}-${++msgCounter}` },
        { sessionId, failure: () => ({ sessionId, what: "Your message was not sent", draft: text }) },
      );
    },
    decide(sessionId, requestId, decision) {
      const { userId } = store.getState();
      send(
        { type: "permission.decision", sessionId, requestId, userId, decision, scope: "once" },
        { sessionId, failure: () => ({ sessionId, what: `Your "${decision}" decision was not sent` }) },
      );
    },
    takeover(sessionId) {
      const { userId } = store.getState();
      // Best-effort follow: selects/attaches the next app-managed session created
      // (shared with spawn). Not correlated to this exact takeover - see plan out-of-scope.
      selectOnNextCreate = true;
      engine.send({ type: "session.takeover", sessionId, userId, clientMsgId: `${userId}-${++msgCounter}` });
    },
    grantRole(sessionId, userId, role) {
      engine.send({ type: "role.grant", sessionId, userId, role });
    },
    acquireTurn(sessionId) {
      engine.send({ type: "turn.acquire", sessionId });
    },
    releaseTurn(sessionId) {
      engine.send({ type: "turn.release", sessionId });
    },
    addProject(machineId, path) {
      engine.send({ type: "project.add", machineId, path });
    },
    removeProject(projectId) {
      engine.send({ type: "project.remove", projectId });
    },
    reconnectProject(projectId) {
      engine.send({ type: "project.reconnect", projectId });
    },
    listProjects() {
      engine.send({ type: "project.list" });
    },
    listWorktrees(projectId) {
      engine.send({ type: "worktree.list", projectId });
    },
    createWorktree(projectId, ref, base) {
      engine.send(base ? { type: "worktree.create", projectId, ref, base } : { type: "worktree.create", projectId, ref });
    },
    removeWorktree(worktreeId, deleteRef) {
      engine.send(deleteRef !== undefined ? { type: "worktree.remove", worktreeId, deleteRef } : { type: "worktree.remove", worktreeId });
    },
    mergeWorktree(worktreeId, into) {
      engine.send(into ? { type: "worktree.merge", worktreeId, into } : { type: "worktree.merge", worktreeId });
    },
    openReview(worktreeId) {
      engine.send({ type: "worktree.openReview", worktreeId });
    },
    browseRoots(machineId, opts = {}) {
      return fsClient.roots(machineId, opts);
    },
    browseDir(machineId, path, opts = {}) {
      // `stat: false`: a directory picker shows names, and asking the daemon to stat every entry of
      // a directory nobody will read is the N+1 in reverse - paid for nothing.
      return fsClient.listDir(machineId, path, { ...opts, stat: false });
    },
    addDaemonProject(machineId, path) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => { pendingAdd.delete(requestId); reject(new Error(`project.add timeout: ${path}`)); }, fsTimeoutMs);
        pendingAdd.set(requestId, { resolve: (project) => resolve({ projectId: project.projectId, path: project.path }), reject, timer });
        engine.send({ type: "project.add", machineId, path, requestId });
      });
    },
    async createWorkspace(name) {
      const account = requireActiveRelayAccount();
      const workspace = await createRelayOrgWorkspace(account, { name }, fetchImpl);
      await refreshOrgTree();
      return workspace;
    },
    async joinWorkspace(code) {
      const account = requireActiveRelayAccount();
      await consumeWorkspaceInvite(account, code, fetchImpl);
      await refreshOrgTree();
    },
    async createOrgProject(workspaceId, name) {
      const account = requireActiveRelayAccount();
      const project = await createRelayOrgProject(account, workspaceId, { name }, fetchImpl);
      await refreshOrgTree();
      return project;
    },
    async createCheckout(projectId, body) {
      const account = requireActiveRelayAccount();
      const checkout = await createRelayCheckout(account, projectId, body, fetchImpl);
      await refreshOrgTree();
      return checkout;
    },
    async deleteCheckout(checkoutId) {
      const account = requireActiveRelayAccount();
      await deleteRelayCheckout(account, checkoutId, fetchImpl);
      await refreshOrgTree();
    },
    dispose() {
      // `disposed` first: an in-flight dial can still resolve after this returns, and without the
      // flag its `connectSucceeded` would repopulate `lastConnect` and start the redial loop again
      // on a controller nobody is using.
      disposed = true;
      connectionExpected = false;
      cancelReconnect();
      unsubscribeStatus?.();
      lastConnect = undefined;
      pendingResume.clear();
      disposeFanoutReconciler();
      ownedFsClient?.dispose();
    },
  };
}
