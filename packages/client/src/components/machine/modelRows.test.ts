import type { MachineModel } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { modelRows, shownModelId } from "./ProvidersSection.js";

/**
 * How one machine's advertised model strings become the rows a person reads.
 *
 * Its own file rather than more cases in `MachineSettingsModal.test.tsx`: this is a pure function
 * with a lot to say, CI shards by file, and that one is already long. Nothing here shares state.
 *
 * **The claude list below is what claude 2.1.280 returned on 2026-10-14**, `resolvedModel` included,
 * because a fixture of invented ids would make a blind union look perfectly fine — which is the
 * exact defect this rule exists to prevent. CADRE keeps no model table: every row is the vendor's.
 */

function model(over: Partial<MachineModel> & Pick<MachineModel, "vendor" | "id">): MachineModel {
  return { label: over.id, source: "vendor", ...over };
}

/** The CLI's own list, as the daemon advertises it after a harvest, plus one row a person added. */
const ADVERTISED: MachineModel[] = [
  model({ vendor: "claude", id: "default", label: "Default (recommended)", origin: "cli" }),
  model({ vendor: "claude", id: "opus[1m]", label: "Opus (1M context)", origin: "cli", resolvedModel: "claude-opus-5-5[1m]" }),
  model({ vendor: "claude", id: "claude-fable-5-1", label: "Fable", origin: "cli" }),
  model({ vendor: "claude", id: "sonnet", label: "Sonnet", origin: "cli", resolvedModel: "claude-sonnet-5" }),
  model({ vendor: "claude", id: "sonnet[1m]", label: "Sonnet 5 (1M context)", origin: "cli", resolvedModel: "claude-sonnet-5[1m]" }),
  model({ vendor: "claude", id: "haiku", label: "Haiku", origin: "cli", resolvedModel: "claude-haiku-4-5-20251001" }),
  model({ vendor: "claude", id: "my-proxy-model", source: "custom" }),
];

describe("modelRows", () => {
  const rows = modelRows(ADVERTISED, "claude");
  const offered = rows.offered;
  const byId = (id: string) => offered.find((row) => row.id === id);

  it("names each row by what the CLI says it runs, not by the alias it happened to use", () => {
    // `sonnet` is a *pointer* and the CLI says it points at `claude-sonnet-5`. The row is called by
    // that; what a spawn sends is still whatever the machine advertised.
    expect(byId("claude-sonnet-5")).toBeTruthy();
    expect(byId("sonnet")).toBeUndefined();
    expect(byId("claude-sonnet-5")?.advertisedIds).toEqual(["sonnet", "sonnet[1m]"]);
  });

  it("treats [1m] as a modifier rather than as a second model", () => {
    expect(offered.some((row) => row.id.includes("[1m]"))).toBe(false);
    expect(byId("claude-sonnet-5")?.longContext).toBe(true);
  });

  it("does not let a 1M variant's label name the model", () => {
    // The CLI calls `sonnet[1m]` "Sonnet 5 (1M context)"; the plain row's "Sonnet" names the model.
    expect(byId("claude-sonnet-5")?.label).toBe("Sonnet");
    // And where no unmodified sibling was ever advertised, the variant's label is all there is.
    expect(byId("claude-opus-5-5")?.label).toBe("Opus (1M context)");
  });

  it("reads 1M support off the vendor's own answer rather than assuming it", () => {
    // The CLI offered `[1m]` for opus and sonnet and **not** for haiku. Appending the suffix to haiku
    // would invent an id.
    expect(byId("claude-opus-5-5")?.longContext).toBe(true);
    expect(byId("claude-haiku-4-5")?.longContext).toBe(false);
  });

  it("files a snapshot-dated id under the undated model an endpoint lists", () => {
    expect(byId("claude-haiku-4-5")?.advertisedIds).toEqual(["haiku"]);
  });

  it("marks every row the CLI listed as the CLI's", () => {
    expect(offered.every((row) => row.harvested)).toBe(true);
  });

  it("leaves `default` exactly as it is, because it is not a model", () => {
    // It never reaches a vendor: `draftSpawn.ts` drops the `model` key for it entirely.
    expect(byId("default")).toBeTruthy();
    expect(byId("default")?.longContext).toBe(false);
  });

  it("keeps a custom id verbatim and apart, because it is the one row a user can edit", () => {
    expect(rows.custom.map((row) => row.id)).toEqual(["my-proxy-model"]);
    expect(offered.some((row) => row.id === "my-proxy-model")).toBe(false);
  });

  it("collapses the CLI's six strings into the five models they name, and adds nothing of its own", () => {
    expect(offered.map((row) => row.id)).toEqual([
      "default",
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-sonnet-5",
      "claude-haiku-4-5",
    ]);
  });

  it("reads an older daemon's list, which carries no `resolvedModel`, as the strings it is", () => {
    const older = modelRows([model({ vendor: "claude", id: "opus" }), model({ vendor: "claude", id: "sonnet" })], "claude").offered;
    expect(older.map((row) => row.id)).toEqual(["opus", "sonnet"]);
  });

  it("ignores another vendor's rows entirely", () => {
    const mixed = [...ADVERTISED, model({ vendor: "codex", id: "gpt-5.6-sol" })];
    expect(modelRows(mixed, "claude").offered.some((row) => row.id === "gpt-5.6-sol")).toBe(false);
  });
});

/** The id printed on a row is the id it is filed under — always the vendor's own. */
describe("shownModelId", () => {
  const offered = modelRows(ADVERTISED, "claude").offered;
  const row = (id: string) => offered.find((entry) => entry.id === id)!;

  it("prints the CLI's alias and what it says the alias runs", () => {
    expect(shownModelId("claude", row("claude-opus-5-5"), {})).toBe("opus[1m] → claude-opus-5-5");
    expect(shownModelId("claude", row("claude-sonnet-5"), { served: [] })).toBe("sonnet → claude-sonnet-5");
  });

  it("prints a complete id the CLI listed as is, alone", () => {
    expect(shownModelId("claude", row("claude-fable-5-1"), {})).toBe("claude-fable-5-1");
  });

  it("leaves default alone", () => {
    expect(shownModelId("claude", row("default"), { served: ["claude-opus-5"] })).toBe("default");
  });
});
