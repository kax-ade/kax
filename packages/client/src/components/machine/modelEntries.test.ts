import type { MachineModel, MachineModelHarvest } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { bestModelLabel, modelEntries, modelRows } from "./ProvidersSection.js";

/**
 * **One tagged list out of every source**: what the CLI reported, what the endpoint listed, what a
 * person added, and the built-in floor. One model id can come from several, and is one row wearing
 * every tag that applies rather than a row per source.
 *
 * Its own file rather than more of `modelRows.test.ts`, which is about folding one machine's
 * advertisement; this is about the sources beside it.
 */

function model(over: Partial<MachineModel> & Pick<MachineModel, "vendor" | "id">): MachineModel {
  return { label: over.id, source: "vendor", ...over };
}

/** A successful claude harvest: aliases, with what the CLI says each one runs. */
const HARVESTED: MachineModel[] = [
  model({ vendor: "claude", id: "default", label: "Default" }),
  model({ vendor: "claude", id: "sonnet", label: "Sonnet", resolvedModel: "claude-sonnet-5" }),
  model({ vendor: "claude", id: "claude-opus-5-5[1m]", label: "Opus 5.5 (1M)" }),
  model({ vendor: "claude", id: "claude-opus-5-5", source: "custom" }),
  model({ vendor: "claude", id: "my-proxy-model", label: "My proxy", source: "custom" }),
];
const OK = [{ vendor: "claude" as const, outcome: "ok" as const }];

const entries = (served?: string[]) =>
  modelEntries("claude", modelRows(HARVESTED, "claude", OK), served === undefined ? {} : { served });
const find = (list: ReturnType<typeof entries>, key: string) => list.find((entry) => entry.key === key);

