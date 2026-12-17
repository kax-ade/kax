import { z } from "./zod.js";

import { MachineCapabilitiesField, MachineModelsField } from "./binding.js";
import { PathStyleField } from "./paths.js";
import { PresenceViewer, SessionState, stateFromLegacyClass } from "./events.js";
import { MachineId, SessionId, Timestamp, UserId, Vendor, WorkspaceTrustMode } from "./primitives.js";

// ---- auth (REST) ----
export const PrincipalKind = z.enum(["user", "machine"]);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

export const AuthChallengeRequest = z.object({ publicKey: z.string().min(1) });
export type AuthChallengeRequest = z.infer<typeof AuthChallengeRequest>;

export const AuthChallengeResponse = z.object({ challengeId: z.string(), nonce: z.string() });
export type AuthChallengeResponse = z.infer<typeof AuthChallengeResponse>;

export const AuthVerifyRequest = z.object({ challengeId: z.string(), signature: z.string() });
export type AuthVerifyRequest = z.infer<typeof AuthVerifyRequest>;

export const AuthVerifyResponse = z.object({
  token: z.string(),
  principal: z.object({ kind: PrincipalKind, id: z.string() }),
});
export type AuthVerifyResponse = z.infer<typeof AuthVerifyResponse>;

// ---- enrollment (REST) ----
export const InviteKind = z.enum(["user", "machine"]);
export type InviteKind = z.infer<typeof InviteKind>;

export const InviteCreateRequest = z.object({ kind: InviteKind });
export type InviteCreateRequest = z.infer<typeof InviteCreateRequest>;

export const InviteCreateResponse = z.object({
  code: z.string(),
  kind: InviteKind,
  expiresAt: Timestamp,
});
export type InviteCreateResponse = z.infer<typeof InviteCreateResponse>;

export const EnrollUserRequest = z.object({
  code: z.string(),
  publicKey: z.string().min(1),
  displayName: z.string().min(1),
});
export type EnrollUserRequest = z.infer<typeof EnrollUserRequest>;

export const EnrollMachineRequest = z.object({
  code: z.string(),
  publicKey: z.string().min(1),
  name: z.string().min(1),
});
export type EnrollMachineRequest = z.infer<typeof EnrollMachineRequest>;

// ---- registry (REST reads + socket events) ----
export const MachineInfo = z.object({
  machineId: MachineId,
  /**
   * What to call this machine: the workspace's own name for it when one has been set, otherwise
   * {@link MachineInfo.defaultName}. The relay resolves the fallback so that every reader agrees;
   * a client that computed it itself would be a second answer to a question with one right one.
   */
  name: z.string(),
  /**
   * The name this machine's daemon advertises for itself, which every workspace that has not
   * renamed it follows. Absent means the relay predates the field; readers fall back to `name`.
   *
   * **Not `.min(1)`, deliberately.** An empty one is unreachable -- the relay sends the `name`
   * column and nothing writes it blank -- and refusing it here would be the expensive way to be
   * right: a client drops a `MachineInfo` that fails to parse, so the machine would disappear from
   * the roster rather than render one empty parenthetical. Readers treat blank as absent.
   */
  defaultName: z.string().optional(),
  /**
   * Whether `name` is this workspace's own choice rather than {@link MachineInfo.defaultName}.
   * Absent means the relay predates the field, which readers must treat as "not overridden" --
   * the same thing they saw before a rename was possible at all.
   */
  nameOverridden: z.boolean().optional(),
  online: z.boolean(),
  lastSeenAt: Timestamp,
  /**
   * Who owns this machine, and what to call them.
   *
   * **Not the same disclosure as {@link MachineOwnerResponse}**, which is owner-only because it
   * serves *key material* — the identity a daemon seals grants to. This pair is a name and an id,
   * and it travels to exactly the principals who already receive the row at all: the relay only
   * builds a `MachineInfo` for somebody the ownership/share/workspace disjunction admits
   * (`ListMachinesForUser`). Telling a person who can read a machine's sessions whose sessions
   * they are is strictly less than it has already told them.
   *
   * It exists because a **mirrored** session records no author. The vendor transcript files carry
   * no identity for whoever typed, and KAX sharing is relay-level — a grantee gets `fs.*` and
   * session access, never a shell — so the human at that machine's keyboard is its owner. This is
   * what lets a reader see whose words they are instead of a placeholder. See
   * `packages/client/src/components/transcript/viewer.tsx`.
   *
   * Both optional, and for different reasons. `ownerUserId` is absent on a relay that predates the
   * field (readers must not treat that as "unowned"); `ownerName` is *additionally* absent whenever
   * the relay could not resolve the name — an owner row that has since been deleted — because a
   * roster that failed to load over one missing display name would be the worse outcome.
   */
  ownerUserId: UserId.optional(),
  ownerName: z.string().optional(),
  capabilities: z.array(Vendor).default([]),
  /** The `(vendor, mode)` refinement of `capabilities`. See {@link MachineCapability}. */
  adapters: MachineCapabilitiesField,
  /**
   * The models this machine advertises, copied verbatim from its `uplink.hello`. Absent means the
   * machine did not say — a daemon older than the field, or one that has not launched a session of
   * the vendor yet. See {@link MachineModelsField}.
   */
  models: MachineModelsField,
  /**
   * How to read this machine's paths — the field a client needs before it can address a single file
   * on it. Absent means the machine's uplink did not say (a daemon older than the field, or one the
   * relay heard from before it advertised); readers answer that case with {@link usesWindowsPaths},
   * never with their own platform. See {@link PathStyle}.
   */
  pathStyle: PathStyleField,
});
export type MachineInfo = z.infer<typeof MachineInfo>;

export const RegistrySessionStatus = z.enum(["running", "ended", "error"]);
export type RegistrySessionStatus = z.infer<typeof RegistrySessionStatus>;

export const RegistrySession = z.preprocess(
  // A daemon older than the liveness model reports only `class`; map it rather than dropping the
  // row. Design §8 — and note the mapping runs on `status`, the only liveness such a daemon sends.
  (value) => {
    if (typeof value !== "object" || value === null) return value;
    const row = value as Record<string, unknown>;
    if (row.state !== undefined || row.class === undefined) return value;
    const { class: legacy, ...rest } = row;
    return {
      ...rest,
      state: stateFromLegacyClass(
        legacy === "human-started" || legacy === "app-managed" ? legacy : undefined,
        RegistrySessionStatus.safeParse(row.status).data,
      ),
    };
  },
  z.object({
    sessionId: SessionId,
    machineId: MachineId,
    /**
     * What executes the session on its own machine (§7): the relay carries the *state*, not the
     * origin, so a viewer on another machine learns whether it may write without a second hop.
     *
     * Defaulted to `dead`. The design's requirement is that a machine which does not report a state
     * is **not assumed alive**, and `dead` satisfies that as squarely as `occupied` did — without
     * the cost that made `occupied` the wrong half of the choice everywhere else: it blocks the user
     * with no recourse, and here it would do so for every session on any machine running a daemon
     * older than this field.
     *
     * What makes it safe is that this index is *coarse by construction*. The relay stores an opaque
     * blob for everything else and never decrypts it, so this value is a routing hint, not an
     * authority. Acting on it means asking the session's own daemon to awaken it, and that daemon
     * derives liveness from the vendor registry on the machine where the process would actually be —
     * so a wrong guess here is corrected by the only party that can see the truth, at the moment it
     * matters, rather than being frozen into a permanent refusal by a relay that cannot know.
     */
    state: SessionState.default("dead"),
    status: RegistrySessionStatus,
    encryptedMeta: z.string(), // opaque blob; relay never decrypts
    updatedAt: Timestamp,
  }),
);
export type RegistrySession = z.infer<typeof RegistrySession>;

export const RegistryMachineOnline = z.object({ type: z.literal("registry.machine.online"), machine: MachineInfo });
export const RegistryMachineOffline = z.object({ type: z.literal("registry.machine.offline"), machineId: MachineId });
/**
 * A machine's row changed without its liveness changing -- today, only its name.
 *
 * Separate from {@link RegistryMachineOnline} because that event asserts `online: true` as part of
 * its meaning, and a rename says nothing about whether the machine is up. `machine.online` here is
 * the machine's real current state.
 */
export const RegistryMachineUpdated = z.object({ type: z.literal("registry.machine.updated"), machine: MachineInfo });
export const RegistrySessionUpsert = z.object({ type: z.literal("registry.session.upsert"), session: RegistrySession });
export const RegistrySessionRemoved = z.object({ type: z.literal("registry.session.removed"), sessionId: SessionId });

// ---- presence (0c) ----
export const UplinkPresence = z.object({
  type: z.literal("uplink.presence"),
  sessionId: SessionId,
  viewers: z.array(PresenceViewer), // daemon-local viewers only (loop guard lives daemon-side)
});
export type UplinkPresence = z.infer<typeof UplinkPresence>;

// ---- @-mentions (phase 2) ----

/**
 * One session's outstanding @-mention counts, on their way **up** to the relay.
 *
 * `pending` is complete for the session -- anybody absent is owed nothing -- which is what lets the
 * relay *replace* its rows rather than merge them, and therefore what makes a cleared badge clear.
 * The cost of that completeness is that a daemon whose counters are empty for the wrong reason would
 * wipe the durable state, which is why the relay seeds a reconnecting uplink from what it holds
 * before believing anything it writes. See `docs/superpowers/specs/2026-08-27-at-mentions-design.md`.
 *
 * An **empty map is meaningful and must be sent**: it is how every badge in a session is told to
 * clear. Only an absent `pending` means "this build has nothing to say about mentions".
 */
export const UplinkMentionState = z.object({
  type: z.literal("uplink.mention.state"),
  sessionId: SessionId,
  /** `userId` -> unanswered mentions, omitting anyone at zero. Keys are {@link UserId}s. */
  pending: z.record(z.string(), z.number().int().positive()),
  /** Who sent the message that caused this change. Decoration for a future inbox view. */
  from: UserId.optional(),
});
export type UplinkMentionState = z.infer<typeof UplinkMentionState>;

/**
 * The same counts on their way back **down** -- to the people named, and to a reconnecting daemon.
 *
 * `machineId` is carried where the daemon's own `mention.state` has no need of it: a relay-mode
 * client holds sessions from several machines at once, so a bare `sessionId` would not say which
 * conversation to badge, and it is also what lets a client drop a push for a machine it has since
 * lost access to.
 */
export const RegistryMentionState = z.object({
  type: z.literal("mention.state"),
  machineId: MachineId,
  sessionId: SessionId,
  pending: z.record(z.string(), z.number().int().positive()),
});
export type RegistryMentionState = z.infer<typeof RegistryMentionState>;

export const RegistryUserOnline = z.object({ type: z.literal("registry.user.online"), userId: UserId });
export const RegistryUserOffline = z.object({ type: z.literal("registry.user.offline"), userId: UserId });

export const RegistryEvent = z.discriminatedUnion("type", [
  RegistryUserOnline,
  RegistryUserOffline,
  RegistryMachineOnline, RegistryMachineOffline, RegistrySessionUpsert, RegistrySessionRemoved,
  // Additive: a client built before renames existed drops what it cannot parse and keeps showing
  // the name it already had, which is exactly what it did when no rename was possible.
  RegistryMachineUpdated,
]);
export type RegistryEvent = z.infer<typeof RegistryEvent>;

// ---- cross-host writer lease (F1, bundled-daemon design §15) ----
/**
 * Proof that a daemon is the current archive writer for its machine identity.
 *
 * A state dir copied onto a second host hands both hosts the same machine keypair and
 * `machineId`, so nothing local can tell them apart. The lease gives the relay a total
 * order over them: `fenceEpoch` comes from a counter in the state dir bumped on every
 * daemon start, and `writerId` is a per-process random that identifies *which* host
 * holds the epoch — necessary because both hosts copied the same counter, so their
 * epochs collide rather than being globally unique.
 *
 * The epoch may only be raised over the machine-authenticated uplink socket
 * (`uplink.hello`). Archive-mutating HTTP requests merely *present* the lease they
 * already hold; presenting one never advances the relay's high-water mark.
 */
