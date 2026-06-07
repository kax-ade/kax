import { describe, it, expect } from "vitest";
import * as adapter from "./index.js";

describe("public API", () => {
  it("exports all three adapters and the fake", () => {
    expect(adapter.ClaudeAdapter).toBeTypeOf("function");
    expect(adapter.CodexSdkAdapter).toBeTypeOf("function");
    expect(adapter.CodexAppServerAdapter).toBeTypeOf("function");
    expect(adapter.FakeAdapter).toBeTypeOf("function");
  });

  it("each adapter advertises a distinct id and correct capabilities", () => {
    const claude = new adapter.ClaudeAdapter();
    const sdk = new adapter.CodexSdkAdapter();
    const appserver = new adapter.CodexAppServerAdapter();
    expect([claude.id, sdk.id, appserver.id]).toEqual(["claude", "codex-sdk", "codex-app-server"]);
    expect(claude.capabilities.interactiveApprovals).toBe(true);
    expect(sdk.capabilities.interactiveApprovals).toBe(false);
    expect(appserver.capabilities.interactiveApprovals).toBe(true);
  });
});
