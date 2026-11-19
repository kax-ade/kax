import { describe, it, expect } from "vitest";
import type { OrgTree, SessionSummary } from "@cadre/protocol";
import {
  deriveServerId,
  emptyContext,
  projectActive,
  selectActiveEndpoint,
  selectActiveRelayUrl,
  selectRailServer,
  selectActiveWorkspace,
  selectBoundLocalMachineId,
  selectRelayOffline,
  selectRequiresRelayAuth,
  selectScopeForServer,
  type ContextId,
  type JoinedServer,
  type RelayContext,
} from "./context.js";

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/repo",
  name: "session one",
  status: "running",
  startedAt: "2026-06-25T00:00:00.000Z",
  lastSeq: -1,
  state: "alive" as const,
};

const org: OrgTree = {
  workspaces: [{
    workspaceId: "w-1",
    name: "Workspace",
    role: "owner",
    createdAt: "2026-06-25T00:00:00.000Z",
    projects: [],
  }],
};

function expectEmptyMaps(context: ReturnType<typeof emptyContext>) {
  expect(context.sessions.size).toBe(0);
  expect(context.machines.size).toBe(0);
  expect(context.presence.size).toBe(0);
  expect(context.turns.size).toBe(0);
  expect(context.transcripts.size).toBe(0);
}

describe("relay context helpers", () => {
  it("seeds an empty local context", () => {
    const context = emptyContext("local", "local");

    expect(context.kind).toBe("local");
    expect(context.contextId).toBe("local");
    expect(context.identity).toBeUndefined();
    expect(context.org).toBeUndefined();
    expect(context.connection).toBe("disconnected");
    expectEmptyMaps(context);
  });

  it("seeds an empty relay context", () => {
    const context = emptyContext("relay", "https://relay.test");

    expect(context.kind).toBe("relay");
    expect(context.contextId).toBe("https://relay.test");
    expect(context.identity).toBeUndefined();
    expect(context.org).toBeUndefined();
    expect(context.connection).toBe("disconnected");
    expectEmptyMaps(context);
  });

  it("projects the active context slices", () => {
    const context = emptyContext("relay", "https://relay.test");
    context.connection = "connected";
    context.org = org;
    context.sessions.set(summary.sessionId, summary);

    const projection = projectActive(new Map([[context.contextId, context]]), { contextId: context.contextId });

    expect(projection.connection).toBe("connected");
    expect(projection.org).toBe(org);
    expect(projection.sessions).toBe(context.sessions);
    expect(projection.sessions.get("s-1")).toBe(summary);
  });

  it("projects an empty disconnected state for a missing context", () => {
    const projection = projectActive(new Map(), { contextId: "missing" });

    expect(projection.connection).toBe("disconnected");
    expect(projection.org).toBeUndefined();
    expect(projection.sessions.size).toBe(0);
    expect(projection.machines.size).toBe(0);
    expect(projection.presence.size).toBe(0);
    expect(projection.turns.size).toBe(0);
    expect(projection.transcripts.size).toBe(0);
  });
});

const relayServer: JoinedServer = {
  serverId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Me",
};

/**
 * A relay context as `ensureContextForServer` builds one: keyed by the **server**, carrying the
 * relay as a field. Keying by the relay - what every version before #194 did - is what made two
 * servers on one server share a single context.
 */
function relayContextFor(server: JoinedServer = relayServer): RelayContext {
  const context = emptyContext("relay", server.serverId);
  context.relayUrl = server.relayUrl;
  return context;
}

function authState(
  contexts: RelayContext[],
  activeId: ContextId,
  servers: JoinedServer[] = [],
) {
  return {
    active: { contextId: activeId },
    contexts: new Map<ContextId, RelayContext>(contexts.map((ctx) => [ctx.contextId, ctx])),
    servers,
  };
}

/**
 * The server to *show*, which is a different question from the server you are connected as - and
 * conflating the two is what made a hop onto Local read as being signed out.
 */
