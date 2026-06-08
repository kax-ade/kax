import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptView } from "./TranscriptView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { MessageInput } from "./MessageInput.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

describe("TranscriptView", () => {
  it("renders assistant text and tool calls by kind", () => {
    render(
      <TranscriptView
        events={[
          evt(0, "assistant_text", { text: "hello world" }),
          evt(1, "tool_call", { name: "Bash" }),
        ]}
      />,
    );
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByText(/Bash/)).toBeDefined();
  });
});

describe("PermissionPrompt", () => {
  it("fires onDecide with allow/deny", () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
    fireEvent.click(screen.getByText("Allow"));
    expect(onDecide).toHaveBeenCalledWith("r-1", "allow");
    fireEvent.click(screen.getByText("Deny"));
    expect(onDecide).toHaveBeenCalledWith("r-1", "deny");
  });
});

describe("MessageInput", () => {
  it("submits trimmed text and clears", () => {
    const onSend = vi.fn();
    render(<MessageInput onSend={onSend} disabled={false} />);
    const box = screen.getByPlaceholderText<HTMLInputElement>("Type a message…");
    fireEvent.change(box, { target: { value: "  hi  " } });
    fireEvent.submit(box.closest("form")!);
    expect(onSend).toHaveBeenCalledWith("hi");
    expect(box.value).toBe("");
  });
});
