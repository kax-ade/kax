import {
  b64decode, boxBefore, boxOpenAfter, convertPublicKey, convertSecretKey,
  secretboxOpen, secretboxOpenRaw, secretboxSeal, secretboxSealRaw, signDetached,
} from "@cadre/crypto";
import {
  KeyGrant, MAX_RELAY_FRAME_BYTES, OrgEvent, Presence, RegistryMentionState,
  SignalMessage,
  type BinaryFrameHeaderMsg, type ClientCommandMsg, type DaemonEventMsg, type IceServer, type IceServersResponse,
  type SessionAttachMsg,
} from "@cadre/protocol";
import { base64Decode, base64Encode, fromBinaryEnvelope, toBinaryEnvelope } from "./binary-frame.js";
import { decodeDaemonFrame } from "./frame.js";
import type { BinaryFrameMessage } from "./host.js";
import { RelayCredentialRefusedError, type RelayCredentialRefusal } from "./credential-refusal.js";
import { createRelayWsSocket, type RelaySocket, type RelaySocketFactory } from "./relay-ws-socket.js";
import type { SessionTransport, TransportCloseInfo, TransportInfo } from "./session-transport.js";
import {
  BinaryChunkReassembler, chunkBinaryFrame, chunkTextFrame, exceedsMessageLimit, frameMayExceed,
  isTransportChunk, isTransportText, textFromFrame,
} from "./webrtc/chunking.js";
import { WebRTCDataPath } from "./webrtc/data-path.js";
import type { PeerFactory } from "./webrtc/types.js";

export interface RelayIdentity {
  userId: string;
  publicKey: string; // base64 ed25519 (user identity, from `cadre login` / GUI relay settings)
  secretKey: string; // base64 ed25519
}

/**
 * Why this client cannot read anything, when `GET /machines/{id}/keys` will not answer.
 *
 * Reported rather than thrown, because the connection itself is fine and the relay *intends* this
 * state to be reachable: `machine.join` admits a workspace member while `/keys` admits only the
 * machine's owner or an explicit sharee (`services/api/internal/relay/machines.go`, "the ladder
 * here is wider than `/keys`, deliberately"). So a member connects, holds no key, and every frame
 * in both directions is dropped by design - which is worth saying out loud, not worth refusing.
 */
export interface KeyAccessFailure {
  machineId: string;
  /** The relay's status. Absent when the request never got an answer at all. */
  status?: number;
  /** The reason, verbatim, for whatever says this out loud. */
  reason: string;
  /**
   * True when pressing anything again cannot help.
   *
   * The relay conceals "not the owner, and no share" as **401** - the same status as a bad token -
   * and deliberately answers a store outage with a 5xx instead, precisely so the two can be told
   * apart (`storeFailure`: "a database that cannot be read is not evidence of a missing grant").
   * That is what makes a 401/403 here an enrolment answer rather than a blip: nobody has deposited
   * a grant for this user on this machine, and only its owner sharing it will change that.
   */
  permanent: boolean;
}

export interface RelayTransportClientOptions {
  relayUrl: string;
  machineId: string;
  identity: RelayIdentity;
  fetchImpl?: typeof fetch;
  /**
   * Injectable for tests. Default: {@link createRelayWsSocket}, the relay's raw-WebSocket protocol
   * (`docs/relay-ws-protocol.md`).
   *
   * `getToken` reuses a live credential and refreshes it near expiry.
   */
  socketFactory?: RelaySocketFactory;
  /** Shared by the machine clients of one pool, never across relay accounts. */
  credentials?: RelayCredentials;
  /** 4b: WebRTC data-path peer backend. Omitted -> relay-socket floor only (today's behavior). */
  peerFactory?: PeerFactory;
  /** True only for a machine binding independently identified by the native desktop. */
  scopedLoopback?: boolean;
  /** 4c: privacy mode - only TURN candidates (no IP disclosure to the remote peer). */
  relayOnly?: boolean;
  /** 4c: data-path re-establish backoff (test hook). Defaults: base 1000ms, max 30000ms. */
  dataPathRetry?: { baseMs?: number; maxMs?: number };
  /** 4c: structured telemetry sink. Default: console.error. */
  log?: (line: string) => void;
  /**
   * Told when the relay will not hand over this client's key grants.
   *
   * The log line below goes to `console.error`, which in a packaged Tauri build is a place nobody
   * can look; this is the seam that lets the app *show* it. Reported at most once per distinct
   * refusal, because the retry that finds the miss is driven by inbound frames and would otherwise
   * repeat the same sentence per frame.
   */
  onKeyAccessFailure?: (failure: KeyAccessFailure) => void;
  /**
   * The other half: this machine's traffic is readable again, so whatever was said comes down.
   *
   * Fired when a key is actually **installed**, not when a fetch returned 200. A relay that answers
   * `[]` - the ordinary state before anyone has granted anything - is not a recovery, and neither is
   * a body that fails to parse; announcing on the status would take the notice down while the client
   * still could not read a frame. It also fires on the first key of a client that never saw a
   * failure itself, because the one that did may have been discarded: a refusal at connect fails the
   * connection, and the *next* attempt builds a new client that would otherwise never clear the
   * notice its predecessor left standing.
   *
   * Carries the machine, because a fan-out holds one client per machine and a notice belongs to one
   * of them - see `keyAccessHandlers` in the client's controller.
   */
  onKeyAccessRestored?: (machineId: string) => void;
  /**
   * The machine's ed25519 public key, learned **out of band** — at pair time (it is written into
   * `relay.json`) or alongside a share code. Set it and every key grant must be sealed by that key.
   *
   * This is what closes the 0b trust boundary. `KeyGrant.senderPublicKey` is asserted by the relay
   * and nothing else, so a relay that wanted to read the traffic it forwards has only to substitute
   * its own keypair on the grants it serves: the client would then unbox a key the relay chose,
   * encrypt everything to it, and never notice — the whole E2E guarantee rests on this one field
   * being the real machine's. With a pin, a substituted grant is discarded and the session simply
   * never becomes readable, which is the correct failure.
   *
   * Left unset the client trusts the relay's assertion, i.e. 0b behaviour, because a client with no
   * out-of-band copy of the key has nothing to check against and refusing to work at all would be
   * worse than the boundary it documents.
   */
  pinnedMachinePublicKey?: string;
  /**
   * Trust-on-first-use pins for machines this client has no out-of-band key for (issue #876).
   *
   * Without {@link pinnedMachinePublicKey} the client used to believe whatever `senderPublicKey`
   * the relay served, on every grant, forever. With a store, the first grant that actually opens
   * pins its sender for this machine, and every later grant must come from that key. A machine's
   * key never changes under the same id -- enrolment refuses a key that is already enrolled, and a
   * re-enrolled host is a new machine -- so a different sender is a substitution, not a rotation.
   *
   * An explicit {@link pinnedMachinePublicKey} wins over the store and is never written to it.
   */
  machineKeyPins?: MachineKeyPinStore;
  /**
   * Told, once per offending key, when a grant this client *could* open comes from a key other than
   * the pinned one: a relay substituting its own keypair, or a pin that is wrong. The grant is
   * refused either way; this is the seam that lets the app say so rather than fall silent.
   */
  onMachineKeyChanged?: (change: MachineKeyChange) => void;
  /**
   * Whether this client may consult `GET /machines/{id}/relay-key` or accept relay-sealed grants
   * (issue #981). Defaults to `true` for trusted workspaces; set `false` for `private` (or
   * downgrade-pinned) workspaces so the client never calls `/relay-key` and never accepts a grant
   * sealed by the relay.
   */
  allowRelayKey?: boolean;
}

/** What `GET /machines/{id}/relay-key` answered. See `RelayTransportClient.relayKey`. */
type RelayKeyAnswer = { state: "held"; publicKey: string } | { state: "absent" } | { state: "unknown" };

/** Where {@link RelayTransportClientOptions.machineKeyPins} keeps what it has trusted. */
export interface MachineKeyPinStore {
  /** The key first trusted for this machine, if any. */
  get(machineId: string): string | undefined;
  /**
   * Trust `publicKey` for this machine unless a key is already trusted, and answer the key that is
   * trusted now -- the one just stored, or the one that was already there. One step, so two tabs
   * or processes establishing a pin at once agree on a single winner: a caller whose key lost is
   * refused rather than installing it.
   */
  trust(machineId: string, publicKey: string): string;
}

/** See {@link RelayTransportClientOptions.onMachineKeyChanged}. */
export interface MachineKeyChange {
  machineId: string;
  /** The key this client trusts for the machine. */
  pinned: string;
  /** The key the refused grant claims to come from. */
  offered: string;
}

/**
 * The domain prefix of a key-binding proof (#995 §2). One literal per language, each pinned by a test
 * against the same vector: `services/api/internal/challenge` (`KeyBindingPrefix`) and
 * `crates/cadre-cli/src/verbs/pair.rs` (`KEY_BINDING_PREFIX`).
 */
export const KEY_BINDING_PREFIX = "cadre-key-binding:v1:";

/**
 * A relay challenge nonce, refused unless it is the canonical base64 of exactly 32 bytes, which is
 * all the relay ever issues (`services/api/internal/challenge`, `nonceSize`).
 *
 * Checked before anything signs it, because the bare-nonce signature signs whatever bytes the relay
 * sent: a relay that sent the bytes of a `cadre-key-binding:v1:` transcript instead would otherwise
 * obtain a binding proof through a sign-in, or through the bare-nonce retry (#995 §2 review).
 */