export const WriterLease = z.object({
  /**
   * 1-based; 0 is the relay-side "no daemon has ever claimed this identity" sentinel.
   * Bounded to the signed 32-bit range the relay's `Machine.fenceEpoch` column holds, so a
   * corrupt or absurd counter is rejected at the edge instead of failing an INSERT.
   */
  fenceEpoch: z.number().int().positive().max(2147483647),
  writerId: z.string().min(1).max(64),
});
export type WriterLease = z.infer<typeof WriterLease>;

/** Both halves optional so an older daemon (and any user device) simply presents no lease. */
export const WriterLeaseFields = z.object({
  fenceEpoch: WriterLease.shape.fenceEpoch.optional(),
  writerId: WriterLease.shape.writerId.optional(),
});

/**
 * Terminal disconnect reason: another uplink for this machine id presented a higher
 * lease, so this daemon is no longer the writer. The daemon logs it and must not
 * reconnect — a retry would only be fenced again, and the surviving host is already
 * archiving.
 */
export const MachineFencedEvent = z.object({
  type: z.literal("machine.fenced"),
  machineId: MachineId,
  reason: z.literal("identity-fenced"),
  /** The epoch that now holds the lease (always >= the one this daemon presented). */
  fenceEpoch: z.number().int().nonnegative(),
});
export type MachineFencedEvent = z.infer<typeof MachineFencedEvent>;

/**
 * A relay-attached viewer stopped watching a session: they sent `session.leave`, or their socket
 * closed.
 *
 * The relay is the only party that can see this. A relay attach registers a daemon-side connection
 * keyed `relay:<machineId>:<userId>`, but `manager.onDisconnect` only ever fires for local
 * WebSocket clients — so without this signal a relay viewer is never retired. That is not merely a
 * stale name in a presence list: the daemon's "is anyone watching?" test is what decides whether an
 * unanswered permission prompt escalates to an out-of-band channel, so one ghost viewer silently
 * disables escalation for that session for as long as the daemon runs.
 */
export const RelayViewerLeft = z.object({
  type: z.literal("relay.viewer.left"),
  machineId: MachineId,
  sessionId: SessionId,
  userId: UserId,
});
export type RelayViewerLeft = z.infer<typeof RelayViewerLeft>;

// ---- daemon uplink (socket, machine -> relay) ----
export const UplinkHello = z.object({
  type: z.literal("uplink.hello"),
  sessions: z.array(RegistrySession),
  capabilities: z.array(Vendor).default([]),
  /** The `(vendor, mode)` refinement of `capabilities`. See {@link MachineCapability}. */
  adapters: MachineCapabilitiesField,
  /**
   * The models this machine can start its vendors with. Omitted entirely when empty, for the reason
   * `adapters` is: absent means "does not advertise models", so `[]` would tell every client that
   * the machine can run no model at all. The relay copies it onto {@link MachineInfo} verbatim and
   * never interprets it. See {@link MachineModelsField}.
   */
  models: MachineModelsField,
  /**
   * This machine's path rules, so a client on the far side of the relay can address its files.
   * The relay copies it onto {@link MachineInfo} verbatim and never interprets it. See
   * {@link PathStyle}.
   */
  pathStyle: PathStyleField,
  /**
   * The name this daemon advertises for itself, which every workspace that has not renamed it
   * follows. Sent **only when the operator configured one**; absent means "do not steer", and the
   * relay leaves the stored default alone.
   *
   * That asymmetry is the whole backwards-compatibility story: were an unconfigured daemon to
   * advertise its hostname instead, upgrading would silently rename every machine enrolled with
   * `--name` back to the box's hostname.
   */
  defaultName: z.string().min(1).optional(),
}).merge(WriterLeaseFields);
export type UplinkHello = z.infer<typeof UplinkHello>;

/**
 * The daemon's advertised default name changed while its uplink was up.
 *
 * A separate frame rather than a second {@link UplinkHello} because a hello re-claims the machine
 * fence, and losing that claim closes the socket -- renaming a machine must not be able to
 * disconnect it. This frame touches nothing but the name.
 *
 * `name: null` means the operator cleared the setting. The relay stops being steered but keeps the
 * last default it was told, so an inheriting workspace keeps a name rather than falling back to an
 * id.
 */
export const UplinkMachineName = z.object({
  type: z.literal("uplink.machine.name"),
  name: z.string().min(1).nullable(),
});
export type UplinkMachineName = z.infer<typeof UplinkMachineName>;

export const UplinkSessionUpsert = z.object({ type: z.literal("uplink.session.upsert"), session: RegistrySession });
export type UplinkSessionUpsert = z.infer<typeof UplinkSessionUpsert>;

export const UplinkSessionRemoved = z.object({ type: z.literal("uplink.session.removed"), sessionId: SessionId });
export type UplinkSessionRemoved = z.infer<typeof UplinkSessionRemoved>;

// ---- E2E forwarding (0b) ----

/**
 * The largest message the relay's socket.io server will accept, in bytes (§7.13).
 *
 * **Set explicitly because the default is not a decision.** socket.io's own default is `1e6`, and
 * inheriting it is how the relay came to refuse the traffic it exists to carry: a 1 MiB
 * `fs.readFile` frame is ~1.86 MB by the time it is base64'd into a binary envelope, sealed, and
 * base64'd again as {@link RelayFrame}`.ciphertext`. socket.io does not drop an oversized packet —
 * engine.io hands `maxHttpBufferSize` to `ws` as `maxPayload`, and `ws` answers an over-limit
 * message by **closing the connection** (RFC 6455 code 1009). On the relay one socket carries every
 * session a client or a daemon has open, so a single oversized frame took all of them down.
 *
 * **1 MiB, and deliberately not more.** Bulk payloads no longer need a large ceiling: a frame over
 * the per-message limit both transports share (`MAX_DATACHANNEL_MESSAGE_BYTES`, 256 KiB) is split
 * into `transport.chunk` carriers before a path is chosen, so what reaches this socket is at most a
 * ~256 KiB chunk. The number therefore only has to cover the frames that *cannot* be split, and the
 * largest of those the daemon can produce is a PTY snapshot of the 256 KiB output ring — ~466 KB
 * once base64'd, sealed and base64'd again, i.e. under half of this.
 *
 * **1 MiB, derived from two floors rather than chosen for roominess.** It must clear the largest
 * frame chunking *cannot* split — a PTY snapshot of the 256 KiB output ring, ~466 KB once base64'd,
 * sealed and base64'd again — and it must not fall below `1e6`, or traffic that works today would
 * start being refused. 1 MiB is the smallest round number above both. It is not raised further
 * because `ws` accumulates a message's fragments in memory *before* applying the ceiling, so on a
 * multi-tenant relay this number is multiplied by the socket count: it is `sockets x 1 MiB` of
 * attacker-reachable buffer. Chunking is what makes bulk transfers work, not a bigger buffer.
 */
export const MAX_RELAY_SOCKET_MESSAGE_BYTES = 1024 * 1024;

/**
 * What socket.io's own framing costs on top of the frame a sender serializes.
 *
 * `maxHttpBufferSize` is applied to the **encoded engine.io packet**, not to the payload a caller
 * emits: `socket.emit("frame", frame)` goes on the wire as `42["frame",<frame>]` — engine.io's
 * MESSAGE type, socket.io's EVENT type, the event name and the argument array. Twelve bytes for
 * this event today; 64 is a deliberate over-provision, covering a longer event name, a namespace
 * prefix and an ack id, none of which this path uses.
 *
 * Without the reserve a sender that measured its own frame against the ceiling would pass a frame
 * twelve bytes under it and still be disconnected — the exact failure this is all about, moved to
 * a narrower window rather than removed.
 */
export const SOCKET_IO_ENVELOPE_BYTES = 64;

/**
 * The budget a sender may spend on one serialized `RelayFrame`. **This is the number a sender
 * checks**, not {@link MAX_RELAY_SOCKET_MESSAGE_BYTES}, which is what the server enforces against
 * the framed packet.
 */
export const MAX_RELAY_FRAME_BYTES = MAX_RELAY_SOCKET_MESSAGE_BYTES - SOCKET_IO_ENVELOPE_BYTES;

export const FrameScope = z.enum(["machine", "session"]);
export type FrameScope = z.infer<typeof FrameScope>;

/** The one envelope all forwarded traffic rides in. The relay routes it; it cannot read it. */
export const RelayFrame = z
  .object({
    type: z.literal("relay.frame"),
    scope: FrameScope,
    machineId: MachineId,
    sessionId: SessionId.optional(), // required when scope=session — plaintext routing only
    nonce: z.string().min(1),
    /** 3R: relay-stamped verified sender on client->machine frames (relay always overwrites). */
    senderUserId: UserId.optional(),
    /** 3R: daemon-set reply target; relay routes to user:<id> instead of the scope room. */
    targetUserId: UserId.optional(),
    ciphertext: z.string().min(1), // secretbox(encoded ClientCommandMsg | DaemonEventMsg, scope key)
  })
  .refine((frame) => frame.scope === "machine" || frame.sessionId !== undefined, {
    message: "sessionId is required when scope=session",
  });
export type RelayFrame = z.infer<typeof RelayFrame>;

/** A symmetric scope key boxed (nacl box) from the machine to a grantee user. */
export const KeyGrant = z.object({
  scope: FrameScope,
  machineId: MachineId,
  sessionId: SessionId.optional(), // present iff scope=session
  granteeUserId: UserId,
  /**
   * Which of the grantee's **devices** this box was sealed for.
   *
   * Every `kax login` mints a fresh device keypair, so one human signed in on a laptop and a
   * desktop holds two unrelated private keys and a single box reaches exactly one of them (issue
   * #180). A machine therefore seals one grant per live device and stamps each with the device it
   * is addressed to; the relay's `KeyGrant` primary key carries this column, so the two rows sit
   * beside each other instead of the second silently replacing the first.
   *
   * Optional, and absent is **not** the same as empty: a daemon predating per-device grants omits
   * it, and the relay stores that as the `""` row every grant written before #180 occupies. A
   * grantee opens whichever grant its own secret key unboxes, so it never has to know its own
   * device id to use this.
   */
  granteeDeviceId: z.string().min(1).optional(),
  boxedKey: z.string().min(1),
  nonce: z.string().min(1),
  /** Machine ed25519 public key (b64) the grantee unboxes against. Relay-asserted in 0b; client-side pinning is a deferred follow-up. */
  senderPublicKey: z.string().min(1),
  /**
   * Archive key epoch this grant's key belongs to. Grants are stored per epoch: a
   * grantee present across a rotation accumulates one grant per epoch, and so keeps
   * access to the chunks written while they had access. Overwriting a single grant
   * would silently revoke their ability to read everything older.
   *
   * Optional on the wire: a daemon predating per-epoch grants omits it, and such
   * grants are treated as epoch 0.
   */
  keyId: z.number().int().nonnegative().optional(),
});
export type KeyGrant = z.infer<typeof KeyGrant>;

export const UplinkKeyGrant = z.object({ type: z.literal("uplink.key.grant"), grant: KeyGrant });
export type UplinkKeyGrant = z.infer<typeof UplinkKeyGrant>;

export const KeyGrantEvent = z.object({ type: z.literal("key.grant"), grant: KeyGrant });
export type KeyGrantEvent = z.infer<typeof KeyGrantEvent>;

// ---- rooms (client -> relay, socket "room" event with `{ ok }` ack) ----
export const MachineJoin = z.object({ type: z.literal("machine.join"), machineId: MachineId });
export const SessionJoin = z.object({ type: z.literal("session.join"), sessionId: SessionId });
export const SessionLeave = z.object({ type: z.literal("session.leave"), sessionId: SessionId });
export const RoomRequest = z.discriminatedUnion("type", [MachineJoin, SessionJoin, SessionLeave]);
export type RoomRequest = z.infer<typeof RoomRequest>;

