/**
 * Registry fan-out load harness — the measurement behind `broadcast()` in {@link live.ts}.
 *
 * ## Why this file exists
 *
 * Every fan-out figure in the Go-migration architecture is arithmetic derived from reading
 * `live.ts`, never measured. This harness replaces the arithmetic with numbers. It stands up a real
 * socket.io server with the real `attachLive`, connects real authenticated client sockets, emits
 * **one** registry event, and counts how many sockets receive it.
 *
 * ## What it measured before the scoping fix
 *
 * - `broadcast()` was `io.to("clients").emit("registry", event)` — one room, no scoping;
 * - every user socket joined `"clients"` **unconditionally**, before any workspace membership or
 *   machine share had been consulted;
 * - seven event types went through it, `registry.session.upsert` being the hottest because it fires
 *   on every session-summary change anywhere in the deployment.
 *
 * So one registry event cost one socket write per connected user, whether or not that user was
 * permitted to see the machine or session concerned — a **cost** defect (O(connected users) per
 * event) and a **privacy** defect (unscoped delivery) wearing one coat:
 *
 * ```
 * users  deliveries  uplink ms  direct ms  server emit ms  ms/delivery  connect ms
 *    25          25       3.21       1.42           0.925       0.0370          40
 *    50          50       2.93       2.20           1.199       0.0240          80
 *   100         100       3.26       3.08           1.724       0.0172         170
 *   200         200       7.22       6.56           4.202       0.0210         522
 * ```
 *
 * ## What it measures now
 *
 * The same sweep, with the connected population split into cohorts that differ *only* in what they
 * are entitled to see — workspace members of the machine's workspace, one user holding an explicit
 * `Share` and no membership at all, and outsiders with neither. Deliveries must equal the entitled
 * count, not the connected count, and the outsider cohort must receive exactly zero. That is the
 * assertion that would fail if the scoping were reverted, widened, or quietly bypassed for one event
 * type.
 *
 * ## What is asserted, and what is only reported
 *
 * Timings are machine-dependent and are therefore **reported, never asserted** — a `toBeLessThan(50)`
 * here would be a test that fails on a loaded CI box and passes on a fast laptop, telling you about
 * neither. What *is* asserted is delivery: exactly the entitled sockets, no under- or
 * over-delivery.
 *
 * ## Running it
 *
 * Excluded from the default suite twice over: by the `--exclude "**‍/*.bench.test.ts"` in this
 * package's `test` script, and by the `RELAY_BENCH` gate below (so a bare `vitest run` skips it too).
 *
 * ```sh
 * RELAY_BENCH=1 pnpm --filter cadre-relay exec vitest run src/fanout.bench.test.ts
 * RELAY_BENCH=1 RELAY_BENCH_USERS=25,50,100,200,400 pnpm --filter cadre-relay exec vitest run src/fanout.bench.test.ts
 * ```
 *
 * No database: `InMemoryRelayStore` throughout. Deliberately — `packages/relay/.env` points
 * `DATABASE_URL` at the live dev database and Vitest loads that file into `process.env`, so the
 * safest harness is one that needs no database at all. Do not add a Postgres dependency here.
 */
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import type { RegistryEvent, RegistrySession } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { RELAY_SOCKET_OPTIONS, attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { machineRooms } from "./registry-rooms.js";
import { InMemoryRelayStore } from "./store.js";

const RUN = process.env.RELAY_BENCH === "1";

/** Connected-user counts to sweep. Override with `RELAY_BENCH_USERS=25,50,100` to probe the ceiling. */
const SWEEP: number[] = (process.env.RELAY_BENCH_USERS ?? "25,50,100,200")
  .split(",")
  .map((part) => Number.parseInt(part.trim(), 10))
  .filter((n) => Number.isInteger(n) && n > 0);

const SECRET = new TextEncoder().encode("bench-secret-at-least-32-bytes-long!!");

/** Generous: 200 client sockets connecting through one in-process server is not fast on Windows. */
const CASE_TIMEOUT_MS = 600_000;
/** How long one armed measurement waits for its deliveries before giving up and reporting short. */
const DELIVERY_TIMEOUT_MS = 60_000;
/** After the expected count lands, keep listening this long to catch *over*-delivery. */
const GRACE_MS = 150;

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const once = <T>(sock: Socket, event: string): Promise<T> =>
  new Promise((resolve) => sock.once(event, resolve));

/**
 * The per-event identity this harness counts by.
 *
 * Counting raw `registry` events would fold in the `user.online` / `machine.online` traffic the setup
 * itself generates, so every measurement keys off a marker unique to the event under test.
 */
const markerOf = (event: RegistryEvent): string | null => {
  switch (event.type) {
    case "registry.session.upsert":
      return event.session.sessionId;
    case "registry.session.removed":
      return event.sessionId;
    case "registry.machine.online":
      return event.machine.machineId;
    case "registry.machine.offline":
      return event.machineId;
    default:
      return null; // user.online / user.offline: setup noise, never the event under test
  }
};

type Measurement = {
  /** How many sockets received the event. The fan-out factor. */
  deliveries: number;
  /** Those deliveries by entitlement cohort. `outsider` must always be 0. */
  byCohort: Record<Cohort, number>;
  /** Wall-clock ms from the emit to the *last* delivery. */
  ms: number;
};

/**
 * Counts deliveries of one marked event across every connected client socket.
 *
 * One listener per socket, installed once; `arm()` then declares which marker the next measurement
 * cares about. The alternative — installing and removing listeners per measurement — makes the
 * listener churn part of what you are measuring.
 */
type Pending = {
  marker: string;
  want: number;
  count: number;
  /** Deliveries broken down by cohort, so "13 deliveries" can be checked against *which* 13. */
  byCohort: Record<Cohort, number>;
  t0: number;
  /** Set the instant `count` reaches `want`, so the grace window never inflates the timing. */
  resolvedMs?: number;
  done: () => void;
};

/** What a connected user is entitled to, relative to the machine under test. */
type Cohort =
  /** A member of the workspace the machine belongs to. */
  | "member"
  /** Holds an explicit `Share` on the machine and belongs to no workspace — the case workspace
   *  rooms alone would wrongly deny. */
  | "sharee"
  /** No membership, no share, not the owner. Must receive nothing. */
  | "outsider";

const COHORTS: Cohort[] = ["member", "sharee", "outsider"];
const zeroed = (): Record<Cohort, number> => ({ member: 0, sharee: 0, outsider: 0 });

class DeliveryCounter {
  private pending: Pending | null = null;

  constructor(sockets: { sock: Socket; cohort: Cohort }[]) {
    for (const { sock, cohort } of sockets) {
      sock.on("registry", (event: RegistryEvent) => this.record(event, cohort));
    }
  }

  private record(event: RegistryEvent, cohort: Cohort): void {
    const pending = this.pending;
    if (!pending || markerOf(event) !== pending.marker) return;
    pending.count += 1;
    pending.byCohort[cohort] += 1;
    if (pending.count === pending.want) {
      pending.resolvedMs = performance.now() - pending.t0;
      pending.done();
    }
  }

  /**
   * Arm for `want` copies of `marker`. Call `start()` immediately before the emit, then `await
   * settle()`.
   */
  arm(marker: string, want: number): { start: () => void; settle: () => Promise<Measurement> } {
    let done!: () => void;
    const reached = new Promise<void>((resolve) => {
      done = () => resolve();
    });
    const pending: Pending = { marker, want, count: 0, byCohort: zeroed(), t0: performance.now(), done };
    this.pending = pending;
    return {
      start: () => {
        pending.t0 = performance.now();
      },
      settle: async (): Promise<Measurement> => {
        await Promise.race([reached, settle(DELIVERY_TIMEOUT_MS)]);
        // Timing is taken at the moment the expected count landed, not after the grace window.
        const ms = pending.resolvedMs ?? performance.now() - pending.t0;
        // A duplicate delivery — or a leak to a cohort that should have received nothing — must be
        // visible rather than silently rounded away, so keep listening after the count lands.
        await settle(GRACE_MS);
        return { deliveries: pending.count, byCohort: { ...pending.byCohort }, ms };
      },
    };
  }
}

type Harness = {
  io: Server;
  store: InMemoryRelayStore;
  auth: RelayAuth;
  ownerId: string;
  machineId: string;
  /** The workspace `machineId` belongs to. Membership of it is one of the three ways to see it. */
  workspaceId: string;
  /** The rooms a registry event about `machineId` is addressed to — production's own resolver. */
  rooms: () => Promise<string[]>;
  connect: (token: string) => Socket;
  close: () => Promise<void>;
};

/**
 * A real relay: real socket.io server, the production `RELAY_SOCKET_OPTIONS`, the real `attachLive`,
 * and an in-memory store. Mirrors `forwarding.test.ts` / `presence-integration.test.ts` rather than
 * inventing a second way to build one.
 */
const createHarness = async (): Promise<Harness> => {
  const store = new InMemoryRelayStore();
  const auth = new RelayAuth(SECRET);
  const admin = await store.bootstrapAdmin("pk-admin", "Admin");
  const ownerId = admin!.id;
  const workspaceId = (await store.createWorkspace({ name: "Core", ownerUserId: ownerId })).id;
  const machineId = (await store.createMachine("pk-m", "dev-box", ownerId, workspaceId)).id;

  const httpServer = createServer();
  const io = new Server(httpServer, RELAY_SOCKET_OPTIONS);
  attachLive(io, {
    store,
    auth,
    online: new Set(),
    advertisements: new Map(),
    presence: new InMemoryPresenceTracker(),
    // Long enough that no presence touch timer fires mid-measurement and pollutes the numbers.
    touchIntervalMs: 10 * 60_000,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const port = (httpServer.address() as { port: number }).port;

  const sockets: Socket[] = [];
  return {
    io,
    store,
    auth,
    ownerId,
    machineId,
    workspaceId,
    // Production's own room resolver, not a copy of it: if the fix ever addressed events somewhere
    // other than `machineRooms`, the `direct` measurement below would stop matching the `uplink`
    // one and the sweep would say so.
    rooms: async (): Promise<string[]> => machineRooms((await store.findMachine(machineId))!),
    connect: (token: string): Socket => {
      const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
      sockets.push(sock);
      return sock;
    },
    close: async (): Promise<void> => {
      for (const sock of sockets) sock.disconnect();
      io.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
};

/**
 * Poll until `want` sockets are genuinely in the rooms a machine event is addressed to.
 *
 * This used to wait on `"clients"`, the one room every socket joined unconditionally. There is no
 * such room now, and waiting on the *addressed* rooms is the stronger check anyway: it fails loudly
 * if entitled sockets never join, rather than measuring a short delivery and calling it a win.
 */
const waitForVisibilityRooms = async (
  io: Server,
  rooms: string[],
  want: number,
  timeoutMs = 120_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const joined = (await io.in(rooms).fetchSockets()).length;
    if (joined >= want) return;
    if (Date.now() > deadline) throw new Error(`only ${joined}/${want} sockets joined ${rooms.join("+")}`);
    await settle(25);
  }
};

type Row = {
  /** Connected user sockets at this sweep point, across all cohorts. */
  users: number;
  /** How many of them may see the machine: workspace members plus the one explicit sharee. */
  entitled: number;
  /** Deliveries of an event produced by the real daemon path (`uplink.session.upsert`). */
  uplink: Measurement;
  /** Deliveries of the same event addressed with `machineRooms()` — the call `broadcast()` makes. */
  direct: Measurement;
  /** Synchronous server-side cost of that addressed emit. */
  serverEmitMs: number;
  /** How long it took to get `users` sockets connected and into their rooms. */
  connectMs: number;
};

const sessionAt = (sessionId: string, machineId: string): RegistrySession => ({
  sessionId,
  machineId,
  state: "alive" as const,
  status: "running" as const,
  encryptedMeta: "bench-blob",
  updatedAt: new Date().toISOString(),
});

/**
 * How `users` connected sockets are split by entitlement at one sweep point.
 *
 * Half see the machine through workspace membership, exactly one through an explicit `Share` with no
 * membership whatsoever, and the rest through nothing at all. The lone sharee is the case that makes
 * the split worth having: a design that scoped by workspace room alone would pass every other
 * assertion here and silently deny that user the machine they were deliberately granted.
 */
const cohortSizes = (users: number): Record<Cohort, number> => {
  const member = Math.floor(users / 2);
  const sharee = Math.min(1, users - member);
  return { member, sharee, outsider: users - member - sharee };
};

/**
 * One sweep point: connect `users` distinct authenticated users across the three cohorts, then emit
 * exactly one registry event two ways and count who receives it.
 *
 * **Why two ways.** The end-to-end number for the daemon path (`uplink`) includes a client→server
 * hop, a zod parse, an in-memory store write, the machine lookup, the addressed emit and N client
 * receives — fan-out is not separable from it. The `direct` case makes the same addressed emit from
 * the test against the same server and the same sockets, with the uplink hop and the store write
 * removed. Timing *around* that call yields the server-side fan-out cost with no production code
 * touched.
 */
const runSweepPoint = async (users: number): Promise<Row> => {
  const h = await createHarness();
  try {
    const sizes = cohortSizes(users);
    const entitled = sizes.member + sizes.sharee;
    const enrolled: { token: string; cohort: Cohort }[] = [];
    let index = 0;
    for (const cohort of COHORTS) {
      for (let i = 0; i < sizes[cohort]; i += 1) {
        // Distinct users, not N sockets for one user: presence dedupes `user.online` per user id, and
        // the architecture's claim is about connected *users*.
        const user = await h.store.createUser(`pk-bench-${index}`, `Bench ${index}`);
        index += 1;
        if (cohort === "member") {
          await h.store.upsertWorkspaceMember({ workspaceId: h.workspaceId, userId: user.id, role: "member" });
        }
        if (cohort === "sharee") {
          await h.store.upsertShare(h.machineId, user.id, "observer");
        }
        enrolled.push({ token: await h.auth.issueToken({ kind: "user", id: user.id }), cohort });
      }
    }

    const connectT0 = performance.now();
    const clients = enrolled.map(({ token, cohort }) => ({ sock: h.connect(token), cohort }));
    await Promise.all(clients.map(({ sock }) => once(sock, "connect")));
    await waitForVisibilityRooms(h.io, await h.rooms(), entitled);
    const connectMs = performance.now() - connectT0;

    // Drain the setup's own broadcast storm before measuring. Connecting N users in one workspace is
    // itself O(N^2) messages — each connect now broadcasts `registry.user.online` to that workspace —
    // and any of it still in flight would land inside a measurement window.
    await settle(1_000);

    const machine = h.connect(await h.auth.issueToken({ kind: "machine", id: h.machineId }));
    await once(machine, "connect");
    await settle(1_000); // the machine.online broadcast this connect just caused

    const counter = new DeliveryCounter(clients);

    // (a) the real daemon path: uplink message -> store write -> addressed broadcast()
    const uplinkMarker = `s-bench-uplink-${users}`;
    const uplinkArm = counter.arm(uplinkMarker, entitled);
    uplinkArm.start();
    machine.emit("uplink", { type: "uplink.session.upsert", session: sessionAt(uplinkMarker, h.machineId) });
    const uplink = await uplinkArm.settle();

    // (b) the addressed broadcast alone, timed on the server side
    const directMarker = `s-bench-direct-${users}`;
    const directArm = counter.arm(directMarker, entitled);
    const event: RegistryEvent = { type: "registry.session.upsert", session: sessionAt(directMarker, h.machineId) };
    const rooms = await h.rooms();
    directArm.start();
    const emitT0 = performance.now();
    h.io.to(rooms).emit("registry", event); // what broadcast() does, with the same room list
    const serverEmitMs = performance.now() - emitT0;
    const direct = await directArm.settle();

    return { users, entitled, uplink, direct, serverEmitMs, connectMs };
  } finally {
    await h.close();
  }
};

const fixed = (ms: number, places = 2): string => ms.toFixed(places);

const renderTable = (rows: Row[]): string => {
  const header = [
    "users", "entitled", "deliveries", "outsider", "uplink ms", "direct ms", "server emit ms",
    "ms/delivery", "connect ms",
  ];
  const body = rows.map((row) => [
    String(row.users),
    String(row.entitled),
    `${row.direct.deliveries}`,
    `${row.direct.byCohort.outsider}`,
    fixed(row.uplink.ms),
    fixed(row.direct.ms),
    fixed(row.serverEmitMs, 3),
    fixed(row.serverEmitMs / row.users, 4),
    fixed(row.connectMs, 0),
  ]);
  const widths = header.map((cell, i) => Math.max(cell.length, ...body.map((line) => line[i]!.length)));
  const line = (cells: string[]): string => cells.map((cell, i) => cell.padStart(widths[i]!)).join("  ");
  return [line(header), widths.map((w) => "-".repeat(w)).join("  "), ...body.map(line)].join("\n");
};

describe.skipIf(!RUN)("registry fan-out under connected-user load", () => {
  it(
    "delivers one registry event to the entitled sockets only, at every sweep point",
    async () => {
      const rows: Row[] = [];
      for (const users of SWEEP) {
        rows.push(await runSweepPoint(users));
      }

      console.log(
        [
          "",
          "registry fan-out sweep — one `registry.session.upsert` per row",
          "  users         : connected user sockets (workspace members + 1 sharee + outsiders)",
          "  entitled      : how many of them may see the machine the session belongs to",
          "  deliveries    : sockets that received the single event (the fan-out factor)",
          "  outsider      : deliveries to users with no membership and no share — must be 0",
          "  uplink ms     : emit on the machine uplink -> last client delivery (includes the",
          "                  client->server hop, the zod parse, the store write and the machine lookup)",
          "  direct ms     : addressed emit -> last client delivery (fan-out + N receives)",
          "  server emit ms: synchronous cost of that emit call on the server (the fan-out itself)",
          "  connect ms    : setup cost to get N users connected — O(N^2) broadcasts, not fan-out",
          "",
          renderTable(rows),
          "",
        ].join("\n"),
      );

      for (const row of rows) {
        // Deliveries track *visibility*, not connection count. Not a timing bound — those are
        // reported above and are not portable.
        expect(row.direct.deliveries, `direct broadcast at ${row.users} users`).toBe(row.entitled);
        expect(row.uplink.deliveries, `uplink-driven broadcast at ${row.users} users`).toBe(row.entitled);
        // ...and specifically *which* sockets: the sharee holds no workspace membership, so a
        // workspace-only design would show `sharee: 0` here while still totalling plausibly.
        expect(row.direct.byCohort, `direct cohorts at ${row.users} users`).toEqual({
          member: row.entitled - 1, sharee: 1, outsider: 0,
        });
        expect(row.uplink.byCohort, `uplink cohorts at ${row.users} users`).toEqual({
          member: row.entitled - 1, sharee: 1, outsider: 0,
        });
      }

      // Still linear, but in the entitled population rather than the connected one — which is the
      // whole point: doubling the connected outsiders now costs nothing.
      expect(rows.map((row) => row.direct.deliveries)).toEqual(SWEEP.map((users) => {
        const sizes = cohortSizes(users);
        return sizes.member + sizes.sharee;
      }));
    },
    CASE_TIMEOUT_MS,
  );

  /**
   * The privacy half of the fan-out defect, now stated as the contract it should always have been.
   *
   * This test was written the other way up — asserting that a user in no workspace, holding no
   * share, whose `machine.join` had just been *denied*, received `registry.machine.online` carrying
   * the machine's id, name and `lastSeenAt` regardless. It passed, because `"clients"` was joined
   * unconditionally and `broadcast()` never consulted authorization. Inverting it was the first step
   * of the fix: the `toHaveLength(1)` became `toHaveLength(0)` and it went red against the old code,
   * which is the defect stated as a test.
   *
   * The `machine.join` denial is kept exactly as it was, and it is the load-bearing half: it is what
   * makes "received nothing" mean "correctly denied" rather than "nothing was emitted".
   */
  it("tells a user who cannot see the machine nothing about it", async () => {
    const h = await createHarness();
    try {
      // The machine is already scoped to a workspace; make a user who is in no workspace and holds
      // no share, and confirm both before drawing any conclusion from silence.
      const outsiderId = (await h.store.createUser("pk-outsider", "Outsider")).id;
      expect(await h.store.listWorkspacesForUser(outsiderId)).toHaveLength(0);
      expect((await h.store.listShares(h.machineId)).filter((share) => share.userId === outsiderId)).toHaveLength(0);
      expect((await h.store.findMachine(h.machineId))!.ownerUserId).not.toBe(outsiderId);

      const outsider = h.connect(await h.auth.issueToken({ kind: "user", id: outsiderId }));
      await once(outsider, "connect");

      // The authorization layer refuses them the machine room: they genuinely cannot see this machine.
      const joined = await new Promise<{ ok: boolean }>((resolve) =>
        outsider.emit("room", { type: "machine.join", machineId: h.machineId }, resolve),
      );
      expect(joined).toEqual({ ok: false });

      const received: RegistryEvent[] = [];
      outsider.on("registry", (event: RegistryEvent) => received.push(event));

      // A control member, so a silent outsider cannot be confused with a machine that never came up.
      const memberId = (await h.store.createUser("pk-insider", "Insider")).id;
      await h.store.upsertWorkspaceMember({ workspaceId: h.workspaceId, userId: memberId, role: "member" });
      const member = h.connect(await h.auth.issueToken({ kind: "user", id: memberId }));
      await once(member, "connect");
      const memberSaw: RegistryEvent[] = [];
      member.on("registry", (event: RegistryEvent) => memberSaw.push(event));

      const machine = h.connect(await h.auth.issueToken({ kind: "machine", id: h.machineId }));
      await once(machine, "connect");
      await settle(500);

      expect(
        memberSaw.filter((event) => event.type === "registry.machine.online"),
        "the control member must receive the machine.online they are entitled to",
      ).not.toHaveLength(0);
      expect(
        received.filter((event) => event.type === "registry.machine.online"),
        "unauthorized user received the machine.online broadcast",
      ).toHaveLength(0);
      // Nothing at all, not merely no machine event: the outsider is in no registry room, so no
      // session or presence traffic about this deployment reaches them either.
      expect(received, `outsider received ${JSON.stringify(received)}`).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, CASE_TIMEOUT_MS);

  /**
   * The same closure on the hottest event type. `registry.session.upsert` fires on every
   * session-summary change anywhere in the deployment, so this is the one that leaked continuously
   * rather than once per daemon connect — `sessionId` and `machineId` travel in the clear even though
   * `encryptedMeta` does not.
   *
   * Also inverted from an assertion of the defect; see the test above.
   */
  it("keeps session ids of an unrelated machine away from an outsider", async () => {
    const h = await createHarness();
    try {
      const outsiderId = (await h.store.createUser("pk-outsider-2", "Outsider")).id;
      const outsider = h.connect(await h.auth.issueToken({ kind: "user", id: outsiderId }));
      await once(outsider, "connect");

      // A sharee with no workspace membership at all — the case workspace rooms alone would deny.
      // They are the control here: the event must reach them and not the outsider.
      const shareeId = (await h.store.createUser("pk-sharee", "Sharee")).id;
      await h.store.upsertShare(h.machineId, shareeId, "observer");
      expect(await h.store.listWorkspacesForUser(shareeId)).toHaveLength(0);
      const sharee = h.connect(await h.auth.issueToken({ kind: "user", id: shareeId }));
      await once(sharee, "connect");

      const machine = h.connect(await h.auth.issueToken({ kind: "machine", id: h.machineId }));
      await once(machine, "connect");
      await settle(500);

      const seen: RegistryEvent[] = [];
      const shareeSaw: RegistryEvent[] = [];
      outsider.on("registry", (event: RegistryEvent) => seen.push(event));
      sharee.on("registry", (event: RegistryEvent) => shareeSaw.push(event));
      machine.emit("uplink", {
        type: "uplink.session.upsert",
        session: sessionAt("s-private-work", h.machineId),
      });
      await settle(500);

      const shareeUpserts = shareeSaw.filter((event) => event.type === "registry.session.upsert");
      expect(shareeUpserts, "a share with no workspace membership must still see the session").toHaveLength(1);
      expect(shareeUpserts[0]!.type === "registry.session.upsert" && shareeUpserts[0]!.session.sessionId)
        .toBe("s-private-work");

      expect(
        seen.filter((event) => event.type === "registry.session.upsert"),
        `outsider received ${JSON.stringify(seen)}`,
      ).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, CASE_TIMEOUT_MS);

  afterEach(async () => {
    // Each case owns and closes its own harness; this only gives lingering socket teardown a tick.
    await settle(50);
  });
});
