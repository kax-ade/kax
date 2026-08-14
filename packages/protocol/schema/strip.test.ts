import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

// The only two z.strictObject schemas in the package (src/shell.ts).
const GENUINELY_CLOSED = ["AgentPtyTarget", "ShellPtyTarget"];

// See the note in compile.test.ts: bare ajv knows no formats, and `strict: true` rejects a
// schema that names one it does not know.
const FORMATS = { "date-time": true, email: true, uri: true } as const;

describe("unknown-key semantics match zod", () => {
  it("leaves strip-mode schemas permissive in the validation artifact", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const closed = Object.entries(artifact.$defs)
      .filter(
        ([, def]) => (def as { additionalProperties?: unknown }).additionalProperties === false,
      )
      .map(([name]) => name);
    expect(closed.sort()).toEqual([...GENUINELY_CLOSED].sort());
  });

  it("accepts an unknown field exactly as zod does", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = new Ajv2020({ strict: true, formats: FORMATS });
    ajv.addSchema(artifact, "protocol");
    const validate = ajv.getSchema("protocol#/$defs/SessionSummary")!;
    // A newer peer sends a field this build does not know. zod strips it; the
    // artifact must not reject it, or Go peers break on every TS protocol addition.
    expect(
      validate({
        sessionId: "s1",
        machineId: "m1",
        vendor: "claude",
        cwd: "/tmp/repo",
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        lastSeq: 0,
        futureFieldFromNewerPeer: 42,
      }),
    ).toBe(true);
  });

  it("keeps the codegen artifact closed so struct generators have shapes to emit", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "codegen" });
    const def = artifact.$defs["SessionSummary"] as { additionalProperties?: unknown };
    expect(def.additionalProperties).toBe(false);
  });
});
