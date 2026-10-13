import { expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { responseIdentities } from "./responseIdentity.js";

const event = (kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg => ({ type: "session.event", sessionId: "s", seq: 0, ts: "2026-10-12T00:00:00Z", event: { kind, data } });
const metadata = (data: object) => event("status", { phase: "session_metadata", ...data });

it("keeps historical model and effort across switches and ignores child metadata", () => {
  const events = [metadata({ model: "old", reasoningEffort: "high" }), event("user_message", { text: "first" }),
    event("state_update", { state: "idle" }), event("binding_changed", { to: { model: "new", vendor: "codex" } }),
    event("user_message", { text: "second" }), metadata({ model: "new", reasoningEffort: "low" }),
    metadata({ model: "child", reasoningEffort: "xhigh", subagentId: "child" })];
  const identities = responseIdentities(events, { vendor: "claude", model: "latest" });
  expect(identities.get(1)).toEqual({ vendor: "claude", model: "old", reasoningEffort: "high" });
  expect(identities.get(4)).toEqual({ vendor: "codex", model: "new", reasoningEffort: "low" });
});

it("does not invent effort or reuse an effort after a model switch", () => {
  const events = [metadata({ model: "old", reasoningEffort: "high" }), event("user_message", {}),
    event("state_update", { state: "idle" }), metadata({ model: "new" }), event("user_message", {})];
  expect(responseIdentities(events).get(4)).toEqual({ model: "new" });
  expect(responseIdentities([event("user_message", {}), metadata({ model: "actual" })]).get(0)).toEqual({ model: "actual" });
  expect(responseIdentities([event("user_message", {})], { vendor: "gemini" }).get(0)).toEqual({ vendor: "gemini" });
});

it("handshakes and provider changes never relabel earlier responses", () => {
  const events = [metadata({ model: "old", reasoningEffort: "high" }), event("user_message", {}),
    event("status", { phase: "init", model: "resumed" }), event("binding_changed", { to: { vendor: "codex" } }),
    event("user_message", {})];
  const identities = responseIdentities(events, { vendor: "claude", model: "today" });
  expect(identities.get(1)).toEqual({ vendor: "claude", model: "old", reasoningEffort: "high" });
  expect(identities.get(4)).toEqual({ vendor: "codex" });
  expect(responseIdentities([event("user_message", {})], { vendor: "claude", model: "today" }).get(0)).toEqual({ vendor: "claude" });
});

it("native completion and malformed prompts still separate metadata boundaries", () => {
  const events = [event("user_message", {}), metadata({ model: "first" }), event("status", { phase: "task_complete" }),
    metadata({ model: "second" }), event("user_message", null), metadata({ model: "third" })];
  const identities = responseIdentities(events);
  expect(identities.get(0)).toEqual({ model: "first" });
  expect(identities.get(4)).toEqual({ model: "third" });
});
