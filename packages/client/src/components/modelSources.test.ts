import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineModel } from "@cadre/protocol";
import { createSessionStore, settingsFromDocument } from "../store/store.js";
import { modelOptionsFor, shownModelOptions } from "./useAvailableModels.js";
import { loadHiddenModelSources } from "./modelSources.js";

const models: MachineModel[] = [
  { vendor: "claude", id: "default", label: "Default", source: "vendor" },
  { vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor", origin: "cli", resolvedModel: "claude-sonnet-5" },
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

  it("keeps an endpoint model the CLI also offers when Upstream is switched off", () => {
    // The CLI says its `opus[1m]` runs `claude-opus-7` — a model CADRE's alias table has never heard
    // of — so the endpoint's `claude-opus-7` is still the CLI's model with Upstream off.
    const both = modelOptionsFor([
      ...models,
      { vendor: "claude", id: "opus[1m]", label: "Opus (1M context)", source: "vendor", origin: "cli", resolvedModel: "claude-opus-7[1m]" },
      { vendor: "claude", id: "claude-opus-7", label: "claude-opus-7", source: "vendor", origin: "endpoint" },
    ], "claude");
    const shown = ids(shownModelOptions(both, ["upstream"], undefined, [], "claude"));
    expect(shown).toContain("claude-opus-7");
    expect(shown).toContain("opus[1m]");
    // An endpoint-only model is still hidden.
    expect(shown).not.toContain("claude-fable-5-1");
  });

  it("keeps the model already chosen, even from a hidden source", () => {
    expect(ids(shownModelOptions(options, ["upstream"], "claude-fable-5-1"))).toContain("claude-fable-5-1");
  });

  it("keeps a CLI model the endpoint also serves while Upstream is shown, by identity", () => {
    // The endpoint lists `claude-sonnet-5`, which the CLI says its `sonnet` runs.
    expect(ids(shownModelOptions(options, ["cli"], undefined, ["claude-sonnet-5"], "claude"))).toContain("sonnet");
    expect(ids(shownModelOptions(options, ["cli", "upstream"], undefined, ["claude-sonnet-5"], "claude"))).not.toContain("sonnet");
  });

  it("reads an older daemon's whole list as the CLI's, as the Models page does", () => {
    const unstamped = modelOptionsFor([
      { vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor" },
      { vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5", source: "vendor" },
    ], "claude");
    expect(unstamped.map((option) => option.sourceTag)).toEqual(["cli", "cli"]);
  });

  it("does not read a vendor with only CADRE's default row as one whose CLI answered", () => {
    // Gemini reports no list: its `default` row and a person's id are all there is.
    const gemini = modelOptionsFor([
      { vendor: "gemini", id: "default", label: "Default", source: "vendor" },
      { vendor: "gemini", id: "gemini-3-pro", label: "gemini-3-pro", source: "custom" },
    ], "gemini");
    expect(gemini.map((option) => option.sourceTag)).toEqual([undefined, "custom"]);
  });

  it("gives the default row CADRE adds no source, so no filter hides it", () => {
    const stamped = modelOptionsFor([
      { vendor: "codex", id: "default", label: "Default", source: "vendor" },
      { vendor: "codex", id: "gpt-6.1-sol", label: "GPT-6.1 Sol", source: "vendor", origin: "cli" },
    ], "codex");
    expect(stamped.map((option) => option.sourceTag)).toEqual([undefined, "cli"]);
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
