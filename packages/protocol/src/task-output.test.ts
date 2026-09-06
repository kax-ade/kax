import { describe, expect, it } from "vitest";
import { ClientCommand } from "./commands.js";
import { DaemonEvent } from "./events.js";
import { SessionTaskOutputCmd, SessionTaskOutputResult, TASK_OUTPUT_MAX_BYTES } from "./task-output.js";

describe("session.taskOutput", () => {
  const cmd = { type: "session.taskOutput", machineId: "m1", requestId: "r1", sessionId: "s1", taskId: "bn0zrmlgx" };

  it("parses the command, with the window fields optional", () => {
    expect(SessionTaskOutputCmd.parse(cmd)).toEqual(cmd);
    expect(SessionTaskOutputCmd.parse({ ...cmd, offset: 4096, maxBytes: 1024 }).offset).toBe(4096);
    // In the union, so a daemon can dispatch on it and an older client's parse of the union fails
    // only on this arm rather than everywhere.
    expect(ClientCommand.parse(cmd).type).toBe("session.taskOutput");
  });

  it("refuses a negative offset, a fractional one, an oversized window and a blank task id", () => {
    expect(SessionTaskOutputCmd.safeParse({ ...cmd, offset: -1 }).success).toBe(false);
    expect(SessionTaskOutputCmd.safeParse({ ...cmd, offset: 1.5 }).success).toBe(false);
    expect(SessionTaskOutputCmd.safeParse({ ...cmd, maxBytes: TASK_OUTPUT_MAX_BYTES + 1 }).success).toBe(false);
    expect(SessionTaskOutputCmd.safeParse({ ...cmd, maxBytes: 0 }).success).toBe(false);
    expect(SessionTaskOutputCmd.safeParse({ ...cmd, taskId: "" }).success).toBe(false);
  });

  it("parses the reply, echoing the request and carrying a failure as a field", () => {
    const ok = { type: "session.taskOutput.result", requestId: "r1", machineId: "m1", sessionId: "s1", taskId: "bn0zrmlgx", text: "hello\n", offset: 6, size: 6 };
    expect(SessionTaskOutputResult.parse(ok)).toEqual(ok);
    expect(DaemonEvent.parse(ok).type).toBe("session.taskOutput.result");
    const failed = { ...ok, text: "", offset: 0, size: 0, error: "not found" };
    expect(SessionTaskOutputResult.parse(failed).error).toBe("not found");
    expect(SessionTaskOutputResult.safeParse({ ...ok, offset: -1 }).success).toBe(false);
  });
});
