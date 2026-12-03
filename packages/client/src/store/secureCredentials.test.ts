import { describe, expect, it, vi } from "vitest";
import type { JoinedServer } from "./context.js";
import { resolveCredentials } from "./credentials.js";
import { adoptCredentials, createSessionStore, persistSettingsNow } from "./store.js";
import { createMemoryCredentialStore, createSecureCredentialStore, revokeRefreshToken, type SecureKeyValue } from "./secureCredentials.js";

function fakeKeychain(seed: Record<string, string> = {}): SecureKeyValue & { items: Map<string, string> } {
  const items = new Map(Object.entries(seed));
  return {
    items,
    get: async (key) => items.get(key) ?? null,
    set: async (key, value) => { items.set(key, value); },
    remove: async (key) => { items.delete(key); },
    keys: async () => [...items.keys()],
  };
}

function marker(present: boolean) {
  const state = { present };
  return { state, marker: { present: () => state.present, write: () => { state.present = true; } } };
}

const ADA: JoinedServer = {
  serverId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pub-1",
  secretKey: "sec-1",
  displayName: "Ada",
  usk: "usk-1",
  recoverySecretKey: "rsk-1",
  refreshToken: "rt-1",
};

describe("createSecureCredentialStore", () => {
  it("round-trips an account through the secure store, whole", async () => {
    const kv = fakeKeychain();
    const store = createSecureCredentialStore(kv, marker(true).marker, async () => undefined);

    await store.upsert(ADA);

    expect(await store.load()).toEqual([{ server: ADA, signedOut: false }]);
    expect(store.external).toBe(true); // so the session store never writes them to localStorage too
  });

  it("wipes what a previous install left in the Keychain before reading anything", async () => {
    // iOS keeps Keychain items across uninstall; the marker lives in storage that does not survive it.
    const kv = fakeKeychain({ "account:old": JSON.stringify({ server: ADA, signedOut: false }), "other": "x" });
    const { state, marker: m } = marker(false);
    const store = createSecureCredentialStore(kv, m, async () => undefined);

    expect(await store.load()).toEqual([]);
    expect(kv.items.size).toBe(0);
    expect(state.present).toBe(true);
  });

  it("keeps a later launch's accounts once the marker is written", async () => {
    const kv = fakeKeychain();
    const { marker: m } = marker(false);
    await createSecureCredentialStore(kv, m, async () => undefined).upsert(ADA);

    // Next launch: same Keychain, marker now present.
    const again = createSecureCredentialStore(kv, m, async () => undefined);
    expect(await again.load()).toHaveLength(1);
  });

  it("retries the install check after the keychain becomes available", async () => {
    const kv = fakeKeychain({ "account:old": JSON.stringify({ server: ADA, signedOut: false }) });
    const { state, marker: m } = marker(false);
    vi.spyOn(kv, "keys").mockRejectedValueOnce(new Error("keychain locked"));
    const store = createSecureCredentialStore(kv, m, async () => undefined);

    await expect(store.load()).rejects.toThrow("keychain locked");
    expect(state.present).toBe(false);
    await store.upsert(ADA);
    expect(state.present).toBe(true);
    expect(await store.load()).toEqual([{ server: ADA, signedOut: false }]);
  });

  it("signs out the way the desktop does: token revoked and dropped, keys kept", async () => {
    const kv = fakeKeychain();
    const revoke = vi.fn(async () => undefined);
    const store = createSecureCredentialStore(kv, marker(true).marker, revoke);
    await store.upsert(ADA);

    await store.signOut(ADA.relayUrl, ADA.userId);

    expect(revoke).toHaveBeenCalledWith("https://relay.test", "rt-1");
    const [account] = await store.load();
    expect(account?.signedOut).toBe(true);
    expect(account?.server.refreshToken).toBeUndefined();
    // Archive grants are sealed to these: losing them would lose the account's archives.
    expect(account?.server).toMatchObject({ secretKey: "sec-1", usk: "usk-1", recoverySecretKey: "rsk-1" });
  });

  it("signs out here even when the relay cannot be reached to revoke", async () => {
    const kv = fakeKeychain();
    const store = createSecureCredentialStore(kv, marker(true).marker, async () => { throw new Error("offline"); });
    await store.upsert(ADA);

    await store.signOut(ADA.relayUrl, ADA.userId);

    expect((await store.load())[0]?.signedOut).toBe(true);
  });

  it("makes resolveCredentials report a store it cannot read, rather than inventing accounts", async () => {
    // What the phone entry turns into memory-only accounts, instead of the desktop's localStorage fallback.
    const broken: SecureKeyValue = {
      get: async () => { throw new Error("keychain locked"); },
      set: async () => { throw new Error("keychain locked"); },
      remove: async () => undefined,
      keys: async () => { throw new Error("keychain locked"); },
    };
    const resolved = await resolveCredentials(createSecureCredentialStore(broken, marker(true).marker, async () => undefined), []);

    expect(resolved).toMatchObject({ external: false, servers: [], problem: "keychain locked" });
  });
});

describe("createMemoryCredentialStore", () => {
  it("holds accounts for the life of the app only, revokes on sign-out, and never claims to need localStorage", async () => {
    const revoke = vi.fn(async () => undefined);
    const store = createMemoryCredentialStore(revoke);
    await store.upsert(ADA);
    await store.signOut(ADA.relayUrl, ADA.userId);

    expect(store.external).toBe(true);
    expect(revoke).toHaveBeenCalledWith("https://relay.test", "rt-1");
    const [account] = await store.load();
    expect(account?.signedOut).toBe(true);
    expect(account?.server.refreshToken).toBeUndefined();
  });
});

describe("revokeRefreshToken", () => {
  it("posts the token to the relay's logout route, without a bearer", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await revokeRefreshToken("https://relay.test/", "rt-1", fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).toHaveBeenCalledWith("https://relay.test/auth/logout", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ refreshToken: "rt-1" }),
    }));
  });
});

describe("the phone app's memory-only fallback", () => {
  it("never writes a signed-in account to localStorage", async () => {
    // What mobile/main.tsx does when the secure store cannot be read.
    localStorage.clear();
    const store = createSessionStore({
      servers: adoptCredentials({ servers: [], external: true }),
      credentials: createMemoryCredentialStore(async () => undefined),
    });

    store.getState().addServer(ADA);
    persistSettingsNow(store);

    const persisted = localStorage.getItem("cadre.settings") ?? "";
    expect(persisted).not.toContain("sec-1");
    expect(persisted).not.toContain("rt-1");
    expect(store.getState().servers).toHaveLength(1); // still signed in, for this launch
  });
});
