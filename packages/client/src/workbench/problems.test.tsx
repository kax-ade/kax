import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkbenchProblems } from "./WorkbenchProblems.js";
import {
  clearWorkbenchProblem,
  reportWorkbenchProblem,
  resetWorkbenchProblems,
  workbenchProblems,
} from "./problems.js";

describe("workbench problems", () => {
  beforeEach(() => {
    resetWorkbenchProblems();
    // Every report logs; the console line is the point (see `problems.ts`) but not the subject here.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetWorkbenchProblems();
  });

  it("keeps the reason, and replaces a failure that repeats instead of stacking it", () => {
    reportWorkbenchProblem("Could not open the diff view", new Error("no editor part"));
    reportWorkbenchProblem("Could not open the diff view", new Error("still no editor part"));
    reportWorkbenchProblem("The editor could not start", "a string throw");

    expect(workbenchProblems().map((problem) => [problem.what, problem.detail])).toEqual([
      ["Could not open the diff view", "still no editor part"],
      ["The editor could not start", "a string throw"],
    ]);
  });

  it("drops one problem without touching the others", () => {
    const id = reportWorkbenchProblem("Could not open the session", new Error("boom"));
    reportWorkbenchProblem("The editor could not start", new Error("chunk failed"));

    clearWorkbenchProblem(id);

    expect(workbenchProblems().map((problem) => problem.what)).toEqual(["The editor could not start"]);
  });

  it("renders nothing at all when nothing has failed", () => {
    const { container } = render(<WorkbenchProblems />);
    expect(container.firstChild).toBeNull();
  });

  it("shows what failed, why, and runs the retry it was given", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    render(<WorkbenchProblems />);

    // `act`, because this is a publish from outside React - which is exactly how the real reports
    // arrive (a rejected promise, not an event handler).
    act(() => {
      reportWorkbenchProblem("The editor could not start", new Error("failed to fetch dynamically imported module"), {
        retry,
        sticky: true,
      });
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The editor could not start");
    // The reason, verbatim: a card that says only "something went wrong" costs a bug report its one
    // piece of evidence.
    expect(alert.textContent).toContain("failed to fetch dynamically imported module");

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(retry).toHaveBeenCalledTimes(1);
    // Cleared on the way, so a retry that fails the same way re-reports rather than looking like
    // nothing happened.
    expect(workbenchProblems()).toEqual([]);
  });

  it("can be dismissed, retry or no retry", async () => {
    const user = userEvent.setup();
    render(<WorkbenchProblems />);
    act(() => {
      reportWorkbenchProblem("Session tabs are not following the editor", new Error("boom"), { sticky: true });
    });

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));

    expect(workbenchProblems()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers a reload only where a retry cannot help", async () => {
    render(<WorkbenchProblems />);

    act(() => { reportWorkbenchProblem("Could not open the session", new Error("boom")); });
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();

    act(() => { reportWorkbenchProblem("The editor could not start", new Error("boom"), { offerReload: true }); });
    expect(await screen.findByRole("button", { name: "Reload" })).not.toBeNull();
  });

  it("renders a labelled action button and invokes it without dismissing the card (#203 §F)", async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<WorkbenchProblems />);

    act(() => {
      reportWorkbenchProblem("This account was revoked on this device", "Sign in again.", {
        sticky: true,
        action: { label: "Sign in again", onAction },
      });
    });

    await user.click(await screen.findByRole("button", { name: "Sign in again" }));

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(workbenchProblems()).toHaveLength(1);
  });
});
