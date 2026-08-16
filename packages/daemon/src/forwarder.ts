import {
  decodeClientCommand,
  PROTOCOL_MISMATCH_HINT, PROTOCOL_VERSION, describeProtocolMismatch, isProtocolCompatible,
  pathStyleForPlatform,
  type BinaryFrameHeaderMsg,
  type ClientCommandMsg, type DaemonEventMsg, type IceServer, type IceServersResponse, type KeyGrant,
  MAX_RELAY_FRAME_BYTES,
  type MachineCapability, type MachineOwnerResponse, type PresenceMsg, type RegistrySession, type ShareRole, type SessionSummary, type Vendor,
} from "@cadre/protocol";
import { RelayFrame, Presence, MachineFencedEvent, MachineShareInfo, MachineShareRevoked, RelayViewerLeft, SessionForkEvent, SessionRotateKeyEvent, SignalMessage } from "@cadre/protocol";
import type { WriterLease } from "@cadre/protocol";
import {
  boxSeal, convertPublicKey, convertSecretKey, generateSymmetricKey,
  secretboxOpen, secretboxSeal, signDetached,
} from "@cadre/crypto";
import {
  BinaryChunkReassembler, WebRTCDataPath, base64Decode, chunkBinaryFrame, chunkTextFrame,
  createRelayWsSocket, exceedsMessageLimit, frameMayExceed, fromBinaryEnvelope, isTransportChunk,
  isTransportText, textFromFrame, toBinaryEnvelope,
} from "@cadre/transport";
import type {
  BinaryFrameMessage, CallerIdentity, PeerFactory, RelaySocket, RelaySocketFactory, ReplyContext,
} from "@cadre/transport";
import type { AdapterAdvertisement } from "./registry.js";
import { claimWriterLease, publishWriterLease, recordObservedEpoch, revokeWriterLease } from "./archive/fence.js";
import { SessionKeyStore } from "./archive/key-store.js";

export interface RelayForwarderOptions {
  relayUrl: string;
  machineId: string; // relay-assigned machine id (from `cadre login --key`)
  bindingId: string;
  publicKey: string; // base64 ed25519 (machine identity)
  secretKey: string; // base64 ed25519
  listSessions: () => SessionSummary[];
  /** Full daemon event stream (manager.onEvent). Returns unsubscribe. */
  onEvent: (cb: (event: DaemonEventMsg) => void) => () => void;
  /** Dispatch a decrypted client command into the session host (manager.handle). */
  handle: (command: ClientCommandMsg, ctx: ReplyContext) => void;
  /** Dispatch a decrypted bulk payload (host.handleBinary). Omitted -> binary frames are dropped. */
  handleBinary?: (frame: BinaryFrameMessage, ctx: ReplyContext) => void;
  /** Protocol version this daemon speaks. Defaults to PROTOCOL_VERSION; injectable for tests. */
  protocolVersion?: string;
  /** 0c: local 3a presence snapshot, uplinked on every connect (manager.listLocalPresence). */
  listLocalPresence?: () => PresenceMsg[];
  /**
   * 5a: the whole machine advertisement in one call, evaluated on every connect — **preferred over
   * {@link capabilities} and {@link adapters}, which it supersedes when supplied.**
   *
   * The two exist separately for embedders that have only a vendor list, but reading them separately
   * asks the adapter probes twice, and the two answers are one statement about this machine: a `codex`
   * uninstalled between the two calls would put a vendor in `capabilities` with no mode beside it, and
   * a hello is a snapshot the relay keeps until the next connect.
   */
  advertisement?: () => AdapterAdvertisement;
  /** 5a: machine capability advertisement, evaluated on every connect. */
  capabilities?: () => Vendor[];
  /**
   * The `(vendor, mode)` refinement of {@link capabilities}, evaluated on the same connect.
   *
   * **Omitted from the hello when it would be empty**, and that is the compatibility contract rather
   * than tidiness: `adapters` is optional on the wire and absent means "this daemon does not
   * advertise modes", so a daemon with nothing to say must say nothing. Sending `[]` would tell a
   * relay and every client that the machine can execute no mode at all.
   */
  adapters?: () => MachineCapability[];
  /** 0c: inject relay-merged presence into the local broadcast (manager.emitExternalPresence). */
  emitExternalPresence?: (msg: PresenceMsg) => void;
  /** 3R: machine-level default role for shared users (manager.setDefaultRole). */
  setDefaultRole?: (userId: string, role: ShareRole) => void;
  /**
   * Issue #103: this user holds no machine-level role here any more (manager.revokeDefaultRole).
   *
   * The counterpart of {@link setDefaultRole}, and deliberately not `setDefaultRole(userId, null)`:
   * revocation and grant are different acts with different consequences downstream (per-session
   * grants are dropped, terminals are revoked), and a nullable role would have made every caller
   * of the grant path check for it.
   */
  revokeDefaultRole?: (userId: string) => void;
  /**
   * A relay viewer stopped watching a session (manager.releaseRelayViewer).
   *
   * Takes the *connection id* rather than the userId because that is the handle the manager knows
   * this viewer by - the same one {@link replyContextFor} minted when their commands arrived.
   */
  releaseRelayViewer?: (connectionId: string, sessionId: string) => void;
  /** T5: relay-pushed fork-resume event for this machine. */
  handleSessionFork?: (event: SessionForkEvent) => void;
  /** T7: relay-pushed archive key rotation event for a local session. */
  handleSessionRotateKey?: (event: SessionRotateKeyEvent) => void;
  fetchImpl?: typeof fetch;
  /**
   * Injectable for tests. getToken runs a fresh challenge/verify per call.
   *
   * Defaults to the relay's raw-WebSocket protocol (`docs/relay-ws-protocol.md`) via
   * `createRelayWsSocket`.
   */
  socketFactory?: RelaySocketFactory;
  /** 4b: WebRTC answerer backend (the daemon composition root passes createNodePeer).
   *  Omitted -> relay-socket frames only. */
  peerFactory?: PeerFactory;
  /** 4c: force iceTransportPolicy "relay" on every answerer peer regardless of the offer
   *  (machine-wide IP privacy; CADRE_RELAY_ONLY in the daemon composition root). */
  relayOnly?: boolean;
  /** 4c: structured telemetry sink. Default: console.error. */
  log?: (line: string) => void;
  sessionKeyStore: SessionKeyStore;
  /**
   * F1 (bundled-daemon design §15): mint this process's archive writer lease. Defaults to
   * bumping the monotonic counter in the daemon's state dir; injectable for tests.
   */
  claimWriterLease?: () => Promise<WriterLease>;
  /**
   * F1: the relay closed this uplink because another writer holds the machine identity.
   * Terminal — the forwarder does not reconnect.
   */
  onFenced?: (event: MachineFencedEvent) => void;
  /**
   * Hold back a session's key grants until its archive key epoch is known. Set when
   * archiving is configured: a resumed archive claims a fresh epoch, so publishing at
   * the default 0 would tell grantees the new key belongs to an epoch the old key
   * sealed. The archiver publishes once it has claimed one.
   */
  deferSessionGrants?: boolean;
}

