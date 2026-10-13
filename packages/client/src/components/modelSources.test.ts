import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineModel } from "@cadre/protocol";
import { createSessionStore, settingsFromDocument } from "../store/store.js";
import { modelOptionsFor, shownModelOptions } from "./useAvailableModels.js";
import { loadHiddenModelSources } from "./modelSources.js";

const models: MachineModel[] = [
  { vendor: "claude", id: "default", label: "Default", source: "vendor" },
  { vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor", origin: "cli" },
  { vendor: "claude", id: "claude-fable-5-1", label: "claude-fable-5-1", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "claude-opus-5-5", label: "claude-opus-5-5", source: "vendor", origin: "endpoint" },
  { vendor: "claude", id: "mine", label: "Mine", source: "custom" },
];
const ids = (list: readonly { id: string }[]) => list.map((option) => option.id);

describe("the Models list's Show filter in a model menu", () => {
  const options = modelOptionsFor(models, "claude");

  it("hides an endpoint's models when Upstream is switched off, and keeps default", () => {
    expect(ids(shownModelOptions(options, ["upstream"], undefined))).toEqual(["default", "sonnet", "mine"]);
  });

  it("keeps the model already chosen, even from a hidden source", () => {
    expect(ids(shownModelOptions(options, ["upstream"], "claude-fable-5-1"))).toContain("claude-fable-5-1");
  });

  it("keeps a CLI model the endpoint also serves while Upstream is shown", () => {
    expect(ids(shownModelOptions(options, ["cli"], undefined, ["sonnet"]))).toContain("sonnet");
    expect(ids(shownModelOptions(options, ["cli", "upstream"], undefined, ["sonnet"]))).not.toContain("sonnet");
  });

  it("shows everything when nothing is hidden", () => {
    expect(shownModelOptions(options, undefined, undefined)).toBe(options);
  });
});

describe("hiddenModelSources", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("survives a restart, per vendor", () => {
    const store = createSessionStore();
    store.getState().setHiddenModelSources("claude", ["upstream"]);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    const reopened = createSessionStore({ settings: saved });
    expect(reopened.getState().hiddenModelSources).toEqual({ claude: ["upstream"] });
    reopened.getState().setHiddenModelSources("claude", []);
    expect(reopened.getState().hiddenModelSources).toEqual({});
  });

  it("drops what a hand-edited settings file says that it cannot read", () => {
    expect(loadHiddenModelSources({ claude: ["upstream", "nonsense"], nope: ["cli"], codex: "cli" })).toEqual({ claude: ["upstream"] });
    expect(loadHiddenModelSources("x")).toEqual({});
  });
});
