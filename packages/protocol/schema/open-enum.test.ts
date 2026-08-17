import { describe, expect, it } from "vitest";
import { OPEN_ENUM_EXPORTS, openEnumMembers } from "../src/open-enum.js";
import { buildArtifact } from "./build.js";
import { collectSchemas } from "./emit.js";
import { compileArtifact, validatorFor } from "./testing.js";

/**
 * The cross-language half of the open-enum rule.
 *
 * `.catch()` — the protocol's *other* forward-compatibility mechanism — leaves no trace in
 * either artifact, so `crates/cadre-protocol/src/codegen.rs` has to carry a hand-written
 * `OPEN_ENUMS` list and `portability.test.ts` has to fence it against the barrel. That side
 * table is the known cost of a construct JSON Schema cannot express (README gap 7), and
 * repeating it here would have been repeating the mistake: a second hand-written list, in a
 * second language, for a second forward-compatibility mechanism.
 *
 * So `openEnum` writes itself into the artifact instead — `x-open-enum`, carrying the member
 * list — which is the durable fix README gap 7 names and defers. Rust derives its `Unknown`
 * arm from the marker; no transcription, and nothing to fall out of sync. These tests fence
 * the *marker*: that it is present for every open enum, that it carries the same members zod
 * knows, and that the artifact's own validator accepts a value nobody has heard of.
 */
describe("x-open-enum in the emitted artifact", () => {
  it("marks every open enum, in both variants, with the members zod knows", async () => {
    const schemas = await collectSchemas();
    const permissive = await buildArtifact("permissive");
    const codegen = await buildArtifact("codegen");

    const wrong: string[] = [];
    for (const name of OPEN_ENUM_EXPORTS) {
      const members = openEnumMembers(schemas[name]);
      if (members === undefined) {
        wrong.push(`${name}: the barrel does not export it as an open enum`);
        continue;
      }
      for (const [label, artifact] of [["permissive", permissive], ["codegen", codegen]] as const) {
        const def = artifact.$defs[name] as Record<string, unknown> | undefined;
        if (def === undefined) {
          wrong.push(`${name}: no $def in the ${label} artifact`);
          continue;
        }
        expect(def["x-open-enum"], `${name} in ${label}`).toEqual([...members]);
        // The member list is documentation for a generator; the *validator* must stay open,
        // or the marker would describe a tolerance the artifact itself refuses.
        expect(def["enum"], `${name} in ${label} must not also be a closed enum`).toBeUndefined();
        expect(def["type"], `${name} in ${label}`).toBe("string");
      }
    }
    expect(wrong).toEqual([]);
  });

  it("marks nothing else", async () => {
    const artifact = await buildArtifact("permissive");
    const marked = Object.entries(artifact.$defs)
      .filter(([, def]) => (def as Record<string, unknown>)["x-open-enum"] !== undefined)
      .map(([name]) => name)
      .sort();
    expect(marked).toEqual([...OPEN_ENUM_EXPORTS].sort());
  });

  it("accepts an unknown member through the artifact, exactly as zod does", async () => {
    const schemas = await collectSchemas();
    const ajv = compileArtifact(await buildArtifact("permissive"));
    for (const name of OPEN_ENUM_EXPORTS) {
      const validate = validatorFor(ajv, name);
      expect(validate("a-value-from-2027"), `${name} via ajv`).toBe(true);
      expect(schemas[name]!.safeParse("a-value-from-2027").success, `${name} via zod`).toBe(true);
      // Still a string, and still non-empty: openness is about the *member set*, not the type.
      expect(validate(7), `${name} rejects a number`).toBe(false);
      expect(validate(""), `${name} rejects the empty string`).toBe(false);
    }
  });
});
