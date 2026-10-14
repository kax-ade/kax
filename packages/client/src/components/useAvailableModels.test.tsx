import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MachineModel } from "@cadre/protocol";
import type { ReactNode } from "react";
import { createSessionStore } from "../store/store.js";
import type { MachineRow } from "../store/context.js";
import { AppProvider } from "../react/context.js";
import { modelOptionsFor, useAvailableModels } from "./useAvailableModels.js";

function machine(overrides: Partial<MachineRow>): MachineRow {
  return {
    machineId: "m-1",
    name: "Studio Workstation",
    online: true,
    lastSeenAt: "2026-08-21T08:00:00Z",
    capabilities: [],
    ...overrides,
  };
}

function model(overrides: Partial<MachineModel> & Pick<MachineModel, "id">): MachineModel {
  return { vendor: "claude", label: overrides.id, source: "vendor", ...overrides };
}

function harness(row: MachineRow) {
  const store = createSessionStore();
  store.getState().setMachines([row]);
  const controller = {} as never;
  return ({ children }: { children: ReactNode }) => (
    <AppProvider value={{ store, controller }}>{children}</AppProvider>
  );
}

function idsFor(row: MachineRow, vendor: Parameters<typeof useAvailableModels>[1]) {
  const { result } = renderHook(() => useAvailableModels(row.machineId, vendor), {
    wrapper: harness(row),
  });
  return result.current.map((option) => `${option.id}:${option.source}`);
}

describe("useAvailableModels", () => {
  /**
   * The compatibility contract, and the case that is *normal* rather than exotic: a machine harvests
   * its model lists from real sessions, so every freshly restarted daemon advertises none. Reading
   * that as "no model can be run here" would empty the picker on every restart.
   */
  it("falls back to the vendor's own default when a machine has advertised no models", () => {
    expect(idsFor(machine({ capabilities: ["claude"] }), "claude")).toEqual(["default:default"]);
    // ...including when the machine has said nothing about its vendors either.
    expect(idsFor(machine({}), "claude")).toEqual(["default:default"]);
  });

  it("offers the advertised list once the machine has one, labelling each source", () => {
    const row = machine({
      capabilities: ["claude"],
      models: [
        model({ id: "default", label: "Default (recommended)" }),
        model({ id: "opus", label: "Opus" }),
        model({ id: "claude-opus-5[1m]", label: "claude-opus-5[1m]", source: "custom" }),
      ],
    });
    // The vendor's own `default` entry stays `source: "default"` rather than becoming a second
    // "advertised" row for the id the fallback already uses.
    expect(idsFor(row, "claude")).toEqual([
      "default:default",
      "opus:advertised",
      "claude-opus-5[1m]:custom",
    ]);
  });

  /**
   * A machine that has run codex but not claude advertises models for one vendor only. That is the
   * same "not harvested yet" state, one vendor at a time, so it takes the same fallback — an empty
   * menu on a vendor the machine can launch would be worse than the default.
   */
  it("falls back per vendor, not per machine", () => {
    const row = machine({
      capabilities: ["claude", "codex"],
      models: [model({ id: "gpt-5.6-sol", vendor: "codex", label: "Sol" })],
    });
    expect(idsFor(row, "codex")).toEqual(["gpt-5.6-sol:advertised"]);
    expect(idsFor(row, "claude")).toEqual(["default:default"]);
  });

  /**
   * The one hard refusal: a machine that says which vendors it runs, and does not name this one,
   * has no models for it. Offering one would produce a spawn that fails at the daemon.
   */
  it("offers nothing for a vendor the machine says it cannot launch", () => {
    expect(idsFor(machine({ capabilities: ["codex"] }), "claude")).toEqual([]);
    // And nothing at all until a vendor is chosen.
    expect(idsFor(machine({ capabilities: ["claude"] }), undefined)).toEqual([]);
  });

  it("preserves the vendor's own order rather than sorting", () => {
    // Claude lists its models best-first. Alphabetising would replace a deliberate order.
    const models = [model({ id: "opus" }), model({ id: "haiku" }), model({ id: "sonnet" })];
    expect(modelOptionsFor(models, "claude").map((o) => o.id)).toEqual(["opus", "haiku", "sonnet"]);
  });

  /**
   * **One row per model; 1M is a switch on it, decided only by what the CLI listed.** `sonnet` and
   * `sonnet[1m]` are one row with a working switch; `opus[1m]`, listed without a plain `opus`, is one
   * row that is always 1M; `haiku`, with no 1M form, has no switch. Rows are named without the 1M
   * variant's suffix, because the switch says 1M.
   */
  it("folds a model's 1M form into its row, by what the CLI listed", () => {
    const options = modelOptionsFor([
      model({ id: "opus[1m]", label: "Opus (1M context)" }),
      model({ id: "sonnet", label: "Sonnet" }),
      model({ id: "sonnet[1m]", label: "Sonnet 5 (1M context)" }),
      model({ id: "haiku", label: "Haiku" }),
    ], "claude");
    expect(options.map((o) => [o.id, o.label, o.longContextId ?? null, o.longContextOnly ?? false]))
      .toEqual([
        ["opus[1m]", "Opus", "opus[1m]", true],
        ["sonnet", "Sonnet", "sonnet[1m]", false],
        ["haiku", "Haiku", null, false],
      ]);
  });

  it("carries a description when there is one and omits the key when there is not", () => {
    const models = [
      model({ id: "opus", description: "Best for everyday tasks" }),
      model({ id: "mine", source: "custom" }),
    ];
    const options = modelOptionsFor(models, "claude");
    expect(options[0].description).toBe("Best for everyday tasks");
    expect("description" in options[1]).toBe(false);
  });
});
