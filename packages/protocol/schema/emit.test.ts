import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

describe("schema emission", () => {
  it("finds every exported zod schema in the barrel", async () => {
    const schemas = await collectSchemas();
    expect(Object.keys(schemas).length).toBe(272);
  });

  it("converts all of them without throwing", async () => {
    const schemas = await collectSchemas();
    const { artifact, failures } = emit(schemas, { variant: "permissive" });
    expect(failures).toEqual([]);
    expect(Object.keys(artifact.$defs)).toHaveLength(272);
  });
});
