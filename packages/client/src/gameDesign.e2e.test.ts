import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { startDaemon, loopbackTokenOf, DAEMON_TEST_TIMEOUT_MS } from "./test-support/rust-daemon.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { selectLocalMachineId } from "./store/context.js";
import { PluginClient, PLUGIN_CALL_FAILED_MESSAGE } from "./plugins/pluginClient.js";
import type { Snapshot } from "@cadre/game-design-plugin/model";

describe("game design through the real native generic Node router", () => {
  it("routes authorized project files, preserves external chapters and exposes saved metadata", async () => {
    const daemon = await startDaemon({ env: { CADRE_PLUGIN_ROOT: resolve("../../plugins") } });
    const engine = createEngine();
    let plugins: PluginClient | undefined;
    let controller: ReturnType<typeof createController> | undefined;
    try {
      const game = join(daemon.home, "game");
      await mkdir(game);
      execFileSync("git", ["init", "--quiet", game]);
      await writeFile(join(game, ".cadre-game.json"), JSON.stringify({
        version: 1, id: "native-garden", title: "Native garden", engine: "web",
        notes: "NOTES.md", references: [], origin: { kind: "adopted" }, custom: { keep: true },
      }));
      await writeFile(join(game, "NOTES.md"), "## Overview\nGrow a garden.\n\n## Rules\nKeep project instructions.\n");
      await writeFile(join(game, "AGENTS.md"), "Project-owned build command.\n");

      const store = createSessionStore();
      store.getState().setDaemonUrl(daemon.url);
      controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
      await controller.connect();
      const machineId = selectLocalMachineId(store.getState()) ?? "local";
      const project = await controller.addDaemonProject(machineId, game);
      await controller.setMachinePluginEnabled(machineId, "cadre.game-design", true);
      plugins = new PluginClient(engine);
      const identity = {
        machineId, workspacePath: project.path, pluginId: "cadre.game-design",
        contributionId: "cadre.game-design.editor", instanceId: "native-design",
      };
      const client = plugins;
      const call = async (method: string, params: unknown, contributionId = identity.contributionId): Promise<Snapshot> => {
        const result = await client.call<{ ok: boolean; value: Snapshot; error?: { message?: string } }>(
          { ...identity, contributionId }, method, params,
        );
        expect(result.ok, result.error?.message).toBe(true);
        return result.value;
      };
      const before = await call("design.read", { workspace: "/outside", root: "/outside" });
      expect(before.manifest.title).toBe("Native garden");

      const chapter = before.notes.sections[0]!;
      await writeFile(join(game, "NOTES.md"), before.notes.text + "\n## Agent notes\nNew external chapter.\n");
      const saved = await call("notes.save", {
        expectedGameId: before.manifest.id, expectedPath: before.notes.path,
        title: "Overview", expected: chapter.text, text: "Rain grows this garden.\n\n",
      });
      expect(saved.notes.text).toContain("Rain grows");
      expect(saved.notes.text).toContain("New external chapter.");
      expect(await readFile(join(game, "NOTES.md"), "utf8")).toContain("New external chapter.");

      const metadata = await call("metadata.save", {
        expectedVersion: saved.manifestVersion,
        patch: {
          title: "Garden after rain", names: { en: "Garden after rain" },
          design: { genre: "strategy", languages: ["en"] },
        },
      });
      expect(metadata.manifest.title).toBe("Garden after rain");
      expect(metadata.manifestVersion).not.toBe(saved.manifestVersion);
      const persisted = JSON.parse(await readFile(join(game, ".cadre-game.json"), "utf8"));
      expect(persisted).toMatchObject({
        title: "Garden after rain", names: { en: "Garden after rain" },
        design: { version: 1, genre: "strategy", languages: ["en"] }, custom: { keep: true },
      });
      const agentRead = await call("design.read", {}, "cadre.game-design.service");
      expect(agentRead.manifest).toEqual(persisted);
      expect(agentRead.notes.text).toContain("Rain grows");
      expect(agentRead.notes.text).toContain("New external chapter.");
      expect(await readFile(join(game, "AGENTS.md"), "utf8")).toBe("Project-owned build command.\n");
      const escaped = await plugins.call<{ ok: boolean; error: { message: string } }>(identity, "design.read", { game: "../" });
      expect(escaped).toMatchObject({ ok: false, error: { message: "Choose a safe relative game or file path." } });
      await controller.setMachinePluginEnabled(machineId, "cadre.game-design", false);
      await expect(plugins.call(identity, "design.read", {})).rejects.toThrow(PLUGIN_CALL_FAILED_MESSAGE);
    } finally {
      plugins?.dispose();
      controller?.dispose?.();
      await engine.disconnect();
      await daemon.stop();
    }
  }, DAEMON_TEST_TIMEOUT_MS);
});