/** Buffers signals until the data path subscribes (the answerer is created asynchronously). */
interface SignalBus {
  push(msg: SignalMessage): void;
  subscribe(cb: (msg: SignalMessage) => void): () => void;
}

function makeSignalBus(): SignalBus {
  const queue: SignalMessage[] = [];
  let deliver: ((msg: SignalMessage) => void) | undefined;
  return {
    push(msg) {
      if (deliver) deliver(msg);
      else queue.push(msg);
    },
    subscribe(cb) {
      deliver = cb;
      for (const msg of queue.splice(0)) cb(msg);
      return () => { if (deliver === cb) deliver = undefined; };
    },
  };
}

export class RelayForwarder {
  private socket?: RelaySocket;
  private unsubscribe?: () => void;
  private machineKey = "";
  private owner?: MachineOwnerResponse;
  private identity?: CallerIdentity;
  /** 3R: key grantees: owner + sharees. Map userId -> ed25519 publicKey (b64). */
  private readonly grantees = new Map<string, string>();
  /** 3R: per-sender identities, keyed by relay-stamped senderUserId. Never evicted:
   *  bounded by grantees, and relay-side disconnects aren't signaled to the daemon. */
  private readonly identities = new Map<string, CallerIdentity>();
  /**
   * Senders refused for protocol skew. Over the relay there is no socket to close — the daemon has
   * one uplink shared by every client — so a refusal is a `daemon.protocol.mismatch` reply plus a
   * standing refusal to dispatch anything else from that sender. Cleared when they say hello again
   * with a compatible version, which is what an upgraded client does on reconnect.
   */
  private readonly refusedSenders = new Set<string>();
  /** 4b: one answerer path per relay-verified user; a new offer replaces the old path. */
  private readonly dataPaths = new Map<string, WebRTCDataPath>();
  /**
   * §7.11: one chunk reassembler per sender, because a chunk group id is only unique within the
   * peer that minted it. Keyed the way `identities` is — by the relay-verified sender, with the
   * empty string standing for the unstamped legacy uplink — and dropped when that sender's channel
   * is replaced or the forwarder stops, so a client that vanished mid-transfer leaves nothing.
   */
  private readonly reassemblers = new Map<string, BinaryChunkReassembler>();
  private readonly signalBuses = new Map<string, SignalBus>();
  private restToken = "";
  private readonly ownedSessionIds = new Set<string>();
  /** F1: the lease presented on hello; absent when the state-dir counter is unusable. */
  private lease?: WriterLease;
  /** F1: set once the relay fences this identity. Blocks every further (re)connect. */
  private fenced = false;

  constructor(private readonly options: RelayForwarderOptions) {}

  /** Challenge/verify -> JWT. Re-run per connection attempt so reconnects never reuse a stale token. */
  private async authenticate(): Promise<string> {
    const { relayUrl, publicKey, secretKey } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
    const signature = signDetached(nonce, secretKey);
    const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    const { token } = (await verifyRes.json()) as { token: string };
    this.restToken = token;
    return token;
  }

