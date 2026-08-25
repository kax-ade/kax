import type { MachineModel } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { modelRows } from "./ProvidersSection.js";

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
  model({ vendor: "claude", id: "claude-opus-4-8", label: "Opus 4.8" }),
  model({ vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5" }),
  model({ vendor: "claude", id: "claude-fable-5", label: "Fable 5" }),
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
    // contribution's label wins — otherwise a row reading "Opus (1M)" lists `claude-opus-4-8`.
    expect(byId("claude-opus-4-8")?.label).toBe("Opus 4.8");
    // And where no unmodified sibling was ever advertised, the variant's label is all there is.
    expect(byId("claude-opus-5")?.label).toBe("Opus 5 (1M)");
  });

  it("reads 1M support off the vendor's own answer rather than assuming it", () => {
    // Measured: the CLI offered `[1m]` siblings for opus and sonnet and **not** for haiku, which
    // matches Haiku 4.5 being a 200K model. Appending the suffix to haiku would invent an id.
    expect(byId("claude-opus-4-8")?.longContext).toBe(true);
    expect(byId("claude-haiku-4-5")?.longContext).toBe(false);
  });

  it("marks a row that is both built into CADRE and reported by the vendor as both", () => {
    const sonnet = byId("claude-sonnet-5");
    expect(sonnet?.harvested).toBe(true);
    expect(sonnet?.builtin).toBe(true);
    // Derived from `BUILTIN_MODELS`, never from a third `ModelSource` variant: that enum is closed
    // on a wire the Go relay decodes field by field, so a new value would make a newer daemon's
    // whole advertisement unparseable to an older client.
    expect(byId("claude-fable-5")).toMatchObject({ builtin: true, harvested: false });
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
      "claude-opus-4-8",
      "claude-sonnet-5",
      "claude-haiku-4-5",
      "claude-opus-5",
      "claude-fable-5",
    ]);
  });

  it("ignores another vendor's rows entirely", () => {
    const mixed = [...ADVERTISED, model({ vendor: "codex", id: "gpt-5.6-sol" })];
    expect(modelRows(mixed, "claude", []).offered.some((row) => row.id === "gpt-5.6-sol")).toBe(false);
  });
});
