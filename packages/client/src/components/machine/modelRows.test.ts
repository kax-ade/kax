import type { MachineModel } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { modelRows, shownModelId } from "./ProvidersSection.js";

/**
 * How one machine's advertised model strings become the rows a person reads.
 *
 * Its own file rather than more cases in `MachineSettingsModal.test.tsx`: this is a pure function
 * with a lot to say, CI shards by file, and that one is already long. Nothing here shares state.
 *
 * **Every id below was measured against the live vendors on 2026-08-25**, because a fixture of
 * invented ids would make a blind union look perfectly fine — which is the exact defect this rule
 * exists to prevent.
 */

function model(over: Partial<MachineModel> & Pick<MachineModel, "vendor" | "id">): MachineModel {
  return { label: over.id, source: "vendor", ...over };
}

/** What `claude 2.1.218` really returns, with the daemon's floor merged under it. */
const ADVERTISED: MachineModel[] = [
  model({ vendor: "claude", id: "default", label: "Default" }),
  model({ vendor: "claude", id: "opus[1m]", label: "Opus (1M)" }),
  model({ vendor: "claude", id: "sonnet", label: "Sonnet" }),
  model({ vendor: "claude", id: "sonnet[1m]", label: "Sonnet (1M)" }),
  model({ vendor: "claude", id: "haiku", label: "Haiku" }),
  model({ vendor: "claude", id: "claude-opus-5[1m]", label: "Opus 5 (1M)" }),
  // The floor, merged in because the last harvest did not succeed.
  model({ vendor: "claude", id: "claude-opus-5-5", label: "Opus 5.5" }),
  model({ vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5" }),
  model({ vendor: "claude", id: "claude-sonnet-4-6", label: "Sonnet 4.6" }),
  model({ vendor: "claude", id: "claude-haiku-4-5", label: "Haiku 4.5" }),
  model({ vendor: "claude", id: "my-proxy-model", source: "custom" }),
];

describe("modelRows", () => {
  const rows = modelRows(ADVERTISED, "claude", [{ vendor: "claude", outcome: "timed-out" }]);
  const offered = rows.offered;
  const byId = (id: string) => offered.find((row) => row.id === id);

  it("names each row by its complete id, not by the alias the vendor happened to use", () => {
    // `sonnet` is a *pointer* and `claude-sonnet-5` is a snapshot of what it points at. The row is
    // called by the snapshot; what a spawn sends is still whatever the machine advertised.
    expect(byId("claude-sonnet-5")).toBeTruthy();
    expect(byId("sonnet")).toBeUndefined();
    expect(byId("claude-sonnet-5")?.advertisedIds).toEqual(["sonnet", "sonnet[1m]", "claude-sonnet-5"]);
  });

  it("treats [1m] as a modifier rather than as a second model", () => {
    // The whole reason the old page showed about eleven claude rows for about five models.
    expect(offered.some((row) => row.id.includes("[1m]"))).toBe(false);
    expect(byId("claude-sonnet-5")?.longContext).toBe(true);
  });

  it("does not let a 1M variant's label name the model", () => {
    // The vendor calls `opus[1m]` "Opus (1M)". The row is the *model*, so the first unmodified
    // contribution's label wins — otherwise a row reading "Opus (1M)" lists `claude-opus-5-5`.
    expect(byId("claude-opus-5-5")?.label).toBe("Opus 5.5");
    // And where no unmodified sibling was ever advertised, the variant's label is all there is.
    expect(byId("claude-opus-5")?.label).toBe("Opus 5 (1M)");
  });

  it("reads 1M support off the vendor's own answer rather than assuming it", () => {
    // Measured: the CLI offered `[1m]` siblings for opus and sonnet and **not** for haiku, which
    // matches Haiku 4.5 being a 200K model. Appending the suffix to haiku would invent an id.
    expect(byId("claude-opus-5-5")?.longContext).toBe(true);
    expect(byId("claude-haiku-4-5")?.longContext).toBe(false);
  });

  it("marks a row that is both built into CADRE and reported by the vendor as both", () => {
    const sonnet = byId("claude-sonnet-5");
    expect(sonnet?.harvested).toBe(true);
    expect(sonnet?.builtin).toBe(true);
    // Derived from `BUILTIN_MODELS`, never from a third `ModelSource` variant: that enum is closed
    // on a wire the Go relay decodes field by field, so a new value would make a newer daemon's
    // whole advertisement unparseable to an older client.
    expect(byId("claude-sonnet-4-6")).toMatchObject({ builtin: true, harvested: false });
    expect(byId("claude-opus-5")).toMatchObject({ builtin: false, harvested: true });
  });

  it("counts a floor row as the vendor's own once the harvest has succeeded", () => {
    // `merge_builtin_floor` drops the floor for a vendor whose last harvest was `ok`, so under `ok`
    // every non-custom row really is the vendor's and calling one "built in" would be a guess.
    const spoken = modelRows(ADVERTISED, "claude", [{ vendor: "claude", outcome: "ok" }]);
    expect(spoken.offered.every((row) => !row.builtin)).toBe(true);
    expect(spoken.offered.every((row) => row.harvested)).toBe(true);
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

  it("collapses eleven advertised strings into the models they actually name", () => {
    // The headline number, pinned: five harvested models plus two the floor adds alone.
    expect(offered.map((row) => row.id)).toEqual([
      "default",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-haiku-4-5",
      "claude-opus-5",
      "claude-sonnet-4-6",
    ]);
  });

  it("ignores another vendor's rows entirely", () => {
    const mixed = [...ADVERTISED, model({ vendor: "codex", id: "gpt-5.6-sol" })];
    expect(modelRows(mixed, "claude", []).offered.some((row) => row.id === "gpt-5.6-sol")).toBe(false);
  });
});

/**
 * **Which of a row's names may be printed on it** (#454).
 *
 * `modelRows` folds by identity, and identity runs through `MODEL_ALIASES` — a table that is wrong on
 * this machine's endpoint, where `GET {ANTHROPIC_BASE_URL}/v1/models` names `claude-fable-5` and
 * `claude-opus-5` and none of the three ids that table points at. Folding on a wrong guess costs a
 * menu row; *printing* one costs a turn, so the two questions were separated.
 */
describe("shownModelId", () => {
  /** A **successful** harvest: aliases and no floor beneath them, so nothing advertises a snapshot. */
  const HARVESTED: MachineModel[] = [
    model({ vendor: "claude", id: "default", label: "Default" }),
    model({ vendor: "claude", id: "opus[1m]", label: "Opus (1M)" }),
    model({ vendor: "claude", id: "sonnet", label: "Sonnet" }),
    model({ vendor: "claude", id: "claude-opus-5[1m]", label: "Opus 5 (1M)" }),
  ];
  const harvested = modelRows(HARVESTED, "claude", [{ vendor: "claude", outcome: "ok" }]).offered;
  const row = (id: string) => harvested.find((entry) => entry.id === id)!;

  it("prints the advertised string when nothing corroborates the alias", () => {
    // The reported defect: this row's *identity* is `claude-opus-5-5`, an id the endpoint refuses.
    expect(row("claude-opus-5-5").id).toBe("claude-opus-5-5");
    expect(shownModelId("claude", row("claude-opus-5-5"), {})).toBe("opus[1m]");
    expect(shownModelId("claude", row("claude-sonnet-5"), {})).toBe("sonnet");
  });

  it("prints the complete id when the endpoint listed it", () => {
    expect(shownModelId("claude", row("claude-sonnet-5"), { served: ["claude-sonnet-5"] })).toBe("claude-sonnet-5");
  });

  it("strips the vendor's own 1M notation without asking anyone", () => {
    // `[1m]` is a context window in the CLI's spelling, not a mapping somebody guessed, so the row
    // for an advertised `claude-opus-5[1m]` really is `claude-opus-5` — no endpoint needed.
    expect(shownModelId("claude", row("claude-opus-5"), {})).toBe("claude-opus-5");
  });

  it("prints a complete id the machine advertised for itself", () => {
    // Under a *failed* harvest the floor is merged in, so `claude-sonnet-5` is a string a spawn
    // sends — rung 1, and it needs no endpoint's permission.
    const withFloor = modelRows(ADVERTISED, "claude", [{ vendor: "claude", outcome: "timed-out" }]).offered;
    const sonnet = withFloor.find((entry) => entry.id === "claude-sonnet-5")!;
    expect(shownModelId("claude", sonnet, {})).toBe("claude-sonnet-5");
  });

  it("leaves default alone", () => {
    expect(shownModelId("claude", row("default"), { served: ["claude-opus-5"] })).toBe("default");
  });
});
