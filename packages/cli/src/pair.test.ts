import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRelayConfig, readUserConfig, runDeviceLogin, runEnrollMachine, runLogin, runPair } from "./pair.js";

describe("cadre pair", () => {
  it("enrolls a machine with an auth key and persists relay.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-auth-key-"));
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
    const config = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(config).toEqual({
      relayUrl: "http://relay.test", machineId: "m-1",
      publicKey: expect.any(String), secretKey: expect.any(String),
    });
    expect(readRelayConfig(dir)).toEqual(config);
  });

  it("generates a keypair, enrolls, and persists relay.json", async () => {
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
    const config = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(config).toEqual({
      relayUrl: "http://relay.test", machineId: "m-relay-1",
      publicKey: expect.any(String), secretKey: expect.any(String),
    });
    expect(readRelayConfig(dir)).toEqual(config);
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
  it("rejects malformed relay.json and user.json instead of returning garbage", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-config-"));
    writeFileSync(join(dir, "relay.json"), JSON.stringify({ relayUrl: "http://x" })); // missing keys
    expect(readRelayConfig(dir)).toBeNull();
    writeFileSync(join(dir, "user.json"), "not json {");
    expect(readUserConfig(dir)).toBeNull();
  });
});
