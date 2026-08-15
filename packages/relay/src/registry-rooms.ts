/**
 * Which sockets may hear about which registry subject — the rooms behind `live.ts`'s `broadcast()`.
 *
 * # The defect this replaces
 *
 * `broadcast()` used to be `io.to("clients").emit("registry", event)`, and every user socket joined
 * `"clients"` unconditionally at connect, before any workspace membership or machine share had been
 * consulted. That is two defects in one call: **cost**, because one registry event cost one socket
 * write per connected user regardless of who could see the subject (measured at
 * `fanout.bench.test.ts`: deliveries tracked connected users exactly, 25/50/100/200); and
 * **privacy**, because a user with no workspace, no share and a *denied* `machine.join` still
 * received `registry.machine.online` carrying that machine's id, name and `lastSeenAt`, and every
 * `registry.session.upsert` anywhere in the deployment carrying session ids in the clear.
 *
 * # The rule is not restated here, it is decomposed
 *
 * `effectiveRole(store, userId, { machineId })` is the authorization lattice and stays the only
 * place the rule is written. For a **machine** scope it consults exactly three layers, in
 * most-specific-wins order:
 *
 *   1. an explicit `Share` on that machine,
 *   2. `machine.ownerUserId`,
 *   3. membership of `machine.workspaceId`.
 *
 * (The project layer is unreachable from a machine scope — `effectiveRole` only consults it when the
 * caller passes a `projectId`, and no registry event has one. `canRead` is `role !== null`, so any
 * of the three grants.)
 *
 * A room is one layer, turned inside out. Instead of asking per (user, machine) — the N+1 shape
 * `GET /machines` still has — each socket joins the rooms *its* three layers put it in, and each
 * event is addressed to the rooms *its* subject belongs to. The intersection is the same predicate:
 *
 * | layer          | socket joins            | machine event addressed to |
 * | -------------- | ----------------------- | -------------------------- |
 * | explicit share | `share:<machineId>`     | `share:<machineId>`        |
 * | machine owner  | `user:<userId>` (exists)| `user:<ownerUserId>`       |
 * | workspace      | `ws:<workspaceId>`      | `ws:<workspaceId>`         |
 *
 * The owner layer needs no derivation at all: `user:<id>` is already joined for every user socket,
 * so addressing the machine's owner directly can never go stale, however the machine is
 * reassigned. Share-without-membership — a user granted a `Share` who belongs to none of the
 * machine's workspaces, which the 3R sharing model explicitly allows — is the whole reason
 * `share:<machineId>` exists: workspace rooms alone would deny them.
 *
 * `registry-rooms.test.ts` asserts the equivalence directly against `effectiveRole` rather than
 * trusting this comment, so the two cannot drift apart silently.
 */
import type { MachineRow, RelayStore, ShareRow, WorkspaceRow } from "./store.js";

/** Every user socket joins this on connect; also the machine-owner layer's address. */
export const userRoom = (userId: string): string => `user:${userId}`;
/** Joined per workspace membership. */
export const workspaceRoom = (workspaceId: string): string => `ws:${workspaceId}`;
/** Joined per explicit `Share`. One room per machine, not per (machine, user). */
export const shareRoom = (machineId: string): string => `share:${machineId}`;

/**
 * The room prefixes {@link resyncVisibilityRooms} owns.
 *
 * `session:<id>` and `machine:<id>` are *not* here on purpose: those are joined by an explicit
 * `room` request that ran its own `effectiveRole` check, and a membership resync must not tear
 * down a live attachment. `user:<id>` is not here either — it is identity, not visibility.
 */
const VISIBILITY_PREFIXES = ["ws:", "share:"] as const;

const isVisibilityRoom = (room: string): boolean =>
  VISIBILITY_PREFIXES.some((prefix) => room.startsWith(prefix));

/** What one user may hear about, as ids rather than room names. */
export type Visibility = {
  /** Workspaces this user is a member of, in any role. */
  readonly workspaceIds: readonly string[];
  /** Machines shared with this user explicitly, independent of any workspace. */
  readonly sharedMachineIds: readonly string[];
};

