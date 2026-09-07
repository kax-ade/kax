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
  "PluginScope",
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
  min: ["app", "machine", "project", "session", undefined],
  max: ["app", "machine", "project", "session", undefined],
};
const SCOPE_ORDER: Record<string, number> = { app: 0, machine: 1, project: 2, session: 3 };

/**
 * The antecedent and consequent of each spliced `if`/`then` rule, so the fuzz can prove it
 * exercised the rule rather than merely exercising the schema.
 *
 * `accepted > 0` is not enough. It shows the base schema is inhabitable, not that any input
 * ever reached the `if`. A table that only ever produced `scope: "machine"` would leave
 * RelayFrame's rule completely untested while every count looked healthy — the same class of
 * false coverage as the vacuous-agreement bug that `accepted` was added to catch, one level
 * further in.
 */
const RULES: Record<string, { fires: (i: Record<string, unknown>) => boolean; holds: (i: Record<string, unknown>) => boolean }> = {
  // src/binary.ts:74 — a shell.* frame may not carry sessionId.
  BinaryFrameHeader: {
    fires: (i) => typeof i["type"] === "string" && (i["type"] as string).startsWith("shell."),
    holds: (i) => !("sessionId" in i),
  },
  // src/events.ts:192 — (kind === "process") === (pid !== undefined).
  SessionOccupant: {
    fires: (i) => i["kind"] === "process",
    holds: (i) => "pid" in i,
  },
  // src/relay.ts:287 — scope === "session" requires sessionId.
  RelayFrame: {
    fires: (i) => i["scope"] === "session",
    holds: (i) => "sessionId" in i,
  },
  // src/relay.ts:883 — org-key requires a non-blank orgRecoveryPublicKey.
  WorkspaceArchiveSettingsRequest: {
    fires: (i) => i["recoveryMode"] === "org-key",
    holds: (i) => typeof i["orgRecoveryPublicKey"] === "string" && i["orgRecoveryPublicKey"].trim() !== "",
  },
  // src/plugins.ts — scope.min must not exceed scope.max. The rule fires whenever min is above
  // `app` (an `app` min bounds nothing), and holds when max is at least min.
  PluginScope: {
    fires: (i) => typeof i["min"] === "string" && i["min"] !== "app",
    holds: (i) => typeof i["max"] === "string" && SCOPE_ORDER[i["max"] as string]! >= SCOPE_ORDER[i["min"] as string]!,
  },
};

type Witnesses = { antecedentFalse: number; consequentHeld: number; consequentViolated: number };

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
    const witnesses: Record<string, Witnesses> = {};

    for (const name of TARGETS) {
      const schema = (
        protocol as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>
      )[name]!;
      const validators = Object.entries(shapes).map(
        ([shape, ajv]) => [shape, validatorFor(ajv, name)] as const,
      );
      accepted[name] = 0;
      witnesses[name] = { antecedentFalse: 0, consequentHeld: 0, consequentViolated: 0 };
      const rule = RULES[name]!;
      for (let i = 0; i < PER_TARGET; i += 1) {
        const input: Record<string, unknown> = {};
        for (const [field, values] of Object.entries(FIELDS)) {
          const picked = values[Math.floor(random() * values.length)];
          if (picked !== undefined) input[field] = picked;
        }
        const w = witnesses[name]!;
        if (!rule.fires(input)) w.antecedentFalse += 1;
        else if (rule.holds(input)) w.consequentHeld += 1;
        else w.consequentViolated += 1;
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

    // Each rule must have been reached from all three directions, or the run says nothing
    // about it: the `if` never taken, taken with the consequent satisfied, and taken with it
    // violated. The third is the one that actually distinguishes an artifact carrying the
    // rule from one that dropped it.
    for (const name of TARGETS) {
      const w = witnesses[name]!;
      expect(w.antecedentFalse, `${name}: no input left the rule's antecedent false`).toBeGreaterThan(0);
      expect(w.consequentHeld, `${name}: no input satisfied the rule`).toBeGreaterThan(0);
      expect(w.consequentViolated, `${name}: no input VIOLATED the rule, so this target cannot tell a spliced artifact from an unspliced one`).toBeGreaterThan(0);
    }
  }, 60_000);
});