export function relayChallengeNonce(nonce: unknown): string {
  if (typeof nonce === "string") {
    try {
      const raw = base64Decode(nonce);
      if (raw !== null && raw.length === 32 && base64Encode(raw) === nonce) return nonce;
    } catch { /* not base64: refused below */ }
  }
  throw new Error("the relay issued a malformed challenge nonce");
}

/** The route a key is being bound on. */
export type KeyBindingPurpose = "device-register" | "device-start" | "enroll-machine";

/** `cadre-key-binding:v1:<purpose>:<publicKey>:<nonce>`, `nonce` exactly as the relay returned it. */
export function keyBindingTranscript(purpose: KeyBindingPurpose, publicKey: string, nonce: string): string {
  return `${KEY_BINDING_PREFIX}${purpose}:${publicKey}:${nonce}`;
}

/**
 * Prove possession of a keypair to the relay (#871, #995 §2): a challenge issued for the key,
 * signed over {@link keyBindingTranscript} for `purpose` so the signature can never serve as a
 * sign-in signature. The relay consumes the challenge, so a proof is single-use.
 */
export async function relayKeyProof(
  relayUrl: string, publicKey: string, secretKey: string, fetchImpl: typeof fetch = fetch,
  purpose: KeyBindingPurpose,
): Promise<{ challengeId: string; signature: string }> {
  const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });
  if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
  const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
  relayChallengeNonce(nonce);
  const message = base64Encode(new TextEncoder().encode(keyBindingTranscript(purpose, publicKey, nonce)));
  return { challengeId, signature: signDetached(message, secretKey) };
}

/**
 * Send a request that binds `publicKey`, carrying a domain-separated key-binding proof for
 * `purpose` (#995 §2). The pre-0.3.0 bare-nonce retry was removed with the 0.3.0 floor raise.
 */
export async function withKeyBindingProof(
  relayUrl: string, keys: { publicKey: string; secretKey: string }, purpose: KeyBindingPurpose,
  fetchImpl: typeof fetch, send: (proof: { challengeId: string; signature: string }) => Promise<Response>,
): Promise<Response> {
  return send(await relayKeyProof(relayUrl, keys.publicKey, keys.secretKey, fetchImpl, purpose));
}

export { RelayCredentialRefusedError, type RelayCredentialRefusal };

/** The relay's own `error` strings for the two refusals (`services/api/internal/server`). */
const REFUSALS: Record<string, RelayCredentialRefusal> = {
  "device revoked": "device-revoked",
  "account suspended": "account-suspended",
};

/**
 * What a failed `/auth/verify` should throw. A 403 naming a refusal becomes a
 * {@link RelayCredentialRefusedError}; anything else keeps the message it always had, so a caller
 * matching on `relay auth failed: <status>` sees no change.
 *
 * Shared by {@link relayAuthenticate} and the GUI registry's own copy of the handshake, so the two
 * cannot come to disagree about which answers are terminal.
 */
export async function relayVerifyFailure(res: Response, relayUrl: string): Promise<Error> {
  if (res.status === 403) {
    const body: unknown = await res.json().catch(() => undefined);
    const error = body !== null && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    // Own keys only: a lookup on the literal would also find `constructor` or `toString` on the
    // prototype, and turn any 403 that happened to say so into a terminal refusal.
    const reason = typeof error === "string" && Object.hasOwn(REFUSALS, error) ? REFUSALS[error] : undefined;
    if (reason) return new RelayCredentialRefusedError(reason, relayUrl);
  }
  return new Error(`relay auth failed: ${res.status}`);
}

/** Authenticate a user keypair against the 0a relay REST surface. Exported for the GUI registry client. */
export async function relayAuthenticate(
  relayUrl: string, publicKey: string, secretKey: string, fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });
  if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
  const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
  const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ challengeId, signature: signDetached(relayChallengeNonce(nonce), secretKey) }),
  });
  if (!verifyRes.ok) throw await relayVerifyFailure(verifyRes, relayUrl);
  return ((await verifyRes.json()) as { token: string }).token;
}

const TOKEN_REFRESH_MARGIN_MS = 30_000;
const JWT_DECODER = new TextDecoder("utf-8", { fatal: true });

function tokenExpiry(token: string): number | undefined {
  // Unverified JWT claims are a cache hint only; the relay still validates every credential.
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const claims: unknown = JSON.parse(JWT_DECODER.decode(b64decode(padded)));
    const exp = (claims as { exp?: unknown } | null)?.exp;
    if (typeof exp === "number" && Number.isSafeInteger(exp)) return exp * 1_000;
  } catch { /* Opaque or malformed token: do not cache it across dials. */ }
  return undefined;
}

/** In-memory credential and single in-flight mint for one relay account. */
export class RelayCredentials {
  private held?: { token: string; expiresAt: number };
  private pending?: Promise<string>;

  constructor(private readonly mint: () => Promise<string>) {}

  async get(): Promise<string> {
    if (this.held && this.held.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) return this.held.token;
    if (!this.pending) {
      this.pending = this.mint().then((token) => {
        const expiresAt = tokenExpiry(token);
        this.held = expiresAt === undefined ? undefined : { token, expiresAt };
        return token;
      }).finally(() => { this.pending = undefined; });
    }
    return this.pending;
  }

  invalidate(token: string): void {
    if (this.held?.token === token) this.held = undefined;
  }
}

export class RelayTransportClient implements SessionTransport {
  private socket?: RelaySocket;
  private connecting?: Promise<void>;
  private cancelSetup?: () => void;
  private readonly credentials: RelayCredentials;
  /**
   * What `GET /machines/{id}/relay-key` last said (issue #980), from the **newest** grant fetch only:
   * an older fetch finishing late must not restore a key a newer one replaced. A grant sealed by a
   * `held` key is accepted beside the pinned machine key and never pinned as it. `unknown` -- the
   * lookup failed -- forbids a trust-on-first-use pin, because the grant being pinned might be the
   * relay's own.
   */
  private relayKey: RelayKeyAnswer = { state: "unknown" };
  private machineKey?: string;
  private machineKeyRaw?: Uint8Array;
  private readonly sessionKeys = new Map<string, string>();
  private readonly sessionKeysRaw = new Map<string, Uint8Array>();
  /**
   * The key each scope held before its latest grant replaced it, kept to open inbound frames only
   * (issue #870). A revocation makes the machine rotate every scope key and re-seal it to the
   * grantees that remain; a reply that was already queued on a data channel under the old key can
   * then arrive after the new grant, and replacing the key outright would drop it. Nothing is ever
   * sealed under a previous key.
   */
  private previousMachineKey?: string;
  private previousMachineKeyRaw?: Uint8Array;
  private readonly previousSessionKeys = new Map<string, string>();
  private readonly previousSessionKeysRaw = new Map<string, Uint8Array>();
  /** Lazily converted curve25519 secret key for opening key grants without repeating SHA-512 per grant. */
  private ownCurveSecret?: string;
  /** Precomputed X25519 shared keys keyed by sender ed25519 public key (bounded to 64 senders). */
  private readonly senderSharedKeys = new Map<string, Uint8Array | null>();
  /**
   * Scopes whose frame opened under neither the current nor the previous key and have already
   * had their one re-fetch. Cleared when a *different* key arrives for the scope, so a stream this
   * client cannot open costs one REST fetch per key change rather than one per frame.
   */
  private readonly unopenableRefetched = new Set<string>();
  /**
   * Orders pushed grants against REST fetches (issue #870). A fetch already in flight when a rotated
   * grant was pushed can return the rows as they stood before it, and applying them would put the
   * old key back -- the one a revoked user holds -- with the new one demoted to the fallback, where
   * it keeps inbound frames opening and so hides the rollback. Each scope records the tick of its
   * last push, and a fetch that began before it skips that scope.
   *
   * A fetch overtaken by *another fetch* needs no ordering, which client-side request order could
   * not give anyway: a fetched key equal to the one the scope's current key replaced is a rollback
   * and is ignored (see acceptGrant). Keys are random, so a genuinely newer grant never carries it.
   */
  private grantClock = 0;
  /** Offered keys already reported to {@link RelayTransportClientOptions.onMachineKeyChanged}. */
  private readonly reportedKeyChanges = new Set<string>();
  private readonly appliedAt = new Map<string, number>();
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  private readonly binaryHandlers = new Set<(frame: BinaryFrameMessage) => void>();
  private readonly closeHandlers = new Set<(info: TransportCloseInfo) => void>();
  private readonly reconnectHandlers = new Set<() => void>();
  private closeAnnounced = false;
  private readonly joinedSessions = new Set<string>();
  private readonly joiningSessions = new Map<string, {
    attach?: SessionAttachMsg;
    queued: ClientCommandMsg[];
  }>();
  private refetching?: Promise<boolean>;
  /**
   * Session-scoped commands sent while this client held no key for their session, waiting on the
   * grant re-fetch the first of them provoked (issue #994 §3, from #798). Kept in step with
   * `relay_transport.rs`'s `awaiting_key`.
   *
   * The key is usually a race the client is about to win: the machine pushed the grant before this
   * client had joined its user room, the push reached nobody, and a re-fetch finds it. Dropping the
   * command lost a user's first input in exactly that race. `heldAt` is {@link grantClock} when the
   * newest command was held: a fetch that *started* after it has seen every grant that existed when
   * they were sent, so if it found no key they are dropped; one that started before it has not, and
   * another fetch is owed ({@link refetchOwed}).
   */
  private readonly awaitingKey = new Map<string, { commands: ClientCommandMsg[]; heldAt: number; overflowed: boolean }>();
  /** Set by {@link releaseAwaiting}: a command was held after the fetch that just settled began. */
  private refetchOwed = false;
  /**
   * The refusal already said out loud, so it is said once rather than once per dropped frame.
   *
   * `refetchOnce` is driven by key misses, and a miss happens for *every* frame while no key is
   * held - so a machine that will never grant one produces a refusal per frame. Cleared by a fetch
   * that answers, which is also what lets a second outage be reported after a recovery.
   */
  private keyAccessRefusal?: string;
  /** Guards {@link RelayTransportClientOptions.onKeyAccessRestored} to one call per outage. */
  private keyAccessAnnounced = false;
  /**
   * The relay has answered "no key for you, and pressing again will not change that".
   *
   * Held so {@link emitFrame} can stop reporting success for frames it is throwing away. Without
   * it every send on a machine whose owner has not shared it returns `true`: the composer clears,
   * `SendFailureNotice` never renders, a spawn's request id is never answered, and the app looks
   * exactly like one that is simply waiting. That is the "I typed and nothing happened" report.
   *
   * Only the *permanent* half. A key still in flight is a race - see {@link emitFrame} - and a 5xx
   * or an unreadable grant is a blip that the next miss re-fetches, so both keep the old
   * optimistic answer rather than failing a command that is about to become sendable.
   */
  private keyAccessDenied = false;

