import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";
import { collectSchemas, emit } from "./emit.js";
import { canonicalAliases, hoistDeepRefs } from "./hoist.js";
import { compileArtifact, validatorFor } from "./testing.js";

/** Seeded LCG so a failure is reproducible from the printed seed. */
const lcg = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

const TARGETS = [
  "BinaryFrameHeader",
  "SessionOccupant",
  "RelayFrame",
  "WorkspaceArchiveSettingsRequest",
];
const PER_TARGET = 5_000;

const FIELDS: Record<string, unknown[]> = {
  type: [
    "shell.output",
    "shell.data",
    "pty.output",
    "shellish.x",
    "x.shell.y",
    "Shell.data",
    // RelayFrame.type is z.literal("relay.frame"). Without this value every RelayFrame
    // candidate fails on `type` under *both* engines, so they agree vacuously and the
    // target contributes no coverage at all — which is what `accepted` below detects.
    "relay.frame",
    undefined,
  ],
  requestId: ["r1", undefined],
  sessionId: ["s1", undefined],
  kind: ["process", "unnamed", undefined],
  pid: [42, undefined],
  scope: ["session", "machine", undefined],
  machineId: ["m1", undefined],
  nonce: ["n", undefined],
  ciphertext: ["c", undefined],
  recoveryMode: ["none", "guardians", "org-key", undefined],
  orgRecoveryPublicKey: ["abc", "   ", "\t\n ", null, undefined],
  archiveRetentionDays: [0, 30, undefined],
};

describe("differential fuzz: artifact vs zod", () => {
  it("agrees on 20000 structured inputs", async () => {
    const schemas = await collectSchemas();
    const { artifact } = emit(schemas, { variant: "permissive" });
    // Both shapes of the artifact: the emitter's output, and the hoisted form that is
    // what actually gets committed and handed to a Go peer. Nothing else checks that
    // hoisting preserves the spliced refinement rules.
    const shapes = {
      "as emitted": compileArtifact(artifact),
      hoisted: compileArtifact(hoistDeepRefs(artifact, canonicalAliases(schemas))),
    };
    const random = lcg(0xc0ffee);
    const divergences: string[] = [];
    // Two engines that reject everything agree perfectly. Count the inputs each target
    // actually accepts, so a target whose required fields the table can never satisfy
    // fails here instead of reporting a clean run it never earned.
    const accepted: Record<string, number> = {};

    for (const name of TARGETS) {
      const schema = (
        protocol as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>
      )[name]!;
      const validators = Object.entries(shapes).map(
        ([shape, ajv]) => [shape, validatorFor(ajv, name)] as const,
      );
      accepted[name] = 0;
      for (let i = 0; i < PER_TARGET; i += 1) {
        const input: Record<string, unknown> = {};
        for (const [field, values] of Object.entries(FIELDS)) {
          const picked = values[Math.floor(random() * values.length)];
          if (picked !== undefined) input[field] = picked;
        }
        const byZod = schema.safeParse(input).success;
        if (byZod) accepted[name] += 1;
        for (const [shape, validate] of validators) {
          const byAjv = validate(input) === true;
          if (byAjv !== byZod && divergences.length < 10) {
            divergences.push(`${name} (${shape}) ajv=${byAjv} zod=${byZod} ${JSON.stringify(input)}`);
          }
        }
      }
    }
    expect(divergences).toEqual([]);
    for (const name of TARGETS) expect(accepted[name], `${name} accepted nothing`).toBeGreaterThan(0);
  }, 60_000);
});
