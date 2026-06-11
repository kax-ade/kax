import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./daemon.js";

describe("cadre up --relay", () => {
  const prev = process.env.CADRE_CONFIG_DIR;
  afterEach(() => {
    if (prev === undefined) delete process.env.CADRE_CONFIG_DIR;
    else process.env.CADRE_CONFIG_DIR = prev;
  });

  it("starts without a forwarder when not paired (empty config dir)", async () => {
    process.env.CADRE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cadre-up-"));
    const handle = await startDaemon({ port: 0, relay: true });
    expect(handle.forwarder).toBeUndefined();
    await handle.stop();
  });
});
