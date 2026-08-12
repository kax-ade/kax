import { describe, it, expect } from "vitest";
import type { OrgTree, SessionSummary } from "@cadre/protocol";
import {
  emptyContext,
  projectActive,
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
