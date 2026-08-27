import { describe, expect, it } from "vitest";
import { LONG_CONTEXT_FLOOR, longContextIdFor, modelIdentity, nameModel, splitModifier } from "./modelIdentity.js";

/**
 * The `[1m]` rules, tested where they are **authored** rather than where they are rendered.
 *
 * There is one module that knows the modifier exists, and everything else asks it — the settings page
 * (through `modelIdentity`), the two composers (through `longContextIdFor`, by way of
 * `modelOptionsFor`). These cases are the reason that is worth insisting on: "which models have a 1M
 * variant" is a claim about the vendor's catalogue, and a second copy of it would drift the first time
 * a generation shipped.
 */

/**
 * The strings a live `claude 2.1.218` really advertises, measured on 2026-08-25, with the daemon's
 * floor merged under them because that harvest did not succeed.
 *
 * `haiku` with no sibling is the whole point of the fixture: the CLI offered `[1m]` for opus and
 * sonnet and **not** for haiku, which matches Haiku 4.5 being a 200K model. Anything that would send
 * `haiku[1m]` is inventing an id nobody has ever served.
 */
const ADVERTISED = [
  "default",
  "opus[1m]",
  "sonnet",
  "sonnet[1m]",
  "haiku",
  "claude-opus-5[1m]",
  "claude-opus-4-8",
  "claude-sonnet-5",
  "claude-fable-5",
  "claude-haiku-4-5",
];

describe("longContextIdFor", () => {
  /** The primary signal, and the only one that is evidence rather than a table: the vendor said so. */
  it("sends the sibling the vendor actually advertised", () => {
    expect(longContextIdFor("claude", "sonnet", ADVERTISED)).toBe("sonnet[1m]");
  });

  /**
   * The rule the whole gate exists for. `haiku` is advertised, its `[1m]` sibling is not, and no floor
   * entry claims one - so there is nothing to send and the switch has nothing to offer.
   */
  it("refuses a model whose vendor never offered a 1M sibling", () => {
    expect(longContextIdFor("claude", "haiku", ADVERTISED)).toBeUndefined();
    expect(longContextIdFor("claude", "claude-haiku-4-5", ADVERTISED)).toBeUndefined();
  });

  /**
   * `default` is exempt from every rule here: it is CADRE's sentinel, `draftSpawn.ts` drops the key
   * entirely for it, and `default[1m]` would be a string no vendor has a meaning for.
   */
  it("never suffixes the default sentinel", () => {
    expect(longContextIdFor("claude", "default", [...ADVERTISED, "default[1m]"])).toBeUndefined();
  });

  /**
   * The fallback, for the models **only the floor knows**: a machine whose harvest failed advertises
   * `claude-sonnet-5` with no sibling beside it, because the floor is a flat table rather than a
   * vendor's answer. Without this the switch would vanish on exactly the machines that most need a
   * model chosen for them.
   */
  it("falls back to the built-in capability table for a floor id with no sibling", () => {
    expect(longContextIdFor("claude", "claude-sonnet-5", ["claude-sonnet-5", "claude-opus-4-8"]))
      .toBe("claude-sonnet-5[1m]");
    expect(longContextIdFor("claude", "claude-fable-5", ["claude-fable-5"])).toBeUndefined();
  });

  /**
   * An alias the vendor advertised **without** a sibling is the vendor's own answer, and it outranks
   * the table: the floor is a fallback for ids the vendor did not speak about, not a licence to
   * contradict one that it did.
   */
  it("believes the vendor over the table when the vendor named the model", () => {
    expect(longContextIdFor("claude", "opus", ["opus", "sonnet", "sonnet[1m]"])).toBeUndefined();
  });

  /** An id that already carries the modifier is its own 1M form; there is nothing to append. */
  it("leaves an id that is already the 1M variant alone", () => {
    expect(longContextIdFor("claude", "claude-opus-5[1m]", ADVERTISED)).toBe("claude-opus-5[1m]");
  });

  /** No vendor but claude has ever served a `[1m]` id, so the concept does not exist for them. */
  it("offers nothing for a vendor with no 1M models", () => {
    expect(longContextIdFor("codex", "gpt-5.6-sol", ["gpt-5.6-sol"])).toBeUndefined();
    expect(LONG_CONTEXT_FLOOR.codex).toEqual([]);
    expect(LONG_CONTEXT_FLOOR.gemini).toEqual([]);
  });
});

