import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SETTINGS_DOC,
  THEMES_PREFIX,
  createLocalConfigStore,
  createTauriConfigStore,
  emptyConfigStore,
} from "./configStore.js";

/** A Tauri bridge that is present, so the store takes its `invoke` path rather than the fallback. */
function withBridge(): () => void {
  (globalThis as { window?: unknown }).window ??= {};
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  const had = "__TAURI_INTERNALS__" in win;
  win.__TAURI_INTERNALS__ = {};
  return () => {
    if (!had) delete win.__TAURI_INTERNALS__;
  };
}

describe("the local config store", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  /**
   * The settings document keeps its historical key rather than moving under the new prefix: browser
   * mode is the target with no alternative, so it is the one that must not regress, and a rename
   * would be a migration for every existing tab bought for nothing but tidiness.
   */
  it("keeps settings on the key it has always used", async () => {
    const store = createLocalConfigStore();
    await store.write(SETTINGS_DOC, '{"themeId":"quiet-editorial"}');
    expect(localStorage.getItem("cadre.settings")).toBe('{"themeId":"quiet-editorial"}');
    expect(await store.read(SETTINGS_DOC)).toBe('{"themeId":"quiet-editorial"}');
  });

  it("is not external, so every reader keeps writing localStorage itself", () => {
    expect(createLocalConfigStore().external).toBe(false);
  });

  /**
   * Absent and empty are different answers, and the migration in `resolveSettings` turns on exactly
   * that distinction: `undefined` licenses adopting the old copy, `""` must suppress it.
   */
  it("tells an absent document from an empty one", async () => {
    const store = createLocalConfigStore();
    expect(await store.read("selection")).toBeUndefined();
    await store.write("selection", "");
    expect(await store.read("selection")).toBe("");
  });

  it("lists only documents under the prefix, sorted", async () => {
    const store = createLocalConfigStore();
    await store.write(`${THEMES_PREFIX}/zebra`, '{"id":"zebra"}');
    await store.write(`${THEMES_PREFIX}/apple`, '{"id":"apple"}');
    await store.write(SETTINGS_DOC, "{}");
    await store.write("other/thing", "{}");

    expect(await store.list(THEMES_PREFIX)).toEqual([
      { name: "themes/apple", contents: '{"id":"apple"}' },
      { name: "themes/zebra", contents: '{"id":"zebra"}' },
    ]);
  });

  it("removes a document and leaves the rest", async () => {
    const store = createLocalConfigStore();
    await store.write(`${THEMES_PREFIX}/gone`, "{}");
    await store.write(`${THEMES_PREFIX}/stays`, "{}");
    await store.remove(`${THEMES_PREFIX}/gone`);
    expect(await store.read(`${THEMES_PREFIX}/gone`)).toBeUndefined();
    expect(await store.read(`${THEMES_PREFIX}/stays`)).toBe("{}");
  });

  it("reports storage that refuses to write so saveSettings can preserve the draft", async () => {
    const store = createLocalConfigStore();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    await expect(store.write(SETTINGS_DOC, "{}")).rejects.toThrow("QuotaExceededError");
    setItem.mockRestore();
  });
});

describe("the Tauri config store", () => {
  it("moves documents by name over the four commands", async () => {
    const restore = withBridge();
    const invoke = vi.fn(async (command: string) => {
      if (command === "cadre_config_read") return '{"themeId":"x"}';
      if (command === "cadre_config_list") return [["themes/apple", '{"id":"apple"}']];
      return null;
    });
    const store = createTauriConfigStore(emptyConfigStore, async () => invoke as never);

    expect(store.external).toBe(true);
    expect(await store.read(SETTINGS_DOC)).toBe('{"themeId":"x"}');
    await store.write("themes/apple", '{"id":"apple"}');
    expect(await store.list(THEMES_PREFIX)).toEqual([{ name: "themes/apple", contents: '{"id":"apple"}' }]);
    await store.remove("themes/apple");

    expect(invoke).toHaveBeenCalledWith("cadre_config_read", { name: SETTINGS_DOC });
    expect(invoke).toHaveBeenCalledWith("cadre_config_write", { name: "themes/apple", body: '{"id":"apple"}' });
    expect(invoke).toHaveBeenCalledWith("cadre_config_list", { prefix: THEMES_PREFIX });
    expect(invoke).toHaveBeenCalledWith("cadre_config_remove", { name: "themes/apple" });
    restore();
  });

  /** `null` from Rust is "no document", which the contract expresses as `undefined`. */
  it("reads a missing document as undefined", async () => {
    const restore = withBridge();
    const store = createTauriConfigStore(emptyConfigStore, async () => (async () => null) as never);
    expect(await store.read(SETTINGS_DOC)).toBeUndefined();
    restore();
  });

  /**
   * The fallback is the dev path, not a safety net: this same bundle runs under `pnpm dev`, the
   * scenario harness and jsdom, where there is no IPC. Without it every scenario would start with no
   * config and write none.
   */
  it("falls back to the local store with no bridge, and never invokes", async () => {
    localStorage.clear();
    const invoke = vi.fn();
    const local = createLocalConfigStore();
    const store = createTauriConfigStore(local, async () => invoke as never);

    expect(store.external).toBe(false);
    await store.write(SETTINGS_DOC, '{"a":1}');
    expect(await store.read(SETTINGS_DOC)).toBe('{"a":1}');
    expect(invoke).not.toHaveBeenCalled();
    localStorage.clear();
  });
});
