import { describe, expect, it } from "vitest";
import { createSessionStore } from "../store/store.js";
import { cliEffortLevels, effortDetail, effortForMessage, effortLevelsFor, effortToSend, loadEffortByVendor, type EffortState } from "./effort.js";

describe("effort level sentences", () => {
  const t = (key: string) => key;
  it("gives every level the vendors ship its own sentence, and an unknown one a generic sentence", () => {
    for (const level of ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) {
      expect(effortDetail(level, t)).toBe(`spawn.effort.details.${level}`);
    }
    expect(effortDetail("turbo", t)).toBe("spawn.effort.unknownDetail");
  });
});

function state(over: Partial<EffortState> = {}): EffortState {
  return {
    sessions: new Map([
      ["s-claude", { vendor: "claude", model: "opus[1m]", machineId: "m" }],
      ["s-codex", { vendor: "codex", model: "gpt-5.6-sol", machineId: "m" }],
    ]),
    machines: new Map([["m", { models: [
      { vendor: "claude", id: "opus", efforts: ["low", "high", "max"] },
      { vendor: "codex", id: "gpt-5.6-sol", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    ] }]]),
    sessionEfforts: {},
    effortByVendor: {},
    ...over,
  };
}

describe("reasoning effort", () => {
  it("offers only levels the CLI reported", () => {
    expect(effortLevelsFor("claude", { efforts: ["low", "max"] })).toEqual(["low", "max"]);
    // A model the CLI did not list gets the levels it reported for its default model.
    expect(effortLevelsFor("codex", undefined, ["low", "ultra"])).toEqual(["low", "ultra"]);
    // Nothing reported: CADRE ships no list, so the picker has nothing to offer.
    expect(effortLevelsFor("codex", undefined)).toEqual([]);
    expect(effortLevelsFor("claude", { efforts: [] }, ["low"])).toEqual([]);
    expect(effortLevelsFor(undefined, undefined)).toEqual([]);
  });

  it("takes the CLI's levels from its default row, else the first row it gave levels for", () => {
    expect(cliEffortLevels([{ source: "advertised", efforts: ["low"] }, { source: "default", efforts: ["high", "max"] }])).toEqual(["high", "max"]);
    expect(cliEffortLevels([{ source: "advertised" }, { source: "advertised", efforts: ["low", "ultra"] }])).toEqual(["low", "ultra"]);
    expect(cliEffortLevels([{ source: "advertised" }])).toBeUndefined();
  });

  it("sends nothing until somebody picks a level", () => {
    expect(effortForMessage(state(), "s-claude")).toBeUndefined();
  });

  it("sends the chat's own pick over its vendor's", () => {
    const picked = state({ sessionEfforts: { "s-claude": "max" }, effortByVendor: { claude: "low" } });
    expect(effortForMessage(picked, "s-claude")).toEqual({ choice: "max", send: "max" });
    expect(effortForMessage(state({ effortByVendor: { claude: "low" } }), "s-claude")?.send).toBe("low");
  });

  it("sends codex's own default level for Default, since a codex thread cannot clear one", () => {
    expect(effortForMessage(state({ sessionEfforts: { "s-codex": "default" } }), "s-codex")?.send).toBe("medium");
    expect(effortToSend("default", "claude", { defaultEffort: "high" })).toBe("default");
    expect(effortToSend("default", "codex", undefined)).toBe("default");
  });

  it("does not send a level the model does not take", () => {
    // `xhigh` was picked for another model; this claude model lists low/high/max.
    expect(effortForMessage(state({ sessionEfforts: { "s-claude": "xhigh" } }), "s-claude")?.send).toBeUndefined();
    // A codex thread keeps an override, so it goes back to the model's own default instead.
    expect(effortForMessage(state({ sessionEfforts: { "s-codex": "max" } }), "s-codex")?.send).toBe("medium");
    // A model that takes no effort at all gets none.
    expect(effortToSend("high", "claude", { efforts: [] })).toBeUndefined();
  });

  it("keeps only levels it can read from a stored map", () => {
    expect(loadEffortByVendor({ claude: "high", codex: "Not A Level", nobody: "low" })).toEqual({ claude: "high" });
    expect(loadEffortByVendor(["high"])).toEqual({});
  });

  it("stores a chat's pick for that chat and as its vendor's next start, and Default clears the latter", () => {
    const store = createSessionStore();
    store.getState().setEffort("claude", "s-1", "high");
    expect(store.getState().sessionEfforts).toEqual({ "s-1": "high" });
    expect(store.getState().effortByVendor).toEqual({ claude: "high" });
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").effortByVendor).toEqual({ claude: "high" });

    store.getState().setEffort("claude", undefined, "default");
    expect(store.getState().effortByVendor).toEqual({});
    expect(store.getState().sessionEfforts).toEqual({ "s-1": "high" });
  });
});
