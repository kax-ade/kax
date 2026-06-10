import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRelayConfig, runPair } from "./pair.js";

describe("cadre pair", () => {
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
