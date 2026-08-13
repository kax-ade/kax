import { describe, it, expect } from "vitest";
import type { OrgTree, SessionSummary } from "@cadre/protocol";
import {
  emptyContext,
  projectActive,
  selectActiveEndpoint,
  selectRequiresRelayAuth,
  type ContextId,
  type PersistedRelayAccount,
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

const relayAccount: PersistedRelayAccount = {
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Me",
};

function authState(
  contexts: RelayContext[],
  activeId: ContextId,
  relayAccounts: PersistedRelayAccount[] = [],
) {
  return {
    active: { contextId: activeId },
    contexts: new Map<ContextId, RelayContext>(contexts.map((ctx) => [ctx.contextId, ctx])),
    relayAccounts,
  };
}

describe("selectRequiresRelayAuth", () => {
  it("requires auth for an active relay context with no matching account", () => {
    const state = authState([emptyContext("relay", relayAccount.relayUrl)], relayAccount.relayUrl);

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(true);
    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(true);
  });

  it("does not require auth for an active relay context with a matching account", () => {
    const state = authState(
      [emptyContext("relay", relayAccount.relayUrl)],
      relayAccount.relayUrl,
      [relayAccount],
    );

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(false);
    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(false);
  });

  it("never requires auth for a local context on a target with a local daemon", () => {
    const state = authState([emptyContext("local", "local")], "local");

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(false);
  });

  // §7.1: this case is the ONLY thing preserving the web build's first-run login gate.
  it("requires auth on a target without a local daemon when no account exists", () => {
    const state = authState([emptyContext("local", "local")], "local");

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(true);
  });

  it("does not require auth on a target without a local daemon once an account exists", () => {
    const state = authState([emptyContext("local", "local")], "local", [relayAccount]);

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
  relayAccounts: PersistedRelayAccount[] = [],
) {
  return {
    active,
    contexts: new Map<ContextId, RelayContext>(contexts.map((ctx) => [ctx.contextId, ctx])),
    relayAccounts,
    daemonUrl: DAEMON_URL,
  };
}

describe("selectActiveEndpoint", () => {
  it("names the daemon url for the local context", () => {
    const state = endpointState([emptyContext("local", "local")], { contextId: "local" });

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, signedOut: false });
  });

  // The bug: a relay workspace has nothing to do with a local daemon, so naming `daemonUrl` there
  // sends a reader to check a process that is not the one that failed.
  it("names the relay, not the daemon url, for an active relay context", () => {
    const state = endpointState(
      [emptyContext("local", "local"), emptyContext("relay", relayAccount.relayUrl)],
      { contextId: relayAccount.relayUrl, workspaceId: "w-1" },
      [relayAccount],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayAccount.relayUrl, signedOut: false });
  });

  // An account with no workspace pinned yet: the rail offers `+` and nothing to pick, and the
  // endpoint is that relay all the same - it does not depend on a workspace.
  it("names the relay for an account with no pinned workspace", () => {
    const state = endpointState(
      [emptyContext("relay", relayAccount.relayUrl)],
      { contextId: relayAccount.relayUrl },
      [relayAccount],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayAccount.relayUrl, signedOut: false });
  });

  /**
   * `removeRelayAccount` drops the account and its pins but leaves the context behind, so a relay
   * context can outlive its sign-in. The endpoint is still that relay - naming the daemon url here
   * would be the same misdirect - but the reason it cannot connect is the missing account, which
   * `signedOut` carries rather than leaving the reader to blame the relay.
   */
  it("names the relay and reports the sign-out for an orphaned relay context", () => {
    const state = endpointState(
      [emptyContext("relay", relayAccount.relayUrl)],
      { contextId: relayAccount.relayUrl },
      [],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayAccount.relayUrl, signedOut: true });
  });

  // A relay account exists but the user is looking at the local context: the local endpoint, and no
  // sign-out claim about an account that is signed in.
  it("names the daemon url for the local context even when a relay account exists", () => {
    const state = endpointState([emptyContext("local", "local")], { contextId: "local" }, [relayAccount]);

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, signedOut: false });
  });

  /**
   * A context id with no context - a store condition `projectActive` also tolerates. There is no
   * relay context, so `connectActive` opens a socket to `daemonUrl`, and the bar names the thing the
   * button would dial. Reading "relay" off the shape of the id instead would leave the label and the
   * button disagreeing, which is the defect §7.2 is about.
   */
  it("names the daemon url for a missing context, whatever its id looks like", () => {
    const state = endpointState([], { contextId: "https://gone.test" });

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, signedOut: false });
  });

  it("falls back to the daemon url for a missing local context", () => {
    const state = endpointState([], { contextId: "local" });

    expect(selectActiveEndpoint(state)).toEqual({ kind: "local", url: DAEMON_URL, signedOut: false });
  });
});
