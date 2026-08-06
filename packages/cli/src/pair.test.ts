import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DaemonStartError } from "./daemon-control/errors.js";
import {
  appendBinding,
  bindingIdFor,
  readBindings,
  readRelayConfig,
  readUserConfig,
  removeBinding,
  runDeviceLogin,
  runEnrollMachine,
  runLogin,
  runPair,
} from "./pair.js";

describe("cadre pair", () => {
  it("reads no bindings from an empty config dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-bindings-empty-"));
    expect(readBindings(dir)).toEqual([]);
  });

  it("appends and reads bindings in stable order", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-bindings-"));
    const b1 = {
      bindingId: bindingIdFor("http://relay-b.test", "m-b"),
      relayUrl: "http://relay-b.test",
      machineId: "m-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      workspaceId: "w-b",
    };
    const b2 = {
      bindingId: bindingIdFor("http://relay-a.test", "m-a"),
      relayUrl: "http://relay-a.test",
      machineId: "m-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      workspaceId: "w-a",
    };

    appendBinding(dir, b1);
    appendBinding(dir, b2);

    const bindings = readBindings(dir);
    expect(bindings).toEqual([b1, b2].sort((a, b) => a.bindingId.localeCompare(b.bindingId)));
    if (process.platform !== "win32") {
      for (const binding of bindings) {
        expect(statSync(join(dir, "bindings", `${binding.bindingId}.json`)).mode & 0o777).toBe(0o600);
      }
    }
  });

  it("migrates a legacy relay.json into one binding", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-bindings-legacy-"));
    const legacy = {
      relayUrl: "http://relay.test",
      machineId: "m-legacy",
      publicKey: "pk",
      secretKey: "sk",
    };
    writeFileSync(join(dir, "relay.json"), JSON.stringify(legacy));

    expect(readBindings(dir)).toEqual([{
      ...legacy,
      bindingId: bindingIdFor(legacy.relayUrl, legacy.machineId),
      workspaceId: "",
    }]);
  });

  it("removeBinding drops a matching legacy relay.json binding", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-bindings-legacy-remove-"));
    const legacy = {
      relayUrl: "http://relay.test",
      machineId: "m-legacy",
      publicKey: "pk",
      secretKey: "sk",
    };
    writeFileSync(join(dir, "relay.json"), JSON.stringify(legacy));

    removeBinding(dir, bindingIdFor(legacy.relayUrl, legacy.machineId));

    expect(readBindings(dir)).toEqual([]);
  });

  it("removes one binding without dropping others", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-bindings-remove-"));
    const b1 = {
      bindingId: bindingIdFor("http://relay-a.test", "m-a"),
      relayUrl: "http://relay-a.test",
      machineId: "m-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      workspaceId: "w-a",
    };
    const b2 = {
      bindingId: bindingIdFor("http://relay-b.test", "m-b"),
      relayUrl: "http://relay-b.test",
      machineId: "m-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      workspaceId: "w-b",
    };
    appendBinding(dir, b1);
    appendBinding(dir, b2);

    removeBinding(dir, b1.bindingId);

    expect(readBindings(dir)).toEqual([b2]);
  });

  it("enrolls a machine with an auth key and persists a binding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-auth-key-"));
    const existing = {
      bindingId: bindingIdFor("http://other.test", "m-existing"),
      relayUrl: "http://other.test",
      machineId: "m-existing",
      publicKey: "pk-existing",
      secretKey: "sk-existing",
      workspaceId: "w-existing",
    };
    appendBinding(dir, existing);
    const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
      expect(url).toBe("http://relay.test/enroll/machine");
      const body = JSON.parse(init!.body!) as { authKey: string; publicKey: string; name: string };
      expect(body.authKey).toBe("K1");
      expect(body.name).toBe("dev-box");
      expect(body.publicKey.length).toBeGreaterThan(20);
      return { ok: true, json: async () => ({ machineId: "m-1", workspaceId: "w-1" }) };
    });
    const result = await runEnrollMachine({
      relayUrl: "http://relay.test", authKey: "K1", name: "dev-box",
      configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ machineId: "m-1", workspaceId: "w-1" });
    const binding = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(binding).toEqual({
      bindingId: bindingIdFor("http://relay.test", "m-1"),
      relayUrl: "http://relay.test", machineId: "m-1",
      publicKey: expect.any(String), secretKey: expect.any(String), workspaceId: "w-1",
    });
    const bindings = [existing, binding].sort((a, b) => a.bindingId.localeCompare(b.bindingId));
    expect(readBindings(dir)).toEqual(bindings);
    const [first] = bindings;
    expect(readRelayConfig(dir)).toEqual({
      relayUrl: first!.relayUrl,
      machineId: first!.machineId,
      publicKey: first!.publicKey,
      secretKey: first!.secretKey,
      workspaceId: first!.workspaceId,
    });
  });

  it("generates a keypair, enrolls, and persists a binding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pair-"));
    const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
      expect(url).toBe("http://relay.test/enroll/machine");
      const body = JSON.parse(init!.body!) as { code: string; publicKey: string; name: string };
      expect(body.code).toBe("AB12CD34EF");
      expect(body.name).toBe("dev-box");
      expect(body.publicKey.length).toBeGreaterThan(20);
      return { ok: true, json: async () => ({ machineId: "m-relay-1", ownerUserId: "u-1" }) };
    });
    const result = await runPair({
      relayUrl: "http://relay.test", code: "AB12CD34EF", name: "dev-box",
      configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.machineId).toBe("m-relay-1");
    const binding = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(binding).toEqual({
      bindingId: bindingIdFor("http://relay.test", "m-relay-1"),
      relayUrl: "http://relay.test", machineId: "m-relay-1",
      publicKey: expect.any(String), secretKey: expect.any(String), workspaceId: "",
    });
    expect(readBindings(dir)).toEqual([binding]);
    expect(readRelayConfig(dir)).toEqual({
      relayUrl: binding.relayUrl,
      machineId: binding.machineId,
      publicKey: binding.publicKey,
      secretKey: binding.secretKey,
      workspaceId: binding.workspaceId,
    });
  });

  it("returns null config when not paired", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pair-"));
    expect(readRelayConfig(dir)).toBeNull();
  });

  it("surfaces enrollment failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pair-"));
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid invite" }) }));
    await expect(
      runPair({ relayUrl: "http://relay.test", code: "EXPIRED000", name: "x", configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/invalid invite|400/);
  });
});

