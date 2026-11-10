import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { compactTokens, ContextMeter, contextLevel } from "./ContextMeter.js";
import { contextUsageOf } from "./longConversation.js";

const at = (seq: number, kind: string, data: Record<string, unknown>): SessionEventMsg =>
  ({ type: "session.event", sessionId: "s-1", seq, ts: "2026-10-27T00:00:00Z", event: { kind, data } }) as unknown as SessionEventMsg;
const usage = (seq: number, used: number, size: number, extra: Record<string, unknown> = {}) =>
  at(seq, "usage_update", { used, size, ...extra });
const rebind = (seq: number, from: Record<string, unknown>, to: Record<string, unknown>) =>
  at(seq, "binding_changed", { conversationId: "c", tier: "t0", from, to, restarted: false });
const SONNET = { vendor: "claude", mode: "sdk", model: "claude-sonnet-5" };

describe("ContextMeter", () => {
  it("writes token counts compactly, in the app's language", () => {
    expect(compactTokens(950, "en")).toBe("950");
    expect(compactTokens(8_200, "en")).toBe("8.2K");
    expect(compactTokens(84_312, "en")).toBe("84.3K");
    expect(compactTokens(1_000_000, "en")).toBe("1M");
    expect(compactTokens(84_312, "zh-CN")).toBe("8.4万");
  });

  it("turns amber where the long-conversation hint appears, and red near the end", () => {
    expect(contextLevel({ used: 1, size: 10, ratio: 0.1 })).toBe("ok");
    expect(contextLevel({ used: 6, size: 10, ratio: 0.6 })).toBe("long");
    expect(contextLevel({ used: 9, size: 10, ratio: 0.9 })).toBe("full");
  });

  it("follows each new reading, and gives the exact counts on keyboard focus", async () => {
    const user = userEvent.setup();
    const { rerender, container } = render(<ContextMeter events={[]} />);
    expect(container.textContent).toBe("");
    const first = [usage(1, 10_000, 200_000)];
    rerender(<ContextMeter events={first} />);
    expect(screen.getByTestId("context-meter").textContent).toBe("5% · 10K / 200K");
    rerender(<ContextMeter events={[...first, usage(2, 84_312, 200_000)]} />);
    const meter = screen.getByTestId("context-meter");
    expect(meter.textContent).toBe("42% · 84.3K / 200K");
    expect(meter.getAttribute("aria-label")).toBe("Context: 84,312 of 200,000 tokens (42%)");
    await user.tab();
    expect(document.activeElement).toBe(meter);
    expect(screen.getByRole("tooltip").textContent).toBe("Context: 84,312 of 200,000 tokens (42%)");
  });

  it("ignores a subagent's reading, which is about another context", () => {
    const parent = usage(1, 20_000, 200_000);
    const child = usage(2, 190_000, 200_000, { subagentId: "child-1" });
    expect(contextUsageOf([parent, child])?.used).toBe(20_000);
  });

  it("drops a reading once the model or the context changes, until the next turn reports", () => {
    const before = usage(1, 180_000, 1_000_000);
    expect(contextUsageOf([before, rebind(2, SONNET, { ...SONNET, model: "claude-haiku-4-5" })])).toBeUndefined();
    expect(contextUsageOf([before, at(2, "status", { phase: "compacted" })])).toBeUndefined();
    // An approval-mode change leaves the context as it was.
    expect(contextUsageOf([before, rebind(2, SONNET, { ...SONNET, permissionMode: "plan" })])?.used).toBe(180_000);
    // And the next turn's reading is shown again.
    expect(contextUsageOf([before, at(2, "status", { phase: "compacted" }), usage(3, 30_000, 1_000_000)])?.used).toBe(30_000);
  });
});

 it("invalidates a Claude boundary reading after explicit compaction", () => {
   expect(contextUsageOf([usage(1, 90_000, 200_000), at(2, "status", { phase: "compact_boundary" })])).toBeUndefined();
 });
