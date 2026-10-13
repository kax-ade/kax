import { describe, expect, it } from "vitest";
import { createSessionStore } from "../store/store.js";
import { effortForMessage, effortLevelsFor, effortToSend, loadEffortByVendor, type EffortState } from "./effort.js";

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
  it("offers the model's own levels, the vendor's usual ones when it is silent, and none when it takes none", () => {
    expect(effortLevelsFor("claude", { efforts: ["low", "max"] })).toEqual(["low", "max"]);
    expect(effortLevelsFor("codex", undefined)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortLevelsFor("claude", { efforts: [] })).toEqual([]);
    expect(effortLevelsFor(undefined, undefined)).toEqual([]);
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
