import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { BackgroundTasks } from "./BackgroundTasks.js";

/** #1387: the row that answers "is the image done yet?". */

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const GEN = "mcp__cadre__asset_studio__generate_image";

let seq = 0;
function ev(kind: string, data: unknown, ms = 0): SessionEventMsg {
  seq += 1;
  return { type: "session.event", sessionId: "s1", seq, ts: at(ms), event: { kind, data } } as SessionEventMsg;
}
function job(id: string, status: string, prompt: string, extra: Record<string, unknown> = {}): SessionEventMsg[] {
  const output = JSON.stringify([{ type: "text", text: JSON.stringify({ id, status, prompt, createdAt: at(0), startedAt: at(0), ...extra }) }]);
  return [ev("tool_call", { toolCallId: `c-${id}-${seq}`, name: GEN, input: {} }), ev("tool_result", { toolCallId: `c-${id}-${seq - 1}`, output, isError: false })];
}

function mount(events: SessionEventMsg[]) {
  const store = createSessionStore();
  const view = render(
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>
      <BackgroundTasks events={events} />
    </AppProvider>,
  );
  return { store, view };
}

describe("BackgroundTasks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 2 * 60_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("draws nothing when the chat has no background work", () => {
    mount([ev("assistant_text", { text: "hi" })]);
    expect(screen.queryByTestId("background-tasks")).toBeNull();
  });

  it("counts by status and lists each task with its status word, open from the start", () => {
    mount([
      ...job("a", "running", "a knight, idle pose"),
      ...job("b", "completed", "a castle tileset", { finishedAt: at(60_000) }),
      ...job("c", "failed", "a dragon", { error: { message: "provider said no" } }),
    ]);
    const row = screen.getByTestId("background-tasks");
    expect(row.querySelector("button")?.textContent).toContain("Background tasks: 1 failed · 1 running · 1 done");
    const items = [...row.querySelectorAll("[data-background-task]")];
    expect(items.map((li) => li.getAttribute("data-task-status"))).toEqual(["running", "done", "failed"]);
    expect(items[0]?.textContent).toContain("a knight, idle pose");
    expect(items[2]?.textContent).toContain("provider said no");
    fireEvent.click(row.querySelector("button")!);
    expect(row.querySelectorAll("[data-background-task]")).toHaveLength(0);
  });

  it("turns a running job into stuck as the clock passes the threshold from Settings", () => {
    const { store } = mount(job("a", "running", "a knight, idle pose"));
    expect(screen.getByTestId("background-tasks").querySelector("[data-task-status]")?.getAttribute("data-task-status")).toBe("running");
    act(() => { vi.advanceTimersByTime(8 * 60_000); });
    expect(screen.getByTestId("background-tasks").querySelector("[data-task-status]")?.getAttribute("data-task-status")).toBe("stuck");
    expect(screen.getByTestId("background-tasks").textContent).toContain("1 stuck");
    act(() => { store.getState().setStallMinutes(0); });
    expect(screen.getByTestId("background-tasks").querySelector("[data-task-status]")?.getAttribute("data-task-status")).toBe("running");
  });
});
