import { describe, it, expect } from "vitest";
import type { OrgTree, SessionSummary } from "@cadre/protocol";
import {
  deriveAccountId,
  emptyContext,
  projectActive,
  selectActiveEndpoint,
  selectActiveRelayUrl,
  selectRequiresRelayAuth,
  selectScopeForAccount,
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
  accountId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Me",
};

/**
 * A relay context as `ensureContextForAccount` builds one: keyed by the **account**, carrying the
 * relay as a field. Keying by the relay - what every version before #194 did - is what made two
 * accounts on one server share a single context.
 */
function relayContextFor(account: PersistedRelayAccount = relayAccount): RelayContext {
  const context = emptyContext("relay", account.accountId);
  context.relayUrl = account.relayUrl;
  return context;
}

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
    const state = authState([relayContextFor()], relayAccount.accountId);

    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: true })).toBe(true);
    expect(selectRequiresRelayAuth(state, { hasLocalDaemon: false })).toBe(true);
  });

  it("does not require auth for an active relay context with a matching account", () => {
    const state = authState(
      [relayContextFor()],
      relayAccount.accountId,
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
      [emptyContext("local", "local"), relayContextFor()],
      { contextId: relayAccount.accountId, workspaceId: "w-1" },
      [relayAccount],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayAccount.relayUrl, signedOut: false });
  });

  // An account with no workspace pinned yet: the rail offers `+` and nothing to pick, and the
  // endpoint is that relay all the same - it does not depend on a workspace.
  it("names the relay for an account with no pinned workspace", () => {
    const state = endpointState(
      [relayContextFor()],
      { contextId: relayAccount.accountId },
      [relayAccount],
    );

    expect(selectActiveEndpoint(state)).toEqual({ kind: "relay", url: relayAccount.relayUrl, signedOut: false });
  });

  /**
   * `removeRelayAccount` drops the account and its pins but leaves the context behind, so a relay
   * context can outlive its sign-in. The endpoint is still that relay - naming the daemon url here
   * would be the same misdirect - but the reason it cannot connect is the missing account, which
   * `signedOut` carries rather than leaving the reader to blame the relay.
   *
   * With the account gone there is nothing left holding the address *except* the context's own
   * `relayUrl`: the context id is an opaque account id since #194, so a bar that fell back to the
   * key would print `https://relay.test#u-1` at a reader as if it were somewhere to connect.
   */
  it("names the relay and reports the sign-out for an orphaned relay context", () => {
    const state = endpointState(
      [relayContextFor()],
      { contextId: relayAccount.accountId },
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

/**
 * The address half of the same question, for callers that will *use* the value rather than print it.
 *
 * `selectActiveEndpoint` always answers something, falling back to the context id - fine for a
 * caption, wrong for `RelayAuthRequired`, which pre-fills the sign-in dialog with this. An account id
 * reaching that field (`https://relay.test#u-1`) would be persisted as a relay in its own right, so
 * one server would become two and the account the user re-signed into would not be the one the app
 * was already showing.
 */
describe("selectActiveRelayUrl", () => {
  it("names the account's relay for an active relay context", () => {
    const state = endpointState([relayContextFor()], { contextId: relayAccount.accountId }, [relayAccount]);

    expect(selectActiveRelayUrl(state)).toBe(relayAccount.relayUrl);
    // The thing that must never come back: the key is not an address.
    expect(selectActiveRelayUrl(state)).not.toBe(relayAccount.accountId);
  });

  // The account is gone, the context is not (`removeRelayAccount` leaves it) - and this is exactly
  // when the overlay renders, so the relay has to come off the context's own copy.
  it("falls back to the context's relay for a signed-out account", () => {
    const state = endpointState([relayContextFor()], { contextId: relayAccount.accountId }, []);

    expect(selectActiveRelayUrl(state)).toBe(relayAccount.relayUrl);
  });

  it("names nothing for the local context or a missing one", () => {
    expect(selectActiveRelayUrl(endpointState([emptyContext("local", "local")], { contextId: "local" }, [relayAccount])))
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

describe("deriveAccountId", () => {
  // Deterministic, so signing in again as the same person on the same relay lands on the account
  // that is already there - keeping its pins and its place in `lastContextId` - instead of minting
  // a second row for one identity.
  it("is stable for one identity on one relay", () => {
    expect(deriveAccountId({ relayUrl: "https://relay.test", userId: "u-1" }))
      .toBe(deriveAccountId({ relayUrl: "https://relay.test", userId: "u-1" }));
  });

  // The point of #194: the relay no longer identifies an account, so two of your accounts on one
  // server are two keys and therefore two contexts.
  it("separates two users on one relay, and one user on two relays", () => {
    const a = deriveAccountId({ relayUrl: "https://relay.test", userId: "u-1" });
    const b = deriveAccountId({ relayUrl: "https://relay.test", userId: "u-2" });
    const c = deriveAccountId({ relayUrl: "https://other.test", userId: "u-1" });

    expect(new Set([a, b, c]).size).toBe(3);
  });
});

/**
 * The one resolution `bootConnect` and the account switcher share. They had a copy each of "the
 * account plus its pinned workspace", which is a pair that can drift: a restart would land on a
 * different workspace from the one switching to that account picks.
 */
describe("selectScopeForAccount", () => {
  const second: PersistedRelayAccount = { ...relayAccount, accountId: "https://relay.test#u-2", userId: "u-2" };

  it("pairs the account with its own pinned workspace", () => {
    const scope = selectScopeForAccount(
      {
        relayAccounts: [relayAccount, second],
        // Both accounts live on one relay, so a pin resolved by relay could hand over either.
        pinnedWorkspaces: [
          { accountId: second.accountId, workspaceId: "w-2" },
          { accountId: relayAccount.accountId, workspaceId: "w-1" },
        ],
      },
      second.accountId,
    );

    expect(scope).toEqual({ contextId: second.accountId, workspaceId: "w-2" });
  });

  // Legal, not an error: the sidebar falls back to `org.workspaces[0]`, and a `workspaceId: undefined`
  // in the scope would be a *pinned* workspace that does not exist.
  it("omits the workspace for an account with no pin", () => {
    const scope = selectScopeForAccount({ relayAccounts: [relayAccount], pinnedWorkspaces: [] }, relayAccount.accountId);

    expect(scope).toEqual({ contextId: relayAccount.accountId });
    expect(scope && "workspaceId" in scope).toBe(false);
  });

  it("resolves nothing for an account that is not persisted", () => {
    expect(selectScopeForAccount({ relayAccounts: [], pinnedWorkspaces: [] }, relayAccount.accountId)).toBeUndefined();
  });
});
