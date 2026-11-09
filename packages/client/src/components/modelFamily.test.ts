import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineModel } from "@cadre/protocol";
import { createSessionStore, settingsFromDocument } from "../store/store.js";
import { groupModelOptions, modelFamily } from "./modelFamily.js";
import { loadHiddenModels, MAX_HIDDEN_PER_VENDOR, withHiddenModels } from "./modelSources.js";
import { modelOptionsFor, withoutHiddenModels } from "./useAvailableModels.js";

/**
 * The table `model_family` in `crates/cadred/src/models.rs` is tested against too, so the daemon's
 * order and these groups cannot drift apart.
 */
const TABLE = JSON.parse(
  // Relative to the package, as `styles.test.ts` reads its files.
  readFileSync(resolve("../protocol/fixtures/model-families.json"), "utf8"),
) as { cases: { id: string; family: string | null }[] };

describe("modelFamily", () => {
  it("reads every id in the shared table as the daemon does", () => {
    expect(TABLE.cases.length).toBeGreaterThan(20);
    for (const { id, family } of TABLE.cases) expect([id, modelFamily(id) ?? null]).toEqual([id, family]);
  });
});

/** What the reported cliproxyapi serves to both engines, trimmed, beside each CLI's own rows. */
const proxied: MachineModel[] = [
  { vendor: "claude", id: "default", label: "Default", source: "vendor", origin: "cli" },
  { vendor: "claude", id: "opusplan", label: "Opus Plan", source: "vendor", origin: "cli" },
  { vendor: "claude", id: "claude-opus-5", label: "claude-opus-5", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "gpt-5", label: "gpt-5", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "deepseek-v3.2", label: "deepseek-v3.2", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "gemini-2.5-pro", label: "gemini-2.5-pro", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "anthropic/claude-sonnet-4.5", label: "Sonnet 4.5", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "kimi-k3", label: "kimi-k3", source: "custom" },
];
const ids = (list: readonly { id: string }[]) => list.map((option) => option.id);

describe("groupModelOptions", () => {
  it("puts the engine's own first, then each other vendor's, then the unrecognised", () => {
    const groups = groupModelOptions(modelOptionsFor(proxied, "claude"), "claude");
    expect(groups.map((group) => [group.family ?? "other", ids(group.options)])).toEqual([
      // The CLI's `opusplan` is Claude's own whatever its spelling, as is `default`.
      ["claude", ["default", "opusplan", "claude-opus-5", "anthropic/claude-sonnet-4.5"]],
      ["codex", ["gpt-5"]],
      ["gemini", ["gemini-2.5-pro"]],
      ["other", ["deepseek-v3.2", "kimi-k3"]],
    ]);
  });

  it("leads a Codex menu with OpenAI's ids, and Claude's follow", () => {
    const codex = proxied.map((model) => ({ ...model, vendor: "codex" as const }));
    const groups = groupModelOptions(modelOptionsFor(codex, "codex"), "codex");
    expect(groups.map((group) => group.family ?? "other")).toEqual(["codex", "claude", "gemini", "other"]);
    expect(ids(groups[0]?.options ?? [])).toEqual(["default", "opusplan", "gpt-5"]);
  });

  it("is one group when every row is the engine's own", () => {
    const own = groupModelOptions(modelOptionsFor(proxied.slice(0, 3), "claude"), "claude");
    expect(own).toHaveLength(1);
  });
});

describe("hiddenModels", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("drops a hidden model from that machine's menu, keeping default and the chosen one", () => {
    const options = modelOptionsFor(proxied, "claude");
    expect(ids(withoutHiddenModels(options, ["gpt-5", "deepseek-v3.2"], undefined, "claude"))).not.toContain("gpt-5");
    expect(ids(withoutHiddenModels(options, ["gpt-5"], "gpt-5", "claude"))).toContain("gpt-5");
    expect(ids(withoutHiddenModels(options, ["default"], undefined, "claude"))).toContain("default");
    expect(withoutHiddenModels(options, undefined, undefined, "claude")).toBe(options);
  });

  it("survives a restart, per machine and vendor, and an empty list removes the entry", () => {
    const store = createSessionStore();
    store.getState().setHiddenModels("m-1", "claude", ["gpt-5"]);
    store.getState().setHiddenModels("m-2", "codex", ["claude-opus-5"]);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    const reopened = createSessionStore({ settings: saved });
    expect(reopened.getState().hiddenModels).toEqual({ "m-1": { claude: ["gpt-5"] }, "m-2": { codex: ["claude-opus-5"] } });
    reopened.getState().setHiddenModels("m-1", "claude", []);
    expect(reopened.getState().hiddenModels).toEqual({ "m-2": { codex: ["claude-opus-5"] } });
  });

  it("holds a list to the cap the loader reads back, keeping the newest, so a restart loses nothing", () => {
    const many = Array.from({ length: MAX_HIDDEN_PER_VENDOR + 2 }, (_, n) => `model-${n}`);
    const saved = withHiddenModels({}, "m-1", "claude", many);
    expect(saved["m-1"]?.claude).toHaveLength(MAX_HIDDEN_PER_VENDOR);
    expect(saved["m-1"]?.claude?.at(-1)).toBe(`model-${MAX_HIDDEN_PER_VENDOR + 1}`);
    expect(loadHiddenModels(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });

  it("drops what a hand-edited settings file says that it cannot read", () => {
    expect(loadHiddenModels({
      "m-1": { claude: ["gpt-5", 7, "", "default", "gpt-5"], nope: ["x"], codex: "gpt-5" },
      "m-2": [],
      "": { claude: ["x"] },
    })).toEqual({ "m-1": { claude: ["gpt-5"] } });
    expect(loadHiddenModels("x")).toEqual({});
  });
});
