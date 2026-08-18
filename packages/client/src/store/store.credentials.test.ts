import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JoinedServer } from "./context.js";
import type { CredentialStore } from "./credentials.js";
import { adoptCredentials, createSessionStore, resetCredentialLocationForTests } from "./store.js";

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
  it("writes no servers into localStorage once the machine holds them", async () => {
    const { store: credentials } = machineStore();
    adoptCredentials({ servers: [server("dee")], external: true });
    const store = createSessionStore({ servers: [server("dee")], credentials });

    store.getState().setName("triggers a save");
    const blob = JSON.stringify(persisted());

    expect(persisted().servers).toEqual([]);
    // Every secret this record carries, by its value rather than its key name: what matters is that
    // the string is absent from the blob, wherever it might have been written.
    for (const secret of ["sk-dee", "usk-dee", "rsk-dee", "refresh-dee"]) {
      expect(blob).not.toContain(secret);
    }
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
});
