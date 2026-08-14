import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";
import { canonicalAliases, hoistDeepRefs } from "./hoist.js";
import { compileArtifact } from "./testing.js";

const build = (schemas: Awaited<ReturnType<typeof collectSchemas>>) =>
  hoistDeepRefs(emit(schemas, { variant: "permissive" }).artifact, canonicalAliases(schemas));

describe("artifact stability", () => {
  it("has no $ref pointing into another definition's properties", async () => {
    const artifact = build(await collectSchemas());
    const deep = JSON.stringify(artifact).match(/"#\/\$defs\/[^"]*\/properties\/[^"]*"/g) ?? [];
    expect(deep).toEqual([]);
  });

  it("does not change when the export order changes", async () => {
    const schemas = await collectSchemas();
    const entries = Object.entries(schemas);
    // Reversal alone is one permutation, and an implementation that happens to be
    // reversal-symmetric would pass it. A rotation moves every export to a new index
    // without reversing any pair, so it fails a different class of order-dependence.
    const orders = {
      reversed: [...entries].reverse(),
      sorted: [...entries].sort(([a], [b]) => (a < b ? -1 : 1)),
      rotated: [...entries.slice(97), ...entries.slice(0, 97)],
    };
    const a = build(schemas);
    for (const [label, order] of Object.entries(orders)) {
      const b = build(Object.fromEntries(order));
      // Key *order* too, not just the key set: a committed artifact churns on either.
      expect(Object.keys(a.$defs), label).toEqual(Object.keys(b.$defs));
      for (const name of Object.keys(a.$defs)) {
        expect(JSON.stringify(a.$defs[name]), `${label}/${name}`).toBe(
          JSON.stringify(b.$defs[name]),
        );
      }
      // The property that actually matters for a file in git: identical bytes.
      expect(JSON.stringify(a) === JSON.stringify(b), `${label} serialises identically`).toBe(
        true,
      );
    }
  });

  it("still compiles under ajv 2020 strict after hoisting", async () => {
    const artifact = build(await collectSchemas());
    expect(() => compileArtifact(artifact)).not.toThrow();
  });
});