/**
 * One live device of a grantee: the id a {@link KeyGrant} for it is stamped with, and the ed25519
 * public key (b64) a machine boxes a scope key against.
 *
 * `deviceId` is optional because the relay omits it for a device it has no id for — the fixture
 * relay's one-device shorthand, whose Go `DeviceKey` carries `json:"deviceId,omitempty"` — and
 * because a peer predating issue #180 sends neither member. A device with no id is still sealed to;
 * it simply lands on the legacy `""` grant row. Requiring it here would make a fixture relay's own
 * share payload unparseable, which is why the compatibility boundary sits on `devices` being
 * absent rather than on the ids inside it.
 *
 * Two entries sharing a `deviceId` (or both omitting it) would seal two boxes onto one relay
 * primary key, so the second would replace the first. `Device.id` is a primary key and the relay's
 * join filters `id <> ''`, so it cannot happen; a consumer that wants to be sure should collapse by
 * id rather than assume, as `kax-forwarder`'s `devices_of` does.
 */
/**
 * What a device certificate asserts, and the exact bytes that get signed.
 *
 * # Why every field is in here
 *
 * A signature is only as narrow as the statement it covers, and each member closes a substitution
 * that would otherwise be free to anyone holding one valid certificate:
 *
 * - `userId` — without it, a certificate issued for one account verifies for another under the
 *   same root, which matters the moment one human holds two accounts.
 * - `deviceId` and `devicePublicKey` — both, because they are the two halves a relay could
 *   mismatch. Signing the key alone lets a relay re-file it under a different device row; signing
 *   the id alone lets it swap the key underneath.
 * - `upk` — the root the issuer *believed* it was signing under. A daemon pins one; a certificate
 *   naming a different root is a certificate from a different account generation, and this is what
 *   makes that visible rather than a signature that simply fails to verify for unclear reasons.
 * - `issuedAt` — not an expiry (these do not expire; revocation is the device row's `revokedAt`),
 *   but it makes two certificates for one device orderable, which is what an audit needs.
 *
 * # Canonical JSON, and why the ordering is written down
 *
 * The signed bytes are `JSON.stringify` over the members **in the order declared here**, which is
 * the order `Object.keys` yields for an object literal built in this order. Two implementations
 * that serialise the same values differently produce different bytes and every verification fails,
 * so the order is part of the format rather than an implementation detail. Anything that
 * re-orders these fields is a breaking change to the wire.
 */
export const DeviceCertBody = z.object({
  userId: UserId,
  deviceId: z.string().min(1),
  devicePublicKey: z.string().min(1),
  upk: z.string().min(1),
  issuedAt: Timestamp,
});
export type DeviceCertBody = z.infer<typeof DeviceCertBody>;

export const DeviceKey = z.object({
  deviceId: z.string().min(1).optional(),
  publicKey: z.string().min(1),
  /**
   * The account root's signature over this device key, and the thing that makes the key mean
   * anything.
   *
   * Without it, "whose devices are these" is a question only the relay answers, so a relay that
   * added a row to its own device table would be sealed a key grant by every daemon that trusted
   * the list. The signature is made by the user's root (whose public half is
   * `User.recoveryPublicKey`), which the relay does not hold and therefore cannot forge.
   *
   * `sig` is over the canonical JSON of {@link DeviceCertBody}, base64. Optional, and absent means
   * **uncertified rather than invalid**: every device enrolled before certificates existed has no
   * signature, and a daemon that refused those outright would stop sealing to the whole existing
   * fleet on upgrade. What a daemon does with an uncertified device is its own policy -- see
   * `kax-forwarder`'s pinning -- and the migration path is that it warns before it refuses.
   */
  cert: DeviceCertBody.optional(),
  sig: z.string().min(1).optional(),
});
export type DeviceKey = z.infer<typeof DeviceKey>;

/**
 * GET /machines/:id/owner — the daemon's grant target.
 *
 * `devices` is **every** live device the owner holds, oldest first; `publicKey` is the oldest of
 * them. Both, because the fix for issue #180 has to be additive in each direction: a daemon that
 * predates `devices` reads the scalar and reaches the owner's first machine as it always did, and a
 * relay that predates it sends no `devices` at all, so a daemon that seals per device must fall
 * back to the scalar rather than sealing to nobody.
 */
export const MachineOwnerResponse = z.object({
  userId: UserId,
  publicKey: z.string().min(1), // owner ed25519 (b64), the oldest live device
  devices: z.array(DeviceKey).optional(),
  displayName: z.string(),
  /**
   * The owner's root public key (`User.recoveryPublicKey`), which is what a device certificate is
   * verified against.
   *
   * Sent so a daemon can *pin* it at enrolment and compare on every later read. Note what pinning
   * defends against and what it does not: the relay hands this out, so a hostile relay can lie the
   * first time. What it cannot do is lie **differently later** -- a daemon that recorded the value
   * at enrolment will not accept a substituted root afterwards, which is what turns "trust the
   * relay forever" into "trust it once, on a machine the operator was standing at".
   *
   * Optional because a relay predating it sends nothing, and an account that never provisioned
   * recovery has no root at all.
   */
  upk: z.string().min(1).optional(),
  /**
   * The relay as one more grantee of this machine's keys (issue #980), present only when the relay
   * holds a grant key **and** the machine's workspace is `trusted`.
   *
   * A daemon seals every machine and session key to it as well, so the relay can serve (re-seal) a
   * key to any reader its own authorization admits. The daemon seals only when `workspaceId` equals
   * the workspace its binding was enrolled into: a relay cannot volunteer itself for a machine by
   * naming a workspace the operator never joined. Absent means "do not seal to the relay", and a
   * daemon that held a relay grantee rotates its keys when it disappears.
   *
   * See `docs/superpowers/specs/2026-10-26-relay-held-keys-design.md`.
   */
  relayGrantee: z
    .object({
      /** Reserved, and never an account id: `kax:relay`. */
      userId: UserId,
      /** `relay:<16 hex of sha256(publicKey)>`, so a rotated relay key writes new rows. */
      deviceId: z.string().min(1),
      /** The relay grant key's ed25519 public half (b64). */
      publicKey: z.string().min(1),
      /** The trusted workspace this machine belongs to, as the relay records it. */
      workspaceId: z.string().min(1),
    })
    .optional(),
});
export type MachineOwnerResponse = z.infer<typeof MachineOwnerResponse>;

// ---- machine sharing (3R) ----
export const ShareRole = z.enum(["collaborator", "observer"]);
export type ShareRole = z.infer<typeof ShareRole>;

/**
 * Shares listing entry / `share` uplink event payload. publicKey is relay-asserted (spec §7).
 *
 * `devices` carries the sharee's whole live device set, for {@link MachineOwnerResponse}'s reason:
 * one human with two signed-in machines has two device keypairs, and a daemon sealing to
 * `publicKey` alone reaches whichever one they signed into first (issue #180). `publicKey` stays as
 * the oldest of the set so an unaware daemon behaves exactly as it did.
 */
export const MachineShareInfo = z.object({
  machineId: MachineId,
  userId: UserId,
  role: ShareRole,
  publicKey: z.string().min(1),
  devices: z.array(DeviceKey).optional(),
  displayName: z.string(),
  /**
   * The sharee's root public key (`User.recoveryPublicKey`), for {@link MachineOwnerResponse}'s
   * `upk` reason: a daemon pins it the first time it sees this sharee, and from then on seals only
   * to devices whose certificate verifies against that pin (issue #924). Without it the sharee's
   * device list is the relay's word alone.
   *
   * Optional because a relay predating it sends nothing, and an account that never provisioned
   * recovery has no root at all.
   */
  upk: z.string().min(1).optional(),
});
export type MachineShareInfo = z.infer<typeof MachineShareInfo>;

/**
 * `share.revoked` uplink event payload: this user holds **no** machine-level role here any more.
 *
 * # Why this is a separate event rather than a member of {@link MachineShareInfo}
 *
 * The revoking signal had three candidate shapes, and they differ in exactly one thing that
 * matters — what a daemon that predates the signal does with it.
 *
 * 1. **A `revoked: boolean` member on `MachineShareInfo`.** `MachineShareInfo` is a plain
 *    `z.object`, so zod *strips* unknown keys instead of refusing them: an old daemon parses the
 *    revocation successfully, never sees the flag, and hands the surviving `{ role }` to
 *    `setDefaultRole`. A revocation would be applied as a **grant**. Rejected.
 * 2. **A nullable `role`.** An old daemon's `safeParse` fails on `role: null` and drops the
 *    message, which is safe — but `MachineShareInfo` is also the body of
 *    `GET /machines/:id/shares` and the element type of `computeMachineShares`, where a null role
 *    is meaningless, so every consumer of a *listing* would grow a branch that can never fire.
 * 3. **A distinct event** (this). An old daemon has no handler for the name, so socket.io drops
 *    it and the raw ingress ignores an unknown envelope `type` by documented rule — the same
 *    outcome as (2), without widening the grant type. It also carries only what a revocation
 *    actually knows: there is no `publicKey` or `displayName` to assert about access that has
 *    just ceased to exist.
 *
 * (1) is a regression against an old daemon, (2) and (3) are not: an old daemon keeps the stale
 * role, which is precisely what it does today with no signal at all. That is the compatibility
 * floor this shape was chosen to hold. The daemon's own reconciliation on reconnect
 * (`RelayForwarder.syncShares`) is the mechanism that closes the gap for old *relays* and for
 * events missed while disconnected.
 */
export const MachineShareRevoked = z.object({
  machineId: MachineId,
  userId: UserId,
});
export type MachineShareRevoked = z.infer<typeof MachineShareRevoked>;

/**
 * One sharee entry inside a {@link ShareManifestBody} (issues #941, #981).
 *
 * Carries the sharee's account root public key (`upk`) and role, vouched for by the machine
 * owner's own root signature. In a `private` workspace, a daemon verifies each sharee's device
 * certificates strictly against this signed `upk` and caps their role to this signed `role`,
 * rather than taking either from the relay's say-so.
 */
export const ShareManifestEntry = z.object({
  userId: UserId,
  role: ShareRole,
  upk: z.string().min(1),
  expiresAt: Timestamp.optional(),
});
export type ShareManifestEntry = z.infer<typeof ShareManifestEntry>;

/**
 * Owner-signed share-list manifest for one machine (issues #941, #981).
 *
 * Carries the *complete* list of authorized sharees at a monotonic `version`; omitting a user from
 * a newer version revokes them. Signed over the UTF-8 bytes of `"kax-share-manifest:v1:"`
 * concatenated with compact canonical JSON (fields in declaration order, `expiresAt` omitted when
 * absent) using the machine owner's account root (`usk`), whose public half is `ownerUpk`.
 */
export const ShareManifestBody = z.object({
  machineId: MachineId,
  ownerUserId: UserId,
  ownerUpk: z.string().min(1),
  version: z.number().int().positive(),
  issuedAt: Timestamp,
  entries: z.array(ShareManifestEntry),
});
export type ShareManifestBody = z.infer<typeof ShareManifestBody>;

/** `PUT /machines/:id/share-manifest` body and `GET /machines/:id/share-manifest` / `share.manifest` payload. */
export const SignedShareManifest = z.object({
  manifest: ShareManifestBody,
  sig: z.string().min(1),
});
export type SignedShareManifest = z.infer<typeof SignedShareManifest>;

// ---- accounts (U1) ----
export const DeviceKind = z.enum(["cli", "desktop", "web", "mobile"]);
export type DeviceKind = z.infer<typeof DeviceKind>;

export const RegisterRequest = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  displayName: z.string().min(1),
});
export type RegisterRequest = z.infer<typeof RegisterRequest>;

