import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startDaemon, loopbackTokenOf, DAEMON_TEST_TIMEOUT_MS } from "./test-support/rust-daemon.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { selectLocalMachineId } from "./store/context.js";

/**
 * `project.vetFolders` through the real `cadre` binary (#1382): the import page's question reaches the
 * daemon, and the daemon judges the folders against **its own** home, not the client's.
 */
describe("folder vetting through a real daemon", () => {
  it("refuses the home directory, cautions a deleted folder, and passes a project", async () => {
    const daemon = await startDaemon();
    const engine = createEngine();
    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    const controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
    try {
      const project = join(daemon.home, "work", "game");
      await mkdir(project, { recursive: true });
      await controller.connect();
      const machineId = selectLocalMachineId(store.getState()) ?? "local";
      const deleted = join(daemon.home, "deleted-long-ago");
      const verdicts = await controller.vetFolders(machineId, [daemon.home, deleted, project]);
      expect(verdicts).toEqual([
        { path: daemon.home, refusal: "home" },
        { path: deleted, caution: "missing" },
        { path: project },
      ]);
    } finally {
      // Stop reconnect subscriptions before engine teardown can publish a disconnect.
      controller.dispose?.();
      await engine.disconnect();
      await daemon.stop();
    }
  }, DAEMON_TEST_TIMEOUT_MS);
});