describe("modelEntries", () => {
  it("gives one id every tag that names it, on one row", () => {
    // `claude-opus-5-5` is reported by the CLI (as its 1M form), listed by the endpoint and added by
    // hand: three sources, one model.
    const list = entries(["claude-opus-5-5", "claude-fable-5-1"]);
    expect(list.filter((entry) => entry.key === "claude-opus-5-5")).toHaveLength(1);
    expect(find(list, "claude-opus-5-5")?.tags).toEqual(["cli", "upstream", "custom"]);
  });

  /**
   * A refresh asks the CLI and the provider endpoint, and the daemon says which answered
   * (`origin`). The CLI's own list is CLI; what the endpoint listed is Upstream, not CLI.
   */
  it("tags a model by which side of the vendor listed it in a refresh", () => {
    const refreshed: MachineModel[] = [
      model({ vendor: "claude", id: "sonnet", label: "Sonnet", origin: "cli", resolvedModel: "claude-sonnet-5" }),
      model({ vendor: "claude", id: "claude-fable-5-1", origin: "endpoint" }),
      model({ vendor: "claude", id: "claude-sonnet-5", origin: "endpoint" }),
      model({ vendor: "claude", id: "opus", label: "Opus", origin: "cli", resolvedModel: "claude-opus-5-5" }),
    ];
    const list = modelEntries("claude", modelRows(refreshed, "claude", OK), {});
    expect(find(list, "claude-fable-5-1")?.tags).toEqual(["upstream"]);
    // `sonnet` resolves to `claude-sonnet-5`, so the CLI's alias and the endpoint's id are one row.
    expect(find(list, "claude-sonnet-5")?.tags).toEqual(["cli", "upstream"]);
    expect(find(list, "claude-opus-5-5")?.tags).toEqual(["cli"]);
  });

  /**
   * **The CLI's own word for what an alias runs beats CADRE's table.** A live claude 2.1.280 reports
   * `opus[1m]` as `claude-opus-5-5[1m]`; the table once said `claude-opus-4-8`, which filed the CLI's
   * Opus under a stale "Opus 4.8" row and left the endpoint's `claude-opus-5-5` an Upstream-only row
   * that switching Upstream off removed. A model the table has never heard of proves it is the
   * vendor's answer being used, not a refreshed table.
   */
  it("groups a CLI alias with the endpoint's id by what the CLI says the alias runs", () => {
    const refreshed: MachineModel[] = [
      model({ vendor: "claude", id: "default", label: "Default", origin: "cli" }),
      model({ vendor: "claude", id: "opus[1m]", label: "Opus (1M context)", origin: "cli", resolvedModel: "claude-opus-7[1m]" }),
      model({ vendor: "claude", id: "haiku", label: "Haiku", origin: "cli", resolvedModel: "claude-haiku-4-5-20251001" }),
      model({ vendor: "claude", id: "claude-opus-7", origin: "endpoint" }),
      model({ vendor: "claude", id: "claude-haiku-4-5", origin: "endpoint" }),
    ];
    const list = modelEntries("claude", modelRows(refreshed, "claude", OK), {});
    expect(list.filter((entry) => entry.key === "claude-opus-7")).toHaveLength(1);
    expect(find(list, "claude-opus-7")?.tags).toEqual(["cli", "upstream"]);
    // A snapshot date is not a different model.
    expect(find(list, "claude-haiku-4-5")?.tags).toEqual(["cli", "upstream"]);
    // A resolved default would be folded here too; the harvest never sends one (see `models.rs`),
    // and the grouping refuses it as well.
    expect(modelEntries("claude", modelRows([model({ vendor: "claude", id: "default", origin: "cli", resolvedModel: "claude-opus-7" })], "claude", OK), {})
      .map((entry) => entry.key)).toContain("default");
  });

  /**
   * An older daemon stamps no origin and no `resolvedModel`: its list was only ever the command
   * line's, and an alias it sent is filed as the string it is — CADRE has no table to guess with.
   */
  it("reads an older daemon's vendor list as the CLI's, as before", () => {
    const list = modelEntries("claude", modelRows([model({ vendor: "claude", id: "opus", label: "Opus" })], "claude", OK), {});
    expect(find(list, "opus")?.tags).toEqual(["cli"]);
  });

  /** Raised by review: once a daemon says which side listed a row, nothing else may relabel it. */
  it("lets the daemon's origin win over every guess", () => {
    const failed = [{ vendor: "claude" as const, outcome: "vendor-error" as const }];
    const tags = (models: MachineModel[], harvest: MachineModelHarvest[] = OK) =>
      new Map(modelEntries("claude", modelRows(models, "claude", harvest), {}).map((entry) => [entry.key, entry.tags]));

    // A later refresh failed; the endpoint listed it, and it stays the endpoint's.
    const afterFailure = tags([model({ vendor: "claude", id: "claude-sonnet-5", origin: "endpoint" })], failed);
    expect(afterFailure.get("claude-sonnet-5")).toEqual(["upstream"]);

    // The endpoint answered and the CLI did not: the `default` row CADRE adds names no source.
    const endpointOnly = tags([
      model({ vendor: "claude", id: "default", label: "Default" }),
      model({ vendor: "claude", id: "claude-fable-5-1", origin: "endpoint" }),
    ]);
    expect(endpointOnly.get("default")).toEqual([]);

    // An origin a newer daemon sends and this build cannot name borrows no tag.
    const future = tags([
      model({ vendor: "claude", id: "sonnet", label: "Sonnet", origin: "cli" }),
      model({ vendor: "claude", id: "claude-fable-5-1", origin: "gateway" as MachineModel["origin"] }),
    ]);
    expect(future.get("claude-fable-5-1")).toEqual([]);
  });

  it("adds a row for a model only the endpoint lists", () => {
    const list = entries(["claude-fable-5-1"]);
    expect(find(list, "claude-fable-5-1")?.tags).toEqual(["upstream"]);
  });

  it("folds an endpoint's complete id onto the row the CLI calls by its alias", () => {
    // The CLI says `sonnet` runs `claude-sonnet-5`, so the endpoint listing that id corroborates the
    // row rather than adding a second one beside it.
    const list = entries(["claude-sonnet-5"]);
    expect(list.filter((entry) => entry.key === "claude-sonnet-5")).toHaveLength(1);
    expect(find(list, "claude-sonnet-5")?.tags).toEqual(["cli", "upstream"]);
  });

  it("marks a 1M variant from the endpoint, not only one the CLI reported", () => {
    // A model that needs the variant: Fable 5+ is natively 1M and has no switch (`hasNativeLongContext`).
    const list = entries(["claude-sonnet-4-6", "claude-sonnet-4-6[1m]"]);
    expect(list.filter((entry) => entry.key === "claude-sonnet-4-6")).toHaveLength(1);
    expect(find(list, "claude-sonnet-4-6")?.longContext).toBe(true);
  });

  it("takes no upstream tag when no endpoint has been asked", () => {
    expect(entries().some((entry) => entry.tags.includes("upstream"))).toBe(false);
  });

  it("keeps a custom row's own ids, so Remove takes away what the person added", () => {
    expect(find(entries(), "claude-opus-5-5")?.customIds).toEqual(["claude-opus-5-5"]);
    expect(find(entries(), "claude-sonnet-5")?.customIds).toEqual([]);
  });

  it("names a row by the best name any source gives it", () => {
    // The CLI's own name; the endpoint lists ids, not names, and CADRE has none of its own to add.
    expect(find(entries(["claude-sonnet-5"]), "claude-sonnet-5")?.label).toBe("Sonnet");
    // A name a person gave wins over everything a source reported.
    expect(find(entries(), "my-proxy-model")?.label).toBe("My proxy");
    // An endpoint-only id is called by its id.
    expect(find(entries(["claude-fable-6"]), "claude-fable-6")?.label).toBe("claude-fable-6");
  });
});

describe("bestModelLabel", () => {
  it("prefers a person's name, then a versioned name, then any name, then the id", () => {
    expect(bestModelLabel([{ label: "Sonnet" }, { label: "Sonnet 5" }], "x")).toBe("Sonnet 5");
    expect(bestModelLabel([{ label: "Sonnet 5" }, { label: "Mine", mine: true }], "x")).toBe("Mine");
    expect(bestModelLabel([{ label: "claude-sonnet-5" }, { label: "Sonnet" }], "x")).toBe("Sonnet");
    expect(bestModelLabel([{ label: "claude-sonnet-5" }], "claude-sonnet-5")).toBe("claude-sonnet-5");
  });

  it("keeps the earlier of two equally good names", () => {
    expect(bestModelLabel([{ label: "Opus 5.5" }, { label: "Opus 5.5 (1M)" }], "x")).toBe("Opus 5.5");
  });
});
