import { describe, expect, it } from "vitest";
import { SessionSummary } from "../src/index.js";
import { collectSchemas, emit } from "./emit.js";
import { compileArtifact, validatorFor } from "./testing.js";

// The only two z.strictObject schemas in the package (src/shell.ts).
const GENUINELY_CLOSED = ["AgentPtyTarget", "ShellPtyTarget"];

/** A message from a hypothetical newer peer: valid, plus one field this build never heard of. */
const FROM_NEWER_PEER = {
  sessionId: "s1",
  machineId: "m1",
  vendor: "claude",
  cwd: "/tmp/repo",
  status: "running",
  startedAt: "2026-01-01T00:00:00Z",
  lastSeq: 0,
  futureFieldFromNewerPeer: 42,
} as const;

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
    const validate = validatorFor(compileArtifact(artifact), "SessionSummary");

    // Both halves are asserted, because the claim is *equivalence*. Checking only the
    // artifact would leave "exactly as zod does" unverified — and zod is the side that
    // defines the contract, so a change there is the one that would go unnoticed.
    const byZod = SessionSummary.safeParse(FROM_NEWER_PEER);
    expect(byZod.success).toBe(true);
    // zod strips rather than rejects: it accepts the message and drops the field.
    expect(byZod.success && "futureFieldFromNewerPeer" in byZod.data).toBe(false);

    // The artifact must therefore accept it too, or a Go peer would reject every
    // message from a newer TypeScript peer — breaking additive forward compatibility.
    expect(validate(FROM_NEWER_PEER)).toBe(true);
  });

  it("keeps the codegen artifact closed so struct generators have shapes to emit", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "codegen" });
    const def = artifact.$defs["SessionSummary"] as { additionalProperties?: unknown };
    expect(def.additionalProperties).toBe(false);
  });
});
