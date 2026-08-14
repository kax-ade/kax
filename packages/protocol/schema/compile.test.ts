import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";
import { compileArtifact, validatorFor } from "./testing.js";

describe("artifact compiles under ajv 2020 in strict mode", () => {
  it("accepts every $def", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    // Registering the whole artifact at once is what proves intra-artifact $refs resolve.
    // This is the regression fence for the emitter's target choice: switching to
    // `jsonSchema2019-09` makes this throw on the draft-4 boolean form of
    // exclusiveMinimum, at 11 sites.
    expect(() => compileArtifact(artifact)).not.toThrow();

    const ajv = compileArtifact(artifact);
    for (const name of Object.keys(artifact.$defs)) {
      expect(() => validatorFor(ajv, name), name).not.toThrow();
    }
  });
});
