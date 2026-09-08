import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickPluginArchive } from "./pluginArchive.js";

/**
 * `@tauri-apps/api/core` is imported dynamically inside `pickPluginArchive`, so the seam is a module
 * mock rather than a stubbed global — the shape `platform/recovery-kit.test.ts` established.
 */
const invoke = vi.hoisted(() => vi.fn(async () => undefined as unknown));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const bridge = () => window as { __TAURI_INTERNALS__?: unknown };

describe("pickPluginArchive", () => {
  afterEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    delete bridge().__TAURI_INTERNALS__;
  });

  describe("in a Tauri window", () => {
    beforeEach(() => {
      bridge().__TAURI_INTERNALS__ = { invoke: () => {} };
    });

    /**
     * The path, and only the path. The page never sees the archive's bytes — see the module comment
     * and `src-tauri/src/plugin_archive.rs` for why that is the whole point of the command.
     */
    it("hands back the path the host's dialog returned", async () => {
      invoke.mockResolvedValueOnce("C:\\Users\\dee\\Downloads\\asset-studio-1.2.0.tgz");

      const picked = await pickPluginArchive();

      expect(picked).toBe("C:\\Users\\dee\\Downloads\\asset-studio-1.2.0.tgz");
    });

    /** One call, and nothing to say: the dialog's filters and title are the host's business. */
    it("calls the command exactly once, with no arguments", async () => {
      invoke.mockResolvedValueOnce("/home/dee/asset-studio.tgz");

      await pickPluginArchive();

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith("pick_plugin_archive");
    });

    /**
     * A dismissed dialog is not an error — the person changed their mind, and the install screen is
     * still in front of them. `None` on the Rust side arrives here as `null`.
     */
    it("answers null when the dialog was dismissed", async () => {
      invoke.mockResolvedValueOnce(null);

      await expect(pickPluginArchive()).resolves.toBeNull();
    });

    /**
     * `null`, never `undefined` or `""`. The caller branches on the value, and `undefined` from a
     * host that answered oddly would read as "not picked" in an `if` while failing an `=== null`
     * check — so the shape is normalised here, once, rather than at every call site.
     */
    it("normalises anything that is not a path into null", async () => {
      for (const answer of [undefined, "", 42, {}]) {
        invoke.mockReset();
        invoke.mockResolvedValueOnce(answer);

        await expect(pickPluginArchive()).resolves.toBeNull();
      }
    });
  });

  describe("outside Tauri", () => {
    /**
     * The web build and the scenario harness run this same bundle with no host behind it. There is no
     * native dialog there and nothing to fall back to, so the honest answer is "nobody picked
     * anything" — and, crucially, no `invoke`, which would reject and surface as a broken button.
     */
    it("answers null without invoking anything", async () => {
      await expect(pickPluginArchive()).resolves.toBeNull();

      expect(invoke).not.toHaveBeenCalled();
    });
  });
});