  async start(): Promise<void> {
    const { relayUrl, machineId } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    await this.claimLease();
    await this.authenticate();

    const ownerRes = await fetchImpl(`${relayUrl}/machines/${machineId}/owner`, {
      headers: { authorization: `Bearer ${this.restToken}` },
    });
    if (!ownerRes.ok) throw new Error(`relay owner lookup failed: ${ownerRes.status}`);
    this.owner = (await ownerRes.json()) as MachineOwnerResponse;
    this.grantees.set(this.owner.userId, this.owner.publicKey);

    this.machineKey = generateSymmetricKey();
    await this.syncShares();

    const getToken = (): Promise<string> => this.authenticate();
    const socket = this.options.socketFactory
      ? this.options.socketFactory(relayUrl, getToken)
      : createRelayWsSocket({
          relayUrl,
          getToken,
          ...(this.options.log ? { log: this.options.log } : {}),
        });
    this.socket = socket;

    socket.on("connect", () => {
      // A fenced identity must not re-announce itself: the surviving host holds the lease
      // and every archive write here is refused anyway.
      if (this.fenced) { socket.disconnect(); return; }
      void this.syncShares().catch(() => undefined); // catch shares created while disconnected
      // Republished on every (re)connect: grants are idempotent upserts, hello replaces the snapshot.
      // Order matters: republish EXISTING keys first (no-op on first connect), then build the
      // snapshot. toRegistrySession() creates-and-publishes any keys that don't exist yet, so
      // each grant is published exactly once per connect.
      this.publishGrant("machine", undefined, this.machineKey);
      const summaries = this.options.listSessions();
      for (const summary of summaries) this.ownedSessionIds.add(summary.sessionId);
      for (const [sessionId, key] of this.options.sessionKeyStore.entries()) {
        if (this.ownsSession(sessionId)) this.publishGrant("session", sessionId, key);
      }
      const sessions = summaries.map((summary) => this.toRegistrySession(summary));
      // The lease rides hello because this socket authenticated with the machine keypair:
      // it is the only channel on which the relay may raise the fencing high-water mark.
      // One probe pass, so the vendor list and the mode list in this hello describe the same moment.
      const advertised = this.options.advertisement?.();
      const adapters = advertised?.adapters ?? this.options.adapters?.() ?? [];
      socket.emit("uplink", {
        type: "uplink.hello", sessions,
        capabilities: advertised?.capabilities ?? this.options.capabilities?.() ?? [],
        ...(adapters.length === 0 ? {} : { adapters }),
        // Unconditional, unlike `adapters`: how this machine's paths are spelled is not something it
        // can have nothing to say about, and a client that has to fall back guesses from the OS it
        // renders on - which is the multi-machine defect this closes (#33, DESIGN.md §8).
        pathStyle: pathStyleForPlatform(process.platform),
        ...(this.lease ?? {}),
      });
      for (const presence of this.options.listLocalPresence?.() ?? []) {
        if (!this.ownsSession(presence.sessionId)) continue;
        socket.emit("uplink", { type: "uplink.presence", sessionId: presence.sessionId, viewers: presence.viewers });
      }
    });

    socket.on("frame", (raw: unknown) => this.onFrame(raw));
    socket.on("signal", (raw: unknown) => void this.onSignal(raw));
    socket.on("presence", (raw: unknown) => {
      const parsed = Presence.safeParse(raw);
      if (parsed.success) this.options.emitExternalPresence?.(parsed.data);
    });
    socket.on("share", (raw: unknown) => {
      const parsed = MachineShareInfo.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
      this.noteLiveShareChange(parsed.data.userId);
      this.admitSharee(parsed.data);
    });
    socket.on("share.revoked", (raw: unknown) => {
      const parsed = MachineShareRevoked.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
      this.noteLiveShareChange(parsed.data.userId);
      this.revokeSharee(parsed.data.userId);
    });
    socket.on("session.fork", (raw: unknown) => {
      const parsed = SessionForkEvent.safeParse(raw);
      if (!parsed.success) return;
      this.options.handleSessionFork?.(parsed.data);
    });
    socket.on("session.rotate-key", (raw: unknown) => {
      const parsed = SessionRotateKeyEvent.safeParse(raw);
      if (!parsed.success) return;
      this.options.handleSessionRotateKey?.(parsed.data);
    });
    socket.on("viewer.left", (raw: unknown) => {
      const parsed = RelayViewerLeft.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
      if (!this.ownsSession(parsed.data.sessionId)) return;
      // Only the session attachment goes. The cached `identities` entry deliberately stays: it is
      // per-user, not per-session, so dropping it here would strip the display name from this user's
      // *other* attached sessions — and a departure that raced a reconnect would delete an identity
      // the new socket had just established.
      this.options.releaseRelayViewer?.(this.connectionIdFor(parsed.data.userId), parsed.data.sessionId);
    });
    socket.on("fenced", (raw: unknown) => this.onFenced(raw));

    this.unsubscribe = this.options.onEvent((event) => {
      const sessionId = eventSessionId(event);
      if (sessionId && !this.ownsSession(sessionId)) return;
      if (!sessionId && event.type !== "session.list.result") return;
      if (event.type === "session.lifecycle") {
        socket.emit("uplink", { type: "uplink.session.upsert", session: this.toRegistrySession(event.summary) });
      }
      if (event.type === "presence") {
        // Loop guard: only daemon-local viewers flow up; relay-merged lists carry `verified`.
        if (event.viewers.every((viewer) => viewer.verified === undefined)) {
          socket.emit("uplink", { type: "uplink.presence", sessionId: event.sessionId, viewers: event.viewers });
        }
        return;
      }
      this.sendEvent(event);
    });

    if (this.options.socketFactory) {
      // injected fakes connect explicitly; let the queued 'connect' fire before returning
      (socket as unknown as { connect?: () => void }).connect?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /**
   * F1: bump the state-dir fencing counter and publish the resulting lease so the archive
   * client presents it. A counter that cannot be persisted leaves this daemon unfenced
   * rather than unable to start — pre-F1 behaviour — but is logged, because the relay
   * refuses unfenced chunk writes once any daemon has claimed this identity.
   */
  private async claimLease(): Promise<void> {
    const claim = this.options.claimWriterLease ?? (() => claimWriterLease());
    try {
      this.lease = await claim();
      publishWriterLease(this.options.machineId, this.lease);
    } catch (err) {
      const log = this.options.log ?? ((line: string) => console.error(line));
      log(`[cadred:relay] could not claim an archive writer lease: ${err instanceof Error ? err.message : String(err)} - archiving may be refused if another writer holds this machine identity`);
    }
  }

  /**
   * F1: terminal. Another uplink for this machine id presented a higher lease, so this
   * daemon is no longer the writer — its state dir is evidently running on a second host.
   * Deliberately does not retry: reconnecting would only be fenced again, and the point of
   * last-writer-wins is that the survivor keeps archiving without an outage.
   */
  private onFenced(raw: unknown): void {
    const parsed = MachineFencedEvent.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    // Stale notice: a fence broadcast for an epoch this daemon has already superseded. With
    // two relay nodes the broadcast is asynchronous, so a notice aimed at our predecessor
    // can arrive after we took the lease - honouring it would stop the actual winner.
    if (parsed.data.fenceEpoch < (this.lease?.fenceEpoch ?? 0)) return;
    this.fenced = true;
    // Remember how far ahead the winner is, so the next start is ordered past it instead of
    // being fenced again. Without this a restored backup would fence its own only host out
    // permanently (its counter rolled back below the relay's mark).
    void recordObservedEpoch(parsed.data.fenceEpoch).catch(() => undefined);
    revokeWriterLease(this.options.machineId);
    this.lease = undefined;
    const log = this.options.log ?? ((line: string) => console.error(line));
    log(
      `[cadred:relay] identity-fenced: machine=${parsed.data.machineId} lost its archive writer lease to epoch ` +
      `${parsed.data.fenceEpoch} - this machine's state dir is in use on another host. Not reconnecting; ` +
      `delete bindings/ and re-enroll on one of the hosts.`,
    );
    this.options.onFenced?.(parsed.data);
    this.stop();
  }

  stop(): void {
    this.unsubscribe?.();
    for (const path of this.dataPaths.values()) path.close();
    this.dataPaths.clear();
    this.signalBuses.clear();
    this.reassemblers.clear(); // half-assembled transfers must not outlive the uplink
    this.socket?.disconnect();
  }

  async republishSessionKey(sessionId: string, key?: string): Promise<void> {
    await this.refreshGranteesFromRelay();
    if (!this.ownsSession(sessionId)) return;
    const sessionKey = key ?? this.options.sessionKeyStore.get(sessionId);
    if (sessionKey === undefined) return;
    this.publishGrant("session", sessionId, sessionKey);
  }

  private ensureSessionKey(sessionId: string): string {
    const existing = this.options.sessionKeyStore.get(sessionId);
    if (existing !== undefined) return existing;
    const key = this.options.sessionKeyStore.ensure(sessionId);
    this.publishGrant("session", sessionId, key);
    return key;
  }

  private ownsSession(sessionId: string): boolean {
    if (this.ownedSessionIds.has(sessionId)) return true;
    const owns = this.options.listSessions().some((summary) => summary.sessionId === sessionId);
    if (owns) this.ownedSessionIds.add(sessionId);
    return owns;
  }

  /**
   * 3R: reconcile this machine's grantee list against the relay's (idempotent; a live push may be
   * missed while disconnected).
   *
   * **Subtractive as well as additive** (issue #103). The `share.revoked` event closes the gap
   * while connected, but it cannot close two others: an event that fired during a disconnect, and
   * a relay too old to send one. This list — `GET /machines/:id/shares`, which the relay derives
   * from workspace membership *and* explicit shares — is the authority on both, so anyone absent
   * from it holds nothing here. `fetchShares` returns `null` rather than `[]` when the request
   * fails, so a relay that is down or too old to answer revokes nobody.
   */
  private async syncShares(): Promise<void> {
    const { shares, live } = await this.fetchSharesWatchingLiveChanges();
    if (shares === null) return;
    const listed = new Set(shares.map((share) => share.userId));
    for (const userId of [...this.grantees.keys()]) {
      if (listed.has(userId) || live.has(userId)) continue;
      this.revokeSharee(userId); // no-ops for the owner, who is a grantee by ownership
    }
    for (const share of shares) {
      if (live.has(share.userId)) continue;
      this.admitSharee(share);
    }
  }

  private async refreshGranteesFromRelay(): Promise<void> {
    const { shares, live } = await this.fetchSharesWatchingLiveChanges();
    if (shares === null) return;
    const listed = new Set(shares.map((share) => share.userId));
    // Same subtraction as `syncShares`, for the same reason: this method already drops a departed
    // grantee from the key-publication map, and leaving their *role* behind would be the half-fix
    // issue #103 was filed about.
    for (const userId of [...this.grantees.keys()]) {
      if (!listed.has(userId) && !live.has(userId)) this.revokeSharee(userId);
    }
    const next = new Map<string, string>();
    if (this.owner !== undefined) next.set(this.owner.userId, this.owner.publicKey);
    // A user the snapshot predates keeps whatever the live event just established, including their
    // absence from `grantees` if it was a revocation.
    for (const userId of live) {
      const publicKey = this.grantees.get(userId);
      if (publicKey !== undefined) next.set(userId, publicKey);
    }
    for (const share of shares) {
      if (live.has(share.userId)) continue;
      this.options.setDefaultRole?.(share.userId, share.role);
      next.set(share.userId, share.publicKey);
    }
    this.grantees.clear();
    for (const [userId, publicKey] of next) this.grantees.set(userId, publicKey);
  }

  /**
   * The set of users a live `share`/`share.revoked` named while a reconciliation was in flight.
   *
   * Present only for the duration of a {@link fetchSharesWatchingLiveChanges} call. Reconciliation
   * reads an **unversioned** snapshot over HTTP, and once it became subtractive it could act on a
   * stale one in both directions: re-admitting a user revoked mid-fetch, or revoking a user granted
   * mid-fetch. There is no revision on the wire to compare, but there is an ordering fact that
   * needs none — a live event delivered *after* the request was issued is strictly newer than the
   * snapshot that request returns. So for the users it names, the event wins and the snapshot is
   * ignored; every other user is reconciled normally.
   */
  private liveShareChanges: Set<string> | undefined;

  private noteLiveShareChange(userId: string): void {
    this.liveShareChanges?.add(userId);
  }

  private async fetchSharesWatchingLiveChanges(): Promise<{ shares: MachineShareInfo[] | null; live: ReadonlySet<string> }> {
    const live = new Set<string>();
    // Restored rather than cleared, so two overlapping reconciliations do not blind each other.
    const outer = this.liveShareChanges;
    this.liveShareChanges = live;
    try {
      return { shares: await this.fetchShares(), live };
    } finally {
      this.liveShareChanges = outer;
      for (const userId of live) outer?.add(userId);
    }
  }

  private async fetchShares(): Promise<MachineShareInfo[] | null> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const res = await fetchImpl(`${this.options.relayUrl}/machines/${this.options.machineId}/shares`, {
      headers: { authorization: `Bearer ${this.restToken}` },
    });
    if (!res.ok) return null; // older relay: sharing simply stays off
    const shares: MachineShareInfo[] = [];
    for (const raw of (await res.json()) as unknown[]) {
      const parsed = MachineShareInfo.safeParse(raw);
      if (parsed.success && parsed.data.machineId === this.options.machineId) shares.push(parsed.data);
    }
    return shares;
  }

  /**
   * Issue #103: drop a grantee and retract their machine-level role.
   *
   * Removing them from {@link grantees} is the durable half — every future `publishGrant` iterates
   * that map, so no *further* key reaches them. Keys already published cannot be unpublished, which
   * is why the relay stops routing their frames at the same moment (`resyncVisibility`); this is
   * the second line, not the only one.
   *
   * The machine owner is never revocable here. Their access comes from ownership rather than from
   * a share, they are seeded into `grantees` at start, and applying a revocation naming them would
   * lock the machine's own user out of it on a relay bug or a spoofed event.
   */
  private revokeSharee(userId: string): void {
    if (userId === this.owner?.userId) return;
    this.grantees.delete(userId);
    this.options.revokeDefaultRole?.(userId);
  }

  /** Register a sharee, push their role to the manager, and publish all current keys to them. */
  private admitSharee(share: MachineShareInfo): void {
    this.options.setDefaultRole?.(share.userId, share.role);
    if (this.grantees.get(share.userId) === share.publicKey) return; // already granted
    this.grantees.set(share.userId, share.publicKey);
    this.publishGrantTo(share.userId, share.publicKey, "machine", undefined, this.machineKey);
    for (const [sessionId, key] of this.options.sessionKeyStore.entries()) {
      if (!this.ownsSession(sessionId)) continue;
      this.publishGrantTo(share.userId, share.publicKey, "session", sessionId, key);
    }
  }

  private publishGrant(scope: "machine" | "session", sessionId: string | undefined, key: string): void {
    // Hold back until the archiver has established which epoch this key belongs to,
    // otherwise a resumed session publishes its fresh key as epoch 0. republishSessionKey
    // runs once the epoch is known.
    if (this.options.deferSessionGrants === true
      && scope === "session" && sessionId !== undefined
      && !this.options.sessionKeyStore.hasKeyId(sessionId)) return;
    for (const [userId, publicKey] of this.grantees) {
      this.publishGrantTo(userId, publicKey, scope, sessionId, key);
    }
  }

  private publishGrantTo(
    granteeUserId: string, granteePublicKey: string,
    scope: "machine" | "session", sessionId: string | undefined, key: string,
  ): void {
    const granteeCurve = convertPublicKey(granteePublicKey);
    if (!granteeCurve) return;
    const sealed = boxSeal(key, granteeCurve, convertSecretKey(this.options.secretKey));
    const grant: KeyGrant = {
      scope, machineId: this.options.machineId, sessionId,
      granteeUserId,
      boxedKey: sealed.ciphertext, nonce: sealed.nonce,
      senderPublicKey: this.options.publicKey,
      // Stamped so a rotation adds a grant for the new epoch and leaves the grantee's
      // existing one - which still opens the older chunks - in place.
      keyId: scope === "session" && sessionId !== undefined
        ? this.options.sessionKeyStore.keyIdOf(sessionId)
        : 0,
    };
    this.socket?.emit("uplink", { type: "uplink.key.grant", grant });
  }

  /** Real E2E meta (replaces the 0a placeholder): secretbox under the session key. */
  private toRegistrySession(summary: SessionSummary): RegistrySession {
    const key = this.ensureSessionKey(summary.sessionId);
    const status = summary.status === "running" ? "running" : summary.status === "error" ? "error" : "ended";
    return {
      sessionId: summary.sessionId,
      machineId: this.options.machineId,
      // The relay carries the *state*, not the origin (§7): a viewer on another machine needs to
      // know whether it may write, and origin never answered that.
      state: summary.state,
      status,
      encryptedMeta: JSON.stringify(secretboxSeal(JSON.stringify({ vendor: summary.vendor, cwd: summary.cwd }), key)),
      updatedAt: new Date().toISOString(),
    };
  }

  /** 3R: replies carry targetUserId so the relay delivers to the requesting user only.
   *  4b: if that user has an open data channel, the reply rides it instead (no relay hop). */
  private sendEvent(event: DaemonEventMsg, targetUserId?: string, substitutable = true): void {
    const socket = this.socket;
    if (!socket) return;
    let frame: RelayFrame;
    // Serialized once and kept, because §7.14's split needs the same bytes: a second
    // `JSON.stringify` over a multi-MB event would be a second full-size string, on a path that is
    // already holding the sealed copy of it.
    const body = JSON.stringify(event);
    // session.event / session.lifecycle / presence / turn all carry sessionId at the top level; a
    // binary.frame carries it one level in, in its header. Everything else — session.list.result,
    // daemon.protocol.mismatch, request.cancelled — is machine-scoped.
    const sessionId = event.type === "binary.frame"
      ? event.header.sessionId
      : (event as { sessionId?: string }).sessionId;
    if (sessionId === undefined) {
      const sealed = secretboxSeal(body, this.machineKey);
      frame = {
        type: "relay.frame", scope: "machine", machineId: this.options.machineId,
        ...(targetUserId ? { targetUserId } : {}),
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      };
    } else {
      const sealed = secretboxSeal(body, this.ensureSessionKey(sessionId));
      frame = {
        type: "relay.frame", scope: "session", machineId: this.options.machineId, sessionId,
        ...(targetUserId ? { targetUserId } : {}),
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      };
    }
    const path = targetUserId === undefined ? undefined : this.dataPaths.get(targetUserId);
    const pathOpen = path?.isOpen === true;
    // §7.13: measured before a path is chosen, because the floor has a ceiling too and an unsplit
    // frame over it does not get dropped — the relay closes this uplink, which is the *machine's*
    // one socket. One oversized reply to one user would end every session on this daemon.
    if (pathOpen || frameMayExceed(frame)) {
      const wire = JSON.stringify(frame);
      if (exceedsMessageLimit(wire)) {
        if (this.sendChunked(event, targetUserId)) return;
        // Against the *frame* budget, not the server's ceiling: the wire wraps this in
        // `{"type":"frame","data":…}`, so a frame measured against the ceiling itself would still
        // be refused. MAX_RELAY_FRAME_BYTES reserves 64 bytes for that framing.
        if (exceedsMessageLimit(wire, MAX_RELAY_FRAME_BYTES)) {
          const log = this.options.log ?? ((line: string) => console.error(line));
          // §7.14: only here, where the alternative is the drop below. A text frame merely over the
          // data channel's 256 KiB still takes the floor whole, as it does today.
          if (this.sendChunkedText(event, body, sessionId, targetUserId)) {
            log(
              `[cadred:relay] split a ${wire.length}-byte ${event.type} frame across ` +
              `transport.chunk carriers: it is over the ${MAX_RELAY_FRAME_BYTES}-byte relay frame ` +
              `budget, which used to mean dropping it. A client older than this will drop it.`,
            );
            return;
          }
          log(
            `[cadred:relay] refused to send a ${wire.length}-byte ${event.type} frame: over the ` +
            `${MAX_RELAY_FRAME_BYTES}-byte relay frame budget and too large to split. ` +
            `Dropped rather than sent, because the relay answers an oversized packet by closing ` +
            `this uplink and every session on it.`,
          );
          if (substitutable) this.reportUndeliverable(event, wire.length, targetUserId);
          return;
        }
      } else if (pathOpen) {
        try {
          path.send(wire);
          return;
        } catch { /* raced send: fall through to the floor */ }
      }
    }
    socket.emit("frame", frame);
  }

  /**
   * §7.11: a reply too large for one message, split into `transport.chunk` frames.
   *
   * This is the direction that matters for the filesystem — `FsManager` streams a file back in
   * 1 MiB frames, four times the whole per-message ceiling, so before this every one of them fell
   * to the relay socket, where since §7.13 it would have been refused rather than carried.
   *
   * Only a binary frame splits, and only once: a chunk is a `binary.frame` too, so re-entering
   * here would recurse. Each piece goes back through `sendEvent`, which keeps the socket-floor
   * fallback per chunk; the receiver reassembles by group id whichever path a chunk arrived on.
   *
   * **Broadcasts split too**, and the reason is worth stating because it looks unsafe and is not: a
   * group id names one *sender's* transfer, this daemon is a single process minting them from one
   * counter, and every member of the room receives the whole group. Each of them reassembles the
   * same frame independently, from their own reassembler, exactly as they would a targeted one.
   * There is nothing per-recipient in a group to go missing.
   */
  private sendChunked(event: DaemonEventMsg, targetUserId?: string): boolean {
    if (event.type !== "binary.frame" || isTransportChunk(event.header)) return false;
    const payload = base64Decode(event.payloadB64);
    if (!payload) return false;
    const chunks = chunkBinaryFrame(event.header, payload);
    if (!chunks) return false;
    for (const chunk of chunks) this.sendEvent(chunk, targetUserId);
    return true;
  }

  /**
   * A **text** event over the relay's frame budget, split into the same carriers (§7.14).
   *
   * This is the direction the gap was about. A `session.event` is unbounded by construction — it
   * carries whatever the vendor produced — and three paths reach several MB in normal use: a
   * `permission_request` quoting a `Write` tool's whole `content` (the approval gate caps a hook
   * body at 4 MiB), a mirrored `transcript_line` or `tool_result` (the tailer emits lines up to
   * 8 MiB; 1.3 MB is the observed maximum in a real transcript), and a user pasting a file into a
   * prompt, which comes back on the transcript. Under `1e6` and under §7.13's ceiling alike, every
   * one of those simply never arrived.
   *
   * A `binary.frame` is refused here: {@link sendChunked} has already declined it, so it is a
   * `transport.chunk` or its base64 is unusable, and wrapping either in a text carrier would be the
   * nesting the reassembler exists to refuse by another route.
   *
   * Broadcasts split for the reason {@link sendChunked} states: a group names one sender's
   * transfer, every member of the room receives all of it, and each reassembles it independently.
   */
  private sendChunkedText(
    event: DaemonEventMsg, body: string, sessionId: string | undefined, targetUserId?: string,
  ): boolean {
    if (event.type === "binary.frame") return false;
    const chunks = chunkTextFrame(body, { machineId: this.options.machineId, sessionId });
    if (!chunks) return false;
    for (const chunk of chunks) this.sendEvent(chunk, targetUserId);
    return true;
  }

  /**
   * Put the hole where the event was, when even §7.14's split cannot move it.
   *
   * Silence is the worse bug. A transcript that skips `seq` 412 looks like a transcript with 411
   * and 413 in it, and nothing on the client can tell that from a session that never produced one —
   * so a reader is left believing they have seen the conversation. This says which event it was and
   * how large, and that the machine still holds it: the archive and every local client are fed from
   * the manager's stream and never see this substitution, so the content is not lost, only this
   * hop's copy of it.
   *
   * Only for `session.event`, because only a transcript has a position to leave a marker at. A
   * dropped reply to a command is a caller waiting on a `requestId` — a different failure, already
   * logged, and not something a fabricated transcript line would help.
   *
   * Sent with `substitutable: false` so a substitute that is somehow itself refused cannot recurse.
   * It can only be refused at all by a routing scope large enough to make a two-line event exceed
   * the frame budget — `SessionId` is `z.string().min(1)` with no maximum — and the outcome then is
   * the silent hole this exists to prevent, which is the pre-§7.14 behaviour rather than a new one.
   */
  private reportUndeliverable(event: DaemonEventMsg, bytes: number, targetUserId?: string): void {
    if (event.type !== "session.event") return;
    this.sendEvent({
      type: "session.event",
      sessionId: event.sessionId,
      seq: event.seq,
      ts: event.ts,
      event: {
        kind: "error",
        data: {
          // `bytes` is the sealed frame, which is what was measured and what the limit applies to —
          // said that way round rather than as the event's own size, which is smaller and is not
          // the number that refused it.
          message:
            `the frame carrying a ${event.event.kind} event was ${bytes} bytes and could not be ` +
            `delivered over the relay (the limit is ${MAX_RELAY_FRAME_BYTES} bytes per frame, and ` +
            `it is too large to split). The event is intact in this machine's transcript.`,
        },
      },
      ...(event.requestId === undefined ? {} : { requestId: event.requestId }),
    }, targetUserId, false);
  }

  private async fetchIceServers(): Promise<IceServer[]> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const get = () => fetchImpl(`${this.options.relayUrl}/ice-servers`, {
      headers: { authorization: `Bearer ${this.restToken}` },
    });
    try {
      let res = await get();
      if (res.status === 401) { await this.authenticate(); res = await get(); }
      if (!res.ok) return [];
      return ((await res.json()) as IceServersResponse).iceServers;
    } catch {
      return []; // no ICE servers: host candidates only
    }
  }

