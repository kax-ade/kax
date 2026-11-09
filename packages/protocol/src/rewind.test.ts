import { describe, expect, it } from "vitest";
import { ClientCommand } from "./commands.js";
import { DaemonEvent } from "./events.js";

describe("rewind transaction wire contract", () => {
  it("keeps the same durable operation across preview, apply and discard", () => {
    for (const action of ["preview", "apply", "discard"]) {
      expect(ClientCommand.parse({ type: "session.rewind", machineId: "m", sessionId: "s", requestId: "operation", action,
        at: { space: "history", seq: 42, side: "user" }, expectedVersion: "version" })).toMatchObject({ requestId: "operation", action });
    }
  });
  it("requires action correlation on replies and preserves original input metadata", () => {
    const reply = { type: "session.rewind.result", machineId: "m", sessionId: "s", requestId: "operation", outcome: "applied",
      recovery: { at: { space: "history", seq: 42, side: "user" }, seed: { text: "", turns: 0, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
        prompt: { text: "draft", attachments: [{ mediaType: "image/png", base64: "aGVsbG8=" }], metadata: { pluginOrigin: { pluginId: "planner" } } },
        followUps: [], files: "unavailable", retainedQueueCount: 0 } };
    expect(DaemonEvent.safeParse(reply).success).toBe(false);
    expect(DaemonEvent.parse({ ...reply, action: "apply" })).toMatchObject({ recovery: reply.recovery });
  });
});
