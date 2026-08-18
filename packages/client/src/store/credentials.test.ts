import { beforeEach, describe, expect, it, vi } from "vitest";

import type { JoinedServer } from "./context.js";
import {
  accountFromServer,
  createLocalCredentialStore,
  createTauriCredentialStore,
  resolveCredentials,
  serverFromAccount,
  type CredentialStore,
  type LoadedAccount,
} from "./credentials.js";

function server(user: string, extra: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: `https://relay.test#${user}`,
    relayUrl: "https://relay.test",
    userId: user,
    publicKey: `pk-${user}`,
    secretKey: `sk-${user}`,
    displayName: user,
    ...extra,
  };
}

/**
 * A stand-in for `~/.cadre`, recording what it was asked to do.
 *
 * `signOut` **flags** rather than deletes, exactly as the machine store does. A fake that deleted would
 * have hidden the resurrection defect this file now tests for.
 */
function fakeMachineStore(initial: LoadedAccount[] = []) {
  const accounts = new Map(initial.map((a) => [a.server.serverId, a]));
  const calls: string[] = [];
  const store: CredentialStore = {
    external: true,
    async load() {
      calls.push("load");
      return [...accounts.values()];
    },
    async upsert(next) {
      calls.push(`upsert:${next.userId}`);
      // Merges, as `accounts upsert` does: an absent key means unchanged, never cleared.
      const held = accounts.get(next.serverId);
      accounts.set(next.serverId, {
        server: { ...next, usk: next.usk ?? held?.server.usk },
        signedOut: false,
      });
    },
    async signOut(relayUrl, userId) {
      calls.push(`signOut:${relayUrl}:${userId}`);
      const id = `${relayUrl}#${userId}`;
      const held = accounts.get(id);
      if (held) accounts.set(id, { ...held, signedOut: true });
    },
  };
  return { store, calls, accounts };
}

const live = (server: JoinedServer): LoadedAccount => ({ server, signedOut: false });

describe("the machine account shape and the client's", () => {
  it("mints a serverId from the pair rather than carrying the machine's accountId", () => {
    const converted = serverFromAccount({
      accountId: "58219c9e9104",
      relayUrl: "https://relay.test",
      userId: "dee",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Dee",
    });
    // The accountId is a truncated hash used as a file name; pins and lastContextId key on the pair.
    expect(converted.serverId).toBe("https://relay.test#dee");
  });

  it("reads an absent optional as undefined whether it arrives as null or missing", () => {
    const converted = serverFromAccount({
      accountId: "x",
      relayUrl: "https://relay.test",
      userId: "dee",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Dee",
      usk: null,
      recoverySecretKey: "",
    });
    expect(converted.usk).toBeUndefined();
    expect(converted.recoverySecretKey).toBeUndefined();
    expect(converted.deviceId).toBeUndefined();
  });

  it("round-trips every field the GUI owns", () => {
    const original = server("dee", {
      deviceId: "dev-1",
      usk: "usk-value",
      recoveryPublicKey: "rpk",
      recoverySecretKey: "rsk",
      refreshToken: "refresh-1",
      relayOnly: true,
    });
    const wire = accountFromServer(original);
    const back = serverFromAccount({ accountId: "ignored", ...wire } as never);
    expect(back).toEqual(original);
  });

  it("does not send an accountId, because the CLI derives it and would overwrite one", () => {
    expect(accountFromServer(server("dee"))).not.toHaveProperty("accountId");
  });
});

describe("resolveCredentials", () => {
  it("leaves a non-external store alone and reports it as such", async () => {
    const local = createLocalCredentialStore(() => [server("dee")]);
    const resolved = await resolveCredentials(local, [server("dee")]);
    expect(resolved.external).toBe(false);
    expect(resolved.servers.map((s) => s.userId)).toEqual(["dee"]);
  });

  it("migrates a localStorage account the machine does not have, once", async () => {
    const { store, calls } = fakeMachineStore();
    const resolved = await resolveCredentials(store, [server("dee")]);

    expect(calls).toContain("upsert:dee");
    expect(resolved.external).toBe(true);
    expect(resolved.servers.map((s) => s.userId)).toEqual(["dee"]);

    // A second launch finds it already there and must not write again.
    const second = await resolveCredentials(store, [server("dee")]);
    expect(second.servers).toHaveLength(1);
    expect(calls.filter((call) => call === "upsert:dee")).toHaveLength(1);
  });

  it("does not overwrite a machine account with a staler localStorage copy of itself", async () => {
    const onMachine = server("dee", { usk: "the-real-usk" });
    const { store, calls } = fakeMachineStore([live(onMachine)]);
    // The localStorage copy predates enrolment and has no usk.
    const resolved = await resolveCredentials(store, [server("dee")]);
    expect(calls).not.toContain("upsert:dee");
    expect(resolved.servers[0]?.usk).toBe("the-real-usk");
  });

  /**
   * The failure that must not destroy anything: a packaged window with the bridge but no readable
   * store. Redacting `localStorage` on the strength of a store nobody read would lose the credentials.
   */
  it("falls back to localStorage when the machine store cannot be read, and says why", async () => {
    const broken: CredentialStore = {
      external: true,
      load: () => Promise.reject(new Error("no cadre binary")),
      upsert: async () => {},
      signOut: async () => {},
    };
    const resolved = await resolveCredentials(broken, [server("dee")]);
    expect(resolved.external).toBe(false);
    expect(resolved.servers.map((s) => s.userId)).toEqual(["dee"]);
    expect(resolved.problem).toContain("no cadre binary");
  });

  it("falls back when the migration write fails rather than reporting success", async () => {
    const halfBroken: CredentialStore = {
      external: true,
      load: async () => [],
      upsert: () => Promise.reject(new Error("disk full")),
      signOut: async () => {},
    };
    const resolved = await resolveCredentials(halfBroken, [server("dee")]);
    expect(resolved.external).toBe(false);
    expect(resolved.problem).toContain("disk full");
  });
});

