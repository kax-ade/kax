import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JoinedServer } from "./context.js";
import type { CredentialStore } from "./credentials.js";
import { adoptCredentials, createSessionStore, persistSettingsNow, resetCredentialLocationForTests } from "./store.js";

function server(user: string, extra: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: `https://relay.test#${user}`,
    relayUrl: "https://relay.test",
    userId: user,
    publicKey: `pk-${user}`,
    secretKey: `sk-${user}`,
    displayName: user,
    usk: `usk-${user}`,
    recoverySecretKey: `rsk-${user}`,
    refreshToken: `refresh-${user}`,
    ...extra,
  };
}

function machineStore() {
  const calls: string[] = [];
  const store: CredentialStore = {
    external: true,
    async load() {
      return [];
    },
    async upsert(next) {
      calls.push(`upsert:${next.userId}:${next.serverId}`);
    },
    async signOut(relayUrl, userId) {
      calls.push(`signOut:${relayUrl}:${userId}`);
    },
  };
  return { store, calls };
}

function persisted(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
}

/** Let the fire-and-forget write-through settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("where the store persists credentials", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetCredentialLocationForTests();
  });

  /**
   * The whole point of the move. Leaving a second copy in `localStorage` would recreate the two
   * stores that disagree *and* leave the secrets in the webview profile they were moved out of.
   */
  /**
   * At **boot**, not on the next incidental save.
   *
   * Raised by an independent review: this test used to call `setName` first, so it proved only that a
   * later write redacts. `adoptCredentials` sets a flag and nothing else, so before `persistSettingsNow`
   * existed a launch that migrated and then closed left the entire secret-bearing blob in place - the
   * one thing the migration is for.
   */
  it("clears the servers out of localStorage as soon as the migration succeeds", async () => {
    const { store: credentials } = machineStore();
    localStorage.setItem("cadre.settings", JSON.stringify({ servers: [server("dee")] }));
    adoptCredentials({ servers: [server("dee")], external: true });
    const store = createSessionStore({ servers: [server("dee")], credentials });

    // Exactly what main.tsx does, and nothing else: no user action.
    persistSettingsNow(store);
    const blob = JSON.stringify(persisted());

    expect(persisted().servers).toEqual([]);
    // Every secret this record carries, by its value rather than its key name: what matters is that
    // the string is absent from the blob, wherever it might have been written.
    for (const secret of ["sk-dee", "usk-dee", "rsk-dee", "refresh-dee"]) {
      expect(blob).not.toContain(secret);
    }
  });

  it("still redacts on a later save", () => {
    const { store: credentials } = machineStore();
    adoptCredentials({ servers: [server("dee")], external: true });
    const store = createSessionStore({ servers: [server("dee")], credentials });

    store.getState().setName("a later action");
    expect(persisted().servers).toEqual([]);
  });

  /** The web target, and any desktop launch whose machine store could not be read. */
  it("keeps persisting servers into localStorage when nothing else holds them", () => {
    adoptCredentials({ servers: [server("dee")], external: false });
    const store = createSessionStore({ servers: [server("dee")] });

    store.getState().setName("triggers a save");
    expect((persisted().servers as JoinedServer[]).map((s) => s.userId)).toEqual(["dee"]);
  });

  it("keeps non-secret settings in localStorage either way", () => {
    const { store: credentials } = machineStore();
    adoptCredentials({ servers: [], external: true });
    const store = createSessionStore({ servers: [], credentials });

    store.getState().setName("Dee");
    const blob = persisted();
    expect(blob.name).toBe("Dee");
    expect(blob.themeId).toBeDefined();
    expect(blob.keybindings).toBeDefined();
  });

  it("logs the reason when the machine store could not be used", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    adoptCredentials({ servers: [], external: false, problem: "no cadre binary" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no cadre binary"));
    warn.mockRestore();
  });
});

