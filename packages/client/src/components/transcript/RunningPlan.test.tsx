import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { RunningPlan } from "./RunningPlan.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return {
    type: "session.event",
    sessionId: "s-1",
    seq,
    ts: `2026-12-10T12:00:${String(seq).padStart(2, "0")}Z`,
    event: { kind, data },
  };
}

const PLAN_EVENTS: SessionEventMsg[] = [
  evt(1, "user_message", { text: "Show the live plan" }),
  evt(2, "plan", {
    entries: [
      { content: "Inspect adapter events", status: "completed", priority: "medium" },
      { content: "Render live checklist", status: "in_progress", priority: "medium" },
      { content: "Verify with tests", status: "pending", priority: "medium" },
    ],
  }),
];

describe("RunningPlan", () => {
  it("draws nothing when the session is not actively running", () => {
    render(<RunningPlan events={PLAN_EVENTS} active={false} />);
    expect(screen.queryByTestId("running-plan")).toBeNull();
  });

  it("draws nothing when there is no plan or only a completed plan from an earlier turn", () => {
    const { rerender } = render(<RunningPlan events={[evt(1, "user_message", { text: "hello" })]} active />);
    expect(screen.queryByTestId("running-plan")).toBeNull();

    rerender(
      <RunningPlan
        active
        events={[
          evt(1, "user_message", { text: "turn 1" }),
          evt(2, "plan", { entries: [{ content: "Done step", status: "completed", priority: "medium" }] }),
          evt(3, "user_message", { text: "turn 2" }),
        ]}
      />,
    );
    expect(screen.queryByTestId("running-plan")).toBeNull();
  });

  it("renders the checklist open by default with progress, statuses, and current-step marker", () => {
    render(<RunningPlan events={PLAN_EVENTS} active />);
    const root = screen.getByTestId("running-plan");
    expect(root.getAttribute("data-plan-done")).toBe("1");
    expect(root.getAttribute("data-plan-count")).toBe("3");

    const toggle = screen.getByTestId("running-plan-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBeTruthy();
    expect(toggle.textContent).toContain("Plan 1/3");

    const items = screen.getAllByTestId("running-plan-item");
    expect(items.map((el) => el.getAttribute("data-status"))).toEqual(["completed", "in_progress", "pending"]);
    expect(items[0]?.textContent).toContain("Inspect adapter events");
    expect(items[1]?.getAttribute("aria-current")).toBe("step");
    expect(items[1]?.textContent).toContain("Render live checklist");
    expect(items[2]?.textContent).toContain("Verify with tests");
  });

  it("collapses on click, surfaces the current step inline, and drops aria-controls", () => {
    render(<RunningPlan events={PLAN_EVENTS} active />);
    const toggle = screen.getByTestId("running-plan-toggle");
    expect(screen.queryByTestId("running-plan-current")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBeNull();
    expect(screen.queryByTestId("running-plan-list")).toBeNull();
    expect(screen.getByTestId("running-plan-current").textContent).toBe("Render live checklist");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTestId("running-plan-item")).toHaveLength(3);
  });

  it("renders directly from unpromoted Antigravity update_steps tool calls", () => {
    render(
      <RunningPlan
        active
        events={[
          evt(1, "user_message", { text: "Run agy plan" }),
          evt(2, "tool_call", {
            toolCallId: "agy-2",
            name: "update_steps",
            input: {
              steps: [
                { title: "Read source", status: "done" },
                { title: "Patch UI", status: "in_progress" },
              ],
            },
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("running-plan-toggle").textContent).toContain("Plan 1/2");
    expect(screen.getAllByTestId("running-plan-item").map((el) => el.getAttribute("data-status"))).toEqual([
      "completed",
      "in_progress",
    ]);
  });
});