  private async onSignal(raw: unknown): Promise<void> {
    const peerFactory = this.options.peerFactory;
    const socket = this.socket;
    if (!peerFactory || !socket) return;
    const parsed = SignalMessage.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    const msg = parsed.data;
    const sender = msg.senderUserId; // relay-stamped; an unstamped signal is untrusted
    if (!sender) return;

    if (msg.body.kind !== "offer") {
      this.signalBuses.get(sender)?.push(msg);
      return;
    }

    // Fresh peer per attempt: a new offer replaces the user's existing path (4b spec section 4).
    this.dataPaths.get(sender)?.close();
    this.dataPaths.delete(sender);
    // Whatever that channel was half way through is unfinishable: the new one renumbers from zero.
    this.reassemblers.delete(sender);
    const bus = makeSignalBus();
    this.signalBuses.set(sender, bus);
    bus.push(msg); // the offer itself is delivered once the path subscribes

    const iceServers = await this.fetchIceServers();
    if (this.signalBuses.get(sender) !== bus) return; // superseded while fetching
    const path = new WebRTCDataPath({
      role: "answerer",
      machineId: this.options.machineId,
      peerId: msg.peerId,
      iceServers,
      relayOnly: msg.relayOnly || this.options.relayOnly,
      peerFactory,
      userId: sender,
      signaling: {
        sendSignal: (out) => socket.emit("signal", out),
        onSignal: (cb) => bus.subscribe(cb),
      },
    });
    this.dataPaths.set(sender, path);
    path.onFrame((data) => this.onChannelFrame(sender, data));
    const log = this.options.log ?? ((line: string) => console.error(line));
    path.onStateChange((state) => {
      if (state === "open") {
        const pair = path.selectedCandidatePair();
        log(`[cadred:webrtc] data path open user=${sender} path=${path.activePath()}${pair ? ` pairLocal=${pair.local} pairRemote=${pair.remote}` : ""}`);
      } else if (state === "closed") {
        log(`[cadred:webrtc] data path closed user=${sender}, replies fall back to the relay socket`);
      }
    });
    await path.start();
  }