  /**
   * Which key fetch is the current one, so an older one cannot overwrite its answer.
   *
   * `refetchOnce` serialises the fetches *it* starts, and that was the whole guard until a reconnect
   * turned out to fetch outside it (see the `connect` handler): a re-fetch already in flight and a
   * reconnect's own fetch can now be running at once, and the one that resolves last wins. Which is
   * not the one that asked last - so a stale 503 could clear a refusal that is still standing, or a
   * stale 401 reinstate one that has just been lifted, and the app would answer "sent" (or not) from
   * an answer that was already out of date when it landed.
   *
   * Self-correcting either way - the next miss re-fetches - but the window is one send, and one send
   * silently eaten is the entire failure this class of change exists to stop.
   */
  private keyFetchGeneration = 0;
  private dataPath?: WebRTCDataPath;
  private loopback?: WebSocket;
  private loopbackReady = false;
  private loopbackOffer?: { id: string; accept: (port: number, secret: string) => void };
  private readonly peerAdmittedSessions = new Set<string>();
  private dataPathAttempts = 0;
  private dataPathTimer?: ReturnType<typeof setTimeout>;
  private dataPathClosed = false; // set by close(): no further attempts
  private dataPathGeneration = 0;
  /**
   * One reassembler for *both* inbound paths, not one per path (§7.11).
   *
   * A transfer that starts on the data channel and finishes on the socket floor — which is exactly
   * what a channel dying mid-message produces — must still reassemble, and it only can if the same
   * instance sees every chunk. Its memory is capped rather than trusted; see
   * {@link BinaryChunkReassembler}.
   */
  private readonly reassembler = new BinaryChunkReassembler({
    onDrop: (reason) => (this.options.log ?? ((line: string) => console.error(line)))(`[cadre:relay] chunk dropped: ${reason}`),
  });

