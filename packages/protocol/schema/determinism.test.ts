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
    // Three hand-picked orderings demonstrate stability only for the collisions they happen
    // to disturb; they are not a proof over permutations. The seeded shuffles are what turn
    // this from three anecdotes into a sample — deterministic, so a failure is reproducible
    // from the seed printed in the label rather than being a flake.
    const shuffle = (seed: number): [string, (typeof entries)[number][1]][] => {
      let s = seed;
      const next = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
      const out = [...entries];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    };
    const orders: Record<string, typeof entries> = {
      reversed: [...entries].reverse(),
      sorted: [...entries].sort(([a], [b]) => (a < b ? -1 : 1)),
      rotated: [...entries.slice(97), ...entries.slice(0, 97)],
    };
    for (const seed of [0x1, 0xbeef, 0x5eed, 0xc0ffee, 0xfeedface, 0x9e3779b9, 0x2545f491]) {
      orders[`shuffled(0x${seed.toString(16)})`] = shuffle(seed);
    }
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