export const RegisterResponse = z.object({
  userId: UserId,
  emailVerificationRequired: z.boolean(),
});
export type RegisterResponse = z.infer<typeof RegisterResponse>;

/**
 * `GET /auth/config`: what a sign-in page needs to know about this deployment *before* it
 * registers anyone. `emailVerificationRequired` is the same fact `RegisterResponse` reports after
 * the fact; a page reads it here to decide whether to offer the flows that need mail at all --
 * address reclaim (#880) is one, and is off whenever this is false.
 */
export const AuthConfigResponse = z.object({
  emailVerificationRequired: z.boolean(),
  localLoginEnabled: z.boolean().default(true),
  clerkEnabled: z.boolean().default(false),
});
export type AuthConfigResponse = z.infer<typeof AuthConfigResponse>;

export const LoginRequest = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const LoginResponse = z.object({
  token: z.string(),
  refreshToken: z.string(),
  userId: UserId,
  displayName: z.string(),
});
export type LoginResponse = z.infer<typeof LoginResponse>;

export const RefreshRequest = z.object({ refreshToken: z.string().min(1) });
export type RefreshRequest = z.infer<typeof RefreshRequest>;

export const RefreshResponse = z.object({ token: z.string(), refreshToken: z.string() });
export type RefreshResponse = z.infer<typeof RefreshResponse>;

export const LogoutRequest = z.object({ refreshToken: z.string().min(1) });
export type LogoutRequest = z.infer<typeof LogoutRequest>;

/**
 * Proof that the caller holds the secret half of a key it is binding to an account (#871): a
 * challenge from `POST /auth/challenge`, issued for that key, and the key's signature over its
 * nonce. The relay consumes the challenge, so a proof is single-use.
 */
export const KeyProof = z.object({
  challengeId: z.string().min(1),
  signature: z.string().min(1),
});
export type KeyProof = z.infer<typeof KeyProof>;

export const DeviceRegisterRequest = z.object({
  publicKey: z.string().min(1),
  kind: DeviceKind,
  name: z.string().min(1),
  /** Proof of possession of `publicKey`. Optional for older clients unless the relay requires it. */
  proof: KeyProof.optional(),
});
export type DeviceRegisterRequest = z.infer<typeof DeviceRegisterRequest>;

