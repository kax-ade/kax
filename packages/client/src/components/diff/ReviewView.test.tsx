import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachinePermission, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { seedSession, seedTranscript, type SeedTranscriptEvent } from "../../scenarios/seed.js";
import { resetReviewTargets, setReviewTarget } from "../../diff/reviewTarget.js";
import { resolveScope, ReviewView } from "./ReviewView.js";
import { sessionEdits } from "../../diff/fileEdits.js";

const summary = (sessionId: string, machineId = "m-1"): SessionSummary =>
  ({ sessionId, machineId, vendor: "claude-code", cwd: "/repo", name: sessionId, state: "alive", lastSeq: 0 }) as unknown as SessionSummary;

const edit = (id: string, file: string, oldString: string, newString: string): SeedTranscriptEvent[] => [
  { kind: "tool_call", data: { toolCallId: id, name: "Edit", input: { file_path: file, old_string: oldString, new_string: newString } } },
  { kind: "tool_result", data: { toolCallId: id, output: "ok", isError: false } },
];

const controller = () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as Controller & { attach: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };

function setup(options: { access?: MachinePermission; extra?: SeedTranscriptEvent[] } = {}) {
  const store = createSessionStore();
  const ctl = controller();
  seedSession(store, summary("s-a"));
  seedSession(store, summary("s-b"));
  seedTranscript(store, "s-a", [
    { kind: "user_message", data: { text: "first ask" } },
    ...edit("e1", "/repo/src/one.ts", "a", "b"),
    { kind: "user_message", data: { text: "second ask" } },
    ...edit("e2", "/repo/src/two.ts", "x\ny", "x\nY\nZ"),
    ...edit("e3", "/repo/src/three.ts", "q", "r"),
    ...(options.extra ?? []),
  ]);
  seedTranscript(store, "s-b", [{ kind: "user_message", data: { text: "other" } }, ...edit("b1", "/repo/secret.ts", "s", "t")]);
  if (options.access) store.setState({ machineAccess: new Map([["m-1", options.access]]) });
  const view = render(
    <AppProvider value={{ store, controller: ctl }}>
      <ReviewView sessionId="s-a" />
    </AppProvider>,
  );
  return { store, view, ctl };
}

const files = () => [...document.querySelectorAll("[data-review-file]")].map((el) => el.getAttribute("data-review-file"));
const counts = () => document.querySelector("[data-review-view] > div [data-diff-counts]")?.getAttribute("data-diff-counts");

beforeEach(() => resetReviewTargets());
afterEach(() => resetReviewTargets());