describe("selectRailServer", () => {
  const second: JoinedServer = { ...relayServer, serverId: "https://other.test#u-2", relayUrl: "https://other.test" };

  function railState(activeId: ContextId, servers: JoinedServer[], lastServerId?: string) {
    return {
      active: { contextId: activeId },
      contexts: new Map<ContextId, RelayContext>(
        servers.map((server) => [server.serverId, relayContextFor(server)] as const),
      ).set("local", emptyContext("local", "local")),
      servers,
      ...(lastServerId === undefined ? {} : { lastServerId }),
    };
  }

  it("is the active server in a relay context", () => {
    const state = railState(relayServer.serverId, [relayServer, second]);
    expect(selectRailServer(state)?.serverId).toBe(relayServer.serverId);
  });

  it("keeps the last membership across a hop to local, where the active server is undefined", () => {
    const state = railState("local", [relayServer, second], second.serverId);
    expect(selectRailServer(state)?.serverId).toBe(second.serverId);
  });

  it("falls back to any membership when the window has not been on one yet", () => {
    const state = railState("local", [relayServer, second]);
    expect(selectRailServer(state)?.serverId).toBe(relayServer.serverId);
  });

  it("ignores a lastServerId whose membership is gone, rather than answering undefined", () => {
    const state = railState("local", [relayServer], "https://left.test#u-9");
    expect(selectRailServer(state)?.serverId).toBe(relayServer.serverId);
  });

  it("has no answer when nothing has been joined, which is the one honest undefined", () => {
    expect(selectRailServer(railState("local", []))).toBeUndefined();
  });
});

describe("selectRequiresRelayAuth", () => {
  it("requires auth for an active relay context with no matching server", () => {
    const state = authState([relayContextFor()], relayServer.serverId);

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(true);
    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(true);
  });

  it("does not require auth for an active relay context with a matching server", () => {
    const state = authState(
      [relayContextFor()],
      relayServer.serverId,
      [relayServer],
    );

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(false);
    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(false);
  });

  it("never requires auth for a local context on a target with a local daemon", () => {
    const state = authState([emptyContext("local", "local")], "local");

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(false);
  });

  // §7.1: this case is the ONLY thing preserving the web build's first-run login gate.
  it("requires auth on a target without a local daemon when no server exists", () => {
    const state = authState([emptyContext("local", "local")], "local");

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(true);
  });

  it("does not require auth on a target without a local daemon once an server exists", () => {
    const state = authState([emptyContext("local", "local")], "local", [relayServer]);

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(false);
  });

  it("does not require auth for a missing context (a store condition, not an auth problem)", () => {
    const state = authState([], "gone");

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(false);
    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(false);
  });
});

const DAEMON_URL = "ws://127.0.0.1:7878";

function endpointState(
  contexts: RelayContext[],
  active: { contextId: ContextId; workspaceId?: string },
  servers: JoinedServer[] = [],
) {
  return {
    active,
    contexts: new Map<ContextId, RelayContext>(contexts.map((ctx) => [ctx.contextId, ctx])),
    servers,
    daemonUrl: DAEMON_URL,
  };
}

describe("selectActiveEndpoint", () => {
  it("names the daemon url for the local context", () => {
    const state = endpointState([emptyContext("local", "local")], { contextId: "local" });

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, notJoined: false });
  });

  // The bug: a relay workspace has nothing to do with a local daemon, so naming `daemonUrl` there
  // sends a reader to check a process that is not the one that failed.
  it("names the relay, not the daemon url, for an active relay context", () => {
    const state = endpointState(
      [emptyContext("local", "local"), relayContextFor()],
      { contextId: relayServer.serverId, workspaceId: "w-1" },
      [relayServer],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayServer.relayUrl, notJoined: false });
  });

  // An server with no workspace pinned yet: the rail offers `+` and nothing to pick, and the
  // endpoint is that relay all the same - it does not depend on a workspace.
  it("names the relay for an server with no pinned workspace", () => {
    const state = endpointState(
      [relayContextFor()],
      { contextId: relayServer.serverId },
      [relayServer],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayServer.relayUrl, notJoined: false });
  });

  /**
   * `removeServer` drops the server and its pins but leaves the context behind, so a relay
   * context can outlive the membership. The endpoint is still that relay - naming the daemon url here
   * would be the same misdirect - but the reason it cannot connect is the missing membership, which
   * `notJoined` carries rather than leaving the reader to blame the relay.
   *
   * With the server gone there is nothing left holding the address *except* the context's own
   * `relayUrl`: the context id is an opaque server id since #194, so a bar that fell back to the
   * key would print `https://relay.test#u-1` at a reader as if it were somewhere to connect.
   */
  it("names the relay and reports that you are not joined for an orphaned relay context", () => {
    const state = endpointState(
      [relayContextFor()],
      { contextId: relayServer.serverId },
      [],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayServer.relayUrl, notJoined: true });
  });

  // A relay server exists but the user is looking at the local context: the local endpoint, and no
  // claim that you are not joined to a server you are on.
  it("names the daemon url for the local context even when a relay server exists", () => {
    const state = endpointState([emptyContext("local", "local")], { contextId: "local" }, [relayServer]);

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, notJoined: false });
  });

  /**
   * A context id with no context - a store condition `projectActive` also tolerates. There is no
   * relay context, so `connectActive` opens a socket to `daemonUrl`, and the bar names the thing the
   * button would dial. Reading "relay" off the shape of the id instead would leave the label and the
   * button disagreeing, which is the defect §7.2 is about.
   */
  it("names the daemon url for a missing context, whatever its id looks like", () => {
    const state = endpointState([], { contextId: "https://gone.test" });

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, notJoined: false });
  });

  it("falls back to the daemon url for a missing local context", () => {
    const state = endpointState([], { contextId: "local" });

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, notJoined: false });
  });
});

