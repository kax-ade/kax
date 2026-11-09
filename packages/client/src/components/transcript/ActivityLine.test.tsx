/**
 * The stalled-step notice (#1396): when it appears, what it says, and what its buttons send.
 *
 * The clock is faked and pinned, and the events carry real timestamps relative to it, because the
 * whole feature is a comparison between the two.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ActivityLine } from "./ActivityLine.js";

const NOW = Date.parse("2026-10-21T19:30:00.000Z");
const MIN = 60_000;

function at(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts: string): SessionEventMsg {
  return { type: "session.event", sessionId: "s1", seq, ts, event: { kind, data } } as SessionEventMsg;
}

/** `sleep 900` started `minutesAgo` minutes ago, and nothing since. */
function sleeping(minutesAgo: number): SessionEventMsg[] {
  return [
    evt(1, "state_update", { state: "running" }, at(minutesAgo * MIN + 2_000)),
    evt(2, "tool_call", { toolCallId: "t-1", name: "Bash", input: { command: "sleep 900" } }, at(minutesAgo * MIN)),
  ];
}

function mount(events: SessionEventMsg[], options: { pty?: boolean; canStop?: boolean; stallMinutes?: number } = {}) {
  const store = createSessionStore();
  if (options.stallMinutes !== undefined) store.getState().setStallMinutes(options.stallMinutes);
  const controller = { interrupt: vi.fn(), sendInput: vi.fn(), flushQueued: vi.fn() };
  const view = render(
    <AppProvider value={{ store, controller: controller as unknown as Controller }}>
      <ActivityLine sessionId="s1" events={events} canStop={options.canStop ?? true} pty={options.pty ?? false} />
    </AppProvider>,
  );
  return { controller, view, store };
}

describe("ActivityLine's stalled-step notice (#1396)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("says nothing extra while the step is young", () => {
    mount(sleeping(0.5));
    expect(screen.queryByTestId("agent-no-progress")).toBeNull();
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
  });

  it("shows how long the step has made no progress once a minute has passed, before any notice", () => {
    mount(sleeping(3));
    expect(screen.getByTestId("agent-no-progress").textContent).toBe("no progress for 3 min");
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
  });

  it("names the step and offers Interrupt and continue past the threshold", () => {
    mount(sleeping(11));
    const notice = screen.getByTestId("agent-stalled");
    expect(notice.textContent).toContain("Running sleep… has made no progress for 11 min.");
    expect(screen.getByRole("button", { name: "Interrupt and continue" })).toBeDefined();
  });

  it("appears on its own when the clock crosses the threshold, with no new event", () => {
    mount(sleeping(9.9));
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByTestId("agent-stalled")).toBeDefined();
  });

  it("queues the continue prompt, and flushes it once the daemon reports it waiting", () => {
    const { controller, store } = mount(sleeping(11));
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Interrupt and continue" })); });
    expect(controller.sendInput).toHaveBeenCalledTimes(1);
    expect(controller.sendInput.mock.calls[0]![0]).toBe("s1");
    const prompt = controller.sendInput.mock.calls[0]![1] as string;
    expect(prompt).toMatch(/no progress for 11 minutes.*continue/is);
    expect(controller.interrupt).not.toHaveBeenCalled();
    // Not yet: until the daemon says the prompt is waiting, a flush could stop the wrong turn.
    expect(controller.flushQueued).not.toHaveBeenCalled();
    // Pressed once: it waits for the daemon rather than offering a second press.
    expect((screen.getByRole("button", { name: "Interrupting…" }) as HTMLButtonElement).disabled).toBe(true);
    act(() => {
      store.getState().setQueue("s1", [{ id: "q-1", userId: "u", name: "You", text: prompt, at: at(0) }]);
    });
    expect(controller.flushQueued).toHaveBeenCalledTimes(1);
    expect(controller.flushQueued).toHaveBeenCalledWith("s1");
    // Once: a later queue change is not a second flush.
    act(() => { store.getState().setQueue("s1", []); });
    expect(controller.flushQueued).toHaveBeenCalledTimes(1);
  });

  it("does not flush when the turn ended first and the prompt went straight through", () => {
    const { controller, store } = mount(sleeping(11));
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Interrupt and continue" })); });
    const prompt = controller.sendInput.mock.calls[0]![1] as string;
    act(() => {
      store.getState().applyEvent(evt(3, "state_update", { state: "idle", stopReason: "end_turn" }, at(0)));
      store.getState().applyEvent(evt(4, "user_message", { userId: "u", name: "You", text: prompt }, at(0)));
      store.getState().applyEvent(evt(5, "state_update", { state: "running" }, at(0)));
      store.getState().setQueue("s1", [{ id: "q-2", userId: "u", name: "You", text: prompt, at: at(0) }]);
    });
    expect(controller.flushQueued).not.toHaveBeenCalled();
  });

  it("offers the button again when nothing came back", () => {
    const { controller } = mount(sleeping(11));
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Interrupt and continue" })); });
    act(() => { vi.advanceTimersByTime(31_000); });
    expect((screen.getByRole("button", { name: "Interrupt and continue" }) as HTMLButtonElement).disabled).toBe(false);
    expect(controller.flushQueued).not.toHaveBeenCalled();
  });

  it("only interrupts a terminal-backed session, and says so", () => {
    const { controller } = mount(sleeping(11), { pty: true });
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Interrupt" })); });
    expect(controller.interrupt).toHaveBeenCalledWith("s1");
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(controller.flushQueued).not.toHaveBeenCalled();
  });

  it("Keep waiting snoozes for one more threshold", () => {
    mount(sleeping(11));
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Keep waiting" })); });
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
    act(() => { vi.advanceTimersByTime(10 * MIN); });
    expect(screen.getByTestId("agent-stalled")).toBeDefined();
  });

  it("names the finished call when the turn went quiet after it - the reported case", () => {
    mount([
      ...sleeping(41),
      evt(3, "tool_result", { toolCallId: "t-1", output: "" }, at(40 * MIN)),
    ]);
    expect(screen.getByTestId("agent-stalled").textContent)
      .toContain("Nothing has happened for 40 min since the Bash call finished.");
  });

  it("follows the threshold in Settings, and Never turns it off", () => {
    const first = mount(sleeping(6), { stallMinutes: 5 });
    expect(screen.getByTestId("agent-stalled")).toBeDefined();
    first.view.unmount();
    mount(sleeping(90), { stallMinutes: 0 });
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
  });

  it("never calls a turn waiting on a person stuck, nor offers the button to an observer", () => {
    const waiting = mount([evt(1, "state_update", { state: "requires_action" }, at(30 * MIN))]);
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
    expect(screen.queryByTestId("agent-no-progress")).toBeNull();
    waiting.view.unmount();
    mount(sleeping(30), { canStop: false });
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
  });

  it("treats any newer event as progress", () => {
    mount([...sleeping(30), evt(3, "status", { phase: "thinking_tokens" }, at(2 * MIN))]);
    expect(screen.queryByTestId("agent-stalled")).toBeNull();
  });
});