/**
 * Read one principal's visibility.
 *
 * **Two queries, both indexed by `userId`, both returning O(this user's memberships) rows** —
 * deliberately not the shape of `GET /machines`, which lists every machine on the relay and calls
 * `effectiveRole` per row (up to three more queries each). The cost of a socket connecting is
 * independent of how many machines the deployment has.
 */
export const readVisibility = async (store: RelayStore, userId: string): Promise<Visibility> => {
  const [workspaces, shares] = await Promise.all([
    store.listWorkspacesForUser(userId),
    store.listSharesForUser(userId),
  ]);
  return {
    workspaceIds: workspaces.map((row: { workspace: WorkspaceRow }) => row.workspace.id),
    sharedMachineIds: shares.map((share: ShareRow) => share.machineId),
  };
};

/** The rooms a socket with this visibility joins. */
export const visibilityRooms = (visibility: Visibility): string[] => [
  ...visibility.workspaceIds.map(workspaceRoom),
  ...visibility.sharedMachineIds.map(shareRoom),
];

/**
 * Where an event about one machine — or about a session on it — is addressed.
 *
 * socket.io de-duplicates across rooms, so a user who is both the owner and a workspace member
 * receives one copy, not two.
 */
export const machineRooms = (machine: Pick<MachineRow, "id" | "ownerUserId" | "workspaceId">): string[] => [
  userRoom(machine.ownerUserId),
  shareRoom(machine.id),
  ...(machine.workspaceId === undefined ? [] : [workspaceRoom(machine.workspaceId)]),
];

/**
 * Where a machine event goes when the machine row cannot be read: **nowhere**.
 *
 * Every layer of the lattice is a property of that row — owner, workspace, and the shares that hang
 * off the machine id. Without it there is no entitled audience to derive, so there is no address
 * that is not a guess. `share:<machineId>` is the tempting one and it is wrong: a socket can still
 * be holding that room from a grant that no longer exists, so addressing it delivers precisely to
 * the people whose entitlement can no longer be confirmed.
 *
 * The cost of failing closed is a client that keeps showing a machine online until its next
 * `GET /machines`. That is the direction to lose in. In practice this is unreachable — no route
 * deletes a machine, and a store outage rejects rather than returning null — so it is a guard, not
 * a path.
 */
export const machineRoomsUnknown = (_machineId: string): string[] => [];

/**
 * Where one user's own online/offline transition is addressed: themselves, plus the workspaces they
 * belong to.
 *
 * Not the sharees of their machines. A `Share` grants sight of *a machine*, and the relay already
 * reports a machine's liveness through `registry.machine.online`/`.offline`; it does not follow that
 * the grantee should also be told when the grantor opens a laptop. Nothing consumes
 * `registry.user.online` over the socket today (the desktop's share panel reads `GET /users`), so
 * this narrows an unused channel rather than removing behaviour a client depends on.
 */
export const userPresenceRooms = (userId: string, workspaceIds: readonly string[]): string[] => [
  userRoom(userId),
  ...workspaceIds.map(workspaceRoom),
];

/** A socket whose visibility rooms can be adjusted — a local `Socket` or a `RemoteSocket`. */
export type JoinableSocket = {
  readonly rooms: Set<string> | ReadonlySet<string>;
  join(room: string): void | Promise<void>;
  leave(room: string): void | Promise<void>;
};

/**
 * Bring one socket's visibility rooms in line with a freshly read visibility.
 *
 * Additive *and* subtractive: a user removed from a workspace must stop hearing about it on the
 * connection they already hold, or revocation would not take effect until they happened to
 * reconnect — the same hole §4.3 closed for tokens.
 *
 * The returned promise is not decoration. On a *local* socket `join`/`leave` are synchronous, but on
 * a `RemoteSocket` they are adapter round-trips that can reject — and a rejected `leave` is a
 * revocation that silently did not happen. Awaiting is what lets the caller's `catch` see it.
 */
export const resyncVisibilityRooms = async (
  socket: JoinableSocket,
  desired: readonly string[],
): Promise<void> => {
  const target = new Set(desired);
  const pending: (void | Promise<void>)[] = [];
  for (const room of socket.rooms) {
    if (isVisibilityRoom(room) && !target.has(room)) pending.push(socket.leave(room));
  }
  for (const room of target) {
    if (!socket.rooms.has(room)) pending.push(socket.join(room));
  }
  await Promise.all(pending);
};
