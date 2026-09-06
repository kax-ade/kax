import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { ShellPanel } from "./ShellPanel.js";

/**
 * The pane a background shell opens in (`docs/superpowers/specs/2026-09-07-claude-shells-design.md`
 * §2.6). The row comes off the parent's transcript; the text comes from `readOutput`, injected here
 * so the test measures the pane's polling and not the controller's wire.
 */

const controller = { openSession: vi.fn() } as unknown as Controller;

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-parent", seq, ts: `2026-09-07T10:00:${String(seq).padStart(2, "0")}Z`, event: { kind, data } };
}

const START: SessionEventMsg[] = [
  evt(0, "user_message", { text: "run it" }),
  evt(1, "tool_call", { toolCallId: "toolu_b", name: "Bash", input: { command: "pnpm test 2>&1", description: "Run the suite", run_in_background: true } }),
  evt(2, "tool_result", { toolCallId: "toolu_b", output: "Command running in background with ID: bn0zrmlgx.", backgroundTaskId: "bn0zrmlgx" }),
];
const END = evt(3, "status", { phase: "task_notification", detail: "…", task: { taskId: "bn0zrmlgx", toolUseId: "toolu_b", status: "completed", summary: 'Background command "Run the suite" completed (exit code 0)' } });

function store(events: SessionEventMsg[]) {
  const s = createSessionStore();
  s.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-parent", change: "created",
    summary: { sessionId: "s-parent", machineId: "m-1", vendor: "claude", cwd: "/repo", name: "The parent chat", status: "running", startedAt: "2026-09-07T10:00:00Z", lastSeq: 0, state: "alive" },
  });
  for (const event of events) s.getState().applyEvent(event);
  return s;
}

/** A fake daemon file: each read returns what was appended since `offset`, as the real one does. */
function fakeOutput(initial: string) {
  let content = initial;
  const read = vi.fn(async (_sessionId: string, _taskId: string, offset?: number) => {
    const from = offset ?? 0;
    return { text: content.slice(from), offset: content.length, size: content.length };
  });
  return { read, append: (more: string) => { content += more; } };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ShellPanel", () => {
  it("shows the row's label, command and status, and the tail of the output", async () => {
    const file = fakeOutput("compiling…\n");
    render(
      <AppProvider value={{ store: store(START), controller }}>
        <ShellPanel sessionId="s-parent" taskId="bn0zrmlgx" readOutput={file.read} pollMs={50} />
      </AppProvider>,
    );
    expect(screen.getByTestId("shell-label").textContent).toBe("Run the suite");
    expect(screen.getByTestId("shell-panel").textContent).toContain("pnpm test 2>&1");
    expect(screen.getByTestId("shell-status").textContent).toContain("running");
    await waitFor(() => expect(screen.getByTestId("shell-log").textContent).toBe("compiling…\n"));
    // The first read asks for the tail (no offset); the reply's offset is what the next read carries.
    expect(file.read.mock.calls[0]![2]).toBeUndefined();
    // The read-only sentence names the parent and focuses it.
    fireEvent.click(screen.getByTestId("shell-read-only").querySelector("button")!);
    expect(controller.openSession).toHaveBeenCalledWith("s-parent");
  });

  it("polls while the row is running, appending only what was added, and stops once it has ended", async () => {
    const file = fakeOutput("a\n");
    const s = store(START);
    render(
      <AppProvider value={{ store: s, controller }}>
        <ShellPanel sessionId="s-parent" taskId="bn0zrmlgx" readOutput={file.read} pollMs={20} />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("shell-log").textContent).toBe("a\n"));
    file.append("b\n");
    await waitFor(() => expect(screen.getByTestId("shell-log").textContent).toBe("a\nb\n"));
    expect(file.read.mock.calls.at(-1)![2]).toBe(2);

    // The notification lands: the row ends, the pane reads once more for what the last poll missed,
    // then asks no more.
    file.append("done\n");
    act(() => s.getState().applyEvent(END));
    await waitFor(() => expect(screen.getByTestId("shell-status").textContent).toContain("exit code 0"));
    await waitFor(() => expect(screen.getByTestId("shell-log").textContent).toBe("a\nb\ndone\n"));
    const calls = file.read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(file.read.mock.calls.length).toBe(calls);
  });

  /**
   * **The production path must poll at `pollMs`, not per render.** With the controller's own
   * `readTaskOutput` (no injected reader), every `setLog` re-renders the pane; if the read callback
   * is rebuilt per render the effect restarts and reads again at once, stacking requests and
   * polling as fast as replies arrive. (Raised by an independent review.)
   */
  it("polls once per interval through the controller, however often it re-renders", async () => {
    let content = "tick\n";
    const readTaskOutput = vi.fn(async (_s: string, _t: string, offset?: number) => {
      const from = offset ?? 0;
      // Every read returns something new, so every read causes a re-render.
      content += "more\n";
      return { text: content.slice(from), offset: content.length, size: content.length };
    });
    const live = { ...controller, readTaskOutput } as unknown as Controller;
    const s = store(START);
    render(
      <AppProvider value={{ store: s, controller: live }}>
        <ShellPanel sessionId="s-parent" taskId="bn0zrmlgx" pollMs={60} />
      </AppProvider>,
    );
    await waitFor(() => expect(readTaskOutput).toHaveBeenCalledTimes(1));
    // A parent transcript event re-renders the pane too.
    act(() => s.getState().applyEvent(evt(9, "assistant_text", { text: "meanwhile" })));
    await new Promise((resolve) => setTimeout(resolve, 200));
    // ~200 ms at 60 ms per poll is at most four reads (plus the first); a per-render loop makes dozens.
    expect(readTaskOutput.mock.calls.length).toBeLessThanOrEqual(5);
    expect(readTaskOutput.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("says when the machine cannot read the file, and keeps the header", async () => {
    const read = vi.fn(async () => { throw new Error("not found"); });
    render(
      <AppProvider value={{ store: store([...START, END]), controller }}>
        <ShellPanel sessionId="s-parent" taskId="bn0zrmlgx" readOutput={read} />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("shell-unavailable").textContent).toContain("not found"));
    expect(screen.getByTestId("shell-label").textContent).toBe("Run the suite");
    // A finished row is read exactly once.
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("explains a task the transcript no longer describes", async () => {
    const file = fakeOutput("orphaned output\n");
    render(
      <AppProvider value={{ store: store([]), controller }}>
        <ShellPanel sessionId="s-parent" taskId="zz9" readOutput={file.read} />
      </AppProvider>,
    );
    expect(screen.getByTestId("shell-panel").textContent).toContain("not in the chat's transcript");
    // Still worth reading: the file may well exist.
    await waitFor(() => expect(screen.getByTestId("shell-log").textContent).toBe("orphaned output\n"));
  });
});
