/**
 * The relay's live layer, with no wire attached.
 *
 * Everything that decides *who may hear what* lives here: the handshake, the visibility rooms, the
 * `room` join authorization, frame and signal forwarding, the registry, presence, the writer fence,
 * and the REST-side event bridges. It was extracted verbatim from `live.ts` when the raw-WebSocket
 * ingress was added (architecture §8.1/§8.3), for one reason: a second ingress that reimplemented
 * any of this would give the relay two authorization implementations, and two implementations of an
 * authorization rule drift. The whole migration exists to avoid that.
 *
 * **This module imports no transport.** Not `socket.io`, not `ws`. It talks to {@link LiveHub} and
 * {@link LiveConnection} (`live-hub.ts`), which between them expose join/leave/send/close/emit/
 * enumerate and nothing else. `live-core-seam.test.ts` reads this file and fails if a transport
 * import appears — the seam is enforced, not merely intended.
 *
 * The ingresses own the other half: framing, the connection lifecycle, and delivery.
 * `live.ts` is the socket.io ingress; `live-ws.ts` is the raw-WebSocket one.
 */
import type { EventEmitter } from "node:events";
import {
  RelayFrame, RoomRequest, SignalMessage, UplinkMessage,
  type MachineFencedEvent, type RegistryEvent, type RegistrySession, type RelayViewerLeft,
  type SessionForkEvent, type SessionRotateKeyEvent,
} from "@cadre/protocol";
import { toMachineInfo, type MachineAdvertisements } from "./advertisements.js";
import type { Principal, RelayAuth } from "./auth.js";
import { canRead, effectiveRole } from "./effective-role.js";
import type { LiveConnection, LiveHub } from "./live-hub.js";
import type { PresenceTracker } from "./presence.js";
import {
  machineRooms,
  machineRoomsUnknown,
  readVisibility,
  resyncVisibilityRooms,
  userPresenceRooms,
  userRoom,
  visibilityRooms,
  type Visibility,
} from "./registry-rooms.js";
import { type RelayStore } from "./store.js";

export type LiveDeps = {
  store: RelayStore;
  auth: RelayAuth;
  online: Set<string>;
  /** machineId -> what its uplink advertised: vendors, and the `(vendor, mode)` pairs when it says. */
  advertisements: MachineAdvertisements;
  presence: PresenceTracker;
  /** 3R/T5: REST share creations and session.fork requests arrive here; forwarded to the target machine's uplink room. */
  shareEvents?: EventEmitter;
  /** U6: REST org mutations arrive here; forwarded to affected user rooms. */
  orgEvents?: EventEmitter;
  touchIntervalMs?: number;
  /** F1: operator-visible warning sink for fenced uplinks. */
  log?: (line: string) => void;
};

/**
 * What a successful handshake resolved, and the only thing an ingress must carry from its
 * handshake into {@link LiveCore.connect}.
 *
 * `visibility` is read *during* the handshake, never in the connection handler — see
 * {@link LiveCore.authenticate}.
 */
export type LiveHandshake = {
  principal: Principal;
  /** Users only. A machine principal has no registry visibility of its own. */
  visibility?: Visibility;
};

/**
 * The per-connection halves of the protocol, one per inbound message kind.
 *
 * `onRoom` is **undefined for a machine principal**, and that is the shape of the fact rather than
 * a convenience: socket.io registers no `room` listener on an uplink socket, so a `room` message
 * from a machine is not merely denied there, it is not answered at all. Making it undefined here
 * lets each ingress decide what its wire can say about "there is no handler", instead of the core
 * inventing an answer socket.io never gave. Likewise `onUplink` is undefined for a user.
 */
export type LiveConnectionHandlers = {
  onRoom?: (raw: unknown) => Promise<{ ok: boolean }>;
  onFrame: (raw: unknown) => void;
  onSignal: (raw: unknown) => void;
  onUplink?: (raw: unknown) => void;
  onDisconnect: () => void;
};