describe("cadre login", () => {
  it("runs browser device login and persists user.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-device-login-"));
    let pollCount = 0;
    const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url === "http://relay.test/auth/device/start") {
        const body = JSON.parse(init!.body!) as { deviceKind: string; devicePublicKey: string };
        expect(body.deviceKind).toBe("cli");
        expect(body.devicePublicKey.length).toBeGreaterThan(20);
        return {
          ok: true,
          json: async () => ({
            deviceCode: "dc",
            userCode: "ABCDEFGH",
            verificationUrl: "http://test/device?user_code=ABCDEFGH",
            interval: 1,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        };
      }
      expect(url).toBe("http://relay.test/auth/device/poll");
      const body = JSON.parse(init!.body!) as { deviceCode: string };
      expect(body.deviceCode).toBe("dc");
      pollCount += 1;
      return {
        ok: true,
        json: async () => (pollCount === 1
          ? { status: "authorization_pending" }
          : { status: "ok", token: "t", refreshToken: "r", userId: "u1" }),
      };
    });
    const openBrowser = vi.fn();
    const delayMs = vi.fn(async () => {});
    const result = await runDeviceLogin({
      relayUrl: "http://relay.test",
      displayName: "Yihao",
      configDir: dir,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openBrowser,
      delayMs,
      pollLimit: 3,
    });

    expect(openBrowser).toHaveBeenCalledWith("http://test/device?user_code=ABCDEFGH");
    expect(delayMs).toHaveBeenCalledWith(1000);
    expect(result.userId).toBe("u1");
    const config = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(config).toEqual({
      relayUrl: "http://relay.test", userId: "u1", displayName: "Yihao",
      publicKey: expect.any(String), secretKey: expect.any(String),
    });
    expect(readUserConfig(dir)).toEqual(config);
  });

  it("generates a keypair, enrolls the user, and persists user.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-login-"));
    const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
      expect(url).toBe("http://relay.test/enroll/user");
      const body = JSON.parse(init!.body!) as { code: string; publicKey: string; displayName: string };
      expect(body.code).toBe("AB12CD34EF");
      expect(body.displayName).toBe("Yihao");
      expect(body.publicKey.length).toBeGreaterThan(20);
      return { ok: true, json: async () => ({ userId: "u-relay-1" }) };
    });
    const result = await runLogin({
      relayUrl: "http://relay.test", code: "AB12CD34EF", displayName: "Yihao",
      configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.userId).toBe("u-relay-1");
    const config = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(config).toEqual({
      relayUrl: "http://relay.test", userId: "u-relay-1", displayName: "Yihao",
      publicKey: expect.any(String), secretKey: expect.any(String),
    });
    expect(readUserConfig(dir)).toEqual(config);
  });

  it("returns null user config when not logged in", () => {
    expect(readUserConfig(mkdtempSync(join(tmpdir(), "cadre-login-")))).toBeNull();
  });

  it("surfaces enrollment failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-login-"));
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid invite" }) }));
    await expect(
      runLogin({ relayUrl: "http://relay.test", code: "EXPIRED000", displayName: "x", configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/invalid invite|400/);
  });
});

describe("config validation (0a deferred item)", () => {
  // A corrupt config used to read as an absent one, so the daemon started local-only and the user's
  // relay silently stopped. Absent and corrupt are now different answers.
  it("refuses to start on a malformed config rather than reading it as absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-config-"));

    writeFileSync(join(dir, "relay.json"), JSON.stringify({ relayUrl: "http://x" })); // missing keys
    let err: unknown;
    try {
      readRelayConfig(dir);
    } catch (caught) {
      err = caught;
    }
    expect((err as DaemonStartError).kind).toBe("config-unreadable");
    expect((err as DaemonStartError).message).toContain("relay.json");
    expect((err as DaemonStartError).hint).toContain("Fix or remove");

    writeFileSync(join(dir, "user.json"), "not json {");
    expect(() => readUserConfig(dir)).toThrow(/user\.json is invalid/);
  });

  it("still treats an absent config as absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-config-"));

    expect(readRelayConfig(dir)).toBeNull();
    expect(readUserConfig(dir)).toBeNull();
  });
});
