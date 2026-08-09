import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { ReadOnlyTranscript, TranscriptComposer, TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

function mount(events: SessionEventMsg[], props: { onSend?: (text: string) => void; disabled?: boolean } = {}) {
  return render(
    <TranscriptRuntimeProvider events={events} sessionId="s-1" {...props}>
      <TranscriptThread />
      <TranscriptComposer />
    </TranscriptRuntimeProvider>,
  );
}

describe("transcript rendering", () => {
  it("renders assistant text and tool calls", () => {
    mount([evt(0, "assistant_text", { text: "hello world" }), evt(1, "tool_call", { name: "Bash" })]);
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByText(/\[tool\] Bash/)).toBeDefined();
  });

  /**
   * The mirror normalizers put a model's thinking, a compaction summary and a local command's
   * stdout in `status.detail`. Rendering only `phase` dropped every one of them - present on the
   * wire, invisible on screen - which reads as the transcript having lost the reasoning.
   */
  it("renders a status detail rather than dropping it", () => {
    mount([evt(0, "status", { phase: "thinking", detail: "weighing two designs" })]);
    expect(screen.getByText(/weighing two designs/)).toBeDefined();
  });

  it("folds a long status detail into a disclosure instead of flooding the log", () => {
    const long = "x".repeat(400);
    const { container } = mount([evt(0, "status", { phase: "thinking", detail: long })]);
    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getByText(/\[status\] thinking/)).toBeDefined();
  });

  it("still renders a status with no detail", () => {
    mount([evt(0, "status", { phase: "session started" })]);
    expect(screen.getByText("[status] session started")).toBeDefined();
  });

  it("renders the raw line for transcript_line fallback events", () => {
    mount([evt(0, "transcript_line", { raw: "some raw line" })]);
    expect(screen.getByText("some raw line")).toBeDefined();
  });

  /**
   * Every `data-*` part needs a renderer or it renders as literally nothing, so this asserts one
   * per converter part type rather than trusting the map.
   */
  it("renders a component for every data part the converter emits", () => {
    mount([
      evt(0, "status", { phase: "session started" }),
      evt(1, "transcript_line", { text: "raw tail line" }),
      evt(2, "error", { message: "boom" }),
      evt(3, "permission_request", { requestId: "r-1", tool: "Bash" }),
      evt(4, "approval_resolved", { requestId: "r-1", userId: "u-1", name: "Ada", decision: "allow" }),
    ]);
    expect(screen.getByText("[status] session started")).toBeDefined();
    expect(screen.getByText("raw tail line")).toBeDefined();
    expect(screen.getByText("[error] boom")).toBeDefined();
    expect(screen.getByText("[permission] Bash")).toBeDefined();
    expect(screen.getByText("Ada approved: r-1")).toBeDefined();
  });

  it("attributes a user message to its author from metadata.custom", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })]);
    expect(screen.getByText("Grace: ship it")).toBeDefined();
  });

  it("folds a tool result onto its call and expands the payload", () => {
    mount([
      evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "src/App.tsx" } }),
      evt(1, "tool_result", { toolCallId: "t-1", output: { ok: true } }),
    ]);

    const summary = screen.getByText((content, element) => element?.tagName.toLowerCase() === "summary" && content.includes("Read"));
    fireEvent.click(summary);
    expect(screen.getByText(/file_path/)).toBeDefined();
    expect(screen.getByText(/"ok": true/)).toBeDefined();
  });

  it("renders an orphaned tool result without inventing a call line", () => {
    mount([evt(0, "tool_result", { toolCallId: "t-missing", output: "stranded output" })]);
    expect(screen.getByText("[ok] stranded output")).toBeDefined();
    expect(screen.queryByText(/\[tool\]/)).toBeNull();
  });
});

describe("transcript composer", () => {
  // `ComposerRuntimeCore.send` awaits its (empty) attachment tasks before calling `onNew`, so the
  // send lands a microtask later even with no attachments configured.
  it("submits trimmed text on Enter and clears the input", async () => {
    const onSend = vi.fn();
    mount([], { onSend });
    const box = screen.getByPlaceholderText<HTMLTextAreaElement>("Type a message...");
    fireEvent.change(box, { target: { value: "  hi  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("hi"));
    expect(box.value).toBe("");
  });

  it("disables the input when the session cannot take input", () => {
    mount([], { onSend: vi.fn(), disabled: true });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  });

  it("leaves the input enabled for a session that can take input", () => {
    mount([], { onSend: vi.fn() });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(false);
  });

  it("shows a read-only note and a disabled input when marked read-only", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" disabled>
        <TranscriptComposer readOnly />
      </TranscriptRuntimeProvider>,
    );
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
    expect(screen.getByText(/read-only/i)).toBeDefined();
  });
});

describe("read-only transcript", () => {
  it("renders events with no composer at all", () => {
    render(<ReadOnlyTranscript events={[evt(0, "assistant_text", { text: "archived hello" })]} sessionId="s-1" />);
    expect(screen.getByText("archived hello")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