describe("ReviewView", () => {
  it("opens on the last turn that edited files, with its totals and paths relative to the session", () => {
    setup();
    expect(files()).toEqual(["/repo/src/two.ts", "/repo/src/three.ts"]);
    expect(counts()).toBe("+3 -2");
    expect(screen.getByRole("button", { name: /Which edits to review/ }).textContent).toContain("Last turn");
    // The folder is muted and the name emphasised, relative to the session's cwd.
    expect(document.querySelector('[data-review-file="/repo/src/two.ts"] button')?.textContent).toContain("src/two.ts");
  });

  it("shows an earlier turn, the whole session, or one tool call when asked", () => {
    setup();
    act(() => setReviewTarget("s-a", { scope: { kind: "turn", key: "e1" } }));
    expect(files()).toEqual(["/repo/src/one.ts"]);
    expect(screen.getByRole("button", { name: /Which edits to review/ }).textContent).toContain("Turn 1");
    act(() => setReviewTarget("s-a", { scope: { kind: "session" } }));
    expect(files()).toEqual(["/repo/src/one.ts", "/repo/src/two.ts", "/repo/src/three.ts"]);
    act(() => setReviewTarget("s-a", { scope: { kind: "tool", toolCallId: "e3" } }));
    expect(files()).toEqual(["/repo/src/three.ts"]);
  });

  it("groups the Changes scope menu like the desktop review", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: /Which edits to review/ }));
    expect(screen.getByText("Turns")).toBeDefined();
    expect(screen.getByText("Uncommitted")).toBeDefined();
    expect(screen.getByText("Staged")).toBeDefined();
    expect(screen.getByText("Unstaged")).toBeDefined();
    expect(screen.getByText("Committed")).toBeDefined();
    expect(screen.getByText("Branch")).toBeDefined();
  });

  it("never shows another session's edits, whatever it is asked for", () => {
    setup();
    act(() => setReviewTarget("s-a", { scope: { kind: "tool", toolCallId: "b1" } }));
    expect(files()).toEqual([]);
    act(() => setReviewTarget("s-a", { scope: { kind: "turn", key: "b1" } }));
    // An unknown turn falls back to the last one - of this session.
    expect(files()).toEqual(["/repo/src/two.ts", "/repo/src/three.ts"]);
    act(() => setReviewTarget("s-a", { scope: { kind: "session" } }));
    expect(files()).not.toContain("/repo/secret.ts");
    expect(document.body.textContent).not.toContain("secret");
  });

  it("shows the diffs to a viewer with read-only access to a shared machine", () => {
    setup({ access: "read" });
    expect(files()).toEqual(["/repo/src/two.ts", "/repo/src/three.ts"]);
    expect(document.querySelectorAll('[data-diff-line="add"]').length).toBe(3);
  });

  it("scrolls its own file list to the requested file, expanding it if it was collapsed", () => {
    setup();
    const list = document.querySelector<HTMLElement>("[data-review-files]")!;
    const scrolled: number[] = [];
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => 0, set: (v: number) => scrolled.push(v) });
    const three = document.querySelector<HTMLElement>('[data-review-file="/repo/src/three.ts"]')!;
    Object.defineProperty(three, "offsetTop", { configurable: true, get: () => 240 });
    fireEvent.click(within(three).getAllByRole("button")[0]!);
    expect(three.querySelector("[data-diff-block]")).toBeNull();
    const intoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    act(() => setReviewTarget("s-a", { scope: { kind: "last" }, path: "/repo/src/three.ts" }));
    expect(scrolled).toEqual([240]);
    expect(three.querySelector("[data-diff-block]")).not.toBeNull();
    // The same file asked for again scrolls again.
    act(() => setReviewTarget("s-a", { scope: { kind: "last" }, path: "/repo/src/three.ts" }));
    expect(scrolled).toEqual([240, 240]);
    // Never the ancestors: in the workbench that moved the whole window.
    expect(intoView).not.toHaveBeenCalled();
    intoView.mockRestore();
  });

  it("says so when nothing has been edited", () => {
    const store = createSessionStore();
    seedSession(store, summary("s-empty"));
    render(
      <AppProvider value={{ store, controller: controller() }}>
        <ReviewView sessionId="s-empty" />
      </AppProvider>,
    );
    expect(screen.getByText(/No file edits here yet/)).toBeTruthy();
  });

  it("keeps its session attached for as long as it is open", () => {
    const { view, ctl } = setup();
    expect(ctl.attach).toHaveBeenCalledWith("s-a");
    expect(ctl.detach).not.toHaveBeenCalled();
    view.unmount();
    expect(ctl.detach).toHaveBeenCalledWith("s-a");
  });

  it("says when a tool call's edits were not applied", () => {
    setup({ extra: [{ kind: "tool_call", data: { toolCallId: "p1", name: "Edit", input: { file_path: "/repo/p.ts", old_string: "a", new_string: "b" } } }] });
    act(() => setReviewTarget("s-a", { scope: { kind: "tool", toolCallId: "p1" } }));
    expect(screen.getByRole("status").textContent).toMatch(/has not finished/);
    act(() => setReviewTarget("s-a", { scope: { kind: "tool", toolCallId: "e3" } }));
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("resolveScope", () => {
  it("aggregates the whole session in the order the edits ran, so a rename swap keeps both files", () => {
    let seq = 0;
    const ev = (kind: string, data: unknown) => ({ type: "session.event", sessionId: "s", seq: seq++, ts: "2026-09-28T00:00:00.000Z", event: { kind, data } }) as never;
    const patch = ["*** Begin Patch", "*** Update File: a", "*** Move to: tmp", "*** Update File: b", "*** Move to: a", "*** Update File: tmp", "*** Move to: b", "*** End Patch"].join("\n");
    const edits = sessionEdits([ev("user_message", { text: "swap" }), ev("tool_call", { toolCallId: "c1", name: "apply_patch", input: { input: patch } }), ev("tool_result", { toolCallId: "c1", output: "ok" })]);
    const turn = resolveScope(edits, { kind: "last" }).files.map((f) => [f.path, f.oldPath]);
    expect(turn).toEqual([["a", "b"], ["b", "a"]]);
    expect(resolveScope(edits, { kind: "session" }).files.map((f) => [f.path, f.oldPath])).toEqual(turn);
  });
});