export type LiveCore = {
  /**
   * Verify a token and read everything the connection handler will need synchronously.
   *
   * Returns null for *every* refusal — absent token, bad signature, unrecognised `kind`, a token
   * under the authorization-epoch floor, or a store read that failed. One verdict, because the
   * socket.io middleware this replaced had one: `next(new Error("unauthorized"))`.
   */
  authenticate: (token: string | null) => Promise<LiveHandshake | null>;
  /** Wire up an authenticated connection. Joins its rooms synchronously before returning. */
  connect: (connection: LiveConnection, handshake: LiveHandshake) => LiveConnectionHandlers;
};

const sessionBelongsToMachine = (session: RegistrySession, machineId: string): boolean =>
  session.machineId === machineId;

/**
 * Drop the live connections of one principal whose token no longer clears the floor, after telling
 * them why (§4.3).
 *
 * §4.3 asks for more than refusing future tokens: "the relay ... rejects any token whose `aze`
 * is below it, **disconnecting live sockets for that principal**". Without this half, a client
 * that is already connected keeps its access until it happens to reconnect — and §2.4 measured
 * that the relay never revalidates a live socket, so "happens to reconnect" can mean never.
 * That is exactly the hole that made the earlier `role.changed` pub/sub design theatre.
 *
 * **The predicate is `checkToken`'s, not "everything in the room".** A raised floor is learned
 * from a poll, so a client can legitimately reconnect with a *new* token at the new epoch in
 * the window between `cadre-api` committing the bump and this relay reading it; dropping the
 * whole room would kick a connection that is entitled to be there. So each connection is judged by
 * the epoch it authenticated with, exactly as `auth.ts` judges a token: no `aze` fails once a
 * floor exists, a floor that is not a safe integer fails everything, and `aze < floor` fails.
 *
 * The close itself follows `fenceOtherUplinks`, deliberately rather than by coincidence: emit
 * the terminal reason, then defer the close by one tick so the packet reaches the wire before
 * the transport closes under it. A second pattern for the same problem would be a second thing
 * to get wrong.
 *
 * Rooms rather than a connection registry, because the rooms already exist and are already the
 * relay's authorization scope: a user principal joins `user:<id>` on connect, and a machine
 * principal joins `uplink:<id>`. With the Redis adapter attached, socket.io's `fetchSockets` and
 * `disconnect` both reach other nodes, so one node's consumer can drop a socket held by
 * another — but that is a bonus, not the mechanism: every node applies every event to its own
 * floor, so each drops the connections it holds. Going through the hub means the raw-WebSocket
 * ingress is covered by the same call rather than needing a second one nobody would remember.
 *
 * Returns how many connections were dropped.
 */
export const disconnectPrincipalIn = async (
  hub: LiveHub,
  principal: { kind: string; id: string },
  floor: number,
  event: unknown,
): Promise<number> => {
  const room = principal.kind === "machine" ? `uplink:${principal.id}` : `user:${principal.id}`;
  const connections = await hub.connectionsIn(room);
  const doomed = connections.filter((connection) => {
    if (!Number.isSafeInteger(floor)) return true;
    const aze = connection.principal?.aze;
    return !Number.isSafeInteger(aze) || (aze as number) < floor;
  });
  if (doomed.length === 0) return 0;
  for (const connection of doomed) connection.send("revoked", event);
  setTimeout(() => {
    // Guarded because this runs outside any promise chain: a throw here would reach the process
    // as an uncaught exception, and a socket that cannot be closed is not worth a relay that
    // cannot serve. The consumer keeps the principal queued and retries on its next poll.
    try {
      for (const connection of doomed) connection.close();
    } catch {
      // observed by the retry, not here
    }
  }, 0);
  return doomed.length;
};

