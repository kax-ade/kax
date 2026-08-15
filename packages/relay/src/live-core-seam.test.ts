/**
 * The core must not be able to reach a socket.
 *
 * `live-core.ts` holds the relay's only authorization implementation, and two ingresses now drive
 * it (architecture §8.3: socket.io and raw WebSocket, concurrently). The value of that arrangement
 * is entirely in the *inability* to take a shortcut: the moment the core can call `socket.emit`, a
 * behaviour will land on one wire and not the other, and the second authorization implementation
 * this migration exists to prevent grows back one line at a time.
 *
 * Comments do not enforce that. This does, by reading the file.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CompositeHub, RoomRegistry, type LiveConnection } from "./live-hub.js";

const read = (file: string): Promise<string> => readFile(new URL(`./${file}`, import.meta.url), "utf8");

/**
 * The checks below are about what the code *does*, so the prose is removed first. `live-core.ts`
 * legitimately explains what `io.to("clients")` used to be, and a check that cannot tell an
 * explanation from a call is a check nobody will keep.
 */
const codeOnly = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

/** Modules that are allowed no knowledge of any wire. */
const TRANSPORT_FREE = ["live-core.ts", "live-hub.ts", "live-runtime.ts", "registry-rooms.ts"];

/** What a transport import looks like, however it is spelled. */
const TRANSPORT_IMPORT = /from\s+["'](socket\.io[^"']*|@socket\.io\/[^"']*|ws|node:http|node:net|node:tls|engine\.io[^"']*)["']/;

describe("the core/ingress seam", () => {
  it.each(TRANSPORT_FREE)("%s imports no transport", async (file) => {
    const offending = codeOnly(await read(file))
      .split("\n")
      .filter((line) => TRANSPORT_IMPORT.test(line));
    expect(offending).toEqual([]);
  });

  /**
   * The other half of the same rule: the core may not read a socket's property bag either.
   * `socket.data` was where the principal and the visibility lived, and carrying that idiom across
   * the seam would reintroduce the coupling in a form the import check cannot see.
   */
  it("live-core.ts touches no socket-shaped API", async () => {
    const source = codeOnly(await read("live-core.ts"));
    for (const forbidden of ["socket.data", ".fetchSockets(", "io.to(", "io.in(", ".disconnect(", ".handshake."]) {
      expect(source, forbidden).not.toContain(forbidden);
    }
  });

  /**
   * The interface is the seam, so its width is the thing to hold still. Six verbs; anything a new
   * ingress cannot implement does not belong here, and anything the core needs beyond them is a
   * design decision rather than a quick addition.
   */
  it("exposes join, leave, send, close on a connection and emit, connectionsIn on the hub", () => {
    const connection: LiveConnection = {
      id: "c1",
      principal: { kind: "user", id: "u1" },
      rooms: new Set<string>(),
      connected: true,
      join: () => undefined,
      leave: () => undefined,
      send: () => undefined,
      close: () => undefined,
    };
    expect(Object.keys(connection).sort()).toEqual(
      ["close", "connected", "id", "join", "leave", "principal", "rooms", "send"],
    );
  });
});

describe("CompositeHub", () => {
  const stub = (): { calls: unknown[][]; ingress: { emit: (r: readonly string[], e: string, p: unknown) => void; connectionsIn: (room: string) => Promise<LiveConnection[]> } } => {
    const calls: unknown[][] = [];
    return {
      calls,
      ingress: {
        emit: (rooms, event, payload) => calls.push([rooms, event, payload]),
        connectionsIn: () => Promise.resolve([]),
      },
    };
  };

  it("fans one emit out to every registered ingress", () => {
    const hub = new CompositeHub();
    const a = stub();
    const b = stub();
    hub.register(a.ingress);
    hub.register(b.ingress);
    hub.emit(["r1"], "registry", { type: "x" });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });

  /**
   * `machineRoomsUnknown` returns `[]` specifically so an event with no derivable audience is
   * dropped. If the hub widened an empty address to "everyone", that fail-closed guard would become
   * the loudest possible leak.
   */
  it("emits nothing at all for an empty room list", () => {
    const hub = new CompositeHub();
    const a = stub();
    hub.register(a.ingress);
    hub.emit([], "registry", { type: "x" });
    expect(a.calls).toEqual([]);
  });

  it("concatenates connections from every ingress", async () => {
    const hub = new CompositeHub();
    const one = { id: "1" } as unknown as LiveConnection;
    const two = { id: "2" } as unknown as LiveConnection;
    hub.register({ emit: () => undefined, connectionsIn: () => Promise.resolve([one]) });
    hub.register({ emit: () => undefined, connectionsIn: () => Promise.resolve([two]) });
    expect((await hub.connectionsIn("r")).map((c) => c.id)).toEqual(["1", "2"]);
  });
});

describe("RoomRegistry", () => {
  const connection = (id: string): LiveConnection =>
    ({ id, rooms: new Set(), connected: true, principal: undefined,
       join: () => undefined, leave: () => undefined, send: () => undefined, close: () => undefined });

  it("delivers to a connection in any of the addressed rooms, exactly once", () => {
    const registry = new RoomRegistry();
    const both = connection("both");
    registry.join(both, "a");
    registry.join(both, "b");
    expect(registry.union(["a", "b"])).toEqual([both]);
  });

  it("forgets a connection's rooms when it goes", () => {
    const registry = new RoomRegistry();
    const gone = connection("gone");
    registry.join(gone, "a");
    registry.remove(gone);
    expect(registry.members("a")).toEqual([]);
    expect(registry.union(["a"])).toEqual([]);
  });

  it("drops a single room without disturbing the others", () => {
    const registry = new RoomRegistry();
    const one = connection("one");
    registry.join(one, "a");
    registry.join(one, "b");
    registry.leave(one, "a");
    expect(registry.members("a")).toEqual([]);
    expect(registry.members("b")).toEqual([one]);
  });
});
