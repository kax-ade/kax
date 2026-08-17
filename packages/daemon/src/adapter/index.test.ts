import { describe, it, expect } from "vitest";
import * as adapter from "./index.js";

/**
 * The surviving public surface of this layer.
 *
 * It used to assert "all three adapters and the fake" — `ClaudeAdapter`, `CodexSdkAdapter`,
 * `CodexAppServerAdapter`. Those three drove a vendor SDK, `crates/cadre-adapter` drives them
 * now, and they were deleted rather than moved. What is left starts no vendor process of its own
 * except through a PTY, which is the only spawning adapter the TypeScript daemon still needs.
 */
describe("public API", () => {
  it("exports the surviving adapters and the fake", () => {
    expect(adapter.ClaudePtyAdapter).toBeTypeOf("function");
    expect(adapter.ClaudeTailAdapter).toBeTypeOf("function");
    expect(adapter.CodexTailAdapter).toBeTypeOf("function");
    expect(adapter.FakeAdapter).toBeTypeOf("function");
  });

  it("each adapter advertises a distinct id and correct capabilities", () => {
    const pty = new adapter.ClaudePtyAdapter();
    const claudeTail = new adapter.ClaudeTailAdapter();
    const codexTail = new adapter.CodexTailAdapter();
    expect([pty.id, claudeTail.id, codexTail.id]).toEqual(["claude-pty", "claude-tail", "codex-tail"]);
    expect(pty.capabilities).toEqual({ interactiveApprovals: true, mode: "pty" });
    expect(claudeTail.capabilities.interactiveApprovals).toBe(false);
    expect(codexTail.capabilities.interactiveApprovals).toBe(false);
  });

  it("re-exports the normalizers that stayed in @cadre/adapter, and owns the transcript one", () => {
    expect(adapter.normalizeClaude).toBeTypeOf("function");
    expect(adapter.normalizeCodexRollout).toBeTypeOf("function");
    expect(adapter.normalizeClaudeTranscriptLine).toBeTypeOf("function");
  });
});
