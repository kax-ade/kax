import { beforeEach, describe, expect, it } from "vitest";
import { initialQuickSetupPage, parseQuickSetup, quickSetupPages } from "./quickSetup.js";
import { createSessionStore, resolveSettings, settingsFromDocument } from "./store.js";
import { emptyConfigStore } from "./configStore.js";
beforeEach(() => localStorage.clear());

describe("quick setup presentation", () => {
  it("distinguishes a fresh install from existing and damaged settings", () => {
    expect(settingsFromDocument(undefined).quickSetup.state).toBe("pending");
    for (const raw of ["{}", "", "broken", "null"]) {
      expect(settingsFromDocument(raw).quickSetup.state).toBe("legacy");
    }
  });
  it("validates saved pages and vendor without persisting extra fields", () => {
    expect(parseQuickSetup({ version: 1, state: "deferred", lastPage: "secret", vendor: "other", token: "secret" }))
      .toEqual({ version: 1, state: "deferred" });
  });
  it("persists deferral and completion across launches", () => {
    const store = createSessionStore();
    store.getState().setQuickSetup({ version: 1, state: "deferred", lastPage: "node", vendor: "codex" });
    expect(createSessionStore().getState().quickSetup).toEqual(store.getState().quickSetup);
    store.getState().setQuickSetup({ version: 1, state: "completed" });
    expect(createSessionStore().getState().quickSetup.state).toBe("completed");
  });
  it("starts a new full run with appearance and preserves saved progress", () => {
    const done = { appearance: true, engine: true, node: true, agent: true, import: true };
    expect(quickSetupPages("full")[0]).toBe("appearance");
    expect(initialQuickSetupPage("full", done)).toBe("appearance");
    expect(initialQuickSetupPage("full", { ...done, engine: false })).toBe("appearance");
    expect(initialQuickSetupPage("full", { ...done, engine: false }, "import")).toBe("engine");
    expect(initialQuickSetupPage("full", done, "node")).toBe("node");
    expect(parseQuickSetup({ version: 1, state: "deferred", lastPage: "appearance" }).lastPage).toBe("appearance");
  });
  it("import quick setup does not require an agent or runtime", () => {
    expect(initialQuickSetupPage("import", { appearance: true, engine: true, node: false, agent: false, import: true }))
      .toBe("import");
  });
  it.each([["agent-connection", "agent"], ["project", "import"]])("migrates the old %s page", (saved, page) => {
    expect(parseQuickSetup({ version: 1, state: "deferred", lastPage: saved }).lastPage).toBe(page);
  });
  it.each(["deferred", "completed"] as const)("retains cached %s progress when the machine settings read fails", async (state) => {
    const progress = { version: 1 as const, state, lastPage: "node" as const, vendor: "codex" as const };
    localStorage.setItem("cadre.settings", JSON.stringify({ quickSetup: progress }));
    const resolved = await resolveSettings({ ...emptyConfigStore, external: true, read: async () => { throw new Error("unavailable"); } });
    expect(resolved.settings.quickSetup).toEqual(progress);
    expect(resolved.problem).toBe("unavailable");
  });
  it("does not infer a fresh install from an unreadable machine document without a cache", async () => {
    const resolved = await resolveSettings({ ...emptyConfigStore, external: true, read: async () => { throw new Error("unavailable"); } });
    expect(resolved.settings.quickSetup.state).toBe("legacy");
  });
});
