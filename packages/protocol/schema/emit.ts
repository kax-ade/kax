import { z, ZodType as ZodSchema } from "zod";
import { openEnumMembers } from "../src/open-enum.js";
import refinements from "./refinements.json" with { type: "json" };

/**
 * The marker that says "a peer may send a value not in this list, and a decoder must keep it".
 *
 * Named after ACP v1's `x-deserialize-default-on-error`, which is where the idea of stating
 * tolerance *per definition* rather than as a global policy comes from. An `x-` keyword is an
 * annotation to any validator that does not know it, so the artifact stays loadable everywhere
 * — the member list is for generators, and the openness is already true of the emitted
 * `{"type": "string"}` without it.
 */
export const OPEN_ENUM_KEYWORD = "x-open-enum";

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

type Json = Record<string, unknown>;

/** The string formats whose built-in regex zod 4 also emits as a `pattern`. */
const FORMATS_WITH_BUILTIN_PATTERN = new Set(["email", "datetime"]);

const isPlainString = (node: unknown): boolean =>
  typeof node === "object" && node !== null && Object.keys(node).length === 1 && (node as Json)["type"] === "string";

/** Rebuild `node` with `from` renamed to `to` in place, so the key order of the bytes holds. */
const renameKey = (node: Json, from: string, to: string): void => {
  const entries = Object.entries(node);
  for (const key of Object.keys(node)) delete node[key];
  for (const [key, value] of entries) node[key === from ? to : key] = value;
};

/**
 * One `$def` per export name, from zod 4's own `toJSONSchema`.
 *
 * **Normalised to the artifact `zod-to-json-schema` used to write**, which is what
 * `crates/cadre-protocol/src/codegen.rs`, the Go runner and every fence here were built against.
 * zod 4 describes the same validation in different words at a handful of places, and each rewrite
 * below names the one it undoes. None of them changes what a message has to look like to parse:
 *
 * - `additionalProperties` is decided per variant (see {@link Variant}). zod 4 writes `false` for a
 *   strip-mode object only on `io: "output"` and nothing at all on `"input"`, so neither of its
 *   modes is either artifact; the conversion runs as `"input"` (a `.default` field is not
 *   required) and the openness is written here.
 * - A discriminated union is `oneOf` to zod 4. The artifact has always said `anyOf` and dispatches
 *   on the discriminant instead (README, "which ones you dispatch on").
 * - A record keyed by a plain `z.string()` gains `propertyNames: {"type": "string"}`, which says
 *   nothing and which the Rust generator refuses on sight.
 * - `.email()` and `.datetime()` gain their built-in regex as a `pattern`. The artifact has never
 *   asserted a format (README gap 3), and a pattern would start asserting one in the Go and Rust
 *   validators alone; closing that gap is its own decision, not a side effect of an upgrade.
 * - `.url()` loses `format: "uri"`, which zod 4 dropped because a WHATWG URL is not an RFC 3986
 *   URI. The annotation is put back: the fields are URLs, and the Rust generator documents them
 *   from it.
 * - A `$def` that is itself `X.optional()` loses its optionality, since the object holding it says
 *   so through `required`. It is put back as `anyOf: [{"not": {}}, X]`, the form the Rust
 *   generator turns into an `Option`.
 *
 * One difference is kept, because it is a change in what parses: zod 4's `.int()` is a *safe*
 * integer, so every one now carries `±Number.MAX_SAFE_INTEGER` bounds. zod refuses 2^53 and up,
 * where zod 3 took the double `JSON.parse` had already rounded, and the artifact says so too, so a
 * Go or Rust validator refuses the same message a TypeScript peer would. The Rust generator reads
 * `minimum`/`maximum` as annotations, so no generated type changes with them.
 *
 * Reused leaves are inlined (`reused: "inline"`) where the old emitter pointed at the first place it
 * met them, so `hoistDeepRefs` now finds nothing to hoist and there are no `Shared_*` `$defs`.
 */
