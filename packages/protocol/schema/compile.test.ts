import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

/**
 * The formats the artifact uses, declared as always-valid.
 *
 * `strict: true` rejects a schema carrying a format ajv does not know, and bare ajv knows
 * none of these (`ajv-formats` is not a dependency here). Declaring them keeps every
 * *structural* strict-mode check — the one that catches a draft-4 `exclusiveMinimum` — while
 * not asserting anything about format validation, which 2020-12 treats as an annotation
 * anyway. A format the emitter grows later is deliberately absent, so it fails here loudly
 * rather than being waved through by `validateFormats: false`.
 */
const FORMATS = { "date-time": true, email: true, uri: true } as const;

describe("artifact compiles under ajv 2020 in strict mode", () => {
  it("accepts every $def", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = new Ajv2020({ strict: true, formats: FORMATS });
    // Register the whole artifact once so intra-artifact $refs resolve.
    expect(() => ajv.addSchema(artifact, "protocol")).not.toThrow();
    for (const name of Object.keys(artifact.$defs)) {
      expect(ajv.getSchema(`protocol#/$defs/${name}`), name).toBeTruthy();
    }
  });
});
