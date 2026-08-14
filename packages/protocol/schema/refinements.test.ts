import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";
import { collectSchemas, emit } from "./emit.js";
import { compileArtifact, validatorFor } from "./testing.js";

type Case = { schema: string; label: string; input: unknown; valid: boolean };

const CASES: Case[] = [
  {
    schema: "BinaryFrameHeader",
    label: "shell frame without sessionId",
    valid: true,
    input: { type: "shell.output", requestId: "r1" },
  },
  {
    schema: "BinaryFrameHeader",
    label: "shell frame WITH sessionId",
    valid: false,
    input: { type: "shell.output", requestId: "r1", sessionId: "s1" },
  },
  {
    schema: "BinaryFrameHeader",
    label: "non-shell frame WITH sessionId",
    valid: true,
    input: { type: "pty.output", requestId: "r1", sessionId: "s1" },
  },
  {
    schema: "BinaryFrameHeader",
    label: "type 'shellish.x' WITH sessionId",
    valid: true,
    input: { type: "shellish.x", requestId: "r1", sessionId: "s1" },
  },
  {
    schema: "BinaryFrameHeader",
    label: "type 'x.shell.y' WITH sessionId (anchored)",
    valid: true,
    input: { type: "x.shell.y", requestId: "r1", sessionId: "s1" },
  },
  {
    schema: "BinaryFrameHeader",
    label: "type 'Shell.data' WITH sessionId (case-sensitive)",
    valid: true,
    input: { type: "Shell.data", requestId: "r1", sessionId: "s1" },
  },
  { schema: "SessionOccupant", label: "process + pid", valid: true, input: { kind: "process", pid: 42 } },
  { schema: "SessionOccupant", label: "process without pid", valid: false, input: { kind: "process" } },
  { schema: "SessionOccupant", label: "unnamed with pid", valid: false, input: { kind: "unnamed", pid: 42 } },
  { schema: "SessionOccupant", label: "unnamed without pid", valid: true, input: { kind: "unnamed" } },
  {
    schema: "RelayFrame",
    label: "session scope + sessionId",
    valid: true,
    input: {
      type: "relay.frame",
      scope: "session",
      machineId: "m1",
      sessionId: "s1",
      nonce: "n",
      ciphertext: "c",
    },
  },
  {
    schema: "RelayFrame",
    label: "session scope without sessionId",
    valid: false,
    input: { type: "relay.frame", scope: "session", machineId: "m1", nonce: "n", ciphertext: "c" },
  },
  {
    schema: "RelayFrame",
    label: "machine scope without sessionId",
    valid: true,
    input: { type: "relay.frame", scope: "machine", machineId: "m1", nonce: "n", ciphertext: "c" },
  },
  {
    schema: "RelayFrame",
    label: "machine scope with sessionId (allowed)",
    valid: true,
    input: {
      type: "relay.frame",
      scope: "machine",
      machineId: "m1",
      sessionId: "s1",
      nonce: "n",
      ciphertext: "c",
    },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "org-key + key",
    valid: true,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: "abc" },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "org-key + blank key",
    valid: false,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: "   " },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "org-key + tab/newline key",
    valid: false,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: "\t\n " },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "org-key + null key",
    valid: false,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: null },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "org-key + absent key",
    valid: false,
    input: { recoveryMode: "org-key" },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "guardians + blank key",
    valid: true,
    input: { recoveryMode: "guardians", orgRecoveryPublicKey: "   " },
  },
  {
    schema: "WorkspaceArchiveSettingsRequest",
    label: "none + absent key",
    valid: true,
    input: { recoveryMode: "none" },
  },
  { schema: "WorkspaceArchiveSettingsRequest", label: "empty object", valid: true, input: {} },
];

describe("the four refinement rules", () => {
  it("agree with zod on all 22 cases", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = compileArtifact(artifact);
    const disagreements: string[] = [];
    for (const c of CASES) {
      const byAjv = validatorFor(ajv, c.schema)(c.input) === true;
      const byZod = (
        protocol as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>
      )[c.schema]!.safeParse(c.input).success;
      if (byAjv !== c.valid || byZod !== c.valid) {
        disagreements.push(`${c.schema}/${c.label}: want ${c.valid} ajv ${byAjv} zod ${byZod}`);
      }
    }
    expect(disagreements).toEqual([]);
  });
});