describe("splitModifier and modelIdentity", () => {
  /** Unchanged behaviour, pinned here because the new rules read through both. */
  it("splits the modifier off and resolves the alias", () => {
    expect(splitModifier("sonnet[1m]")).toEqual({ base: "sonnet", longContext: true });
    expect(modelIdentity("claude", "sonnet[1m]").identity).toBe("claude-sonnet-5");
  });
});

/**
 * **What a picker row is allowed to call a model**, which is a question about evidence rather than
 * about spelling.
 *
 * The fixture below is the one that made this necessary. Measured on 2026-08-25 against the proxy
 * `ANTHROPIC_BASE_URL` this machine runs on, `GET /v1/models` named **two** claude ids —
 * `claude-fable-5` and `claude-opus-5` — and *none* of `MODEL_ALIASES`' three targets. So a row
 * naming `opus` "claude-opus-4-8" would be naming a model that endpoint refuses, which is worse than
 * naming no model at all.
 */
const SERVED = ["claude-fable-5", "claude-opus-5"];

describe("nameModel", () => {
  /** Rung 1: the advertised string is what a spawn sends, so it is true whatever else is known. */
  it("names a row by the string that will be sent", () => {
    expect(nameModel("claude", "opus", undefined)).toEqual({ id: "opus" });
  });

  /** Rung 4: with nothing to corroborate it, the table says nothing. `claude-opus-4-8` is a guess. */
  it("never resolves an alias on the table's word alone", () => {
    expect(nameModel("claude", "opus", undefined).confirmed).toBeUndefined();
  });

  /** Rung 2: the endpoint's own list, which is the only source that knows what will actually run. */
  it("confirms an id the endpoint listed", () => {
    expect(nameModel("claude", "claude-opus-5", SERVED)).toEqual({ id: "claude-opus-5", confirmed: "claude-opus-5" });
  });

  /** The modifier is not part of the id an endpoint lists, so it is stripped before the lookup. */
  it("confirms a 1M id through the model it modifies", () => {
    expect(nameModel("claude", "claude-opus-5[1m]", SERVED)).toEqual({
      id: "claude-opus-5[1m]",
      confirmed: "claude-opus-5",
    });
  });

  /** Rung 3: the table may *propose* a complete id, and only the endpoint may confirm one. */
  it("resolves an alias only when the endpoint lists what the table points at", () => {
    expect(nameModel("claude", "sonnet", ["claude-sonnet-5"])).toEqual({
      id: "sonnet",
      confirmed: "claude-sonnet-5",
    });
    expect(nameModel("claude", "opus", SERVED)).toEqual({ id: "opus", unlisted: true });
  });

  /** The disagreement this exists to surface: an advertised id no endpoint list names. */
  it("reports an advertised id the endpoint did not list", () => {
    expect(nameModel("claude", "claude-opus-4-8", SERVED)).toEqual({ id: "claude-opus-4-8", unlisted: true });
  });

  /** `default` never reaches a vendor, so no endpoint can list it and none of this applies to it. */
  it("leaves default exempt", () => {
    expect(nameModel("claude", "default", SERVED)).toEqual({ id: "default" });
    expect(nameModel("claude", "default", [])).toEqual({ id: "default" });
  });

  /** An endpoint that answered with nothing has still answered: that is a fact, not a silence. */
  it("treats an empty answer as an answer", () => {
    expect(nameModel("claude", "claude-opus-5", [])).toEqual({ id: "claude-opus-5", unlisted: true });
  });
});