  /** Channel frames are attributed to the channel-bound user (relay-verified at signaling
   *  time) - any senderUserId inside the frame is ignored. */
  private onChannelFrame(sender: string, data: string): void {
    let raw: unknown;
    try { raw = JSON.parse(data); } catch { return; }
    const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    this.dispatchFrame(parsed.data, sender);
  }

  private onFrame(raw: unknown): void {
    const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    // Trustworthy only because the relay stamps it over anything client-set (RelayFrame.senderUserId).
    this.dispatchFrame(parsed.data, parsed.data.senderUserId);
  }

  private dispatchFrame(frame: RelayFrame, sender: string | undefined): void {
    const key = frame.scope === "machine" ? this.machineKey : this.options.sessionKeyStore.get(frame.sessionId ?? "");
    if (!key) return;
    const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
    if (plain === null) return;
    let json: unknown;
    try { json = JSON.parse(plain); } catch { return; }
    this.dispatchCommand(json, sender, false);
  }

  /**
   * One decoded command from one sender.
   *
   * Split out of {@link dispatchFrame} because §7.14 gives a command a second way in: reassembled
   * out of `transport.chunk` carriers rather than read from one frame. Both arrive here, so the
   * hello handshake, the protocol-skew refusal and the reply context are decided in one place for
   * both — a chunked command that skipped `refusedSenders` would be a way around the gate.
   *
   * `fromCarrier` marks the second route. Its only effect is to refuse a `binary.frame` found
   * inside a text carrier: unwrapping one would let a single inbound message unfold into another,
   * which is exactly what the never-nested rule exists to prevent.
   */
  private dispatchCommand(json: unknown, sender: string | undefined, fromCarrier: boolean): void {
    const decoded = decodeClientCommand(json);
    if (!decoded.success) return; // zero-trust boundary: drop, never throw
    const command = decoded.data;
    if (command.type === "client.hello") {
      const daemonVersion = this.options.protocolVersion ?? PROTOCOL_VERSION;
      const clientVersion = command.protocolVersion;
      // Absent means "accept": every client built before the field existed omits it, and locking
      // them out would be a breaking change made to enforce an additive one. See §8.
      if (clientVersion !== undefined && !isProtocolCompatible(daemonVersion, clientVersion)) {
        if (sender) this.refusedSenders.add(sender);
        this.sendEvent({
          type: "daemon.protocol.mismatch",
          daemonVersion, clientVersion,
          reason: describeProtocolMismatch(daemonVersion, clientVersion),
          hint: PROTOCOL_MISMATCH_HINT,
        }, sender);
        return;
      }
      if (sender) {
        this.refusedSenders.delete(sender);
        this.identities.set(sender, { userId: sender, name: command.name }); // verified id wins
      } else {
        this.identity = { userId: command.userId, name: command.name }; // legacy relay: single slot
      }
      return;
    }
    if (sender !== undefined && this.refusedSenders.has(sender)) return;
    const ctx = this.replyContextFor(sender);
    if (command.type === "binary.frame") {
      if (fromCarrier) return; // a text carrier must not smuggle a second frame past the nesting rule
      const binary = fromBinaryEnvelope(command);
      if (!binary) return;
      // §7.11: a chunk is held, under a memory cap, until its group is whole and then dispatched as
      // the frame the client sent. An unsplit frame passes straight through, and mints no
      // reassembler when this sender has never chunked — but is still fed to one that exists, so
      // ordinary traffic keeps sweeping a group its sender abandoned.
      const existing = this.reassemblers.get(sender ?? "");
      if (!existing && !isTransportChunk(binary.header)) {
        this.options.handleBinary?.(binary, ctx);
        return;
      }
      const complete = (existing ?? this.reassemblerFor(sender)).accept(binary);
      if (!complete) return;
      // §7.14: a group that rebuilds into a text wrapper is a command, not a payload. It re-enters
      // the same dispatch — same validation, same refusals — rather than being handled here.
      if (isTransportText(complete.header)) {
        const text = textFromFrame(complete);
        if (text === null) return;
        let inner: unknown;
        try { inner = JSON.parse(text); } catch { return; }
        this.dispatchCommand(inner, sender, true);
        return;
      }
      this.options.handleBinary?.(complete, ctx);
      return;
    }
    this.options.handle(command, ctx);
  }

