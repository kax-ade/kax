import { describe, expect, it } from "vitest";
import type { Artifact } from "./emit.js";
import { hoistDeepRefs } from "./hoist.js";

const artifact = ($defs: Record<string, unknown>): Artifact => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $defs,
});

const INT = { type: "integer", minimum: 1 } as const;

/**
 * Two *distinct* deep pointers whose targets have identical bodies, both landing on the same
 * leaf property name — the case a review raised as an unresolved tie-break: if they became
 * `Shared_cols` and `Shared_cols_2`, nothing in the naming scheme would decide which pointer
 * got which name, and traversal order could swap them.
 *
 * `Owner*` hold the bodies; `User*` reference them. The reference leaves are deliberately
 * *not* named `cols`, so the leaf comes from the pointer's own last segment rather than from
 * the referencing property.
 */
const identicalBodies = () =>
  artifact({
    OwnerA: { type: "object", properties: { cols: { ...INT } } },
    OwnerB: { type: "object", properties: { cols: { ...INT } } },
    UserA: { type: "object", properties: { x: { $ref: "#/$defs/OwnerA/properties/cols" } } },
    UserB: { type: "object", properties: { y: { $ref: "#/$defs/OwnerB/properties/cols" } } },
  });

const refsIn = (a: Artifact): string[] => {
  const found: string[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n === null || typeof n !== "object") return;
    const r = n as Record<string, unknown>;
    if (typeof r["$ref"] === "string") found.push(r["$ref"]);
    Object.values(r).forEach(walk);
  };
  walk(a.$defs);
  return found.sort();
};

describe("hoisting deep $refs", () => {
  it("merges distinct pointers whose bodies are identical", () => {
    const out = hoistDeepRefs(identicalBodies(), {});
    const shared = Object.keys(out.$defs).filter((k) => k.startsWith("Shared_"));

    // The tie-break question dissolves rather than being answered: the naming key is
    // [leaf, canonical body], so identical bodies collapse to ONE synthetic def and there is
    // no second name to assign. Merging identical schemas is semantics-preserving.
    expect(shared).toEqual(["Shared_cols"]);

    // Four references, not two: the owners' own bodies are replaced by citations as well, so
    // the extracted schema is written once and everything — including the definitions the
    // pointers originally travelled through — refers to it.
    const refs = refsIn(out);
    expect(new Set(refs)).toEqual(new Set(["#/$defs/Shared_cols"]));
    expect(refs).toHaveLength(4);
  });

  it("gives the same names whatever order the $defs are declared in", () => {
    const forward = hoistDeepRefs(identicalBodies(), {});
    const entries = Object.entries(identicalBodies().$defs).reverse();
    const backward = hoistDeepRefs(artifact(Object.fromEntries(entries)), {});

    // Key sets and every body, not just the names: an order-dependent assignment would show
    // up as the same names attached to different bodies.
    expect(Object.keys(backward.$defs).sort()).toEqual(Object.keys(forward.$defs).sort());
    for (const name of Object.keys(forward.$defs)) {
      expect(JSON.stringify(backward.$defs[name]), name).toBe(JSON.stringify(forward.$defs[name]));
    }
  });

  it("suffixes by body, not by discovery order, when bodies genuinely differ", () => {
    // The real artifact contains exactly this shape: two instances at `cols` with different
    // bounds, which is why Shared_cols and Shared_cols_2 both exist. Whichever body takes
    // the unsuffixed name, it must be decided by content — so reversing the declaration
    // order must not swap them.
    const differing = () =>
      artifact({
        OwnerA: { type: "object", properties: { cols: { type: "integer", minimum: 1 } } },
        OwnerB: { type: "object", properties: { cols: { type: "integer", exclusiveMinimum: 0 } } },
        UserA: { type: "object", properties: { x: { $ref: "#/$defs/OwnerA/properties/cols" } } },
        UserB: { type: "object", properties: { y: { $ref: "#/$defs/OwnerB/properties/cols" } } },
      });
    const forward = hoistDeepRefs(differing(), {});
    const reversed = hoistDeepRefs(
      artifact(Object.fromEntries(Object.entries(differing().$defs).reverse())),
      {},
    );

    expect(Object.keys(forward.$defs).filter((k) => k.startsWith("Shared_")).sort()).toEqual([
      "Shared_cols",
      "Shared_cols_2",
    ]);
    for (const name of ["Shared_cols", "Shared_cols_2"]) {
      expect(JSON.stringify(reversed.$defs[name]), name).toBe(JSON.stringify(forward.$defs[name]));
    }
  });
});