describe("an account the machine signed out", () => {
  /**
   * Raised by an independent review, and the worst defect in the first version of this change.
   *
   * `load` used to hide signed-out records, so migration could not tell "never seen" from "signed out"
   * and re-wrote the stale `localStorage` row over the top: the account came back signed in, and its
   * `usk` was replaced by the row's absent one. Two failures at once - resurrection, and the silent
   * loss of a decryption key.
   */
  it("is not resurrected by a stale localStorage row", async () => {
    const withKey = server("dee", { usk: "the-real-usk" });
    const { store, calls, accounts } = fakeMachineStore([{ server: withKey, signedOut: true }]);
    // The stale row: same identity, no usk, and no idea it was signed out.
    const resolved = await resolveCredentials(store, [server("dee")]);

    expect(calls).not.toContain("upsert:dee");
    expect(accounts.get("https://relay.test#dee")?.signedOut).toBe(true);
    expect(accounts.get("https://relay.test#dee")?.server.usk).toBe("the-real-usk");
    expect(resolved.servers).toEqual([]);
    expect(resolved.external).toBe(true);
  });

  it("is not offered as an identity, while a signed-in one beside it still is", async () => {
    const { store } = fakeMachineStore([
      { server: server("gone"), signedOut: true },
      live(server("stays")),
    ]);
    const resolved = await resolveCredentials(store, []);
    expect(resolved.servers.map((s) => s.userId)).toEqual(["stays"]);
  });

  it("stays flagged after a sign-out rather than vanishing", async () => {
    const { store, accounts } = fakeMachineStore([live(server("dee"))]);
    await store.signOut("https://relay.test", "dee");
    expect(accounts.size).toBe(1);
    expect(accounts.get("https://relay.test#dee")?.signedOut).toBe(true);
  });
});

describe("the Tauri credential store", () => {
  const bridge = "__TAURI_INTERNALS__";

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[bridge];
  });

  it("falls back to the local store when there is no IPC bridge", async () => {
    // `pnpm dev`, the scenario harness and jsdom all run the tauri bundle with no bridge. Without
    // this branch every scenario and e2e run would start signed out.
    const fallback = createLocalCredentialStore(() => [server("dee")]);
    const store = createTauriCredentialStore(fallback, () => {
      throw new Error("invoke must not be reached with no bridge");
    });
    expect(store.external).toBe(false);
    expect((await store.load()).map((a) => a.server.userId)).toEqual(["dee"]);
  });

  it("reads every account over the bridge, keeping the signed-out flag", async () => {
    (globalThis as Record<string, unknown>)[bridge] = {};
    const invoke = vi.fn().mockResolvedValue(JSON.stringify([
      { accountId: "a", relayUrl: "https://relay.test", userId: "live", publicKey: "pk", secretKey: "sk", displayName: "Live" },
      { accountId: "b", relayUrl: "https://relay.test", userId: "gone", publicKey: "pk", secretKey: "sk", displayName: "Gone", signedOut: true },
    ]));
    const store = createTauriCredentialStore(createLocalCredentialStore(() => []), async () => invoke as never);

    expect(store.external).toBe(true);
    const loaded = await store.load();
    // Both, flagged - the migration needs the signed-out one to avoid resurrecting it.
    expect(loaded.map((a) => [a.server.userId, a.signedOut])).toEqual([["live", false], ["gone", true]]);
    expect(invoke).toHaveBeenCalledWith("cadre_credentials_list");
  });

  it("sends an upsert as JSON on the accountJson argument", async () => {
    (globalThis as Record<string, unknown>)[bridge] = {};
    const invoke = vi.fn().mockResolvedValue("58219c9e9104");
    const store = createTauriCredentialStore(createLocalCredentialStore(() => []), async () => invoke as never);

    await store.upsert(server("dee", { usk: "usk-value" }));
    const [command, args] = invoke.mock.calls[0] as [string, { accountJson: string }];
    expect(command).toBe("cadre_credentials_upsert");
    expect(JSON.parse(args.accountJson)).toMatchObject({ userId: "dee", usk: "usk-value" });
  });

  it("signs out by the pair, not by a serverId", async () => {
    (globalThis as Record<string, unknown>)[bridge] = {};
    const invoke = vi.fn().mockResolvedValue("");
    const store = createTauriCredentialStore(createLocalCredentialStore(() => []), async () => invoke as never);

    await store.signOut("https://relay.test", "dee");
    expect(invoke).toHaveBeenCalledWith("cadre_credentials_sign_out", {
      relayUrl: "https://relay.test",
      userId: "dee",
    });
  });
});