/**
 * The address half of the same question, for callers that will *use* the value rather than print it.
 *
 * `selectActiveEndpoint` always answers something, falling back to the context id - fine for a
 * caption, wrong for `RelayAuthRequired`, which pre-fills the sign-in dialog with this. An server id
 * reaching that field (`https://relay.test#u-1`) would be persisted as a relay in its own right, so
 * one server would become two and the server the user re-signed into would not be the one the app
 * was already showing.
 */
describe("selectActiveRelayUrl", () => {
  it("names the server's relay for an active relay context", () => {
    const state = endpointState([relayContextFor()], { contextId: relayServer.serverId }, [relayServer]);

    expect(selectActiveRelayUrl(state)).toBe(relayServer.relayUrl);
    // The thing that must never come back: the key is not an address.
    expect(selectActiveRelayUrl(state)).not.toBe(relayServer.serverId);
  });

  // The server is gone, the context is not (`removeServer` leaves it) - and this is exactly
  // when the overlay renders, so the relay has to come off the context's own copy.
  it("falls back to the context's relay for a signed-out server", () => {
    const state = endpointState([relayContextFor()], { contextId: relayServer.serverId }, []);

    expect(selectActiveRelayUrl(state)).toBe(relayServer.relayUrl);
  });

  it("names nothing for the local context or a missing one", () => {
    expect(selectActiveRelayUrl(endpointState([emptyContext("local", "local")], { contextId: "local" }, [relayServer])))
      .toBeUndefined();
    expect(selectActiveRelayUrl(endpointState([], { contextId: "https://gone.test" }))).toBeUndefined();
  });

  // A context built by hand - a test, a scenario - can lack a `relayUrl`. Nothing to name is better
  // than naming the key: the caller offers "this device isn't signed in to a relay" instead of
  // pre-filling a sign-in form with a string that is not a server.
  it("names nothing rather than the key for a relay context with no url", () => {
    const state = endpointState([emptyContext("relay", "acct-opaque")], { contextId: "acct-opaque" }, []);

    expect(selectActiveRelayUrl(state)).toBeUndefined();
  });
});

describe("deriveServerId", () => {
  // Deterministic, so signing in again as the same person on the same relay lands on the server
  // that is already there - keeping its pins and its place in `lastContextId` - instead of minting
  // a second row for one identity.
  it("is stable for one identity on one relay", () => {
    expect(deriveServerId({ relayUrl: "https://relay.test", userId: "u-1" }))
      .toBe(deriveServerId({ relayUrl: "https://relay.test", userId: "u-1" }));
  });

  // The point of #194: the relay no longer identifies an server, so two of your servers on one
  // server are two keys and therefore two contexts.
  it("separates two users on one relay, and one user on two relays", () => {
    const a = deriveServerId({ relayUrl: "https://relay.test", userId: "u-1" });
    const b = deriveServerId({ relayUrl: "https://relay.test", userId: "u-2" });
    const c = deriveServerId({ relayUrl: "https://other.test", userId: "u-1" });

    expect(new Set([a, b, c]).size).toBe(3);
  });
});

/**
 * The one resolution `bootConnect` and the server switcher share. They had a copy each of "the
 * server plus its pinned workspace", which is a pair that can drift: a restart would land on a
 * different workspace from the one switching to that server picks.
 */
