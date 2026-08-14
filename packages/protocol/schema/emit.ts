import { ZodSchema } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import refinements from "./refinements.json" with { type: "json" };

export type Variant = "permissive" | "codegen";

export type Artifact = { $schema: string; $defs: Record<string, unknown> };

/** Every exported value from the barrel that is a zod schema, keyed by export name. */
export const collectSchemas = async (): Promise<Record<string, ZodSchema>> => {
  const barrel = (await import("../src/index.js")) as Record<string, unknown>;
  const out: Record<string, ZodSchema> = {};
  for (const [name, value] of Object.entries(barrel)) {
    if (value instanceof ZodSchema) out[name] = value;
  }
  return out;
};

export const emit = (
  schemas: Record<string, ZodSchema>,
  opts: { variant: Variant },
): { artifact: Artifact; failures: string[] } => {
  const failures: string[] = [];
  let root: Record<string, unknown>;
  try {
    root = zodToJsonSchema(schemas[Object.keys(schemas)[0]!]!, {
      // jsonSchema7, NOT jsonSchema2019-09: the 2019-09 target emits the draft-4
      // boolean form of exclusiveMinimum at 11 sites, which ajv 2020 refuses to load.
      // The $schema is rewritten below; the package has no tuples, no z.lazy, no
      // z.date and no `dependencies`, so draft-7 output is valid 2020-12 here.
      target: "jsonSchema7",
      definitions: schemas,
      definitionPath: "$defs",
      basePath: ["#"],
      $refStrategy: "root",
      // The single option separating the two artifacts. For `unknownKeys: "strip"`
      // (zod's default for every object schema here but two) the emitter otherwise writes
      // additionalProperties:false, which INVERTS zod's strip semantics and would
      // make a Go peer reject messages from a newer TypeScript peer. "strict" here
      // makes strip-mode objects permissive; genuine z.strictObject keeps its false.
      removeAdditionalStrategy: opts.variant === "permissive" ? "strict" : "passthrough",
    }) as Record<string, unknown>;
  } catch (error) {
    failures.push(String(error));
    root = {};
  }
  const $defs = (root["$defs"] ?? {}) as Record<string, unknown>;
  // The emitter cannot see into a predicate closure, so all 4 zod refinements
  // vanish silently. Splice the hand-written equivalents back in. fence.test.ts
  // (Task 5) fails if a new refinement lands without an entry here.
  for (const [name, rule] of Object.entries(refinements as Record<string, object>)) {
    const def = $defs[name];
    if (def === undefined) {
      failures.push(`refinements.json names unknown $def: ${name}`);
      continue;
    }
    Object.assign(def as object, rule);
  }
  return {
    artifact: { $schema: "https://json-schema.org/draft/2020-12/schema", $defs },
    failures,
  };
};
