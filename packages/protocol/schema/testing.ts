import Ajv2020 from "ajv/dist/2020";
import { OPEN_ENUM_KEYWORD, type Artifact } from "./emit.js";

/**
 * The three `format` values the artifact names. Bare ajv knows none of them, and
 * `strict: true` treats an unknown format as a schema error, so they must be declared.
 *
 * Declared as an allowlist rather than by installing `ajv-formats`, deliberately: this
 * keeps every *structural* strict-mode check active — which is what catches the draft-4
 * `exclusiveMinimum` form if the emitter target ever regresses — while still failing
 * loudly if the emitter starts naming a format nobody has thought about. Actually
 * asserting the formats would buy little here, since `format` assertion is off by
 * default in draft 2020-12 for both ajv and the Go validator.
 */
const FORMATS = { "date-time": true, email: true, uri: true } as const;

/**
 * An ajv 2020 instance with the artifact registered under the `protocol` id.
 *
 * `x-open-enum` is declared as a no-op keyword rather than left to be ignored: `strict: true`
 * rejects an unknown keyword outright, and the whole point of the allowlist above is that a
 * keyword nobody has thought about fails loudly. Declaring it with an always-true `validate`
 * says the intended thing — it annotates, it does not constrain, and the openness it describes
 * is already carried by the emitted `{"type": "string"}`.
 */
export const compileArtifact = (artifact: Artifact): Ajv2020 => {
  const ajv = new Ajv2020({ strict: true, formats: FORMATS });
  ajv.addKeyword({ keyword: OPEN_ENUM_KEYWORD, schemaType: "array", valid: true });
  ajv.addSchema(artifact, "protocol");
  return ajv;
};

/** Validator for one `$defs` entry. Throws if the name is not in the artifact. */
export const validatorFor = (ajv: Ajv2020, name: string) => {
  const validate = ajv.getSchema(`protocol#/$defs/${name}`);
  if (validate === undefined) throw new Error(`no such $def: ${name}`);
  return validate;
};