describe("selectScopeForServer", () => {
  const second: JoinedServer = { ...relayServer, serverId: "https://relay.test#u-2", userId: "u-2" };

  it("pairs the server with its own pinned workspace", () => {
    const scope = selectScopeForServer(
      {
        servers: [relayServer, second],
        // Both servers live on one relay, so a pin resolved by relay could hand over either.
        pinnedWorkspaces: [
          { serverId: second.serverId, workspaceId: "w-2" },
          { serverId: relayServer.serverId, workspaceId: "w-1" },
        ],
      },
      second.serverId,
    );

    expect(scope).toEqual({ contextId: second.serverId, workspaceId: "w-2" });
  });

  // Legal, not an error: the sidebar falls back to `org.workspaces[0]`, and a `workspaceId: undefined`
  // in the scope would be a *pinned* workspace that does not exist.
  it("omits the workspace for an server with no pin", () => {
    const scope = selectScopeForServer({ servers: [relayServer], pinnedWorkspaces: [] }, relayServer.serverId);

    expect(scope).toEqual({ contextId: relayServer.serverId });
    expect(scope && "workspaceId" in scope).toBe(false);
  });

  it("resolves nothing for an server that is not persisted", () => {
    expect(selectScopeForServer({ servers: [], pinnedWorkspaces: [] }, relayServer.serverId)).toBeUndefined();
  });
});

describe("selectActiveWorkspace", () => {
  const server = relayServer;
  const pinned = (name?: string): Parameters<typeof selectActiveWorkspace>[0] => {
    const context = relayContextFor(server);
    return {
      active: { contextId: server.serverId, workspaceId: "cmt8d1g150001hrlxkvx7wxqa" },
      contexts: new Map([[server.serverId, context]]),
      pinnedWorkspaces: [
        {
          serverId: server.serverId,
          workspaceId: "cmt8d1g150001hrlxkvx7wxqa",
          ...(name === undefined ? {} : { name }),
        },
      ],
    };
  };

  it("names a disconnected workspace from its pin, not by id", () => {
    // `ProjectSwitcher` renders this as the window's title, so the id leaking through titled the
    // window "cmt8d1g150001hrlxkvx7wxqa" for a relay that had simply not answered yet.
    expect(selectActiveWorkspace(pinned("test2")).name).toBe("test2");
  });

  it("still falls back to the id for a pin no roster has ever named", () => {
    expect(selectActiveWorkspace(pinned()).name).toBe("cmt8d1g150001hrlxkvx7wxqa");
  });

  it("prefers the tree over the pin once it arrives", () => {
    // The pin is the *offline* fallback: a stale name must never outrank the roster's.
    const state = pinned("the name it was pinned under");
    const context = state.contexts.get(server.serverId)!;
    context.org = {
      workspaces: [
        {
          workspaceId: "cmt8d1g150001hrlxkvx7wxqa",
          name: "test2 renamed",
          role: "owner",
          createdAt: "2026-08-25T00:00:00.000Z",
          projects: [],
        },
      ],
    } as unknown as OrgTree;
    expect(selectActiveWorkspace(state).name).toBe("test2 renamed");
  });

  it("carries the workspace's trust mode from the tree", () => {
    const state = pinned("test2");
    const context = state.contexts.get(server.serverId)!;
    context.org = {
      workspaces: [
        {
          workspaceId: "cmt8d1g150001hrlxkvx7wxqa",
          name: "test2",
          role: "owner",
          createdAt: "2026-08-25T00:00:00.000Z",
          trustMode: "trusted",
          projects: [],
        },
      ],
    };
    expect(selectActiveWorkspace(state).trustMode).toBe("trusted");
  });
});

/**
 * Relay reachability, and the two selectors the offline mode turns on.
 *
 * The distinction under test throughout is that a **local** context has no relay and therefore no
 * reachability problem — the rule that keeps a relay outage off the machine the user is sitting at.
 */