  constructor(private readonly options: RelayTransportClientOptions) {
    const { relayUrl, identity, fetchImpl } = options;
    this.credentials = options.credentials ?? new RelayCredentials(
      () => relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl),
    );
  }

  /** 4b: true while frames ride the WebRTC data channel (4c surfaces this as telemetry). */
  get dataPathOpen(): boolean {
    return this.loopbackReady || (this.dataPath?.isOpen ?? false);
  }

  transportInfo(): TransportInfo {
    return {
      mode: this.loopbackReady ? "direct" : this.dataPathOpen ? "p2p" : "relay",
      relayOnly: this.options.relayOnly ? true : undefined,
    };
  }

  connect(): Promise<void> {
    if (this.dataPathClosed) return Promise.reject(new Error("relay connection is closed"));
    if (this.connecting) return this.connecting;
    if (this.socket) return Promise.resolve();
    this.connecting = this.openConnection().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async openConnection(): Promise<void> {
    const { relayUrl, machineId } = this.options;
    const factory = this.options.socketFactory
      ?? ((url, token) => createRelayWsSocket({
        relayUrl: url, getToken: token,
        onUnauthorized: (rejected) => this.credentials.invalidate(rejected),
        ...(this.options.log ? { log: this.options.log } : {}),
      }));
    const socket = factory(relayUrl, () => this.credentials.get());
    this.socket = socket;
    this.closeAnnounced = false;
    const cancelled = new Promise<never>((_resolve, reject) => {
      this.cancelSetup = () => reject(new Error("relay connection closed during setup"));
    });
    try {
      await this.finishConnection(socket, machineId, cancelled);
    } catch (error) {
      if (this.socket === socket) this.releaseConnection();
      throw error;
    } finally {
      this.cancelSetup = undefined;
    }
  }

  private async finishConnection(socket: RelaySocket, machineId: string, cancelled: Promise<never>): Promise<void> {
    /**
     * Which disconnects are *news*, and which are the socket's own business.
     *
     * Deliberately narrow. The relay socket reconnects by itself and **buffers emits while it is
     * down**, so a transport blip loses nothing: reporting one as a closed connection would tear
     * this client down, discard that buffer and replace a self-healing outage with a redial. What
     * it will not retry is a server-initiated disconnect (`"io server disconnect"` - the relay
     * evicted us, having first sent the `revoked` or `fenced` that says why) and that one never
     * heals on its own, so it is the one a caller has to hear about. `"io client disconnect"` is
     * {@link close}, which is not news either.
     */
    socket.on("disconnect", (reason: string) => {
      if (reason === "io server disconnect") this.announceClose({ reason: "the relay closed this connection" });
    });
    socket.on("presence", (raw: unknown) => {
      const parsed = Presence.safeParse(raw);
      if (!parsed.success) return;
      for (const handler of this.handlers) handler(parsed.data);
    });
    /*
      The durable @-mention badge (phase 2).

      Addressed to `user:<id>` by the relay, so it arrives for a session this client may not have
      joined and on a machine that may be offline -- which is the whole reason the relay holds it.
      Forwarded to the ordinary event handlers because the shape is `mention.state`, the same event a
      direct daemon connection sends, so the store needs one reducer rather than a relay-only second
      path.

      `machineId` is dropped on the way through: it exists so the relay can address the right
      conversation, and this client's store is already scoped to one relay context whose session ids
      do not collide. Keeping it would put a field on the store's copy that only the wire needs.
    */
    socket.on("mention.state", (raw: unknown) => {
      const parsed = RegistryMentionState.safeParse(raw);
      if (!parsed.success) return;
      const { machineId: _machineId, ...state } = parsed.data;
      for (const handler of this.handlers) handler(state as unknown as DaemonEventMsg);
    });
    socket.on("org", (raw: unknown) => {
      const parsed = OrgEvent.safeParse(raw);
      if (!parsed.success) return;
      for (const handler of this.handlers) handler(parsed.data as unknown as DaemonEventMsg);
    });

    let ready!: () => void;
    let failed!: (error: Error) => void;
    const waitingForReady = new Promise<void>((resolve, reject) => {
      ready = resolve;
      // A refusal keeps its type so the caller can report revocation.
      failed = (err) => reject(
        err instanceof RelayCredentialRefusedError ? err : new Error(`relay connect failed: ${err.message}`),
      );
      socket.once("connect", ready);
      socket.once("connect_error", failed);
    });
    try {
      await Promise.race([waitingForReady, cancelled]);
    } finally {
      socket.off("connect", ready);
      socket.off("connect_error", failed);
    }

    if (this.socket !== socket) throw new Error("relay connection closed during setup");
    const joining = new Promise<{ ok: boolean }>((resolve) =>
      socket.emit("room", { type: "machine.join", machineId }, resolve),
    );
    const joined = await Promise.race([joining, cancelled]);
    if (this.socket !== socket) throw new Error("relay connection closed during setup");
    if (!joined.ok) throw new Error("machine.join denied");

    socket.on("frame", (raw: unknown) => this.onFrame(raw));
    socket.on("key.grant", (raw: unknown) => {
      const parsed = KeyGrant.safeParse((raw as { grant?: unknown })?.grant);
      if (parsed.success && this.acceptGrant(parsed.data)) {
        this.appliedAt.set(scopeOf(parsed.data), ++this.grantClock);
        // What was typed before this key arrived goes out now, in order.
        if (parsed.data.scope === "session") this.releaseAwaiting();
      }
    });

    // ICE is optional. Start it beside the grants so a slow ICE server does not keep the
    // encrypted socket from serving the roster or first history request.
    if (this.options.peerFactory && !this.options.scopedLoopback) void this.startDataPath(socket);
    await Promise.race([this.fetchGrants(), cancelled]);
    if (this.socket !== socket) throw new Error("relay connection closed during setup");
    if (this.options.scopedLoopback) void this.startPreferredPath(socket);

    // Relay restart resilience (spec §9): the socket auto-reconnects, but room membership
    // is per-connection - re-join everything and re-fetch grants on every later connect.
    socket.on("connect", () => {
      this.peerAdmittedSessions.clear();
      socket.emit("room", { type: "machine.join", machineId }, () => undefined);
      for (const sessionId of this.joinedSessions) {
        // The socket already resends joins whose acknowledgements are outstanding.
        if (!this.joiningSessions.has(sessionId)) {
          socket.emit("room", { type: "session.join", sessionId }, () => undefined);
        }
      }
      // `.catch` rather than `void`: this path is not `refetchOnce`, so a relay that has become
      // unreachable would surface here as an unhandled rejection. It has already been reported.
      void this.fetchGrants().catch(() => undefined);
      // After the joins, so a subscriber's re-attach lands in rooms this connection is already in.
      this.notifyReconnect();
    });

    if (this.options.peerFactory || this.options.scopedLoopback) {
      // A relay reconnect lands on a fresh connection: retry immediately if the path is
      // down. An OPEN channel is left alone — once established it does not depend on the
      // relay socket, so a relay blip must not kill a healthy P2P session.
      socket.on("connect", () => {
        if (this.options.scopedLoopback) {
          if (!this.loopbackReady) void this.startPreferredPath(socket);
        } else if (!this.dataPathOpen) {
          this.restartDataPath(socket, 0);
        }
      });
    }
    socket.on("disconnect", () => {
      this.peerAdmittedSessions.clear();
      this.loopback?.close();
    });
  }

  /** False means nothing went out. See {@link SessionTransport.send} for what that is worth. */
  send(command: ClientCommandMsg): boolean {
    const socket = this.socket;
    if (!socket) return false;
    if (command.type === "session.attach") {
      const { sessionId } = command;
      this.joinedSessions.add(sessionId);
      const pending = this.joiningSessions.get(sessionId);
      if (pending !== undefined) {
        pending.attach ??= command;
        return !this.keyAccessDenied;
      }
      const joining: { attach?: SessionAttachMsg; queued: ClientCommandMsg[] } = { attach: command, queued: [] };
      this.joiningSessions.set(sessionId, joining);
      // Join the room first: replayed events broadcast to the room, so membership must precede the frame.
      socket.emit("room", { type: "session.join", sessionId }, (ack: { ok: boolean }) => {
        if (socket !== this.socket || this.joiningSessions.get(sessionId) !== joining) return;
        this.joiningSessions.delete(sessionId);
        if (!ack.ok) {
          this.joinedSessions.delete(sessionId);
          return;
        }
        const { attach } = joining;
        if (attach === undefined) {
          // The join succeeded after detach cancelled the attach and dropped its queued commands.
          this.leaveSession(socket, sessionId);
          return;
        }
        // A relay-stamped attach proves session admission to the daemon. Older daemons ignore
        // the additive hint and continue using the room.
        if (this.options.peerFactory || this.options.scopedLoopback) {
          const opted = { ...attach, peerLive: true };
          this.emitFrame(opted, true);
        } else this.emitFrame(attach);
        for (const queued of joining.queued) this.emitFrame(queued);
      });
      // Answered from what is already known rather than from the ack, which lands after this
      // returns: an attach seals under the machine key (see {@link keyFor}), so a stated refusal
      // is exactly the case where the frame inside that callback will be dropped.
      //
      // Which leaves a race across the join ack, in both directions, and both are survivable. A grant
      // landing inside that window answers `false` for a frame that then goes: the sole caller that
      // reads this puts the session on `pendingResume`, a retry list, and the retry succeeds. A
      // refusal landing inside it answers `true` for a frame that is dropped - which is exactly the
      // behaviour that preceded all of this, and the refusal it just recorded makes the *next* attach
      // answer `false`. Neither tells a person anything untrue; a synchronous answer that holds in
      // every interleaving is not available to a deferred emit.
      return !this.keyAccessDenied;
    }
    if ("sessionId" in command && typeof command.sessionId === "string") {
      const joining = this.joiningSessions.get(command.sessionId);
      if (joining !== undefined) {
        if (command.type === "session.detach") {
          joining.attach = undefined;
          joining.queued.length = 0;
          this.joinedSessions.delete(command.sessionId);
          this.peerAdmittedSessions.delete(command.sessionId);
          return true;
        }
        if (joining.attach === undefined || joining.queued.length >= 256) return false;
        joining.queued.push(command);
        return !this.keyAccessDenied;
      }
    }
    const sent = this.emitFrame(command);
    if (command.type === "session.detach") {
      this.joinedSessions.delete(command.sessionId);
      this.peerAdmittedSessions.delete(command.sessionId);
      this.leaveSession(socket, command.sessionId);
    }
    return sent;
  }

  private leaveSession(socket: RelaySocket, sessionId: string): void {
    // Membership ends with the connection. A queued leave could undo a newer join on the next one.
    const emit = socket.emitUnbuffered ?? socket.emit;
    emit.call(socket, "room", { type: "session.leave", sessionId });
  }

  /**
   * Bulk payload over the relay. The bytes ride base64 inside the existing sealed `RelayFrame`,
   * *not* as a raw binary frame, because two things in the path are string-typed and neither is
   * this package's to change: `RelayFrame.ciphertext` is `z.string()` and the relay re-validates
   * every frame it forwards (`packages/relay/src/live.ts`), and `@cadre/crypto`'s `secretboxSeal`
   * seals a UTF-8 string. The frame is carried byte-exactly; only the 2.6x saving is lost. The same
   * applies when the frame rides the WebRTC data channel, which carries this identical envelope.
   *
   * **False means nothing went out**, so a caller with a text encoding to fall back on should use
   * it. Since §7.13 that covers the frame refused for exceeding the relay's message ceiling with no
   * split available, not only the "no socket" case.
   */
  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean {
    if (!this.socket) return false;
    // Payloads >= 147,500 bytes are guaranteed to exceed 262,144 bytes after base64 + JSON +
    // secretbox MAC + base64 (> 262,312 bytes even with empty header fields), so chunk directly
    // from raw bytes to avoid one throwaway base64 + secretboxSeal + base64Decode cycle.
    if (!isTransportChunk(header) && payload.byteLength >= 147_500) {
      const chunks = chunkBinaryFrame(header, payload);
      if (chunks) {
        for (const chunk of chunks) {
          if (!this.emitFrame(chunk)) return false;
        }
        return true;
      }
    }
    return this.emitFrame(toBinaryEnvelope(header, payload));
  }

  onBinary(handler: (frame: BinaryFrameMessage) => void): () => void {
    this.binaryHandlers.add(handler);
    return () => this.binaryHandlers.delete(handler);
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** See {@link SessionTransport.onClose}. */
  onClose(handler: (info: TransportCloseInfo) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** See {@link SessionTransport.onReconnect}. */
  onReconnect(handler: () => void): () => void {
    this.reconnectHandlers.add(handler);
    return () => this.reconnectHandlers.delete(handler);
  }

  /**
   * See {@link SessionTransport.resume}.
   *
   * The relay socket probes itself; the data channel cannot be left to report its own state. A peer
   * connection that was open when the phone went to sleep can still say `open` after the network
   * under it changed (Wi-Fi to cellular) or the OS let it go, and `send` prefers it - so commands
   * would go into a channel that delivers nothing. It is torn down instead and re-established, and
   * until then every command takes the relay floor, which is known to work or about to be redialled.
   * Costing one renegotiation per resume is the price; a resume is rare, and a silently dead channel
   * is the alternative.
   */
  resume(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.resume?.();
    if (this.dataPath?.isOpen && !this.dataPathClosed) {
      this.dataPathAttempts = 0;
      this.restartDataPath(socket, 0);
      // The daemon sends events down the channel too, and a dead one swallowed them without a word.
      // The relay socket may never have dropped, so its own reconnect will not come: report one
      // here, and the subscriber re-attaches from the last event it holds, over the floor.
      this.notifyReconnect();
    }
  }

  private notifyReconnect(): void {
    for (const handler of [...this.reconnectHandlers]) {
      try {
        handler();
      } catch { /* a subscriber's problem, not this connection's */ }
    }
  }

  private announceClose(info: TransportCloseInfo): void {
    if (this.closeAnnounced) return;
    this.closeAnnounced = true;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(info);
      } catch { /* a subscriber's problem, not this connection's */ }
    }
  }

  async close(): Promise<void> {
    this.dataPathClosed = true;
    this.releaseConnection();
  }

  private releaseConnection(): void {
    this.closeAnnounced = true;
    const socket = this.socket;
    this.socket = undefined;
    this.cancelSetup?.();
    this.keyFetchGeneration += 1;
    this.dataPathGeneration += 1;
    this.loopbackReady = false;
    this.loopback?.close();
    this.loopback = undefined;
    this.loopbackOffer = undefined;
    if (this.dataPathTimer) clearTimeout(this.dataPathTimer);
    this.dataPathTimer = undefined;
    this.dataPath?.close();
    this.dataPath = undefined;
    this.reassembler.reset(); // half-assembled transfers must not outlive the transport
    const stranded = [...this.awaitingKey.values()].reduce((sum, entry) => sum + entry.commands.length, 0);
    this.awaitingKey.clear();
    if (stranded > 0) {
      (this.options.log ?? ((line: string) => console.error(line)))(
        `[cadre:relay] closing with ${stranded} command(s) still waiting on a session key: they were ` +
        "never sent. Whatever was typed has to be sent again.",
      );
    }
    socket?.disconnect();
    this.joiningSessions.clear();
    this.joinedSessions.clear();
  }

  /**
   * Which scope key seals this command, and which room it routes to.
   *
   * **A command with no `sessionId` is machine-scoped.** Read off the command rather than matched
   * against a list of names, because the list was wrong and silently so: it held `client.hello`,
   * `session.list` and `session.spawn`, and every *other* sessionless command fell through to
   * `{ scope: "session", sessionId: undefined }`. That lookup then misses `sessionKeys.get("")`,
   * and {@link emitFrame} returns having sent nothing — so the caller waits out its own deadline
   * with no frame on the wire and no line in any log. `fs.roots` over a relay was in that hole,
   * which is how browsing a machine from the desktop app produced
   * `ETIMEDOUT: fs.roots.result timed out for '<machineId>'`; so were the other seven `fs.*`
   * commands, `request.cancel`, and all of `project.*` and `worktree.*`.
   *
   * The relay requires this rule rather than merely permitting it: `RelayFrame.Room`
   * (`services/api/internal/relay/payloads.go`) refuses a session-scoped frame carrying no session
   * id as malformed, so such a frame had nowhere to be delivered even sealed.
   *
   * A `binary.frame` carries its routing in the header rather than at the top level, and a
   * headerless one is machine-scoped — the same rule, read one field further in.
   */
  private scopeOf(command: ClientCommandMsg): { scope: "machine" | "session"; sessionId?: string } {
    const sessionId = command.type === "binary.frame"
      ? command.header.sessionId
      : (command as { sessionId?: string }).sessionId;
    return sessionId === undefined ? { scope: "machine" } : { scope: "session", sessionId };
  }

  private keyRawFor(command: ClientCommandMsg): Uint8Array | undefined {
    const { scope, sessionId } = this.scopeOf(command);
    if (scope === "machine") return this.machineKeyRaw;
    const sessionKey = this.sessionKeysRaw.get(sessionId ?? "");
    if (sessionKey !== undefined) return sessionKey;
    return command.type === "session.attach" ? this.machineKeyRaw : undefined;
  }

  private sharedKeyForSender(senderPublicKey: string): Uint8Array | null {
    if (this.senderSharedKeys.has(senderPublicKey)) return this.senderSharedKeys.get(senderPublicKey) ?? null;
    const senderCurve = convertPublicKey(senderPublicKey);
    const ownSecret = this.ownCurveSecret ?? (this.ownCurveSecret = convertSecretKey(this.options.identity.secretKey));
    const shared = senderCurve === null ? null : boxBefore(senderCurve, ownSecret);
    if (this.senderSharedKeys.size >= 64) {
      const firstKey = this.senderSharedKeys.keys().next().value;
      if (firstKey !== undefined) this.senderSharedKeys.delete(firstKey);
    }
    this.senderSharedKeys.set(senderPublicKey, shared);
    return shared;
  }

  /**
   * Queue one session-scoped command behind its session's missing key. Bounded, because the wait is
   * one grant fetch: a caller that produced this many commands inside it is not the case this is
   * for, and the overflow is dropped - there is no key to seal it with.
   */
  private holdForKey(sessionId: string, command: ClientCommandMsg): void {
    const heldAt = this.grantClock;
    let entry = this.awaitingKey.get(sessionId);
    if (entry === undefined) {
      // Queued *before* the log line: a log callback is the caller's code, and one that closed this
      // client would otherwise find nothing held and leave this command attached to nothing.
      entry = { commands: [command], heldAt, overflowed: false };
      this.awaitingKey.set(sessionId, entry);
      (this.options.log ?? ((line: string) => console.error(line)))(
        `[cadre:relay] holding a ${command.type} command for machine=${this.options.machineId} ` +
        `session=${sessionId}: this client holds no session key yet. Re-fetching grants; it is sent ` +
        "when the key arrives.",
      );
      return;
    }
    if (entry.commands.length < MAX_AWAITING_KEY) {
      // Only for a command actually kept: a discarded overflow must not make the entry look younger
      // than the fetch that will settle it, or a steady overflow would owe fetches forever.
      entry.heldAt = heldAt;
      entry.commands.push(command);
      return;
    }
    if (!entry.overflowed) {
      entry.overflowed = true;
      (this.options.log ?? ((line: string) => console.error(line)))(
        `[cadre:relay] ${MAX_AWAITING_KEY} commands for session=${sessionId} are already waiting on ` +
        "its key; this one and any that follow before it arrives are dropped.",
      );
    }
  }

  /**
   * Send every command waiting on a key this client now holds, and settle the rest against the grant
   * fetch that `started` at that tick (`undefined` for a pushed grant, which settles nothing). A
   * session still keyless after a fetch that began *after* its newest command was held is dropped,
   * and said so; one held after the fetch began sets {@link refetchOwed}.
   */
  private releaseAwaiting(started?: number): void {
    this.refetchOwed = false;
    const log = this.options.log ?? ((line: string) => console.error(line));
    for (const [sessionId, entry] of [...this.awaitingKey]) {
      if (this.sessionKeys.has(sessionId)) {
        // Removed first, so the sends below take the ordinary path rather than queueing again.
        this.awaitingKey.delete(sessionId);
        let unsent = 0;
        for (const command of entry.commands) if (!this.emitFrame(command)) unsent += 1;
        if (unsent > 0) {
          log(
            `[cadre:relay] ${unsent} command(s) held for session=${sessionId}'s key did not leave: the ` +
            "relay connection went away while the key was being fetched. Whatever was typed has to be sent again.",
          );
        }
      } else if (started !== undefined && entry.heldAt < started) {
        this.awaitingKey.delete(sessionId);
        log(
          `[cadre:relay] dropped ${entry.commands.length} command(s) for machine=${this.options.machineId} ` +
          `session=${sessionId}: a re-fetch of the key grants found no key for that session. If this ` +
          "repeats, the grants the machine published cannot be opened by this device's identity, or the " +
          "session is not one this user may reach.",
        );
      } else if (started !== undefined) {
        this.refetchOwed = true;
      }
    }
  }

  /** False means nothing went out — see {@link sendBinary}, whose result this is. */
  private emitFrame(command: ClientCommandMsg, forceRelay = false): boolean {
    const socket = this.socket;
    if (!socket) return false;
    const { scope: frameScope, sessionId: waitingOn } = this.scopeOf(command);
    if (frameScope === "session" && waitingOn !== undefined && this.awaitingKey.has(waitingOn)) {
      // Behind what is already waiting, whether or not the key has landed since: order is the
      // user's, and the release sends them all.
      this.holdForKey(waitingOn, command);
      void this.refetchOnce();
      return true;
    }
    const key = this.keyRawFor(command);
    if (!key) {
      if (frameScope === "session" && waitingOn !== undefined && !this.keyAccessDenied) {
        this.holdForKey(waitingOn, command);
        void this.refetchOnce();
        return true;
      }
      void this.refetchOnce(); // key may have been granted since connect
      // Pre-§7.13 behaviour: a key still in flight is a race, not a refusal, so it keeps the
      // optimistic answer. A refusal the relay has already stated is not a race - see
      // {@link keyAccessDenied} - and saying "sent" for it is what made the failure invisible.
      return !this.keyAccessDenied;
    }
    // Serialized once and kept, because §7.14's split needs the same bytes: a second
    // `JSON.stringify` over a multi-MB command would be a second full-size string, on a path that
    // is already holding the sealed copy of it.
    const body = JSON.stringify(command);
    const sealed = secretboxSealRaw(body, key);
    const scope = frameScope;
    const sessionId = waitingOn;
    const frame = {
      type: "relay.frame", scope, machineId: this.options.machineId,
      ...(scope === "session" ? { sessionId } : {}),
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    };
    const dataPath = this.dataPath;
    const loopback = !forceRelay && this.loopbackReady
      && (sessionId === undefined || this.peerAdmittedSessions.has(sessionId)) ? this.loopback : undefined;
    const pathOpen = loopback !== undefined || (!forceRelay && dataPath?.isOpen === true);
    // §7.13: measured *before* a path is chosen. The floor has a ceiling too, and an unsplit frame
    // over it does not get dropped — the relay answers close 1009, taking every other session on
    // it with it. `frameMayExceed` keeps the ordinary frame off the `JSON.stringify` that only an
    // oversized one needs; see its comment for why its `false` can be trusted.
    if (pathOpen || frameMayExceed(frame)) {
      const wire = JSON.stringify(frame);
      if (exceedsMessageLimit(wire)) {
        if (this.sendChunked(command)) return true;
        // Against the *frame* budget, not the server's ceiling: the wire wraps this in
        // `{"type":"frame","data":…}`, so a frame measured against the ceiling itself would still
        // be refused. MAX_RELAY_FRAME_BYTES reserves 64 bytes for that framing and the envelope
        // costs 24, which `ws-envelope.test.ts` measures rather than assumes.
        if (exceedsMessageLimit(wire, MAX_RELAY_FRAME_BYTES)) {
          // §7.14: only here, where the alternative is the drop below. A text frame merely over the
          // data channel's 256 KiB still takes the floor whole, as it does today.
          if (this.sendChunkedText(command, body, sessionId)) return true;
          this.refuseOversized(command.type, wire.length);
          return false;
        }
      } else if (pathOpen) {
        try {
          if (loopback) {
            if (loopback.readyState !== WebSocket.OPEN || loopback.bufferedAmount > 2 * 1024 * 1024) {
              socket.emit("frame", frame);
              return true;
            }
            loopback.send(wire);
          } else dataPath?.send(wire);
          return true;
        } catch { /* raced send: fall through to the floor */ }
      }
    }
    socket.emit("frame", frame);
    return true;
  }

  private async startPreferredPath(socket: RelaySocket): Promise<void> {
    const attached = await this.tryScopedLoopback(socket);
    if (!attached && this.socket === socket && !this.dataPathClosed) await this.startDataPath(socket);
  }

  private tryScopedLoopback(relay: RelaySocket): Promise<boolean> {
    if (!this.machineKey || this.dataPathClosed || this.loopbackReady || this.loopbackOffer !== undefined || typeof WebSocket === "undefined") {
      return Promise.resolve(this.loopbackReady);
    }
    const id = globalThis.crypto.randomUUID();
    return new Promise((resolve) => {
      let ws: WebSocket | undefined;
      let phase: "waiting" | "proof" | "ready" = "waiting";
      const timeout = setTimeout(() => finish(false), 1_000);
      const finish = (ok: boolean) => {
        clearTimeout(timeout);
        if (this.loopbackOffer?.id === id) this.loopbackOffer = undefined;
        if (!ok) ws?.close();
        resolve(ok);
      };
      this.loopbackOffer = { id, accept: (port, secret) => {
        if (relay !== this.socket || this.dataPathClosed) { finish(false); return; }
        try { ws = new WebSocket(`ws://127.0.0.1:${port}`); } catch { finish(false); return; }
        this.loopback = ws;
        ws.onclose = () => {
          if (ws === this.loopback) {
            this.loopback = undefined;
            this.loopbackReady = false;
            if (phase === "ready" && !this.dataPathClosed) {
              if (this.options.scopedLoopback && this.socket === relay) void this.startPreferredPath(relay);
              else this.restartDataPath(relay, 0);
              this.notifyReconnect();
            }
          }
          finish(false);
        };
        ws.onerror = () => { finish(false); };
        ws.onmessage = ({ data }) => {
          if (typeof data !== "string" || !ws || ws !== this.loopback) return;
          try {
            if (phase === "waiting") {
              if (secretboxOpen(JSON.parse(data), secret) !== "cadre-loopback:hello:v1") { finish(false); return; }
              phase = "proof";
              ws.send(JSON.stringify(secretboxSeal("cadre-loopback:accept:v1", secret)));
            } else if (phase === "proof") {
              if (data !== "ready") { finish(false); return; }
              phase = "ready";
              this.loopbackReady = true;
              (this.options.log ?? (() => {}))("[cadre:loopback] scoped workspace path open");
              finish(true);
            } else this.onFrame(JSON.parse(data));
          } catch { if (phase !== "ready") finish(false); }
        };
      } };
      if (!this.emitFrame(toBinaryEnvelope({ type: "transport.loopback.offer", requestId: id }, new Uint8Array()), true)) {
        finish(false);
      }
    });
  }

  /**
   * Drop a frame that is over the relay's own ceiling and cannot be split (§7.13).
   *
   * Dropping is the *point*. Emitting it would make the relay close this connection with 1009,
   * which discards every other session's traffic in flight on it and costs a full redial — a
   * per-frame problem answered by a per-connection failure. Nothing here can make the oversized
   * frame arrive, so the choice is only whether losing it also loses everything beside it.
   *
   * Loud, because it is not a recoverable race like the other drops in this file: a caller is
   * waiting for a reply that is never coming, and the only evidence of why is this line.
   */
  private refuseOversized(what: string, bytes: number): void {
    const log = this.options.log ?? ((line: string) => console.error(line));
    log(
      `[cadre:relay] refused to send a ${bytes}-byte ${what} frame: over the ` +
      `${MAX_RELAY_FRAME_BYTES}-byte relay frame budget and not splittable. Dropped ` +
      `rather than sent, because the relay answers an oversized packet by closing the socket.`,
    );
  }

  /**
   * A bulk payload too large for one message, split into `transport.chunk` frames (§7.11).
   *
   * Only a binary frame can be split — a text command has no reassembly defined for it — and only
   * once: a chunk is itself a `binary.frame`, so re-entering here would recurse. `emitFrame` per
   * chunk rather than a direct `dataPath.send` so each piece keeps the *whole* send policy,
   * including the fall-through to the socket floor if the channel dies halfway. The receiver
   * reassembles by group id whichever path each chunk took, so a split transfer is not spoiled by
   * finishing on the floor.
   *
   * False means nothing was sent and the caller must use the floor — which since §7.13 means the
   * floor's own ceiling then decides, rather than the frame going out regardless.
   */
  private sendChunked(command: ClientCommandMsg): boolean {
    if (command.type !== "binary.frame" || isTransportChunk(command.header)) return false;
    const payload = base64Decode(command.payloadB64);
    if (!payload) return false;
    const chunks = chunkBinaryFrame(command.header, payload);
    if (!chunks) return false;
    for (const chunk of chunks) this.emitFrame(chunk);
    return true;
  }

  /**
   * A **text** command over the relay's frame budget, split into the same carriers (§7.14).
   *
   * The one command this must refuse to split is a `binary.frame`: {@link sendChunked} has already
   * declined it — it is a `transport.chunk`, or its base64 is unusable — and wrapping a chunk in a
   * text carrier would be the nesting the reassembler exists to refuse, by another route.
   *
   * The routing scope goes on the carriers, not just the outer frame, because each chunk is sealed
   * and routed on its own: `scopeOf` decides both from the header it finds there.
   *
   * False means nothing went out and the caller drops the command, as it did before this existed.
   */
  private sendChunkedText(command: ClientCommandMsg, body: string, sessionId?: string): boolean {
    if (command.type === "binary.frame") return false;
    const chunks = chunkTextFrame(body, { machineId: this.options.machineId, sessionId });
    if (!chunks) return false;
    for (const chunk of chunks) this.emitFrame(chunk);
    return true;
  }

  /** 4b: best-effort - any failure (no /ice-servers, peer ctor throws) leaves the socket floor. */
  private async startDataPath(socket: RelaySocket): Promise<void> {
    const peerFactory = this.options.peerFactory;
    if (!peerFactory || this.dataPathClosed || this.socket !== socket) return;
    const generation = ++this.dataPathGeneration;
    const isCurrent = () => !this.dataPathClosed && socket === this.socket && generation === this.dataPathGeneration;
    let iceServers: IceServer[] = [];
    try {
      const fetchImpl = this.options.fetchImpl ?? fetch;
      const readIce = (token: string) => fetchImpl(`${this.options.relayUrl}/ice-servers`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const token = await this.credentials.get();
      if (!isCurrent()) return;
      let res = await readIce(token);
      // This route admits any verified principal. Unlike /keys, a 401 here cannot be a machine
      // permission denial, so re-authenticating once is meaningful.
      if (res.status === 401 && isCurrent()) {
        this.credentials.invalidate(token);
        const replacement = await this.credentials.get();
        if (!isCurrent()) return;
        res = await readIce(replacement);
        if (res.status === 401 && isCurrent()) this.credentials.invalidate(replacement);
      }
      if (res.ok) iceServers = ((await res.json()) as IceServersResponse).iceServers;
    } catch { /* no ICE servers: host candidates only (LAN/loopback still works) */ }
    if (!isCurrent()) return;
    const path = new WebRTCDataPath({
      role: "offerer",
      machineId: this.options.machineId,
      peerId: globalThis.crypto.randomUUID(),
      iceServers,
      relayOnly: this.options.relayOnly,
      peerFactory,
      signaling: {
        sendSignal: (msg) => { if (isCurrent()) socket.emit("signal", msg); },
        onSignal: (cb) => {
          const handler = (raw: unknown) => {
            const parsed = SignalMessage.safeParse(raw);
            if (parsed.success) cb(parsed.data);
          };
          socket.on("signal", handler);
          return () => { socket.off("signal", handler); };
        },
      },
    });
    path.onFrame((data) => {
      if (!isCurrent() || this.dataPath !== path) return;
      try { this.onFrame(JSON.parse(data)); } catch { /* malformed channel payload: drop */ }
    });
    const log = this.options.log ?? ((line: string) => console.error(line));
    path.onStateChange((state) => {
      if (!isCurrent() || this.dataPath !== path) return;
      if (state === "open") {
        this.dataPathAttempts = 0;
        const pair = path.selectedCandidatePair();
        log(`[cadre:webrtc] data path open path=${path.activePath()}${pair ? ` pairLocal=${pair.local} pairRemote=${pair.remote}` : ""}`);
      } else if (state === "closed" || state === "failed") {
        const delay = this.nextRetryDelay();
        log(`[cadre:webrtc] data path ${state}, on relay-socket floor (retry in ${delay}ms)`);
        this.restartDataPath(socket, delay);
      }
    });
    this.dataPath = path;
    try {
      await path.start();
      if (!isCurrent()) {
        path.close();
        return;
      }
    } catch {
      if (isCurrent()) this.restartDataPath(socket, this.nextRetryDelay());
      else path.close();
    }
  }

  private nextRetryDelay(): number {
    const base = this.options.dataPathRetry?.baseMs ?? 1000;
    const max = this.options.dataPathRetry?.maxMs ?? 30000;
    const delay = Math.min(base * 2 ** this.dataPathAttempts, max);
    this.dataPathAttempts += 1;
    return delay;
  }

  /** Schedule a single fresh establish attempt (new peerId - paths are single-use). */
  private restartDataPath(socket: RelaySocket, delayMs: number): void {
    if (this.dataPathClosed || this.socket !== socket) return;
    this.dataPathGeneration += 1;
    const path = this.dataPath;
    this.dataPath = undefined;
    if (this.dataPathTimer) clearTimeout(this.dataPathTimer);
    path?.close();
    if (this.dataPathClosed || this.socket !== socket) return;
    this.dataPathTimer = setTimeout(() => {
      this.dataPathTimer = undefined;
      void this.startDataPath(socket);
    }, delayMs);
  }

  private onFrame(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const r = raw as Record<string, unknown>;
    if (r["type"] !== "relay.frame" || r["machineId"] !== this.options.machineId) return;
    const scope = r["scope"];
    if (scope !== "machine" && scope !== "session") return;
    const sessionId = r["sessionId"];
    if (scope === "session") {
      if (typeof sessionId !== "string" || sessionId.length === 0) return;
    } else if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length === 0)) {
      return;
    }
    const nonce = r["nonce"];
    const ciphertext = r["ciphertext"];
    if (typeof nonce !== "string" || nonce.length === 0 || typeof ciphertext !== "string" || ciphertext.length === 0) return;
    const senderUserId = r["senderUserId"];
    if (senderUserId !== undefined && (typeof senderUserId !== "string" || senderUserId.length === 0)) return;
    const targetUserId = r["targetUserId"];
    if (targetUserId !== undefined && (typeof targetUserId !== "string" || targetUserId.length === 0)) return;
    const key = scope === "machine" ? this.machineKeyRaw : this.sessionKeysRaw.get(sessionId as string);
    if (!key) {
      void this.refetchOnce();
      return; // dropped - the daemon's grant may still be in flight
    }
    const sealed = { nonce, ciphertext };
    const previous = scope === "machine" ? this.previousMachineKeyRaw : this.previousSessionKeysRaw.get(sessionId as string);
    const plain = secretboxOpenRaw(sealed, key) ?? (previous === undefined ? null : secretboxOpenRaw(sealed, previous));
    if (plain === null) {
      // A key that does not open the frame is most likely a key the machine has rotated since the
      // grant this client holds (issue #870: every revocation rotates). Re-fetched once per scope
      // per key change; this frame is lost, the next one is not.
      const scopeKey = `${scope}:${typeof sessionId === "string" ? sessionId : ""}`;
      if (!this.unopenableRefetched.has(scopeKey)) {
        this.unopenableRefetched.add(scopeKey);
        // A fetch that failed recovered nothing, so the scope may ask again on its next frame; one
        // that succeeded keeps the mark until a *different* key arrives (see acceptGrant).
        void this.refetchOnce().then((ok) => {
          if (!ok) this.unopenableRefetched.delete(scopeKey);
        });
      }
      return;
    }
    const event = decodeDaemonFrame(plain);
    if (!event) return;
    if (event.type === "binary.frame") {
      const binary = fromBinaryEnvelope(event);
      if (!binary) return;
      // A frame that was never split passes straight through; a chunk is held until its group is
      // whole, then dispatched as the frame it was before the transport divided it (§7.11).
      const complete = this.reassembler.accept(binary);
      if (!complete) return;
      if (complete.header.type === "transport.loopback.result") {
        const offer = this.loopbackOffer;
        if (!offer || offer.id !== complete.header.requestId) return;
        try {
          const { port, secret } = JSON.parse(new TextDecoder().decode(complete.payload));
          if (Number.isInteger(port) && port > 0 && port <= 65535 && typeof secret === "string") {
            this.loopbackOffer = undefined;
            offer.accept(port, secret);
          }
        } catch { /* Malformed offer: time out onto the existing relay path. */ }
        return;
      }
      if (complete.header.type === "transport.peer.admitted") {
        const sessionId = complete.header.sessionId;
        if (sessionId !== undefined && this.joinedSessions.has(sessionId)) this.peerAdmittedSessions.add(sessionId);
        return;
      }
      // §7.14: a group that rebuilds into a text wrapper is a message, not a payload. It is
      // re-validated here exactly as an ordinary frame is — the bytes came from the same untrusted
      // place — and a `binary.frame` inside one is refused rather than unwrapped, so a text carrier
      // cannot be used to smuggle a second layer past the never-nested rule.
      if (isTransportText(complete.header)) {
        const text = textFromFrame(complete);
        if (text === null) return;
        const inner = decodeDaemonFrame(text);
        if (!inner || inner.type === "binary.frame") return;
        for (const handler of this.handlers) handler(inner);
        return;
      }
      for (const handler of this.binaryHandlers) handler(complete);
      return;
    }
    for (const handler of this.handlers) handler(event);
  }

  /**
   * Returns whether a key was installed from this grant. `fetched` marks a row from a REST fetch,
   * which may be stale: one carrying exactly the key its scope's current key replaced is a rollback
   * and is ignored (issue #870).
   */
  private acceptGrant(grant: KeyGrant, fetched = false, relayKey: RelayKeyAnswer = this.relayKey): boolean {
    // Another machine's grant, or one for somebody else: never this client's to open, pin or
    // install. `key.grant` is pushed to the grantee's user room, which every one of their machine
    // transports shares, so this is the ordinary case for a fan-out rather than a hostile one --
    // and without it one machine's key would be pinned, and its session keys filed, under another.
    if (grant.machineId !== this.options.machineId || grant.granteeUserId !== this.options.identity.userId) return false;
    const explicit = this.options.pinnedMachinePublicKey;
    const pinned = explicit ?? this.options.machineKeyPins?.get(this.options.machineId);
    const shared = this.sharedKeyForSender(grant.senderPublicKey);
    const key = shared === null ? null : boxOpenAfter({ ciphertext: grant.boxedKey, nonce: grant.nonce }, shared);
    // A key the relay re-sealed (issue #980): accepted only when `allowRelayKey !== false`
    // (trusted workspaces). In a private workspace (#981), relay-sealed grants are NEVER accepted
    // — even on first use before a machine pin exists — and must never be TOFU-pinned.
    const matchesRelayKey = relayKey.state === "held" && grant.senderPublicKey === relayKey.publicKey;
    if (this.options.allowRelayKey === false && matchesRelayKey) {
      if (pinned !== undefined && key !== null) this.reportPinMismatch(grant, pinned);
      return false;
    }
    const relaySealed = this.options.allowRelayKey !== false && matchesRelayKey;
    if (pinned !== undefined && grant.senderPublicKey !== pinned && !relaySealed) {
      // A row that does not open was never addressed to this identity -- the fork dialog's own
      // deposit, sealed *to* the machine, or another device's box (#180) -- and is dropped as
      // quietly as any other. One that opens is a key sealed to us by somebody other than the
      // machine we trust: a substitution, or a wrong pin. Not recoverable by retrying, so loud.
      if (key !== null) this.reportPinMismatch(grant, pinned);
      return false;
    }
    if (key === null) return false;
    // Trust on first use (issue #876): the first sender whose grant opens is the machine's key --
    // unless another tab or process established a different one first, which then wins.
    if (!relaySealed && pinned === undefined && this.options.machineKeyPins !== undefined) {
      // Nothing is pinned on an indeterminate relay answer: the sender might be the relay's key,
      // and pinning it as the machine's would outlive every later withdrawal. The next fetch asks
      // again.
      if (relayKey.state === "unknown") return false;
      const trusted = this.options.machineKeyPins.trust(this.options.machineId, grant.senderPublicKey);
      if (trusted !== grant.senderPublicKey) {
        this.reportPinMismatch(grant, trusted);
        return false;
      }
    }
    if (fetched) {
      const previous = grant.scope === "machine" ? this.previousMachineKey : this.previousSessionKeys.get(grant.sessionId ?? "");
      if (previous !== undefined && key === previous) return false;
    }
    let keyRaw: Uint8Array;
    try {
      keyRaw = b64decode(key);
    } catch {
      return false;
    }
    if (keyRaw.length !== 32) return false;
    if (grant.scope === "machine") {
      if (this.machineKey !== undefined && this.machineKey !== key) {
        this.previousMachineKey = this.machineKey;
        this.previousMachineKeyRaw = this.machineKeyRaw;
        this.unopenableRefetched.delete("machine:");
      }
      this.machineKey = key;
      this.machineKeyRaw = keyRaw;
    } else if (grant.sessionId) {
      const held = this.sessionKeys.get(grant.sessionId);
      if (held !== undefined && held !== key) {
        this.previousSessionKeys.set(grant.sessionId, held);
        const heldRaw = this.sessionKeysRaw.get(grant.sessionId);
        if (heldRaw !== undefined) this.previousSessionKeysRaw.set(grant.sessionId, heldRaw);
        this.unopenableRefetched.delete(`session:${grant.sessionId}`);
      }
      this.sessionKeys.set(grant.sessionId, key);
      this.sessionKeysRaw.set(grant.sessionId, keyRaw);
    } else return false;
    // Held a key: whatever was said about not having one is no longer true. Announced from here
    // rather than from the fetch so that a grant pushed over the socket counts too - it is the
    // other way a refusal ends, and the commonest one, since sharing a machine deposits a grant
    // that the relay pushes straight out.
    /*
     * The machine key, specifically, and not any key at all.
     *
     * A session-scoped grant can arrive over the socket for a session shared with this user while
     * the *machine* is still not shared - `machineKey` stays absent, every machine-scoped command
     * goes on being dropped, and the notice saying so is still true. Announcing on any grant took
     * it down anyway.
     */
    if (!this.machineKey) return true;
    this.keyAccessRefusal = undefined;
    this.keyAccessDenied = false;
    if (this.keyAccessAnnounced) return true;
    this.keyAccessAnnounced = true;
    this.options.onKeyAccessRestored?.(this.options.machineId);
    return true;
  }

  /**
   * `GET /machines/{id}/relay-key`. `held` names the relay's re-seal key; `absent` is the relay's
   * explicit `{"held": false}`, or a 404 from a relay too old to have the route (which therefore
   * re-seals nothing); everything else -- a transport error, a 5xx, a refusal, a body that does not
   * say -- is `unknown`.
   */
  private async fetchRelayKey(): Promise<RelayKeyAnswer> {
    // Once a machine key is pinned in a private workspace, never consult `/relay-key`: every
    // grant must match the pin directly. When unpinned (first use), still probe `/relay-key` so
    // an advertised relay key on a downgraded workspace is refused rather than TOFU-pinned (#981).
    const hasPin = this.options.pinnedMachinePublicKey !== undefined
      || this.options.machineKeyPins?.get(this.options.machineId) !== undefined;
    if (this.options.allowRelayKey === false && hasPin) return { state: "absent" };
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`${this.options.relayUrl}/machines/${encodeURIComponent(this.options.machineId)}/relay-key`, {
        headers: { authorization: `Bearer ${await this.credentials.get()}` },
      });
      if (res.status === 404) return { state: "absent" };
      if (!res.ok) return { state: "unknown" };
      const body = (await res.json()) as { held?: unknown; publicKey?: unknown };
      if (body.held === false) return { state: "absent" };
      if (body.held === true && typeof body.publicKey === "string" && body.publicKey.length > 0) {
        return { state: "held", publicKey: body.publicKey };
      }
      return { state: "unknown" };
    } catch {
      return { state: "unknown" };
    }
  }

  /** A grant from a key other than the pinned one: logged every time, announced once per key. */
  private reportPinMismatch(grant: KeyGrant, pinned: string): void {
    const log = this.options.log ?? ((line: string) => console.error(line));
    log(
      `[cadre:relay] refused a ${grant.scope} key grant for machine=${grant.machineId}` +
      `${grant.sessionId ? ` session=${grant.sessionId}` : ""}: it is sealed by a key this client has ` +
      `not pinned. Either the pinned machine key is wrong or the relay substituted its own.`,
    );
    if (this.reportedKeyChanges.has(grant.senderPublicKey)) return;
    this.reportedKeyChanges.add(grant.senderPublicKey);
    this.options.onMachineKeyChanged?.({ machineId: grant.machineId, pinned, offered: grant.senderPublicKey });
  }

  /**
   * Say a key-grant refusal once, through the log and the app's seam both.
   *
   * The log is unconditional and the callback is de-duplicated: a support line wants every attempt,
   * a person wants one sentence.
   */
  private reportKeyAccessFailure(failure: KeyAccessFailure, generation: number): void {
    const log = this.options.log ?? ((line: string) => console.error(line));
    log(
      `[cadre:relay] no key grants for machine=${failure.machineId}: ${failure.reason}. ` +
      (failure.permanent
        ? "Nothing on this machine can be read until its owner shares it with this user - "
          + "retrying will keep getting the same answer."
        : "Frames stay undecryptable until this succeeds; it is retried on the next miss."),
    );
    // Keep superseded failures in the log without changing delivery or notification state.
    if (generation !== this.keyFetchGeneration) return;
    this.keyAccessDenied = failure.permanent;
    const signature = `${failure.status ?? "none"}:${failure.reason}`;
    // Re-armed, so the recovery after this failure is announced even though an earlier one was.
    this.keyAccessAnnounced = false;
    if (this.keyAccessRefusal === signature) return;
    this.keyAccessRefusal = signature;
    this.options.onKeyAccessFailure?.(failure);
  }

  /**
   * Resolves `true` when the relay answered with a readable list, whatever it contained.
   *
   * However it ends - a list, a refusal, a throw - the commands waiting on a session key are settled
   * against it; see {@link releaseAwaiting}. A failure counts as a fetch that found nothing: treating
   * it as "not answered yet" would re-fetch at once, and against a relay that keeps failing that is
   * a loop.
   */
  private async fetchGrants(): Promise<boolean> {
    const socket = this.socket;
    const started = this.grantClock + 1;
    try {
      return await this.fetchGrantsOnce();
    } finally {
      if (this.socket === socket) {
        this.releaseAwaiting(started);
        // A connect or reconnect fetch has no loop of its own to honour that; a re-fetch does.
        if (this.refetchOwed && this.refetching === undefined) void this.refetchOnce();
      }
    }
  }

  private async fetchGrantsOnce(): Promise<boolean> {
    const socket = this.socket;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const machineId = this.options.machineId;
    // Claimed on entry, so every later `reportKeyAccessFailure` from this call can be recognised as
    // this call's. See {@link keyFetchGeneration}.
    const generation = ++this.keyFetchGeneration;
    const started = ++this.grantClock;
    /*
     * A throw still escapes, as it always has: `connect` awaits this call, so a relay that cannot
     * be reached at all keeps failing the connection outright rather than leaving a live-looking
     * transport that can decrypt nothing. Only the *answered* refusals below are reported instead
     * of thrown - see {@link KeyAccessFailure} for why the relay means them.
     */
    let token: string;
    try {
      token = await this.credentials.get();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.reportKeyAccessFailure({ machineId, reason, permanent: false }, generation);
      throw error;
    }
    // Start `/keys` before `/relay-key` in the same tick so both HTTP requests run in parallel
    // (saving 1 full RTT on every connect/refetch) while preserving `/keys`-first call ordering
    // and reading current shared credentials for `/relay-key`.
    let keysPromise: ReturnType<typeof fetchImpl>;
    try {
      keysPromise = fetchImpl(`${this.options.relayUrl}/machines/${encodeURIComponent(machineId)}/keys`, {
        headers: { authorization: `Bearer ${token}` },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.reportKeyAccessFailure({ machineId, reason, permanent: false }, generation);
      throw error;
    }
    const relayKeyPromise = this.fetchRelayKey();
    let res: Awaited<ReturnType<typeof fetchImpl>>;
    try {
      res = await keysPromise;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.reportKeyAccessFailure({ machineId, reason, permanent: false }, generation);
      throw error;
    }
    if (!res.ok) {
      // The bug this replaces was `if (!res.ok) return;`. It made a refusal indistinguishable from
      // a machine that had simply granted nothing yet: no key, so `emitFrame` discards every
      // outbound command while reporting success and `onFrame` drops every inbound one, and the
      // app sits there connected, empty, and silent.
      this.reportKeyAccessFailure({
        machineId,
        status: res.status,
        reason: `the relay refused the key grants (${res.status})`,
        permanent: res.status === 401 || res.status === 403,
      }, generation);
      return false;
    }
    let grants: unknown[];
    try {
      grants = (await res.json()) as unknown[];
    } catch (error) {
      // A 200 whose body cannot be read leaves exactly the same client - no key, every frame
      // dropped - as a 401 does, so it gets the same treatment rather than the silence it had.
      const reason = error instanceof Error ? error.message : String(error);
      this.reportKeyAccessFailure({
        machineId, status: res.status, reason: `the key grants could not be read: ${reason}`, permanent: false,
      }, generation);
      return false;
    }
    if (!Array.isArray(grants)) {
      // Iterating a non-array threw *below* the parse guard, and every caller but `connect` voids
      // this - so the shape the relay is least likely to send was the one failure that stayed silent.
      this.reportKeyAccessFailure({
        machineId, status: res.status, reason: "the key grants were not a list", permanent: false,
      }, generation);
      return false;
    }
    // Learned before the grants are applied, and this batch is judged against *this* answer. The
    // shared field takes it only while this is still the newest fetch.
    const relayKey = await relayKeyPromise;
    if (this.socket !== socket) return false;
    if (generation === this.keyFetchGeneration) this.relayKey = relayKey;
    for (const raw of grants) {
      const parsed = KeyGrant.safeParse(raw);
      if (!parsed.success) continue;
      // A push for this scope landed after this fetch began: the push is newer. See appliedAt.
      if ((this.appliedAt.get(scopeOf(parsed.data)) ?? 0) > started) continue;
      this.acceptGrant(parsed.data, true, relayKey);
    }
    /*
     * A 200 is not the same thing as a key.
     *
     * `[]` is what the relay sends a *permitted* user before anyone has deposited a grant, and a
     * grant that fails `safeParse` or cannot be unsealed leaves just as little behind. Each of those
     * ends in the identical client - connected, holding nothing, dropping every frame in both
     * directions - so each gets said out loud rather than only the statuses that were easy to spot.
     * Transient, because unlike a 401 this one does end the moment a grant lands.
     */
    if (this.machineKey === undefined) {
      this.reportKeyAccessFailure({
        machineId,
        status: res.status,
        reason: grants.length === 0
          ? "the relay released no key grants for this machine"
          : `the relay released ${grants.length} key grant(s), none of them usable for this machine`,
        permanent: false,
      }, generation);
    }
    return true;
  }

  private async refetchOnce(): Promise<boolean> {
    // An overlapping miss shares the fetch already in flight, and its answer.
    if (this.refetching) return this.refetching;
    this.refetching = this.refetchNow();
    return this.refetching;
  }

  private async refetchNow(): Promise<boolean> {
    try {
      let answered: boolean;
      // Again while a command waiting on a key was held after the last fetch began: that fetch cannot
      // have seen a grant published after it, so its "no key" is not an answer for that command.
      do answered = await this.fetchGrants(); while (this.refetchOwed);
      return answered;
    } catch {
      // Swallowed *here only*: every caller of this one `void`s it, so a rethrow becomes an
      // unhandled rejection rather than anything a user or a caller can act on. It has already been
      // reported by `fetchGrants`, and the next miss tries again.
      return false;
    } finally {
      // allow another refetch after this one settles (one-shot per miss burst)
      this.refetching = undefined;
      // Whatever is still held gets a fetch of its own: commands a thrown fetch could not settle, and
      // any held between the last fetch settling and this line - they found a fetch "in flight" and
      // started none. Bounded: the next fetch starts after them, so its answer settles them.
      if (this.awaitingKey.size > 0) void this.refetchOnce();
    }
  }
}

/**
 * How many session-scoped commands may wait on one session's key. The wait is one grant fetch, so
 * this is a ceiling on a burst rather than a queue depth. Kept in step with `relay_transport.rs`'s
 * `MAX_HELD_FRAMES`.
 */
const MAX_AWAITING_KEY = 256;

/** A grant's scope as the push/fetch ordering keys it: the scope, and the session for a session key. */
function scopeOf(grant: KeyGrant): string {
  return `${grant.scope}:${grant.sessionId ?? ""}`;
}
