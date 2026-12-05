import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startDaemon, loopbackTokenOf, DAEMON_TEST_TIMEOUT_MS } from "./test-support/rust-daemon.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { selectLocalMachineId } from "./store/context.js";

describe("Codex daemon restart through a real daemon", () => {
  it("runs the configured Codex program's supervisor and returns command failures", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cadre-codex-daemon-"));
    const executable = join(directory, process.platform === "win32" ? "codex.cmd" : "codex");
    const script = process.platform === "win32"
      ? '@echo off\r\nif "%~1"=="--version" (\r\n echo codex-cli 0.147.0\r\n exit /b 0\r\n)\r\necho %* > "%~f0.args"\r\nexit /b 0\r\n'
      : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.147.0"; exit 0; fi\nprintf "%s\\n" "$@" > "${0}.args"\n';
    await writeFile(executable, script, { mode: 0o700 });
    const daemon = await startDaemon({ fake: { vendor: "codex" } });
    const engine = createEngine();
    let controller: ReturnType<typeof createController> | undefined;
    try {
      const store = createSessionStore();
      store.getState().setDaemonUrl(daemon.url);
      controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
      await controller.connect();
      const machineId = selectLocalMachineId(store.getState()) ?? "local";
      await controller.writeMachineProviderExecutable(machineId, "codex", { method: "path", path: executable });
      await controller.restartMachineCodexDaemon(machineId);
      expect((await readFile(`${executable}.args`, "utf8")).trim().split(/\s+/))
        .toEqual(["app-server", "daemon", "restart"]);
      expect(store.getState().sessions.size).toBe(0);

      const unsupported = process.platform === "win32"
        ? "@echo off\r\necho unrecognized subcommand daemon >&2\r\nexit /b 2\r\n"
        : "#!/bin/sh\necho 'unrecognized subcommand daemon' >&2\nexit 2\n";
      await writeFile(executable, unsupported, { mode: 0o700 });
      await expect(controller.restartMachineCodexDaemon(machineId)).rejects.toThrow("unrecognized subcommand daemon");
    } finally {
      controller?.dispose?.();
      await engine.disconnect();
      await daemon.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, DAEMON_TEST_TIMEOUT_MS);
});