const convert = (schemas: Record<string, ZodSchema>, variant: Variant): Record<string, unknown> => {
  // One id per instance, the alphabetically smallest name, as `canonicalAliases` picks it: the
  // registry can hold an instance only once, and an alias is copied from its canonical body below.
  const registry = z.registry<{ id: string }>();
  const canonical = new Map<ZodSchema, string>();
  for (const name of Object.keys(schemas).sort()) {
    const schema = schemas[name]!;
    if (canonical.has(schema)) continue;
    canonical.set(schema, name);
    registry.add(schema, { id: name });
  }
  const { schemas: bodies } = z.toJSONSchema(registry, {
    target: "draft-2020-12",
    io: "input",
    reused: "inline",
    cycles: "throw",
    unrepresentable: "throw",
    uri: (id) => `#/$defs/${id}`,
    override: ({ zodSchema, jsonSchema }) => {
      const json = jsonSchema as Json;
      const def = zodSchema._zod.def as unknown as Json & { type: string };
      switch (def.type) {
        case "object": {
          const catchall = (def["catchall"] as ZodSchema | undefined)?._zod.def.type;
          if (catchall === undefined) json["additionalProperties"] = variant === "permissive";
          else if (catchall === "unknown" || catchall === "any") json["additionalProperties"] = true;
          break;
        }
        case "union":
          if (Array.isArray(json["oneOf"])) renameKey(json, "oneOf", "anyOf");
          break;
        case "record":
          if (isPlainString(json["propertyNames"])) delete json["propertyNames"];
          break;
        case "string":
          for (const check of checksOf(def)) {
            if (check["check"] !== "string_format") continue;
            const format = check["format"] as string;
            if (format === "url") json["format"] = "uri";
            const builtin = (check["pattern"] as RegExp | undefined)?.source;
            if (FORMATS_WITH_BUILTIN_PATTERN.has(format) && json["pattern"] === builtin) delete json["pattern"];
          }
          break;
      }
    },
  }) as { schemas: Record<string, Json> };
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(schemas)) {
    const { $schema: _schema, $id: _id, ...body } = bodies[canonical.get(schema)!]!;
    out[name] = isTopLevelOptional(schema) ? { anyOf: [{ not: {} }, body] } : body;
  }
  return out;
};

/** The definitions of a schema's checks: `.max()`, `.email()`, `.regex()` and the rest. */
const checksOf = (def: Json): Json[] =>
  ((def["checks"] ?? []) as ZodSchema[]).map((check) => check._zod.def as unknown as Json);

/** `X.optional()`, or `X.optional().catch(…)` — the `$def`s that are optional at their root. */
const isTopLevelOptional = (schema: ZodSchema): boolean => {
  let def = schema._zod.def as unknown as Json & { type: string };
  if (def.type === "catch") def = (def["innerType"] as ZodSchema)._zod.def as unknown as Json & { type: string };
  return def.type === "optional";
};

export const emit = (
  schemas: Record<string, ZodSchema>,
  opts: { variant: Variant },
): { artifact: Artifact; failures: string[] } => {
  const failures: string[] = [];
  const $defs: Record<string, unknown> = {};
  try {
    Object.assign($defs, convert(schemas, opts.variant));
  } catch (error) {
    failures.push(String(error));
  }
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
  // Open enums emit as a plain `{"type": "string", "minLength": 1}` — which is already the
  // right *validation* behaviour, and tells a generator nothing. Splicing the member list back
  // in is what lets `crates/cadre-protocol/src/codegen.rs` derive an enum plus an
  // `Unknown(String)` arm instead of emitting a bare `String` and losing the vocabulary.
  for (const [name, schema] of Object.entries(schemas)) {
    const members = openEnumMembers(schema);
    if (members === undefined) continue;
    const def = $defs[name] as Record<string, unknown> | undefined;
    if (def === undefined) {
      failures.push(`open enum ${name} has no $def to mark`);
      continue;
    }
    def[OPEN_ENUM_KEYWORD] = [...members];
  }
  return {
    artifact: { $schema: "https://json-schema.org/draft/2020-12/schema", $defs },
    failures,
  };
};