export const createLiveCore = (hub: LiveHub, deps: LiveDeps): LiveCore => {
  const connections = new Map<string, number>();
  const touchIntervalMs = deps.touchIntervalMs ?? 30_000;

  /**
   * The single choke point for every registry event, now with an address.
   *
   * It used to be `io.to("clients").emit(...)` — one room every user socket joined unconditionally.
   * The room list comes from {@link machineRooms} / {@link userPresenceRooms}, which decompose
   * `effectiveRole`'s machine-scope layers rather than restating them; see `registry-rooms.ts`.
   *
   * An empty list emits nothing at all. That is the fail-closed direction: an event whose subject
   * has no derivable audience is dropped rather than widened.
   */
  const broadcast = (rooms: readonly string[], event: RegistryEvent): void => {
    if (rooms.length === 0) return;
    hub.emit(rooms, "registry", event);
  };

  /**
   * Address an event by machine id when the machine row is not already in hand.
   *
   * One primary-key read per session event. Deliberately uncached: a cache keyed by machine id would
   * have to be invalidated by `setMachineWorkspace`, and a stale entry there is a delivery to a
   * workspace that no longer owns the machine — a privacy bug traded for a lookup that Postgres
   * answers from an index.
   */
  const broadcastForMachine = async (machineId: string, event: RegistryEvent): Promise<void> => {
    const machine = await deps.store.findMachine(machineId);
    broadcast(machine === null ? machineRoomsUnknown(machineId) : machineRooms(machine), event);
  };

  /**
   * Re-derive one user's visibility rooms on every connection they hold, anywhere in the fleet.
   *
   * ## Why membership changes are applied, not deferred
   *
   * A user added to a workspace mid-connection is not in its room, and a user *removed* from one is
   * still in it. Accepting that until reconnect would mean revocation does not take effect on a
   * live socket — precisely the hole §4.3 closed for tokens, where "happens to reconnect" was
   * measured to mean "never". So the relay applies it.
   *
   * ## Why this hook and not the lifecycle outbox
   *
   * `lifecycle-outbox.ts` consumes `cadre-api`'s stream, which carries `authorization.epoch.bumped`
   * and tombstones — not workspace membership — and `packages/api` is not this change's to extend.
   * The relay already has the notification it needs: every route that mutates membership emits an
   * `org` event naming the affected users, and this file already forwards those to `user:<id>`. The
   * rooms are re-derived from the same signal, so there is one membership-change path, not two.
   *
   * ## Why the hub, not a connection registry
   *
   * With the Redis adapter attached, socket.io's `fetchSockets` and the returned `RemoteSocket`'s
   * `join`/`leave` reach sockets held by other nodes, so the one node that served the REST call
   * fixes the whole fleet. That is the same mechanism `disconnectPrincipalIn` relies on, for the
   * same reason.
   */
  const resyncVisibility = async (userId: string): Promise<void> => {
    const held = await hub.connectionsIn(userRoom(userId));
    if (held.length === 0) return; // nobody connected: nothing to fix, and no query to waste
    const desired = visibilityRooms(await readVisibility(deps.store, userId));
    await Promise.all(held.map((connection) => resyncVisibilityRooms(connection, desired)));
  };

  const emitPresence = async (sessionId: string, machineId: string): Promise<void> => {
    const viewers = await deps.presence.listViewers(sessionId);
    hub.emit([`session:${sessionId}`, `uplink:${machineId}`], "presence", { type: "presence", sessionId, viewers });
  };

  /**
   * Tell the owning machine that a relay viewer is gone.
   *
   * The merged presence list this relay computes is not enough. The daemon keeps its *own* 3a viewer
   * registry, into which a relay attach inserts a connection keyed `relay:<machineId>:<userId>`, and
   * nothing local ever retires it — `manager.onDisconnect` fires for local WebSocket clients only.
   * So the relay is the only party that can close that entry, and until it does the daemon believes
   * someone is still watching, which is the condition it uses to decide *not* to escalate an
   * unanswered permission prompt out of band.
   */
  const notifyViewerLeft = (machineId: string, sessionId: string, userId: string): void => {
    const event: RelayViewerLeft = { type: "relay.viewer.left", machineId, sessionId, userId };
    hub.emit([`uplink:${machineId}`], "viewer.left", event);
  };

  /**
   * Retire a relay viewer's presence entry, and tell the machine **only when their last connection
   * for this session has gone**.
   *
   * The distinction is the whole point. Relay presence counts per socket, but the daemon knows this
   * viewer by one connection id per *user* (`relay:<machineId>:<userId>`), so a per-socket departure
   * would retire the daemon's attachment — and release the turn it was holding — while another tab of
   * the same person is still watching. `removeRelayViewer` returns the merged list, and a surviving
   * `verified` entry for this user is exactly the evidence that another socket remains.
   */
  const retireRelayViewer = async (sessionId: string, userId: string, machineId: string | undefined): Promise<void> => {
    const viewers = await deps.presence.removeRelayViewer(sessionId, userId);
    if (machineId === undefined) return;
    const stillWatching = viewers.some((viewer) => viewer.userId === userId && viewer.verified === true);
    if (!stillWatching) notifyViewerLeft(machineId, sessionId, userId);
    await emitPresence(sessionId, machineId);
  };

  const upsertSession = async (machineId: string, session: RegistrySession): Promise<void> => {
    if (!sessionBelongsToMachine(session, machineId)) return;
    await deps.store.upsertSession(session);
    // A session is visible to exactly whoever its machine is visible to: the relay has no
    // session-layer grant (see `effectiveRole`'s layer 1 note), so there is nothing narrower to say.
    await broadcastForMachine(machineId, { type: "registry.session.upsert", session });
  };

  /**
   * F1: hand the terminal `identity-fenced` reason to every *other* uplink for this
   * machine id and close them. Emitted before the close so the daemon can log it and
   * stop retrying; the close is deferred one tick so the packet reaches the wire first.
   * Returns how many live uplinks were fenced — a non-zero count is the duplicate-identity
   * signature, since a plain daemon restart has no second live uplink.
   */
  const fenceOtherUplinks = async (machineId: string, keepConnectionId: string, event: MachineFencedEvent): Promise<number> => {
    const others = (await hub.connectionsIn(`uplink:${machineId}`)).filter((other) => other.id !== keepConnectionId);
    if (others.length === 0) return 0;
    for (const other of others) other.send("fenced", event);
    setTimeout(() => {
      for (const other of others) other.close();
    }, 0);
    return others.length;
  };

  const removeSession = async (machineId: string, sessionId: string): Promise<void> => {
    const sessions = await deps.store.listSessions(machineId);
    const session = sessions.find((candidate) => candidate.sessionId === sessionId);
    if (!session || !sessionBelongsToMachine(session, machineId)) return;
    // The audience is resolved *before* the delete, deliberately. `registry.session.removed` carries
    // only a session id, so its address comes from the machine — and if that lookup were to fail
    // after the row was gone, the removal would be unannounced with nothing left to retry from. The
    // machine is the one this uplink is authenticated as, which `sessionBelongsToMachine` has just
    // confirmed owned the session.
    const machine = await deps.store.findMachine(machineId);
    await deps.store.removeSession(sessionId);
    broadcast(machine === null ? machineRoomsUnknown(machineId) : machineRooms(machine), {
      type: "registry.session.removed",
      sessionId,
    });
  };

  // The REST-side bridges. Subscribed once per core (no teardown; a second subscription would
  // double-forward), and they reach *both* ingresses because they go through the hub.
  deps.shareEvents?.on("share", (share: { machineId: string; userId?: string }) => {
    try {
      hub.emit([`uplink:${share.machineId}`], "share", share);
      // ...and re-derive the grantee's visibility, so their live sockets hear about that machine
      // from now on.
      //
      // A full resync rather than a bare `join(share:<machineId>)`, for two reasons. This emitter
      // carries two different things — `POST /machines/:id/shares` reports a real `Share`, while
      // workspace member add/patch fans one `MachineShareInfo` out per machine in the workspace
      // purely to tell the *daemon* a role, with no `Share` row behind it — and a blind join would
      // put a user in a room their entitlement does not come from. And a resync is subtractive, so
      // the revocation routes added since (issue #103: `DELETE /workspaces/:id/members/:userId` and
      // `DELETE /machines/:id/shares/:userId`) needed no second mechanism on this side — the same
      // re-derivation *removes* the room. Only the daemon needed a new signal; see below.
      if (share.userId !== undefined) void resyncVisibility(share.userId).catch(() => undefined);
    } catch {
      // never throw into the emitting REST route
    }
  });

  /**
   * The subtractive twin of `share` (issue #103): this user holds no machine-level role here.
   *
   * A separate event rather than a member of the `share` payload because of what a *daemon* that
   * predates it does with each shape — `MachineShareRevoked`'s doc comment has the full argument.
   * The relay half is symmetric with the grant: forward to the machine's uplink, then re-derive
   * the user's visibility rooms, which now subtracts.
   */
  deps.shareEvents?.on("share.revoked", (revocation: { machineId: string; userId?: string }) => {
    try {
      hub.emit([`uplink:${revocation.machineId}`], "share.revoked", revocation);
      if (revocation.userId !== undefined) void resyncVisibility(revocation.userId).catch(() => undefined);
    } catch {
      // never throw into the emitting REST route
    }
  });

  deps.shareEvents?.on("session.fork", ({ machineId, event }: { machineId: string; event: SessionForkEvent }) => {
    try {
      hub.emit([`uplink:${machineId}`], "session.fork", event);
    } catch {
      // never throw into the emitting REST route
    }
  });

  deps.shareEvents?.on("session.rotate-key", ({ machineId, event }: { machineId: string; event: SessionRotateKeyEvent }) => {
    try {
      hub.emit([`uplink:${machineId}`], "session.rotate-key", event);
    } catch {
      // never throw into the emitting REST route
    }
  });

  deps.orgEvents?.on("org", ({ event, userIds }: { event: unknown; userIds: string[] }) => {
    try {
      for (const userId of userIds) {
        hub.emit([userRoom(userId)], "org", event);
      }
      // The membership-change hook. Only the three changes that can move a user in or out of a
      // workspace re-derive rooms; `project.*` and `checkout.*` fire inside a workspace whose
      // membership is unchanged, and resyncing on those would spend two store reads per event to
      // compute the set the socket already has.
      const change = (event as { change?: unknown } | null)?.change;
      if (change === "member.changed" || change === "workspace.created" || change === "workspace.removed") {
        for (const userId of userIds) void resyncVisibility(userId).catch(() => undefined);
      }
    } catch {
      // never throw into the emitting REST route
    }
  });

  const authenticate = async (token: string | null): Promise<LiveHandshake | null> => {
    try {
      const principal = token ? await deps.auth.checkToken(token) : null;
      if (!principal) return null;
      // Visibility is read *here*, in the handshake, not after the connection is established — so
      // the rooms can be joined synchronously in `connect`. Two store reads deep in the connection
      // handler would leave a window between "client is connected" and "client is in its rooms" in
      // which a registry event is lost for good: the client's `GET /machines` snapshot has already
      // been taken, and the event that would have updated it was addressed to a room nobody had
      // joined yet.
      //
      // A failure here refuses the connection, because every handshake failure is treated alike.
      // That is the right end of the trade: the client's reconnect loop recovers, whereas admitting
      // a connection with empty visibility would produce a permanently registry-blind connection
      // that looks exactly like an idle deployment.
      if (principal.kind === "user") {
        return { principal, visibility: await readVisibility(deps.store, principal.id) };
      }
      return { principal };
    } catch {
      return null;
    }
  };

  const connectUser = (connection: LiveConnection, principal: Principal, visibility: Visibility): LiveConnectionHandlers => {
    void connection.join(userRoom(principal.id));
    // Derived in the handshake, joined synchronously here: from this line on, this connection is in
    // exactly the rooms its workspace memberships and explicit shares entitle it to, and it is in no
    // room that grants sight of anything else.
    for (const room of visibilityRooms(visibility)) void connection.join(room);
    // Then immediately re-derive, because the handshake read happened *before* this connection was
    // in `user:<id>` — and `resyncVisibility` finds connections through that room. A membership
    // mutation committing in the gap would resync a set this connection was not yet part of, and the
    // stale rooms joined a moment later would never be repaired for the life of the connection. This
    // call runs strictly after the join, so it either finds nothing to change or fixes exactly
    // that. Not awaited: it must not delay the connection, and every event it could affect is
    // addressed later than it.
    void resyncVisibility(principal.id).catch(() => undefined);

    const joinedSessions = new Set<string>();
    const sessionMachines = new Map<string, string>();
    let displayName = principal.id;
    const ready = (async () => {
      const user = await deps.store.findUserById(principal.id);
      displayName = user?.displayName ?? principal.id;
      if (await deps.presence.addOnline(principal.id)) {
        broadcast(userPresenceRooms(principal.id, visibility.workspaceIds), {
          type: "registry.user.online",
          userId: principal.id,
        });
      }
    })().catch(() => undefined);

    const touchTimer = setInterval(() => {
      void deps.presence.touch([...joinedSessions], principal.id).catch(() => undefined);
    }, touchIntervalMs);

    const onRoom = async (raw: unknown): Promise<{ ok: boolean }> => {
      try {
        const parsed = RoomRequest.safeParse(raw);
        if (!parsed.success) return { ok: false };
        const request = parsed.data;
        if (request.type === "session.leave") {
          void connection.leave(`session:${request.sessionId}`);
          if (joinedSessions.delete(request.sessionId)) {
            await retireRelayViewer(request.sessionId, principal.id, sessionMachines.get(request.sessionId));
          }
          return { ok: true };
        }
        const machineId =
          request.type === "machine.join"
            ? request.machineId
            : (await deps.store.findSession(request.sessionId))?.machineId;
        const machine = machineId ? await deps.store.findMachine(machineId) : null;
        const role = await effectiveRole(deps.store, principal.id, {
          machineId: machine?.id,
          sessionId: request.type === "session.join" ? request.sessionId : undefined,
        });
        if (!machine || !canRead(role)) return { ok: false }; // uniform deny
        void connection.join(request.type === "machine.join" ? `machine:${machine.id}` : `session:${request.sessionId}`);
        if (request.type === "session.join") {
          await ready;
          // The authorization lookups above are all awaits, so this connection may have gone while
          // they ran — and the disconnect handler has already walked `joinedSessions`, which did not
          // yet contain this one. Registering a viewer now would create one nothing will ever clean
          // up: the ghost this whole path exists to prevent.
          if (!connection.connected) return { ok: false };
          sessionMachines.set(request.sessionId, machine.id);
          // Idempotent per (connection, session). `addRelayViewer` counts, and a disconnect
          // decrements once per entry in `joinedSessions` — a Set — so a retried join (an attach
          // retry loop is the ordinary case) inflated the count past what any departure could ever
          // undo. The Redis TTL eventually healed it; the in-memory tracker ghosted the viewer
          // forever.
          if (!joinedSessions.has(request.sessionId)) {
            joinedSessions.add(request.sessionId);
            await deps.presence.addRelayViewer(request.sessionId, { userId: principal.id, name: displayName });
          }
          // Emitted either way: a retried join still wants to be told who is watching.
          await emitPresence(request.sessionId, machine.id);
        }
        return { ok: true };
      } catch {
        return { ok: false };
      }
    };

    const onFrame = (raw: unknown): void => {
      const parsed = RelayFrame.safeParse(raw);
      if (!parsed.success) return;
      const frame = parsed.data;
      const membership = frame.scope === "machine" ? `machine:${frame.machineId}` : `session:${frame.sessionId}`;
      if (!connection.rooms.has(membership)) return; // not authorized for this scope -> drop
      // senderUserId is relay-verified (always overwritten); targetUserId is daemon-only — strip it.
      hub.emit([`uplink:${frame.machineId}`], "frame", { ...frame, senderUserId: principal.id, targetUserId: undefined });
    };

    const onSignal = (raw: unknown): void => {
      const parsed = SignalMessage.safeParse(raw);
      if (!parsed.success) return;
      const sig = parsed.data;
      if (!connection.rooms.has(`machine:${sig.machineId}`)) return; // same auth as a machine-scoped frame
      hub.emit([`uplink:${sig.machineId}`], "signal", { ...sig, senderUserId: principal.id, targetUserId: undefined });
    };

    const onDisconnect = (): void => {
      clearInterval(touchTimer);
      void (async () => {
        for (const sessionId of joinedSessions) {
          await retireRelayViewer(sessionId, principal.id, sessionMachines.get(sessionId));
        }
        if (await deps.presence.removeOnline(principal.id)) {
          // Re-read rather than reuse the connect-time list. `resyncVisibility` can only update
          // *rooms* on a connection held by another node, not this closure, and a socket's rooms are
          // already cleared by the time a disconnect handler runs — so the workspace set captured at
          // connect is the one thing here that could be stale. It costs two indexed reads, once per
          // user going fully offline.
          //
          // The connect-time set is the fallback rather than the read's failure being fatal:
          // `removeOnline` has already committed the transition, so a rejected read would
          // otherwise turn a stale audience into no announcement at all.
          const { workspaceIds } = await readVisibility(deps.store, principal.id)
            .catch(() => ({ workspaceIds: visibility.workspaceIds }));
          broadcast(userPresenceRooms(principal.id, workspaceIds), {
            type: "registry.user.offline",
            userId: principal.id,
          });
        }
      })().catch(() => undefined);
    };

    return { onRoom, onFrame, onSignal, onDisconnect };
  };

  const connectMachine = (connection: LiveConnection, machineId: string): LiveConnectionHandlers => {
    const currentConnections = connections.get(machineId) ?? 0;
    connections.set(machineId, currentConnections + 1);

    const touched = deps.store.touchMachine(machineId, Date.now());
    if (currentConnections === 0) {
      deps.online.add(machineId);
      void touched
        .then(() => deps.store.listMachines())
        .then((machines) => {
          const machine = machines.find((candidate) => candidate.id === machineId);
          if (!machine) return;
          broadcast(machineRooms(machine), {
            type: "registry.machine.online",
            machine: toMachineInfo(machine, deps.advertisements, true),
          });
        })
        .catch(() => undefined);
    } else {
      void touched.catch(() => undefined);
    }

    void connection.join(`uplink:${machineId}`);

    const localPresenceSessions = new Set<string>();
    const machineTouchTimer = setInterval(() => {
      void deps.presence.touch([...localPresenceSessions], null).catch(() => undefined);
    }, touchIntervalMs);

    const onFrame = (raw: unknown): void => {
      const parsed = RelayFrame.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== machineId) return;
      const frame = parsed.data;
      if (frame.targetUserId) {
        hub.emit([`user:${frame.targetUserId}`], "frame", frame);
        return;
      }
      const room = frame.scope === "machine" ? `machine:${machineId}` : `session:${frame.sessionId}`;
      hub.emit([room], "frame", frame);
    };

    const onSignal = (raw: unknown): void => {
      const parsed = SignalMessage.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== machineId) return;
      const sig = parsed.data;
      if (!sig.targetUserId) return; // machine signaling always replies to a specific offerer
      hub.emit([`user:${sig.targetUserId}`], "signal", sig);
    };

    const onUplink = (message: unknown): void => {
      void (async () => {
        const parsed = UplinkMessage.safeParse(message);
        if (!parsed.success) return;

        switch (parsed.data.type) {
          case "uplink.hello": {
            // F1: the lease claim. This connection authenticated with the machine keypair
            // (`principal.kind === "machine"`), which is why raising the high-water mark is
            // only ever allowed here and never from an archive HTTP request.
            const { fenceEpoch, writerId } = parsed.data;
            if (fenceEpoch !== undefined && writerId !== undefined) {
              const now = Date.now();
              const warn = deps.log ?? ((line: string) => console.warn(line));
              const claim = await deps.store.claimMachineFence({ machineId, fenceEpoch, writerId, now });
              if (claim !== null && claim.outcome === "fenced") {
                // A newer writer holds this identity. Drop the hello whole - a superseded
                // writer must not repopulate the registry either - and close this uplink
                // with the terminal reason.
                const event: MachineFencedEvent = {
                  type: "machine.fenced", machineId, reason: "identity-fenced", fenceEpoch: claim.fence.fenceEpoch,
                };
                connection.send("fenced", event);
                warn(
                  `[relay] identity-fenced: closing uplink for machine=${machineId} - it claimed epoch ${fenceEpoch} ` +
                  `but epoch ${claim.fence.fenceEpoch} holds the lease (conflicts=${claim.fence.conflictCount}). ` +
                  `This machine's state dir appears to be running on more than one host.`,
                );
                setTimeout(() => connection.close(), 0);
                return;
              }
              if (claim !== null && claim.outcome === "claimed" && claim.supersededWriterId !== undefined) {
                const event: MachineFencedEvent = {
                  type: "machine.fenced", machineId, reason: "identity-fenced", fenceEpoch: claim.fence.fenceEpoch,
                };
                const fenced = await fenceOtherUplinks(machineId, connection.id, event);
                if (fenced > 0) {
                  // Two uplinks live at once under different writer ids: a restart cannot
                  // produce this, so it is worth recording for the operator.
                  const updated = await deps.store.recordMachineFenceConflict(machineId, now);
                  warn(
                    `[relay] identity-fenced: machine=${machineId} has ${fenced + 1} live uplink(s) under one identity; ` +
                    `epoch ${fenceEpoch} took the lease and the older writer was disconnected ` +
                    `(conflicts=${updated?.conflictCount ?? "?"}).`,
                  );
                }
              }
            }
            // Both halves of the advertisement, and `adapters` only when the hello carried it.
            // `UplinkHello.capabilities` defaults to `[]` on parse, so a silent daemon lists no
            // vendors; `adapters` has no default on purpose, and writing `[]` in its place here would
            // turn "this daemon predates mode advertisement" into "this daemon can run nothing" for
            // every client on the far side of the relay.
            deps.advertisements.set(machineId, {
              capabilities: parsed.data.capabilities,
              ...(parsed.data.adapters === undefined ? {} : { adapters: parsed.data.adapters }),
              // Copied, never interpreted — for the two styles this build knows. `PathStyleField`
              // is `.catch(undefined)`, so a style named by a newer daemon has already become
              // `undefined` by the time it reaches here and the spread below omits it: the relay
              // does not forward an unrecognised style, it erases it, and a newer client on the far
              // side reads that as "did not say". Deliberate — it keeps one unknown value from
              // failing a whole machine row — but it does mean this hop is not transparent.
              ...(parsed.data.pathStyle === undefined ? {} : { pathStyle: parsed.data.pathStyle }),
            });
            for (const session of parsed.data.sessions) {
              await upsertSession(machineId, session);
            }
            {
              const machine = await deps.store.findMachine(machineId);
              if (machine) {
                broadcast(machineRooms(machine), {
                  type: "registry.machine.online",
                  machine: toMachineInfo(machine, deps.advertisements, true),
                });
              }
            }
            break;
          }
          case "uplink.session.upsert":
            await upsertSession(machineId, parsed.data.session);
            break;
          case "uplink.session.removed":
            await removeSession(machineId, parsed.data.sessionId);
            break;
          case "uplink.key.grant":
            if (parsed.data.grant.machineId !== machineId) return;
            await deps.store.upsertKeyGrant(parsed.data.grant);
            hub.emit([`user:${parsed.data.grant.granteeUserId}`], "key.grant", { type: "key.grant", grant: parsed.data.grant });
            break;
          case "uplink.presence": {
            const session = await deps.store.findSession(parsed.data.sessionId);
            if (!session || session.machineId !== machineId) return;
            localPresenceSessions.add(parsed.data.sessionId);
            await deps.presence.setLocalViewers(
              parsed.data.sessionId,
              parsed.data.viewers.map((viewer) => ({ userId: viewer.userId, name: viewer.name })),
            );
            await emitPresence(parsed.data.sessionId, machineId);
            break;
          }
        }
      })().catch(() => undefined);
    };

    const onDisconnect = (): void => {
      clearInterval(machineTouchTimer);
      void deps.store.touchMachine(machineId, Date.now()).catch(() => undefined);

      const remainingConnections = connections.get(machineId);
      if (remainingConnections === undefined) return;
      if (remainingConnections > 1) {
        connections.set(machineId, remainingConnections - 1);
        return;
      }

      connections.delete(machineId);
      deps.online.delete(machineId);
      for (const sessionId of localPresenceSessions) {
        void deps.presence.setLocalViewers(sessionId, []).then(() => emitPresence(sessionId, machineId)).catch(() => undefined);
      }
      void broadcastForMachine(machineId, { type: "registry.machine.offline", machineId })
        .catch(() => undefined);
    };

    return { onFrame, onSignal, onUplink, onDisconnect };
  };

  const connect = (connection: LiveConnection, handshake: LiveHandshake): LiveConnectionHandlers => {
    const { principal } = handshake;
    if (principal.kind === "user") {
      return connectUser(connection, principal, handshake.visibility ?? { workspaceIds: [], sharedMachineIds: [] });
    }
    return connectMachine(connection, principal.id);
  };

  return { authenticate, connect };
};