export const DeviceInfo = z.object({
  deviceId: z.string(),
  publicKey: z.string(),
  kind: DeviceKind,
  name: z.string(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp,
  revokedAt: Timestamp.nullable(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

// ---- workspaces / projects (U2) ----
export const WorkspaceRole = z.enum(["owner", "admin", "member", "viewer"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

/**
 * Whether authenticated users can discover the workspace and request to join it (#999 §1).
 *
 * Defaults to `private`. Public workspaces require a per-deployment opt-in on `kax-api`.
 */
export const WorkspaceVisibility = z.enum(["private", "public"]);
export type WorkspaceVisibility = z.infer<typeof WorkspaceVisibility>;

/** A workspace's visibility, reading a relay that predates the field as `private`. */
export function workspaceVisibility(workspace: { visibility?: WorkspaceVisibility }): WorkspaceVisibility {
  return workspace.visibility ?? "private";
}

export const WorkspaceInfo = z.object({
  workspaceId: z.string(),
  name: z.string(),
  createdAt: Timestamp,
  role: WorkspaceRole, // the caller's effective role in this workspace
  trustMode: WorkspaceTrustMode.optional(),
  visibility: WorkspaceVisibility.optional(),
  description: z.string().optional(),
});
export type WorkspaceInfo = z.infer<typeof WorkspaceInfo>;

export const WorkspaceMemberInfo = z.object({
  userId: UserId,
  displayName: z.string(),
  role: WorkspaceRole,
  createdAt: Timestamp,
});
export type WorkspaceMemberInfo = z.infer<typeof WorkspaceMemberInfo>;

// ---- machine permissions: the role grid and the people list ----

/**
 * What a machine's owner may *assign*, in either section of machine settings → Permissions.
 *
 * Deliberately not {@link ShareRole}. This is the **policy** vocabulary — what an owner sets — and
 * `ShareRole` is the **derived** one a daemon enforces. The two differ in a way that is easy to
 * paper over and expensive to get wrong: `ShareRole` has no way to spell "no access", because
 * absence from the derived set already says it, and widening it so that it could would put an
 * unenforceable value in `MachineShareInfo` and in the `share` frame. So the grid stops at the
 * relay, which maps `write → collaborator`, `read → observer` and `none → omitted`, and
 * `relay.test.ts` holds `ShareRole` closed against all three of these spellings.
 */
export const MachinePermission = z.enum(["none", "read", "write"]);
export type MachinePermission = z.infer<typeof MachinePermission>;

/**
 * The grid: what each workspace role may do on one machine.
 *
 * Every role is required rather than optional because the write route is a whole-grid replace. An
 * optional key would have to distinguish "leave this one alone" from "put it back to the default",
 * which is a merge rule earned by nothing — the whole table is four rows and fits in one request.
 *
 * `owner` here is the **workspace's** owner, who need not be the machine's. The machine's own owner
 * is always `write`, is not stored, and appears in neither section.
 *
 * This is also the body of `PUT /machines/:id/permissions/roles`, flat rather than wrapped in a
 * `{ roles }` envelope. The relay decodes request bodies through `internal/jsonx` by name rather
 * than through struct tags — because `encoding/json` matches field names case-insensitively and
 * would decode `{"role":"observer","ROLE":"collaborator"}` differently from the TypeScript that
 * wrote it (issue #105), and on these routes that difference is a privilege level — and `jsonx`
 * reads strings, not nested objects. A wrapper would have bought an envelope and cost a decoder.
 */
export const MachineRoleGrid = z.object({
  owner: MachinePermission,
  admin: MachinePermission,
  member: MachinePermission,
  viewer: MachinePermission,
});
export type MachineRoleGrid = z.infer<typeof MachineRoleGrid>;

/**
 * One row of the people list.
 *
 * `grant` is the per-user setting, `null` meaning *inherit*; `effective` is what the relay resolved
 * from the grid and the grant together. Both travel because the pane must render the control and
 * the consequence side by side, and only the relay can compute the second — a client that inferred
 * it would be a second implementation of the ladder, disagreeing the moment either changed.
 *
 * `workspaceRole` is `null` for somebody who holds a grant without being a member of the machine's
 * workspace, and for every row when the machine belongs to no workspace at all.
 */
export const MachineUserPermission = z.object({
  userId: UserId,
  displayName: z.string(),
  workspaceRole: WorkspaceRole.nullable(),
  grant: MachinePermission.nullable(),
  effective: MachinePermission,
  /**
   * The user's account root public key (`User.recoveryPublicKey`), when provisioned. Returned to
   * the machine owner so they can include the user in an owner-signed {@link ShareManifestBody}
   * for a `private` workspace (issues #941, #981).
   */
  upk: z.string().min(1).optional(),
});
export type MachineUserPermission = z.infer<typeof MachineUserPermission>;

/**
 * One row of `GET /machines/access`: what the **caller** may do on one machine.
 *
 * # Why this is a route of its own rather than a field on {@link MachineInfo}
 *
 * `MachineInfo` is also the payload of the `registry.machine.online` / `offline` broadcasts, which
 * reach every viewer of a room in one frame. A per-caller field there is either wrong for everyone
 * but the first recipient or a fan-out of one frame per viewer, and neither is a trade worth making
 * for a badge. `/org` was the other candidate and carries no machines at all.
 *
 * # It is the same answer the relay enforces, not a second opinion
 *
 * The relay derives this from `EffectiveRole` through the same two predicates that gate the daemon's
 * writes and the `/sessions` and `/keys` reads. That is the whole point of the route: the desktop
 * draws an icon from it, and an icon that says `read` while the pane stays blank is worse than no
 * icon. Do **not** compute it client-side from the grid — that is a second derivation of one answer,
 * which is issue #164.
 *
 * The one caller this does not describe is a **machine** principal, which gets a single `write` row
 * for itself. A host is not a person and holds no role anywhere, so the lattice has no answer to
 * give about it; `/keys` meanwhile refuses machine principals outright, itself included, because a
 * key grant is a person's copy of a session key. Nothing draws this badge for a machine, so the row
 * exists to keep the route total rather than to be believed.
 *
 * Distinct from {@link MachinePermissionsResponse}, which is the owner-only *editor* for the same
 * machine: that one says what everybody may do and is a control, this one says what you may do and
 * is a readout.
 */
export const MachineAccess = z.object({
  machineId: MachineId,
  permission: MachinePermission,
  /** Owning workspace for members only. Null means no eligible project
   * workspace for this caller; older relays omit the field. */
  projectWorkspaceId: z.string().min(1).nullable().optional(),
  /**
   * **The sharing switch — absent for anybody but the machine's owner.**
   *
   * Sharing sits *above* the permission system rather than inside it: while it is `false`, the relay
   * resolves `none` for everybody but the owner before it consults the grid, an explicit grant or
   * workspace membership at all. So this is not a fourth permission and must never be unioned with
   * one — see `services/api/migrations/00011_machine_sharing.sql` for why it is a boolean on the
   * machine row instead of a value in {@link MachinePermission}.
   *
   * # Why it rides on this route
   *
   * "Is this machine mine, and is it on offer" is a per-caller fact, and this is already the
   * per-caller readout every machine row fetches. `MachineInfo` is the wrong home for the reason
   * stated above: it is the payload of the `registry.machine.online` / `offline` broadcasts.
   *
   * # Why absent rather than `false`
   *
   * A non-owner is told *nothing* about the switch, and both answers a boolean could give are
   * statements the relay should not make: `false` would claim the machine is not shared, which is
   * false of every machine a non-owner can see at all (they can only see shared ones), and `true`
   * would advertise a setting they cannot change. So the relay **omits the member** — `*bool` with
   * `omitempty`, which drops only `nil` and keeps a pointer to `false` — and `undefined` is what the
   * desktop keys on to draw the permission glyph instead of the lock toggle.
   *
   * `.optional()` rather than `.nullable()` because that is this package's settled spelling for "the
   * peer did not say" ({@link MachineModelsField}, `PathStyleField`), and because one absent state is
   * better than two: a schema admitting both `null` and `undefined` for one meaning gives every
   * reader a second case to get wrong. It also means a machine principal's synthetic self-row and a
   * relay older than the field land on the same answer — no switch offered, which is the fail-closed
   * direction.
   */
  shared: z.boolean().optional(),
  /**
   * Whether the caller may *administer* this machine — today, rename it.
   *
   * A third field rather than a fourth value of {@link MachinePermission}, because it is not a
   * higher rung of the same ladder: `permission` answers "what may this person do **with** the
   * machine" and gates the daemon's own writes, while this answers "may they change **facts about**
   * it". Widening the enum would silently reclassify every stored `write` grant.
   *
   * Derived from the same `EffectiveRole` the permission is, through the lattice's third predicate
   * (`CanManage`) — not from ownership, not from a workspace role read separately. A client that
   * computed it itself would be the second opinion `GET /machines/access` exists to prevent.
   *
   * Absent means a relay too old to say, which readers must treat as **false**: that relay has no
   * `PATCH /machines/{id}` either, so offering the control would only produce a 401.
   */
  manage: z.boolean().optional(),
});
export type MachineAccess = z.infer<typeof MachineAccess>;

/**
 * `PUT /machines/:id/sharing` — machine-owner-only.
 *
 * The target state rather than a toggle, and rather than two verbs (`/share`, `/unshare`): a client
 * sending "the opposite of what I last saw" is a lost update against a second window, and naming the
 * state makes the write idempotent. Writing the current value is accepted and announces nothing.
 *
 * Flat and required. The relay decodes bodies on this plane through `internal/jsonx` by name, and a
 * missing member read as `false` would turn a malformed request into a revocation — so the Go side
 * uses `jsonx.RequiredBool` and answers 400, never a silent default.
 */
export const MachineSharingRequest = z.object({ shared: z.boolean() });
export type MachineSharingRequest = z.infer<typeof MachineSharingRequest>;

/**
 * `GET /machines/access` — one row per machine, scoped exactly as `GET /machines` is, so the two can
 * be joined by id without a machine appearing in one and missing from the other.
 */
export const MachineAccessResponse = z.array(MachineAccess);
export type MachineAccessResponse = z.infer<typeof MachineAccessResponse>;

/** `GET /machines/:id/permissions` — owner-only; the inputs and the resolved answer together. */
export const MachinePermissionsResponse = z.object({
  machineId: MachineId,
  workspaceId: z.string().nullable(),
  /**
   * The sharing switch. **Not** nullable, unlike its twin on {@link MachineAccess}: this route is
   * owner-only, so the answer always exists and there is no "not yours" to express.
   *
   * It travels with the grid rather than on a route of its own because the settings page renders the
   * two together and their relationship is what a reader needs to see — the grid is inert while the
   * switch is off. A second fetch for one boolean would also open a window where the page shows a
   * grid and does not yet know whether it applies.
   *
   * Defaulted to `false` for a relay older than the field, matching the column's own default.
   */
  shared: z.boolean().default(false),
  roles: MachineRoleGrid,
  users: z.array(MachineUserPermission),
  /** Trust mode of this machine's workspace (issue #981). Absent on older relays or personal machines. */
  trustMode: WorkspaceTrustMode.optional(),
  /** Current owner-signed share-list manifest stored on the relay, if any (issues #941, #981). */
  shareManifest: SignedShareManifest.nullable().optional(),
});
export type MachinePermissionsResponse = z.infer<typeof MachinePermissionsResponse>;

/**
 * `PUT /machines/:id/permissions/users/:userId`.
 *
 * `inherit` removes the per-user row, leaving the grid to answer. It is a fourth value rather than
 * a `null` permission so that the wire says what it means at the one place a reader looks.
 */
export const MachinePermissionSetting = z.enum(["inherit", "none", "read", "write"]);
export type MachinePermissionSetting = z.infer<typeof MachinePermissionSetting>;

export const MachineUserPermissionWriteRequest = z.object({ permission: MachinePermissionSetting });
export type MachineUserPermissionWriteRequest = z.infer<typeof MachineUserPermissionWriteRequest>;

export const OrgProjectInfo = z.object({
  projectId: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  createdAt: Timestamp,
});
export type OrgProjectInfo = z.infer<typeof OrgProjectInfo>;

/** `trustMode` defaults to `trusted`; `private` creates a zero-trust, E2E-encrypted workspace (#981). */
export const WorkspaceCreateRequest = z.object({
  name: z.string().min(1),
  trustMode: WorkspaceTrustMode.optional(),
});
export type WorkspaceCreateRequest = z.infer<typeof WorkspaceCreateRequest>;

export const WorkspaceUpdateRequest = z.object({
  name: z.string().min(1).optional(),
  visibility: WorkspaceVisibility.optional(),
  description: z.string().max(500).nullable().optional(),
});
export type WorkspaceUpdateRequest = z.infer<typeof WorkspaceUpdateRequest>;

/**
 * `PATCH /machines/{id}` -- name this machine within the caller's workspace.
 *
 * `name: null` is the reset: it drops the workspace's override so the machine follows its daemon's
 * advertised default again. An empty string is **not** a reset, it is a 400 -- a blank name is
 * always a mistake, and reading one as "revert" would make a typo indistinguishable from an intent.
 */
export const MachineUpdateRequest = z.object({ name: z.string().min(1).nullable() });
export type MachineUpdateRequest = z.infer<typeof MachineUpdateRequest>;

export const WorkspaceMemberRequest = z.object({
  userId: UserId,
  role: WorkspaceRole,
});
export type WorkspaceMemberRequest = z.infer<typeof WorkspaceMemberRequest>;

/**
 * The roles a *redeemable* credential may carry — `WorkspaceRole` minus `owner`.
 *
 * A workspace has one owner and ownership is not something a bearer token pasted into a chat window
 * should be able to claim. The bound has to be here rather than in the CLI: a client-side refusal is
 * a nicety, and both `POST /workspaces/:id/auth-keys` and `POST /workspaces/:id/invites` are
 * reachable with any workspace `admin`'s token — so without this bound an admin could mint an
 * `owner`-roled credential and redeem it themselves, which is a one-request escalation.
 */
export const RedeemableRole = WorkspaceRole.exclude(["owner"]);
export type RedeemableRole = z.infer<typeof RedeemableRole>;

export const WorkspaceInviteRequest = z.object({
  role: RedeemableRole.default("member"),
});
export type WorkspaceInviteRequest = z.infer<typeof WorkspaceInviteRequest>;

export const WorkspaceInviteResponse = z.object({
  code: z.string(),
  workspaceId: z.string(),
  role: WorkspaceRole,
  expiresAt: Timestamp,
});
export type WorkspaceInviteResponse = z.infer<typeof WorkspaceInviteResponse>;

export const WorkspaceInviteConsumeRequest = z.object({ code: z.string().min(1) });
export type WorkspaceInviteConsumeRequest = z.infer<typeof WorkspaceInviteConsumeRequest>;

// ---- multi-use workspace invite links (#999 §2) ----

export const INVITE_LINK_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;

export const WorkspaceInviteLinkCreateRequest = z.object({
  role: RedeemableRole.default("member"),
  maxUses: z.number().int().nonnegative().max(2147483647).default(0),
  ttlSeconds: z.number().int().positive().max(INVITE_LINK_MAX_TTL_SECONDS).optional(),
});
export type WorkspaceInviteLinkCreateRequest = z.infer<typeof WorkspaceInviteLinkCreateRequest>;

export const WorkspaceInviteLinkRedemptionInfo = z.object({
  userId: UserId,
  displayName: z.string(),
  redeemedAt: Timestamp,
});
export type WorkspaceInviteLinkRedemptionInfo = z.infer<typeof WorkspaceInviteLinkRedemptionInfo>;

export const WorkspaceInviteLinkInfo = z.object({
  id: z.string(),
  code: z.string(),
  workspaceId: z.string(),
  role: WorkspaceRole,
  createdByUserId: UserId,
  maxUses: z.number().int().nonnegative(),
  useCount: z.number().int().nonnegative(),
  expiresAt: Timestamp,
  revokedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  redemptions: z.array(WorkspaceInviteLinkRedemptionInfo),
});
export type WorkspaceInviteLinkInfo = z.infer<typeof WorkspaceInviteLinkInfo>;

// ---- addressed workspace invitations & public workspaces (#999 §1) ----

export const WorkspaceInvitationStatus = z.enum(["pending", "accepted", "declined", "revoked"]);
export type WorkspaceInvitationStatus = z.infer<typeof WorkspaceInvitationStatus>;

export const WorkspaceInvitationCreateRequest = z.object({
  userId: UserId.optional(),
  email: z.string().min(1).optional(),
  role: RedeemableRole.default("member"),
});
export type WorkspaceInvitationCreateRequest = z.infer<typeof WorkspaceInvitationCreateRequest>;

export const WorkspaceInvitationInfo = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  invitedUserId: UserId,
  invitedUserDisplayName: z.string(),
  role: WorkspaceRole,
  invitedByUserId: UserId,
  invitedByDisplayName: z.string(),
  status: WorkspaceInvitationStatus,
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type WorkspaceInvitationInfo = z.infer<typeof WorkspaceInvitationInfo>;

/**
 * Summary returned by `GET /workspaces/public` (requires user authentication).
 * Exposes existence, name, optional description, and member count only — never projects.
 */
export const PublicWorkspaceSummary = z.object({
  workspaceId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  memberCount: z.number().int().nonnegative(),
});
export type PublicWorkspaceSummary = z.infer<typeof PublicWorkspaceSummary>;

export const WorkspaceJoinRequestStatus = z.enum(["pending", "approved", "denied"]);
export type WorkspaceJoinRequestStatus = z.infer<typeof WorkspaceJoinRequestStatus>;

export const WorkspaceJoinRequestCreateRequest = z.object({
  message: z.string().max(500).optional(),
});
export type WorkspaceJoinRequestCreateRequest = z.infer<typeof WorkspaceJoinRequestCreateRequest>;

export const WorkspaceJoinRequestInfo = z.object({
  id: z.string(),
  workspaceId: z.string(),
  userId: UserId,
  displayName: z.string(),
  status: WorkspaceJoinRequestStatus,
  message: z.string().optional(),
  createdAt: Timestamp,
  decidedByUserId: UserId.optional(),
  decidedAt: Timestamp.optional(),
});
export type WorkspaceJoinRequestInfo = z.infer<typeof WorkspaceJoinRequestInfo>;

export const WorkspaceJoinRequestDecisionRequest = z.object({
  decision: z.enum(["approve", "deny"]),
});
export type WorkspaceJoinRequestDecisionRequest = z.infer<typeof WorkspaceJoinRequestDecisionRequest>;

export const OrgProjectCreateRequest = z.object({ name: z.string().min(1) });
export type OrgProjectCreateRequest = z.infer<typeof OrgProjectCreateRequest>;

/**
 * A project-member grant. `role` is bounded by {@link RedeemableRole} for the same reason the
 * redeemable credentials are, and for one more that is specific to this route.
 *
 * `effectiveRole` returns a project-member row verbatim, so a row carrying `owner` confers
 * `canManage` on the project — and the route that writes it, `POST /projects/:id/members`, is
 * itself authorised by `canManageProject`, which any project `admin` satisfies. Unbounded, the
 * grant is therefore self-sustaining: a project admin mints project owners, who mint more, none
 * of it touching workspace-level authority. Every other grant path already refuses `owner` —
 * invites and auth keys via `RedeemableRole`, machine shares via `ShareRole`, and the
 * workspace-member routes in the handler — so the omission here was an escalation by oversight
 * rather than a deliberate capability (issue #102). Ownership is a property of the workspace and
 * is conferred by creating one, not by being added to something inside it.
 */
export const OrgProjectMemberRequest = z.object({
  userId: UserId,
  role: RedeemableRole,
});
export type OrgProjectMemberRequest = z.infer<typeof OrgProjectMemberRequest>;

// ---- auth keys (U3) ----
export const AuthKeyInfo = z.object({
  id: z.string(),
  workspaceId: z.string(),
  role: WorkspaceRole,
  name: z.string(),
  maxUses: z.number().int().nonnegative(),
  uses: z.number().int().nonnegative(),
  createdByUserId: UserId,
  expiresAt: Timestamp,
  revokedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type AuthKeyInfo = z.infer<typeof AuthKeyInfo>;

/**
 * The longest life a workspace auth key may be given, in seconds (30 days).
 *
 * An auth key is a bearer secret: whoever holds it can enrol a machine into the workspace at the
 * key's role, and it is handed over out of band — pasted into a chat window, most often. "Expiring"
 * therefore has to be a property of the credential rather than of the minter's good intentions, so
 * the bound lives in the schema every caller goes through instead of in the one client that happens
 * to be polite. The relay clamps its own configured default to this too (`INVITE_TTL_MS` is
 * operator config, and is the only other way to reach a long-lived key).
 *
 * 30 days rather than something shorter because it is the documented lifetime for a long-running
 * fleet key in `deploy/README.md`; the *default* an admin gets from `kax invite` is an hour.
 */
export const AUTH_KEY_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;

/** The roles an auth key may carry. Alias of {@link RedeemableRole}; kept for its callers. */
export const AuthKeyRole = RedeemableRole;
export type AuthKeyRole = RedeemableRole;

/** Postgres `Int`, which is what `AuthKey.maxUses` is. Past this the insert 500s instead of 400ing. */
const INT32_MAX = 2_147_483_647;

export const AuthKeyCreateRequest = z.object({
  name: z.string().min(1),
  role: AuthKeyRole.default("member"),
  maxUses: z.number().int().nonnegative().max(INT32_MAX).default(1),
  ttlSeconds: z.number().int().positive().max(AUTH_KEY_MAX_TTL_SECONDS).optional(),
});
export type AuthKeyCreateRequest = z.infer<typeof AuthKeyCreateRequest>;

export const AuthKeyCreateResponse = z.object({
  authKey: z.string(),                    // raw token - only returned once
  info: AuthKeyInfo,
});
export type AuthKeyCreateResponse = z.infer<typeof AuthKeyCreateResponse>;

export const EnrollMachineWithKeyRequest = z.object({
  authKey: z.string().min(1),
  publicKey: z.string().min(1),
  name: z.string().min(1),
  /**
   * Proof that the caller holds `publicKey` (#995 §2): a challenge issued for it, signed over
   * `kax-key-binding:v1:enroll-machine:<publicKey>:<nonce>`. Always checked when sent; required
   * only where the relay sets `KAX_API_REQUIRE_ENROLL_PROOF`.
   */
  proof: KeyProof.optional(),
  /**
   * When `true`, the relay refuses enrolment with `409` *before* spending `authKey` or creating a
   * machine row if the target workspace is `trusted` (issue #981). Lets a client obtain explicit
   * machine-owner consent for a trusted-relay workspace without wasting single-use keys.
   */
  requirePrivate: z.boolean().optional(),
});
export type EnrollMachineWithKeyRequest = z.infer<typeof EnrollMachineWithKeyRequest>;

/**
 * What `POST /enroll/machine` reports back.
 *
 * `membership` is the answer to issue #51: the same credential that puts the machine in the
 * workspace puts the *person* who redeemed it there too, when the request carries their bearer
 * token. `null` means the request was anonymous (a headless machine nobody signs in on), so the
 * machine joined and no human did — the state the CLI has to tell the user about rather than let
 * them discover through an empty `kax ps`.
 *
 * `role` is still the key's role, which is what membership is granted at; `membership.role` is the
 * role the redeemer *actually holds* afterwards, and the two differ when they were already a member
 * — redemption never rewrites an existing role in either direction.
 */
export const EnrollMachineWithKeyResponse = z.object({
  machineId: MachineId,
  workspaceId: z.string(),
  role: WorkspaceRole,
  /** Who the machine is attributed to: the redeemer when authenticated, else the key's minter. */
  ownerUserId: UserId.optional(),
  membership: z.object({ userId: UserId, role: WorkspaceRole }).nullable().optional(),
  /** Trust mode of the enrolled workspace so the daemon pins it locally at enrolment (issue #981). */
  trustMode: WorkspaceTrustMode.optional(),
});
export type EnrollMachineWithKeyResponse = z.infer<typeof EnrollMachineWithKeyResponse>;

// ---- device auth flow (U4) ----
export const DeviceAuthStartRequest = z.object({
  deviceKind: DeviceKind,
  devicePublicKey: z.string().min(1).optional(),
  /** Proof of possession of `devicePublicKey` (#871); meaningless without it. */
  proof: KeyProof.optional(),
});
export type DeviceAuthStartRequest = z.infer<typeof DeviceAuthStartRequest>;

export const DeviceAuthStartResponse = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUrl: z.string(),
  interval: z.number().int().positive(),
  expiresAt: Timestamp,
});
export type DeviceAuthStartResponse = z.infer<typeof DeviceAuthStartResponse>;

export const DeviceAuthPollRequest = z.object({ deviceCode: z.string().min(1) });
export type DeviceAuthPollRequest = z.infer<typeof DeviceAuthPollRequest>;

export const DeviceAuthPollPending = z.object({ status: z.literal("authorization_pending") });
export const DeviceAuthPollDenied = z.object({ status: z.literal("denied") });
export const DeviceAuthPollExpired = z.object({ status: z.literal("expired") });
export const DeviceAuthPollOk = z.object({
  status: z.literal("ok"),
  token: z.string(),
  refreshToken: z.string(),
  userId: UserId,
  deviceId: z.string().optional(),
});
export const DeviceAuthPollResponse = z.discriminatedUnion("status", [
  DeviceAuthPollPending, DeviceAuthPollDenied, DeviceAuthPollExpired, DeviceAuthPollOk,
]);
export type DeviceAuthPollResponse = z.infer<typeof DeviceAuthPollResponse>;

export const DeviceAuthApproveRequest = z.object({ userCode: z.string().min(1) });
export type DeviceAuthApproveRequest = z.infer<typeof DeviceAuthApproveRequest>;

export const DeviceAuthInspectRequest = z.object({ userCode: z.string().min(1) });
export type DeviceAuthInspectRequest = z.infer<typeof DeviceAuthInspectRequest>;

export const DeviceAuthInspectResponse = z.object({
  deviceKind: DeviceKind,
  devicePublicKey: z.string().min(1).nullable(),
  requestedFrom: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type DeviceAuthInspectResponse = z.infer<typeof DeviceAuthInspectResponse>;

// ---- recovery key (T1, mechanism A) ----
export const RecoveryWrapEntry = z.object({
  deviceId: z.string().min(1),
  boxed: z.string().min(1),
  nonce: z.string().min(1),
  senderPublicKey: z.string().min(1),
});
export type RecoveryWrapEntry = z.infer<typeof RecoveryWrapEntry>;

export const RecoveryProvisionRequest = z.object({
  recoveryPublicKey: z.string().min(1),
  recoveryCodeWrap: z.string().min(1), // JSON {salt,nonce,ciphertext}
  deviceWraps: z.array(RecoveryWrapEntry).default([]),
});
export type RecoveryProvisionRequest = z.infer<typeof RecoveryProvisionRequest>;

/** The passphrase kinds that can open a user's root key. See {@link RecoveryStatusResponse}. */
export const RootWrapKindSchema = z.enum(["password", "code"]);
export type RootWrapKind = z.infer<typeof RootWrapKindSchema>;

export const RecoveryStatusResponse = z.object({
  provisioned: z.boolean(),
  recoveryPublicKey: z.string().nullable(),
  devicesMissingWrap: z.array(z.string()), // deviceIds of this user's active devices with no wrap yet
  /**
   * Which passphrases can reach this account's root, sorted.
   *
   * **`.optional()` rather than `.default([])`, and the difference is not cosmetic.** A `.default`
   * makes the field optional on input and *required* on the inferred output type -- which would be
   * a lie here, because `getRecoveryStatus` casts the JSON (`as RecoveryStatusResponse`) instead of
   * parsing it, so no default is ever applied at runtime. A relay predating `UserRootWrap` omits
   * the field, the type would claim an array, and the first `.includes()` would throw on
   * `undefined`. Optional makes the compiler force the guard that reality requires.
   */
  rootWrapKinds: z.array(RootWrapKindSchema).optional(),
  /**
   * True when no `password` wrap exists, i.e. when the password cannot reach the root.
   *
   * Redundant with `rootWrapKinds` by construction, and sent anyway so that the security claim has
   * exactly one definition -- the server's `recovery.SecureTier` -- rather than one per client that
   * re-derives it.
   *
   * Optional for the same reason as the field above, and note which way an absent value has to be
   * read: **not** as `true`. "This relay did not tell me" and "this account's password cannot reach
   * its root" are different facts, and conflating them would advertise a security property that was
   * never asserted. A client with no answer should say so rather than claim the stronger tier.
   */
  secure: z.boolean().optional(),
  /**
   * True when the user switched to secure tier on purpose (#872), as opposed to an account that is
   * secure only because it has never adopted normal tier -- the two look the same in
   * `rootWrapKinds`. A client must not adopt normal tier on its own while this is true; the relay
   * refuses the write anyway. Absent from a relay predating the field, which a client reads as
   * "not known" and treats by the older rule.
   */
  secureTierChosen: z.boolean().optional(),
});
export type RecoveryStatusResponse = z.infer<typeof RecoveryStatusResponse>;

/** `GET /auth/recovery/root-wrap/{kind}`: one wrap of the root, with the key it is a wrap of. */
export const RootWrapResponse = z.object({
  recoveryPublicKey: z.string(),
  kind: RootWrapKindSchema,
  wrap: z.string(),
});
export type RootWrapResponse = z.infer<typeof RootWrapResponse>;

/**
 * The body of `PUT /auth/recovery/root-wrap/{kind}`, carrying the wrap and **nothing else**.
 *
 * The same deliberate absence as {@link RecoveryCodeWrapReplaceRequest} below: no field for a
 * `recoveryPublicKey`, because writing a new one beside a new wrap orphans every `ArchiveKeyWrap`,
 * `UserRecoveryWrap` and `RecoveryShare` sealed to the old one -- silently and unrecoverably. The
 * kind is the path segment rather than a member, so a request cannot name one kind in its URL and
 * another in its body.
 */
export const RootWrapPutRequest = z.object({
  wrap: z.string().min(1),
  /**
   * Marks a `password` wrap as the user's explicit switch to normal tier (#872). An account that
   * chose secure tier accepts a password wrap only with this set, which also clears the choice; an
   * automatic adoption or a heal leaves it out.
   */
  chooseNormalTier: z.boolean().optional(),
});
export type RootWrapPutRequest = z.infer<typeof RootWrapPutRequest>;

/**
 * A replacement for `User.recoveryCodeWrap`, carrying the wrap and **deliberately nothing else**.
 *
 * This is the body of `PUT /auth/recovery/code-wrap`: a user who still holds a device re-seals the
 * USK they already have under a freshly generated code. The USK, `recoveryPublicKey`, every other
 * device's wrap and every guardian share are unchanged by that, which is the whole reason rotating
 * a *code* is safe where re-minting a *key* is not (`relay/enrolment.ts` refuses the latter because
 * it would orphan every other device's wrap).
 *
 * The absent field is the point. A rotation request that could also carry `recoveryPublicKey` would
 * make "must not change the key" a comparison somebody can get wrong, and getting it wrong orphans
 * every `ArchiveKeyWrap` the account owns -- silently, and unrecoverably. Here there is no field to
 * carry it, so the mistake is unrepresentable rather than merely guarded against. Do not add one:
 * changing the key is a different operation that has to re-seal every epoch key and re-issue every
 * device wrap and guardian share.
 */
export const RecoveryCodeWrapReplaceRequest = z.object({
  recoveryCodeWrap: z.string().min(1), // JSON {salt,nonce,ciphertext}, opaque to the relay
});
export type RecoveryCodeWrapReplaceRequest = z.infer<typeof RecoveryCodeWrapReplaceRequest>;

export const RecoveryWrapPostRequest = RecoveryWrapEntry; // an existing device fulfils a sibling
export type RecoveryWrapPostRequest = z.infer<typeof RecoveryWrapPostRequest>;

export const RecoveryWrapResponse = z.object({
  recoveryPublicKey: z.string(),
  boxed: z.string(),
  nonce: z.string(),
  senderPublicKey: z.string(),
});
export type RecoveryWrapResponse = z.infer<typeof RecoveryWrapResponse>;

export const RecoveryCodeWrapResponse = z.object({
  recoveryPublicKey: z.string(),
  recoveryCodeWrap: z.string(), // JSON {salt,nonce,ciphertext}
});
export type RecoveryCodeWrapResponse = z.infer<typeof RecoveryCodeWrapResponse>;

// ---- recovery shares (T6, mechanisms B + C) ----
export const RecoveryShareProvisionRequest = z.object({
  userId: z.string().min(1),
  threshold: z.number().int().min(2),
  totalShares: z.number().int().min(2),
  shares: z.array(z.object({
    guardianDeviceId: z.string().min(1),
    sealedShare: z.string().min(1),
    nonce: z.string().min(1),
    senderPublicKey: z.string().min(1),
  })).min(2),
});
export type RecoveryShareProvisionRequest = z.infer<typeof RecoveryShareProvisionRequest>;

export const RecoveryShareInfo = z.object({
  id: z.string(),
  userId: z.string(),
  guardianDeviceId: z.string(),
  threshold: z.number(),
  totalShares: z.number(),
  sealedShare: z.string(),
  nonce: z.string(),
  senderPublicKey: z.string(),
});
export type RecoveryShareInfo = z.infer<typeof RecoveryShareInfo>;

export const OrgRecoveryProvisionRequest = z.object({
  orgRecoveryPublicKey: z.string().min(1),
  threshold: z.number().int().min(2),
  totalShares: z.number().int().min(2),
  shares: z.array(z.object({
    adminDeviceId: z.string().min(1),
    sealedShare: z.string().min(1),
    nonce: z.string().min(1),
    senderPublicKey: z.string().min(1),
  })).min(2),
});
export type OrgRecoveryProvisionRequest = z.infer<typeof OrgRecoveryProvisionRequest>;

export const OrgRecoveryShareInfo = z.object({
  id: z.string(),
  workspaceId: z.string(),
  /**
   * Org public key this share reconstructs. Several generations coexist, because
   * archives stay wrapped to whichever key was current when they were written, so a
   * recovering admin has to know which quorum opens which archive. Absent on rows
   * predating generations.
   */
  orgRecoveryPublicKey: z.string().optional(),
  adminDeviceId: z.string(),
  threshold: z.number(),
  totalShares: z.number(),
  sealedShare: z.string(),
  nonce: z.string(),
  senderPublicKey: z.string(),
});
export type OrgRecoveryShareInfo = z.infer<typeof OrgRecoveryShareInfo>;

// ---- archive (T2) ----
/**
 * Which agent produced an archived transcript.
 *
 * Separate from {@link Vendor} on purpose — this is a *stored* value the relay keeps for the life
 * of an archive, so it can only ever grow — but it must not fall *behind*: the daemon translates
 * `Vendor` into this at archive time, and a vendor missing here would make that translation
 * unrepresentable and silently cost the session its archive. `gemini` is here for that reason and
 * no other; nothing about archival is ACP-specific.
 */
export const ArchiveVendorSchema = z.enum(["claude", "codex", "gemini"]);
export type ArchiveVendor = z.infer<typeof ArchiveVendorSchema>;

export const ArchiveStatusSchema = z.enum(["active", "complete", "partial", "failed"]);
export type ArchiveStatus = z.infer<typeof ArchiveStatusSchema>;

/**
 * Storage mode inside `relay` mode (#169 §0):
 * - `raw`: plaintext stored in object storage; server operator and workspace owner can read it;
 *   every chunk carries a SHA-256 digest checked on read.
 * - `encrypted`: `secretbox(K_s)` sealed per chunk with key wraps per recipient.
 */
export const ArchiveModeSchema = z.enum(["raw", "encrypted"]);
export type ArchiveMode = z.infer<typeof ArchiveModeSchema>;

/**
 * Per-chunk / per-projection encoding marker (#169 §4.1), bound to the slot at registration time
 * and verified on confirm so a mode flip mid-session cannot mislabel an in-flight upload.
 */
export const ArchiveChunkEncodingSchema = z.enum(["raw", "sealed"]);
export type ArchiveChunkEncoding = z.infer<typeof ArchiveChunkEncodingSchema>;

export const ArchiveRecoveryModeSchema = z.enum(["none", "guardians", "org-key"]);
export type ArchiveRecoveryMode = z.infer<typeof ArchiveRecoveryModeSchema>;

export const ArchiveCreateRequest = z.object({
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  ownerUserId: z.string().min(1),
  machineId: z.string().optional(),
  vendor: ArchiveVendorSchema,
  parentSessionId: z.string().optional(),
});
export type ArchiveCreateRequest = z.infer<typeof ArchiveCreateRequest>;

export const ArchiveInfo = z.object({
  id: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  ownerUserId: z.string(),
  machineId: z.string().optional(),
  vendor: ArchiveVendorSchema,
  status: ArchiveStatusSchema,
  /**
   * The workspace's active archive storage mode (`raw` | `encrypted`) when reported by the relay.
   * Readers MUST use each chunk/projection's own `encoding` marker as the authority on how to
   * decode, since a workspace may flip `raw -> encrypted` mid-life (#169 §4.1, §4.3).
   */
  archiveMode: ArchiveModeSchema.optional(),
  currentKeyId: z.number().default(0),
  chunkCount: z.number(),
  totalBytes: z.number(),
  parentSessionId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  ownerRecoveryPublicKey: z.string().nullable(),
  orgRecoveryPublicKey: z.string().nullable(),
  /**
   * The newest **confirmed** portable-transcript revision this archive holds (see
   * `portable-history.ts`), absent when it holds none — every archive written before portable
   * history existed, and every one whose daemon has not finalized yet.
   *
   * Carried so a resuming daemon can seal the *next* revision rather than collide with one already
   * confirmed. Optional and additive: an older relay never sends it, and an older daemon drops it.
   */
  projectionRevision: z.number().int().positive().optional(),
});
export type ArchiveInfo = z.infer<typeof ArchiveInfo>;

export const ArchiveStatusPatch = z.object({
  status: ArchiveStatusSchema,
}).merge(WriterLeaseFields);
export type ArchiveStatusPatch = z.infer<typeof ArchiveStatusPatch>;

export const ArchiveRotateKeyRequest = z.object({
  reason: z.string().optional(),
  /**
   * Caller-generated id making an immediate rotation retry idempotent. Retrying with
   * the same id returns the epoch the first attempt created rather than advancing
   * again, so a lost response does not burn an epoch. Compared against the most
   * recently applied id only.
   */
  operationId: z.string().min(1).max(200).optional(),
}).merge(WriterLeaseFields);
export type ArchiveRotateKeyRequest = z.infer<typeof ArchiveRotateKeyRequest>;

export const ArchiveRotateKeyResponse = z.object({
  newKeyId: z.number(),
});
export type ArchiveRotateKeyResponse = z.infer<typeof ArchiveRotateKeyResponse>;

export const ChunkRegisterRequest = z.object({
  index: z.number().int().nonnegative(),
  /**
   * The key epoch the caller sealed this chunk under. The relay rejects the
   * registration when it no longer matches the archive's current epoch, so a
   * rotation that landed after sealing cannot stamp the chunk with an epoch
   * whose wraps hold a different key.
   */
  expectedKeyId: z.number().int().nonnegative().optional(),
}).merge(WriterLeaseFields);
export type ChunkRegisterRequest = z.infer<typeof ChunkRegisterRequest>;

export const ChunkRegisterResponse = z.object({
  index: z.number(),
  objectKey: z.string(),
  /** The epoch actually stamped on the chunk. */
  keyId: z.number(),
  /**
   * The encoding (`raw` | `sealed`) bound to this chunk registration (#169 §4.1). Confirm MUST
   * echo the same encoding; absent from older relays (which only support `sealed`).
   */
  encoding: ArchiveChunkEncodingSchema.optional(),
  putUrl: z.string().url(),
  /** Additional HTTP headers required on the presigned PUT (e.g., SSE headers, #169 §D Q2). */
  putHeaders: z.record(z.string(), z.string()).optional(),
  ttlSeconds: z.number(),
});
export type ChunkRegisterResponse = z.infer<typeof ChunkRegisterResponse>;

export const ChunkConfirmRequest = z.object({
  /** Empty string for `raw` chunks; non-empty base64 secretbox nonce for `sealed` chunks. */
  nonce: z.string(),
  size: z.number().int().positive(),
  /**
   * The epoch the caller registered this chunk under. Rejected when the slot has
   * since been re-stamped, so a late confirmation from a writer whose registration
   * was superseded cannot attach its nonce to someone else's ciphertext.
   */
  expectedKeyId: z.number().int().nonnegative().optional(),
  /** Daemon-asserted encoding marker; refused with 409 if it disagrees with registration (#169 §4.1). */
  encoding: ArchiveChunkEncodingSchema.optional(),
  /** Lowercase hex SHA-256 of the uploaded chunk bytes; required for `raw` chunks (#169 §4.6). */
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).merge(WriterLeaseFields);
export type ChunkConfirmRequest = z.infer<typeof ChunkConfirmRequest>;

/**
 * Claim the slot for one portable-transcript revision: `POST /archives/:sessionId/projections`.
 *
 * The same register / PUT / confirm shape as a chunk, and the same epoch rule: the relay stamps the
 * `keyId`, refuses a stale `expectedKeyId` with `key_epoch_changed`, and an already-confirmed
 * revision is immutable (`projection_already_confirmed`). The daemon chooses the revision — one past
 * {@link ArchiveInfo}'s `projectionRevision` — because a revision is a statement about *which
 * reconstruction of the history* this is, and only the writer knows when that changed.
 */
export const ProjectionRegisterRequest = z.object({
  revision: z.number().int().positive().max(2147483647),
  /**
   * How much of the vendor transcript the daemon had archived when it built this revision, which the
   * relay stores and hands back as {@link ArchiveProjectionEntry}'s `coversBytes`.
   *
   * Optional and additive, and the relay treats an absent one as unknown rather than as zero: a
   * daemon that predates this field must not make its own projections look like they cover nothing.
   */
  coversBytes: z.number().int().nonnegative().optional(),
  expectedKeyId: z.number().int().nonnegative().optional(),
}).merge(WriterLeaseFields);
export type ProjectionRegisterRequest = z.infer<typeof ProjectionRegisterRequest>;

export const ProjectionRegisterResponse = z.object({
  revision: z.number(),
  objectKey: z.string(),
  /** The epoch actually stamped on the revision. */
  keyId: z.number(),
  encoding: ArchiveChunkEncodingSchema.optional(),
  putUrl: z.string().url(),
  putHeaders: z.record(z.string(), z.string()).optional(),
  ttlSeconds: z.number(),
});
export type ProjectionRegisterResponse = z.infer<typeof ProjectionRegisterResponse>;

/** `PUT /archives/:sessionId/projections/:revision`. */
export const ProjectionConfirmRequest = z.object({
  nonce: z.string(),
  size: z.number().int().positive(),
  expectedKeyId: z.number().int().nonnegative().optional(),
  encoding: ArchiveChunkEncodingSchema.optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).merge(WriterLeaseFields);
export type ProjectionConfirmRequest = z.infer<typeof ProjectionConfirmRequest>;

export const ChunkInfo = z.object({
  index: z.number(),
  keyId: z.number(),
  nonce: z.string(),
  size: z.number(),
  confirmed: z.boolean(),
  encoding: ArchiveChunkEncodingSchema.optional(),
  sha256: z.string().optional(),
});
export type ChunkInfo = z.infer<typeof ChunkInfo>;

// ---- archive read (T4) ----
export const ArchiveChunkEntry = z.object({
  index: z.number(),
  keyId: z.number(),
  nonce: z.string(),
  size: z.number(),
  encoding: ArchiveChunkEncodingSchema.optional(),
  sha256: z.string().optional(),
  getUrl: z.string().url(),
});
export type ArchiveChunkEntry = z.infer<typeof ArchiveChunkEntry>;

// One exported const per branch, as every other discriminated union here declares them:
// an anonymous object literal inline in the union emits as an inline JSON Schema object,
// which a struct generator has no name to give. See schema/unions.test.ts.
export const ArchiveUnwrapOwner = z.object({ kind: z.literal("owner"), boxed: z.string(), nonce: z.string(), senderPublicKey: z.string(), keyId: z.number() });
export const ArchiveUnwrapGrant = z.object({ kind: z.literal("grant"), boxed: z.string(), nonce: z.string(), senderPublicKey: z.string(), keyId: z.number() });
/** Opened with the reconstructed org recovery secret (mechanism C). */
export const ArchiveUnwrapOrg = z.object({ kind: z.literal("org"), boxed: z.string(), nonce: z.string(), senderPublicKey: z.string(), keyId: z.number() });

export const ArchiveUnwrapMaterial = z.discriminatedUnion("kind", [
  ArchiveUnwrapOwner,
  ArchiveUnwrapGrant,
  ArchiveUnwrapOrg,
]);
export type ArchiveUnwrapMaterial = z.infer<typeof ArchiveUnwrapMaterial>;

/**
 * One sealed or raw portable-transcript revision, addressed like a chunk: a presigned GET for its
 * payload, the nonce (empty when `encoding === "raw"`), optional SHA-256 digest, and the key epoch
 * whose wraps open it. `size` is the plaintext length the daemon confirmed, which is what lets a
 * reader decline an oversized projection before fetching it.
 *
 * Deliberately **not** in `chunks`. `chunks` is the vendor's transcript byte for byte, reassembled
 * by concatenation (a fork restore writes it back to disk), so a projection mixed into it would
 * corrupt every reader that predates this field. A separate member is one an older reader strips.
 */
export const ArchiveProjectionEntry = z.object({
  revision: z.number().int().positive(),
  keyId: z.number(),
  nonce: z.string(),
  size: z.number(),
  encoding: ArchiveChunkEncodingSchema.optional(),
  sha256: z.string().optional(),
  /**
   * How much of the vendor transcript the **daemon had archived** when it built this revision.
   *
   * A projection is a rendering of whatever raw history existed at the moment it was built, and a
   * resumed session appends more afterwards. Comparing this against the contents response's own
   * chunk sizes is what tells a reader whether the projection still covers the archive, so a
   * projection that went stale — a resume whose own projection failed to seal — falls back to the
   * raw transcript rather than hiding the newer turns.
   *
   * Optional and additive: a daemon that does not send it, or an archive written before it existed,
   * reads as "unknown", and the reader then prefers the projection as it always did.
   */
  coversBytes: z.number().int().nonnegative().optional(),
  getUrl: z.string().url(),
});
export type ArchiveProjectionEntry = z.infer<typeof ArchiveProjectionEntry>;

export const ArchiveContentsResponse = z.object({
  archive: ArchiveInfo,
  chunks: z.array(ArchiveChunkEntry),
  unwraps: z.array(ArchiveUnwrapMaterial),
  urlTtlSeconds: z.number(),
  /**
   * The newest confirmed portable transcript, when the archive has one. Its `keyId` is covered by
   * `unwraps` exactly as a chunk's is. Absent from an older relay and from an older archive, and the
   * reader then falls back to the vendor's raw-transcript normalizer — when one exists.
   */
  projection: ArchiveProjectionEntry.optional(),
});
export type ArchiveContentsResponse = z.infer<typeof ArchiveContentsResponse>;

export const ArchiveDeleteResponse = z.object({
  deleted: z.boolean(),
  sessionId: z.string(),
  deletedObjects: z.number().int().nonnegative(),
});
export type ArchiveDeleteResponse = z.infer<typeof ArchiveDeleteResponse>;

export const WorkspaceArchiveSummary = z.object({
  id: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  ownerUserId: z.string(),
  machineId: z.string().optional(),
  vendor: ArchiveVendorSchema,
  status: ArchiveStatusSchema,
  chunkCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  hasRawChunks: z.boolean(),
  hasSealedChunks: z.boolean(),
  parentSessionId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WorkspaceArchiveSummary = z.infer<typeof WorkspaceArchiveSummary>;

export const WorkspaceArchivesResponse = z.object({
  archives: z.array(WorkspaceArchiveSummary),
  totalBytes: z.number().int().nonnegative(),
  quotaBytes: z.number().int().nonnegative(),
});
export type WorkspaceArchivesResponse = z.infer<typeof WorkspaceArchivesResponse>;

export const MachineDecommissionResponse = z.object({
  machineId: z.string(),
  sealedArchives: z.number().int().nonnegative(),
  fenceEpoch: z.number().int().nonnegative(),
});
export type MachineDecommissionResponse = z.infer<typeof MachineDecommissionResponse>;

// ---- archive fork (T5) ----
export const ArchiveForkRequest = z.object({
  targetMachineId: z.string().min(1),
  newSessionId: z.string().min(1),
  cwd: z.string().min(1).optional(),
});
export type ArchiveForkRequest = z.infer<typeof ArchiveForkRequest>;

export const ArchiveForkResponse = z.object({
  newSessionId: z.string(),
  archiveId: z.string(),
});
export type ArchiveForkResponse = z.infer<typeof ArchiveForkResponse>;

export const SessionForkEvent = z.object({
  type: z.literal("session.fork"),
  archiveSessionId: z.string(),
  newSessionId: z.string(),
  parentSessionId: z.string(),
  vendor: ArchiveVendorSchema,
  cwd: z.string().optional(),
  workspaceId: z.string(),
  /**
   * The user who asked for the fork, as the relay authenticated them (issue #875). A fork starts an
   * agent on this machine, so the daemon applies the same role gate to it that it applies to a
   * spawn, and refuses a fork that does not say who asked. Optional only so that an older relay's
   * event still parses -- and is then refused.
   */
  requestedBy: z.string().min(1).optional(),
});
export type SessionForkEvent = z.infer<typeof SessionForkEvent>;

export const SessionRotateKeyEvent = z.object({
  type: z.literal("session.rotate-key"),
  sessionId: z.string(),
  archiveId: z.string(),
  newKeyId: z.number(),
});
export type SessionRotateKeyEvent = z.infer<typeof SessionRotateKeyEvent>;

/**
 * Who an archive key wrap is boxed for. `owner` and `org` are recovery keys; `relay` is the relay's
 * grant key in a trusted workspace (#980, design note 2026-10-26 addendum A), which the relay
 * re-seals to authorised readers on `GET /archives/{id}/contents` and never stores the re-seals.
 */
export const ArchiveKeyWrapRecipientSchema = z.enum(["owner", "org", "relay"]);
export type ArchiveKeyWrapRecipient = z.infer<typeof ArchiveKeyWrapRecipientSchema>;

export const ArchiveKeyWrapPostRequest = z.object({
  keyId: z.number().int().nonnegative().default(0),
  recipient: ArchiveKeyWrapRecipientSchema,
  boxed: z.string().min(1),
  nonce: z.string().min(1),
  senderPublicKey: z.string().min(1),
}).merge(WriterLeaseFields);
export type ArchiveKeyWrapPostRequest = z.infer<typeof ArchiveKeyWrapPostRequest>;

export const WorkspaceArchiveSettingsRequest = z
  .object({
    archiveEnabled: z.boolean().optional(),
    archiveMode: ArchiveModeSchema.optional(),
    archiveRetentionDays: z.number().int().nonnegative().optional(),
    archiveQuotaBytes: z.number().int().nonnegative().optional(),
    recoveryMode: ArchiveRecoveryModeSchema.optional(),
    orgRecoveryPublicKey: z.string().min(1).nullable().optional(),
  })
  .superRefine((settings, ctx) => {
    if (settings.recoveryMode !== "org-key") return;
    if (typeof settings.orgRecoveryPublicKey === "string" && settings.orgRecoveryPublicKey.trim().length > 0) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["orgRecoveryPublicKey"],
      message: "org-key mode requires orgRecoveryPublicKey",
    });
  });
export type WorkspaceArchiveSettingsRequest = z.infer<typeof WorkspaceArchiveSettingsRequest>;

export const WorkspaceArchiveSettingsResponse = z.object({
  id: z.string(),
  name: z.string(),
  archiveEnabled: z.boolean(),
  archiveMode: ArchiveModeSchema,
  archiveRetentionDays: z.number().int().nonnegative(),
  archiveQuotaBytes: z.number().int().nonnegative(),
  recoveryMode: ArchiveRecoveryModeSchema,
  orgRecoveryPublicKey: z.string().nullable(),
  storageConfigured: z.boolean().optional(),
});
export type WorkspaceArchiveSettingsResponse = z.infer<typeof WorkspaceArchiveSettingsResponse>;

// ---- org tree + checkouts (U6) ----
export const OrgCheckoutInfo = z.object({
  checkoutId: z.string(),
  projectId: z.string(),
  machineId: MachineId,
  path: z.string(),
  daemonProjectId: z.string().nullable(),
  createdAt: Timestamp,
});
export type OrgCheckoutInfo = z.infer<typeof OrgCheckoutInfo>;

export const OrgProjectNode = z.object({
  projectId: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  createdAt: Timestamp,
  checkouts: z.array(OrgCheckoutInfo),
});
export type OrgProjectNode = z.infer<typeof OrgProjectNode>;

export const OrgWorkspaceNode = z.object({
  workspaceId: z.string(),
  name: z.string(),
  role: WorkspaceRole,
  createdAt: Timestamp,
  trustMode: WorkspaceTrustMode.optional(),
  visibility: WorkspaceVisibility.optional(),
  description: z.string().optional(),
  projects: z.array(OrgProjectNode),
});
export type OrgWorkspaceNode = z.infer<typeof OrgWorkspaceNode>;

export const OrgTree = z.object({
  workspaces: z.array(OrgWorkspaceNode),
});
export type OrgTree = z.infer<typeof OrgTree>;

/**
 * Per-user, relay-relative scope selection memory roamed across a user's devices (#2064).
 *
 * Keys are stripped of the client's local `contextId` (`serverId`) before upload:
 * - `projects`: `workspaceId` -> `ProjectEntry.key`
 * - `machines`: `workspaceId` -> `machineId`
 * - `sessions`: `${workspaceId}\n${projectKey}` -> `sessionId`
 * Local scopes (`contextId === "local"`) never enter this payload.
 */
export const SelectionMemoryState = z.object({
  projects: z.record(z.string(), z.string()),
  machines: z.record(z.string(), z.string()),
  sessions: z.record(z.string(), z.string()),
});
export type SelectionMemoryState = z.infer<typeof SelectionMemoryState>;

export const SelectionMemoryGetResponse = z.object({
  version: z.number().int().positive(),
  state: SelectionMemoryState,
  updatedAt: Timestamp,
});
export type SelectionMemoryGetResponse = z.infer<typeof SelectionMemoryGetResponse>;

export const SelectionMemoryPutRequest = z.object({
  version: z.number().int().positive(),
  state: SelectionMemoryState,
  baseUpdatedAt: Timestamp.nullable(),
});
export type SelectionMemoryPutRequest = z.infer<typeof SelectionMemoryPutRequest>;

export const SelectionMemoryPutResponse = z.object({
  version: z.number().int().positive(),
  updatedAt: Timestamp,
});
export type SelectionMemoryPutResponse = z.infer<typeof SelectionMemoryPutResponse>;

export const SelectionMemoryConflictResponse = z.object({
  error: z.string(),
  version: z.number().int().positive(),
  state: SelectionMemoryState,
  updatedAt: Timestamp.nullable(),
});
export type SelectionMemoryConflictResponse = z.infer<typeof SelectionMemoryConflictResponse>;

export const CheckoutCreateRequest = z.object({
  machineId: MachineId,
  path: z.string().min(1),
  daemonProjectId: z.string().min(1).optional(),
});
export type CheckoutCreateRequest = z.infer<typeof CheckoutCreateRequest>;

export const OrgEvent = z.object({
  type: z.literal("org"),
  change: z.enum([
    "workspace.created", "workspace.removed",
    "project.created", "project.removed",
    "checkout.created", "checkout.removed",
    "member.changed",
  ]),
  workspaceId: z.string(),
  projectId: z.string().optional(),
  checkoutId: z.string().optional(),
});
export type OrgEvent = z.infer<typeof OrgEvent>;

export const UplinkMessage = z.discriminatedUnion("type", [
  UplinkPresence,
  UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved, UplinkKeyGrant,
  // Additive: a relay built before mentions existed drops what it cannot parse, and the badges
  // simply stay Phase 1's -- in-memory and per-daemon -- rather than the uplink being refused.
  UplinkMentionState,
  // Additive for the same reason: a relay built before configurable names drops it, and the
  // machine keeps whatever name it enrolled with until this daemon reconnects to a newer one.
  UplinkMachineName,
]);
export type UplinkMessage = z.infer<typeof UplinkMessage>;
