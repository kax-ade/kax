import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptView } from "./TranscriptView.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

describe("TranscriptView tool events", () => {
  it("renders a tool call name and expandable JSON input", () => {
    render(
      <TranscriptView
        events={[
          evt(0, "tool_call", {
            id: "tool-1",
            name: "Read",
            input: {
              file_path: "packages/client/src/App.tsx",
              start_line: 1,
              end_line: 220,
              reason:
                "Read the application shell and preserve the existing transcript rendering for every non-tool event kind.",
            },
          }),
        ]}
      />,
    );

    const summary = screen.getByText((content, element) => element?.tagName.toLowerCase() === "summary" && content.includes("Read"));
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);

    fireEvent.click(summary);

    expect(details.open).toBe(true);
    expect(screen.getByText(/file_path/)).toBeDefined();
    expect(screen.getByText(/packages\/client\/src\/App\.tsx/)).toBeDefined();
  });

  it("renders string and object tool results plus non-tool text", () => {
    render(
      <TranscriptView
        events={[
          evt(0, "assistant_text", { text: "plain assistant line" }),
          evt(1, "tool_result", { toolCallId: "tool-1", content: "AppShell renders the client frame." }),
          evt(2, "tool_result", { toolCallId: "tool-2", content: { ok: true, files: ["TranscriptView.tsx"] } }),
        ]}
      />,
    );

    expect(screen.getByText("plain assistant line")).toBeDefined();
    expect(screen.getByText("[ok] AppShell renders the client frame.")).toBeDefined();
    expect(screen.getByText(/"ok": true/)).toBeDefined();
    expect(screen.getByText(/TranscriptView\.tsx/)).toBeDefined();
  });
});
