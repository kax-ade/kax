import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayForwarderOptions } from "cadred";
import { AdapterRegistry, RelayForwarder } from "cadred";
import { startDaemon } from "./daemon.js";
import { bindingIdFor } from "./pair.js";

vi.mock("@cadre/transport/webrtc-node", () => ({ createNodePeer: undefined }));

describe("cadre up --relay", () => {
  const prev = process.env.CADRE_CONFIG_DIR;
  afterEach(() => {
    if (prev === undefined) delete process.env.CADRE_CONFIG_DIR;
    else process.env.CADRE_CONFIG_DIR = prev;
  });

  it("starts without a forwarder when not paired (empty config dir)", async () => {
    process.env.CADRE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cadre-up-"));
    const handle = await startDaemon({ port: 0, relay: true });
    expect(handle.forwarders).toEqual([]);
    await handle.stop();
  });

  it("constructs the relay forwarder with advertised registry vendors", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "cadre-up-"));
    process.env.CADRE_CONFIG_DIR = configDir;
    // A registry of stubs rather than the real adapters: what reaches the relay is now what this
    // machine can *launch*, so asserting `["claude", "codex"]` against the real one would assert
    // which agent CLIs the test runner has installed.
    const adapterRegistry = new AdapterRegistry();
    for (const [id, vendor] of [["claude", "claude"], ["codex-app-server", "codex"]] as const) {
      adapterRegistry.register({
        id,
        vendor,
        capabilities: { interactiveApprovals: true },
        probe: () => ({ available: true }),
        start: () => { throw new Error("not spawned in this test"); },
      });
    }
    writeFileSync(join(configDir, "relay.json"), JSON.stringify({
      relayUrl: "http://relay.test",
      machineId: "m-1",
      publicKey: "pk",
      secretKey: "sk",
    }));
    const start = vi.spyOn(RelayForwarder.prototype, "start").mockResolvedValue(undefined);
    const handle = await startDaemon({ port: 0, relay: true, adapterRegistry });
    try {
      expect(handle.forwarders).toHaveLength(1);
      const options = (handle.forwarders[0] as unknown as { options: RelayForwarderOptions }).options;
      expect(options.bindingId).toBe(bindingIdFor("http://relay.test", "m-1"));
      expect(options.advertisement?.()).toEqual({
        capabilities: ["claude", "codex"],
        adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "codex", mode: "sdk" }],
        unavailable: [],
      });
      expect(start).toHaveBeenCalledOnce();
    } finally {
      start.mockRestore();
      await handle.stop();
    }
  });
});