describe("relay reachability", () => {
  const relayCtx = (patch: Partial<RelayContext> = {}): RelayContext => ({
    ...emptyContext("relay", "srv1"),
    relayUrl: "https://relay.test",
    ...patch,
  });

  it("starts unknown, which is not offline", () => {
    expect(emptyContext("relay", "srv1").relayReachability).toBe("unknown");
    const contexts = new Map<ContextId, RelayContext>([["srv1", relayCtx()]]);
    // A boot that flashed the bar for the length of one HTTP round trip would put it on screen on
    // every launch, which is why `unknown` exists at all.
    expect(selectRelayOffline({ active: { contextId: "srv1" }, contexts })).toBe(false);
  });

  it("is offline only when a relay context says so", () => {
    const contexts = new Map<ContextId, RelayContext>([["srv1", relayCtx({ relayReachability: "offline" })]]);
    expect(selectRelayOffline({ active: { contextId: "srv1" }, contexts })).toBe(true);
    const online = new Map<ContextId, RelayContext>([["srv1", relayCtx({ relayReachability: "online" })]]);
    expect(selectRelayOffline({ active: { contextId: "srv1" }, contexts: online })).toBe(false);
  });

  it("is never offline for the local context, whatever the field says", () => {
    // Nothing writes `offline` on a local context, so this asserts the *guard* rather than the
    // writer: a relay failure must not disable the daemon the user is sitting in front of.
    const local = { ...emptyContext("local", "local"), relayReachability: "offline" as const };
    const contexts = new Map<ContextId, RelayContext>([["local", local]]);
    expect(selectRelayOffline({ active: { contextId: "local" }, contexts })).toBe(false);
  });

  it("is not offline when the active context id names no context", () => {
    expect(selectRelayOffline({ active: { contextId: "gone" }, contexts: new Map() })).toBe(false);
  });

  it("names this machine from the daemon binding for the active relay", () => {
    const contexts = new Map<ContextId, RelayContext>([["srv1", relayCtx()]]);
    expect(selectBoundLocalMachineId({
      active: { contextId: "srv1" },
      contexts,
      daemonBindings: [
        { relayUrl: "https://other.test", machineId: "wrong" },
        // The trailing slash is real: a binding carries whatever URL the enrolment used, and
        // `sameRelay` is what stops that deciding these are two relays.
        { relayUrl: "https://relay.test/", machineId: "right" },
      ],
    })).toBe("right");
  });

  it("names nothing rather than guessing", () => {
    const contexts = new Map<ContextId, RelayContext>([["srv1", relayCtx()]]);
    const base = { active: { contextId: "srv1" as ContextId }, contexts };
    // A daemon that has not answered, and one too old to report the field, are both "do not know".
    expect(selectBoundLocalMachineId({ ...base, daemonBindings: undefined })).toBeUndefined();
    expect(selectBoundLocalMachineId({ ...base, daemonBindings: [] })).toBeUndefined();
    expect(selectBoundLocalMachineId({
      ...base,
      daemonBindings: [{ relayUrl: "https://elsewhere.test", machineId: "theirs" }],
    })).toBeUndefined();
    // A relay context that has lost its url has nothing to match a binding against.
    expect(selectBoundLocalMachineId({
      active: { contextId: "srv1" },
      contexts: new Map<ContextId, RelayContext>([["srv1", { ...relayCtx(), relayUrl: undefined }]]),
      daemonBindings: [{ relayUrl: "https://relay.test", machineId: "right" }],
    })).toBeUndefined();
    // The local context has one machine and it is already called "This machine".
    expect(selectBoundLocalMachineId({
      active: { contextId: "local" },
      contexts: new Map<ContextId, RelayContext>([["local", emptyContext("local", "local")]]),
      daemonBindings: [{ relayUrl: "https://relay.test", machineId: "right" }],
    })).toBeUndefined();
  });

  it("does not route loopback through a stale workspace binding when a compatible roster row exists", () => {
    const context = relayCtx({ relayReachability: "offline" });
    context.machines.set("current", { machineId: "current", name: "Desktop", online: false, lastSeenAt: "", capabilities: [] });
    const state = {
      active: { contextId: "srv1", workspaceId: "ws-1" },
      contexts: new Map<ContextId, RelayContext>([["srv1", context]]),
      daemonBindings: [
        { relayUrl: "https://relay.test", machineId: "stale", workspaceId: "ws-1" },
        { relayUrl: "https://relay.test", machineId: "current" },
      ],
    };
    expect(selectBoundLocalMachineId(state)).toBe("current");
    expect(selectBoundLocalMachineId({ ...state, daemonBindings: state.daemonBindings.slice(0, 1) })).toBeUndefined();
  });

  it("projects reachability and the seeded set onto the active projection", () => {
    const contexts = new Map<ContextId, RelayContext>([["srv1", relayCtx({
      relayReachability: "offline",
      seededMachines: new Set(["m1"]),
      snapshotTakenAt: 1_700,
    })]]);
    const projected = projectActive(contexts, { contextId: "srv1" });
    expect(projected.relayReachability).toBe("offline");
    expect(projected.seededMachines.has("m1")).toBe(true);
    expect(projected.snapshotTakenAt).toBe(1_700);
    // And the empty projection is quiet rather than offline, for the reason `unknown` exists.
    const missing = projectActive(new Map(), { contextId: "gone" });
    expect(missing.relayReachability).toBe("unknown");
    expect(missing.seededMachines.size).toBe(0);
  });
});
