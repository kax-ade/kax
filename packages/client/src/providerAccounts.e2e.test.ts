import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { control, startDaemon, DAEMON_TEST_TIMEOUT_MS } from "./test-support/rust-daemon.js";

it("keeps ambient sessions working in an unclaimed legacy state directory", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "cadre-native-legacy-state-"));
  const foreignFile = join(stateDir, "cadre.asset-studio.json");
  const original = JSON.stringify({ provider: "deterministic" });
  await writeFile(foreignFile, original);
  const daemon = await startDaemon({ stateDir, fake: { keepOpen: true } });
  const ctl = await control(daemon.url);
  try {
    ctl.send({ type: "session.spawn", machineId: "local", vendor: "claude", cwd: daemon.home, args: {} });
    await daemon.waitFor(() => daemon.observations().length > 0 || ctl.events().some(
      (event) => event.type === "session.event" && typeof event.event === "object"
        && event.event !== null && "kind" in event.event && event.event.kind === "error",
    ), "ambient spawn did not settle");
    await vi.waitFor(async () => {
      expect(await ctl.sessions(), JSON.stringify(ctl.events())).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(await readFile(foreignFile, "utf8")).toBe(original);
    expect(existsSync(join(stateDir, "provider-accounts"))).toBe(false);
  } finally {
    ctl.close();
    await daemon.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
}, DAEMON_TEST_TIMEOUT_MS);
