/**
 * The rooms must agree with `effectiveRole`, and must keep agreeing.
 *
 * `registry-rooms.ts` decomposes the machine-scope layers of the authorization lattice into rooms so
 * a registry event can be addressed instead of broadcast. Decomposition is the risk: two expressions
 * of one rule drift, and a drift here is either a leak (a room wider than the lattice) or a silent
 * denial (narrower). So the property is asserted directly rather than argued in a comment —
 * **for every (user, machine) pair in a fixture that exercises all four layers, being in one of the
 * machine's rooms is exactly `canRead(effectiveRole(store, user, { machineId }))`.**
 *
 * If someone adds a fifth layer to `effectiveRole` and not to the rooms, this fails.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { canRead, effectiveRole } from "./effective-role.js";
import {
  machineRooms,
  machineRoomsUnknown,
  readVisibility,
  resyncVisibilityRooms,
  shareRoom,
  userPresenceRooms,
  userRoom,
  visibilityRooms,
  type JoinableSocket,
} from "./registry-rooms.js";
import { InMemoryRelayStore } from "./store.js";

describe("registry visibility rooms", () => {
  let store: InMemoryRelayStore;
  /** userId by role in the fixture. */
  const users: Record<string, string> = {};
  /** machineId by how it is scoped. */
  const machines: Record<string, string> = {};
  let workspaceId: string;
  let otherWorkspaceId: string;

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    users["owner"] = admin!.id;

    for (const name of ["member", "sharee", "outsider", "otherWorkspace", "loneOwner", "projectOnly"]) {
      users[name] = (await store.createUser(`pk-${name}`, name)).id;
    }

    workspaceId = (await store.createWorkspace({ name: "Core", ownerUserId: users["owner"]! })).id;
    otherWorkspaceId = (await store.createWorkspace({ name: "Other", ownerUserId: users["otherWorkspace"]! })).id;
    await store.upsertWorkspaceMember({ workspaceId, userId: users["member"]!, role: "member" });

    // Layer 4 (workspace member), layer 3 (project member of a project in that workspace), layer 2
    // (machine owner) and layer 1 (explicit share) all have a machine that reaches them.
    machines["inWorkspace"] = (await store.createMachine("pk-a", "a", users["owner"]!, workspaceId)).id;
    machines["orphan"] = (await store.createMachine("pk-b", "b", users["loneOwner"]!)).id;
    machines["otherWorkspace"] = (await store.createMachine("pk-c", "c", users["otherWorkspace"]!, otherWorkspaceId)).id;

    await store.upsertShare(machines["inWorkspace"]!, users["sharee"]!, "observer");
    await store.upsertShare(machines["orphan"]!, users["sharee"]!, "collaborator");

    // A project member who is *not* a workspace member: `effectiveRole` only consults the project
    // layer when the caller passes a projectId, and no registry event has one — so this user must
    // come out invisible on both sides, not just on the room side.
    const project = await store.createWorkspaceProject({ workspaceId, name: "P" });
    await store.upsertProjectMember({ projectId: project.id, userId: users["projectOnly"]!, role: "member" });
  });

  /** Which of a machine's rooms this user would hold: their visibility rooms, plus their identity. */
  const roomsHeldBy = async (userId: string): Promise<Set<string>> =>
    new Set([userRoom(userId), ...visibilityRooms(await readVisibility(store, userId))]);

  it("puts a user in a machine's rooms exactly when effectiveRole lets them read it", async () => {
    const checked: string[] = [];
    for (const [userName, userId] of Object.entries(users)) {
      const held = await roomsHeldBy(userId);
      for (const [machineName, machineId] of Object.entries(machines)) {
        const machine = (await store.findMachine(machineId))!;
        const addressed = machineRooms(machine);
        const inRoom = addressed.some((room) => held.has(room));
        const allowed = canRead(await effectiveRole(store, userId, { machineId }));
        expect(inRoom, `${userName} vs ${machineName}: room=${inRoom} effectiveRole=${allowed}`).toBe(allowed);
        checked.push(`${userName}/${machineName}=${allowed ? "see" : "blind"}`);
      }
    }
    // The fixture is only worth anything if it produced both answers, and specifically produced them
    // through all three machine-scope layers.
    expect(checked.filter((entry) => entry.endsWith("see")).length).toBeGreaterThan(0);
    expect(checked.filter((entry) => entry.endsWith("blind")).length).toBeGreaterThan(0);
  });

  it("reaches a sharee who belongs to no workspace at all", async () => {
    // The case that makes `share:<machineId>` necessary rather than decorative: workspace rooms
    // alone would deny this user a machine they were deliberately granted.
    expect(await store.listWorkspacesForUser(users["sharee"]!)).toHaveLength(0);
    const held = await roomsHeldBy(users["sharee"]!);
    for (const key of ["inWorkspace", "orphan"]) {
      const machine = (await store.findMachine(machines[key]!))!;
      expect(machineRooms(machine).some((room) => held.has(room)), key).toBe(true);
    }
  });

  it("reaches the owner of a machine that belongs to no workspace", async () => {
    const machine = (await store.findMachine(machines["orphan"]!))!;
    expect(machine.workspaceId).toBeUndefined();
    expect(machineRooms(machine)).toContain(userRoom(users["loneOwner"]!));
  });

  it("addresses a machine event to at most one copy per socket", async () => {
    // The owner is also a workspace member here, so the room list overlaps deliberately. socket.io
    // de-duplicates across rooms; this pins that the list itself contains no duplicate room, which
    // is the part this module controls.
    const machine = (await store.findMachine(machines["inWorkspace"]!))!;
    const rooms = machineRooms(machine);
    expect(new Set(rooms).size).toBe(rooms.length);
  });

  it("addresses nobody when the machine row cannot be read", async () => {
    // Fail closed. `share:<machineId>` is the tempting fallback and it is wrong: a socket can hold
    // that room from a grant that no longer exists, so it addresses exactly the people whose
    // entitlement can no longer be confirmed.
    expect(machineRoomsUnknown("m-gone")).toEqual([]);
    expect(machineRoomsUnknown("m-gone")).not.toContain(shareRoom("m-gone"));
  });

  it("addresses a user's presence to themselves and their workspaces, and nowhere else", async () => {
    const { workspaceIds } = await readVisibility(store, users["member"]!);
    expect(userPresenceRooms(users["member"]!, workspaceIds))
      .toEqual([userRoom(users["member"]!), `ws:${workspaceId}`]);
    // A pure sharee is in no workspace, so their presence goes only to themselves — a `Share` grants
    // sight of a machine, not of its grantor's comings and goings.
    const sharee = await readVisibility(store, users["sharee"]!);
    expect(userPresenceRooms(users["sharee"]!, sharee.workspaceIds)).toEqual([userRoom(users["sharee"]!)]);
  });

  describe("resync", () => {
    const fakeSocket = (rooms: string[]): JoinableSocket & { joined: string[]; left: string[] } => {
      const held = new Set(rooms);
      return {
        rooms: held,
        joined: [],
        left: [],
        join(room: string) { held.add(room); this.joined.push(room); },
        leave(room: string) { held.delete(room); this.left.push(room); },
      };
    };

    it("joins newly granted rooms and leaves revoked ones", async () => {
      const socket = fakeSocket([userRoom("u"), "ws:gone", "share:gone", "session:s-1", "machine:m-1"]);
      resyncVisibilityRooms(socket, ["ws:kept", "share:kept"]);
      expect(socket.joined).toEqual(["ws:kept", "share:kept"]);
      expect(socket.left.sort()).toEqual(["share:gone", "ws:gone"]);
    });

    it("leaves session and machine attachments alone", async () => {
      // A membership change must not tear down a live attach: `session:`/`machine:` rooms were
      // joined by an explicit `room` request that ran its own `effectiveRole` check, and `user:` is
      // identity rather than visibility.
      const socket = fakeSocket([userRoom("u"), "session:s-1", "machine:m-1"]);
      resyncVisibilityRooms(socket, []);
      expect(socket.left).toEqual([]);
    });

    it("is idempotent", async () => {
      const socket = fakeSocket([userRoom("u"), "ws:a"]);
      resyncVisibilityRooms(socket, ["ws:a"]);
      resyncVisibilityRooms(socket, ["ws:a"]);
      expect(socket.joined).toEqual([]);
      expect(socket.left).toEqual([]);
    });
  });

  it("reads one user's visibility without touching the machine list", async () => {
    // The cost claim, as an assertion rather than a comment: `GET /machines` lists every machine and
    // calls `effectiveRole` per row, and reproducing that per socket connect is what this design
    // exists to avoid. `listMachines` must never be on the connect path.
    let listedMachines = 0;
    const counting = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "listMachines") {
          listedMachines += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const visibility = await readVisibility(counting, users["sharee"]!);
    expect(listedMachines).toBe(0);
    expect([...visibility.sharedMachineIds].sort())
      .toEqual([machines["inWorkspace"]!, machines["orphan"]!].sort());
  });
});