  /** The chunk reassembler for one sender, created on first use. */
  private reassemblerFor(sender: string | undefined): BinaryChunkReassembler {
    const id = sender ?? "";
    let reassembler = this.reassemblers.get(id);
    if (!reassembler) {
      const log = this.options.log ?? ((line: string) => console.error(line));
      reassembler = new BinaryChunkReassembler({
        onDrop: (reason) => log(`[cadred:relay] chunk dropped from ${id || "unstamped sender"}: ${reason}`),
      });
      this.reassemblers.set(id, reassembler);
    }
    return reassembler;
  }

  /** The manager's handle for one relay sender. Must match {@link replyContextFor} exactly, or a
   *  departure would retire nothing. */
  private connectionIdFor(sender: string): string {
    return `relay:${this.options.machineId}:${sender}`;
  }

  /** Reply channel for one relay sender (or the legacy unstamped single slot). */
  private replyContextFor(sender: string | undefined): ReplyContext {
    if (sender !== undefined) {
      return {
        connectionId: this.connectionIdFor(sender),
        bindingId: this.options.bindingId,
        identity: this.identities.get(sender) ?? { userId: sender, name: sender },
        reply: (event: DaemonEventMsg) => this.sendEvent(event, sender),
        replyBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) =>
          this.sendEvent(toBinaryEnvelope(header, payload), sender),
      } as ReplyContext & { bindingId: string };
    }
    return {
      connectionId: `relay:${this.options.machineId}`,
      bindingId: this.options.bindingId,
      identity: this.identity,
      reply: (event: DaemonEventMsg) => this.sendEvent(event),
      replyBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) =>
        this.sendEvent(toBinaryEnvelope(header, payload)),
    } as ReplyContext & { bindingId: string };
  }
}

function eventSessionId(event: DaemonEventMsg): string | undefined {
  return "sessionId" in event ? event.sessionId : undefined;
}
