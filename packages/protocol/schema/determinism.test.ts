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
    const reversed = Object.fromEntries(Object.entries(schemas).reverse());
    const a = build(schemas);
    const b = build(reversed);
    expect(Object.keys(a.$defs).sort()).toEqual(Object.keys(b.$defs).sort());
    for (const name of Object.keys(a.$defs)) {
      expect(JSON.stringify(a.$defs[name]), name).toBe(JSON.stringify(b.$defs[name]));
    }
  });

  it("still compiles under ajv 2020 strict after hoisting", async () => {
    const artifact = build(await collectSchemas());
    expect(() => compileArtifact(artifact)).not.toThrow();
  });
});
