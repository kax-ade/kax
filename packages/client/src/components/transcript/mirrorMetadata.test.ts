import { expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { mirrorMetadata } from "./mirrorMetadata.js";

const metadata = (data: unknown): SessionEventMsg => ({ type: "session.event", sessionId: "s", seq: 0,
  ts: "2026-10-09T00:00:00Z", event: { kind: "status", data } });

it("uses the newest reported model and gate, and preserves unfamiliar gate names", () => {
  const events = [metadata({ phase: "session_metadata", model: "old", permissionMode: "default" }),
    metadata({ phase: "session_metadata", permissionMode: "bypassPermissions" }),
    metadata({ phase: "session_metadata", model: "claude-opus-5[1m]" })];
  expect(mirrorMetadata(events)).toEqual({ model: "claude-opus-5[1m]", permissionMode: "bypass" });
  expect(mirrorMetadata([...events, metadata({ phase: "session_metadata", permissionMode: "acceptEdits" })]))
    .toEqual({ model: "claude-opus-5[1m]", permissionMode: "acceptEdits" });
  expect(mirrorMetadata([metadata(null), metadata({ phase: "session_metadata", model: 1 })])).toEqual({});
  expect(mirrorMetadata([...events, metadata({ phase: "session_metadata", model: "child", subagentId: "agent-1" })]))
    .toEqual({ model: "claude-opus-5[1m]", permissionMode: "bypass" });
});

it("uses model rebindings ahead of older metadata until the vendor reports again", () => {
  const prior = metadata({ phase: "session_metadata", model: "sonnet" });
  const binding = (to: unknown): SessionEventMsg => ({ ...metadata(null),
    event: { kind: "binding_changed", data: { from: { model: "sonnet" }, to } } });
  expect(mirrorMetadata([prior, binding({ model: "default" })])).toEqual({ model: "default" });
  expect(mirrorMetadata([prior, binding({})])).toEqual({ model: "default" });
  expect(mirrorMetadata([prior, binding({ model: "default" }), metadata({ phase: "session_metadata", model: "opus" })]))
    .toEqual({ model: "opus" });
  expect(mirrorMetadata([prior, binding({ model: "sonnet", permissionMode: "bypass" })])).toEqual({ model: "sonnet" });
});

it("preserves the native Codex approval policy independently of CADRE modes", () => {
  expect(mirrorMetadata([metadata({ phase: "session_metadata", model: "gpt-5.6-sol", approvalPolicy: "never" })]))
    .toEqual({ model: "gpt-5.6-sol", approvalPolicy: "never" });
});


it("reads the session's effort, ignores child effort, and resets on a model change", () => {
  const events = [metadata({ phase: "session_metadata", model: "codex", reasoningEffort: "high", approvalPolicy: "never" }),
    metadata({ phase: "session_metadata", model: "child", reasoningEffort: "low", subagentId: "child" })];
  expect(mirrorMetadata(events).reasoningEffort).toBe("high");
  expect(mirrorMetadata([...events, metadata({ phase: "session_metadata", model: "new" })]).reasoningEffort).toBeUndefined();
  expect(mirrorMetadata([...events, metadata({ phase: "session_metadata", reasoningEffort: "ultra" })]).reasoningEffort).toBe("ultra");
});
