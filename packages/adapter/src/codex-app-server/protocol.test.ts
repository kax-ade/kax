import { describe, it, expect } from "vitest";
import { APPROVAL_METHODS, isApprovalMethod, type JsonRpcMessage } from "./protocol.js";

describe("app-server protocol constants", () => {
  it("recognizes approval server-request methods", () => {
    expect(isApprovalMethod("execCommandApproval")).toBe(true);
    expect(isApprovalMethod("applyPatchApproval")).toBe(true);
    expect(isApprovalMethod("item/commandExecution/requestApproval")).toBe(true);
    expect(isApprovalMethod("turn/completed")).toBe(false);
  });

  it("APPROVAL_METHODS is non-empty", () => {
    expect(APPROVAL_METHODS.length).toBeGreaterThan(0);
  });

  it("JsonRpcMessage type accepts a request shape", () => {
    const m: JsonRpcMessage = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    expect(m.method).toBe("initialize");
  });
});