describe("what the store writes through to the machine", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetCredentialLocationForTests();
  });

  it("serialises writes, so a sign-in followed by a sign-out cannot land reversed", async () => {
    /*
     * Raised by an independent review. Independently fired promises can settle in either order, and the
     * damaging order is logout-then-upsert: the machine ends up signed *in* to an account this client
     * has already dropped. `slow` makes the first write finish last unless the calls are chained.
     */
    const order: string[] = [];
    const credentials: CredentialStore = {
      external: true,
      load: async () => [],
      upsert: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("upsert");
      },
      signOut: async () => {
        order.push("signOut");
      },
    };
    adoptCredentials({ servers: [], external: true });
    const store = createSessionStore({ servers: [], credentials });

    store.getState().addServer(server("dee"));
    store.getState().removeServer("https://relay.test#dee");
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(order).toEqual(["upsert", "signOut"]);
  });

  it("upserts a newly joined server", async () => {
    const { store: credentials, calls } = machineStore();
    adoptCredentials({ servers: [], external: true });
    const store = createSessionStore({ servers: [], credentials });

    store.getState().addServer(server("dee"));
    await settle();
    expect(calls).toEqual(["upsert:dee:https://relay.test#dee"]);
  });

  /**
   * `addServer` re-keys a re-join onto the *stored* `serverId`, because pins point at it. The machine
   * has to receive that same row, or the two would disagree about which id this membership has.
   */
  it("upserts the merged row, so a re-join keeps the stored serverId", async () => {
    const { store: credentials, calls } = machineStore();
    adoptCredentials({ servers: [], external: true });
    const stored = server("dee", { serverId: "legacy-id" });
    const store = createSessionStore({ servers: [stored], credentials });

    store.getState().addServer(server("dee", { serverId: "https://relay.test#dee" }));
    await settle();
    expect(calls).toEqual(["upsert:dee:legacy-id"]);
  });

  /** #203 SF decision 5: leaving a server signs the account out; it does not delete its keys. */
  it("signs out rather than deleting when a server is removed", async () => {
    const { store: credentials, calls } = machineStore();
    adoptCredentials({ servers: [server("dee")], external: true });
    const store = createSessionStore({ servers: [server("dee")], credentials });

    store.getState().removeServer("https://relay.test#dee");
    await settle();
    expect(calls).toEqual(["signOut:https://relay.test:dee"]);
    expect(store.getState().servers).toEqual([]);
  });

  it("writes a relay-only change through", async () => {
    const { store: credentials, calls } = machineStore();
    adoptCredentials({ servers: [server("dee")], external: true });
    const store = createSessionStore({ servers: [server("dee")], credentials });

    store.getState().setRelayOnly("https://relay.test#dee", true);
    await settle();
    expect(calls).toEqual(["upsert:dee:https://relay.test#dee"]);
  });

  it("writes nothing through when localStorage is the store", async () => {
    const { store: credentials, calls } = machineStore();
    adoptCredentials({ servers: [], external: false });
    // A non-external store must not be written to even if one is supplied: the local path persists
    // through `saveSettings`, and a second write would be the duplicate this design removes.
    const store = createSessionStore({ servers: [], credentials: { ...credentials, external: false } });

    store.getState().addServer(server("dee"));
    store.getState().removeServer("https://relay.test#dee");
    await settle();
    expect(calls).toEqual([]);
  });

  /** A failed write must not break the click: the in-memory state is already right. */
  it("reports a failed write instead of throwing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const credentials: CredentialStore = {
      external: true,
      load: async () => [],
      upsert: () => Promise.reject(new Error("disk full")),
      signOut: async () => {},
    };
    adoptCredentials({ servers: [], external: true });
    const store = createSessionStore({ servers: [], credentials });

    expect(() => store.getState().addServer(server("dee"))).not.toThrow();
    await settle();
    expect(error).toHaveBeenCalled();
    expect(store.getState().servers.map((s) => s.userId)).toEqual(["dee"]);
    error.mockRestore();
  });

  /** #750 row 2: the consequence is said on screen, most of all for a sign-out that did not stick. */
  it("raises a card naming the consequence when a sign-in or a sign-out is not saved", async () => {
    const { resetWorkbenchProblems, workbenchProblems } = await import("../workbench/problems.js");
    const { credentialWriteFailed } = await import("./store.js");
    resetWorkbenchProblems();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const credentials: CredentialStore = {
      external: true,
      load: async () => [],
      upsert: () => Promise.reject(new Error("disk full")),
      signOut: () => Promise.reject(new Error("store locked")),
    };
    adoptCredentials({ servers: [], external: true });
    const store = createSessionStore({ servers: [], credentials });

    store.getState().addServer(server("dee"));
    await settle();
    const signIn = workbenchProblems().find((held) => held.id === credentialWriteFailed("an account", "dee on relay.test"));
    expect(signIn?.detail).toContain("disk full");

    store.getState().removeServer("https://relay.test#dee");
    await settle();
    const signOut = workbenchProblems().find((held) => held.id === credentialWriteFailed("a sign-out", "dee on relay.test"));
    expect(signOut?.what).toContain("may still be signed in");
    expect(signOut?.detail).toContain("store locked");
    error.mockRestore();
    resetWorkbenchProblems();
  });

  /** One account's success must not take down another's failure; signing back in clears its own. */
  it("keeps each account's card to itself", async () => {
    const { resetWorkbenchProblems, workbenchProblems } = await import("../workbench/problems.js");
    const { credentialWriteFailed } = await import("./store.js");
    resetWorkbenchProblems();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = new Set(["dee"]);
    const credentials: CredentialStore = {
      external: true,
      load: async () => [],
      upsert: async () => {},
      signOut: async (_relayUrl, userId) => { if (failing.has(userId)) throw new Error("store locked"); },
    };
    adoptCredentials({ servers: [], external: true });
    const store = createSessionStore({ servers: [], credentials });
    store.getState().addServer(server("dee"));
    store.getState().addServer(server("eve"));
    await settle();

    store.getState().removeServer("https://relay.test#dee");
    store.getState().removeServer("https://relay.test#eve");
    await settle();
    const deeSignOut = credentialWriteFailed("a sign-out", "dee on relay.test");
    expect(workbenchProblems().map((held) => held.id)).toEqual([deeSignOut]);

    // Back in to dee: "may still be signed in" is now what the user wants, not a warning.
    store.getState().addServer(server("dee"));
    await settle();
    expect(workbenchProblems()).toEqual([]);
    error.mockRestore();
  });

  /** #750: the launch fallback to this window's own copy used to be a console warning only. */
  it("says so when the machine credential store could not be opened at launch", async () => {
    const { resetWorkbenchProblems, workbenchProblems } = await import("../workbench/problems.js");
    const { CREDENTIAL_STORE_UNAVAILABLE } = await import("./store.js");
    resetWorkbenchProblems();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    adoptCredentials({ servers: [], external: false, problem: "cadre accounts list exited with 2" });
    const problem = workbenchProblems().find((held) => held.id === CREDENTIAL_STORE_UNAVAILABLE);
    expect(problem?.detail).toContain("exited with 2");
    warn.mockRestore();
    error.mockRestore();
    resetWorkbenchProblems();
  });
});
