import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EffortPicker } from "./EffortPicker.js";

/**
 * The effort pill offers only what the CLI reported. With nothing reported it has nothing to offer —
 * unless a level was picked earlier, which it must still show and let a person clear.
 */
describe("EffortPicker", () => {
  beforeEach(() => { vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} })); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const pill = () => screen.queryByTestId("effort");

  it("cancels and clears sparks when reduced motion is enabled while open", async () => {
    const listeners = new Set<() => void>();
    const media = {
      matches: false,
      addEventListener(_event: string, listener: () => void) { listeners.add(listener); },
      removeEventListener(_event: string, listener: () => void) { listeners.delete(listener); },
    };
    vi.stubGlobal("matchMedia", () => media);
    vi.stubGlobal("requestAnimationFrame", () => 9);
    const cancel = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const context = { clearRect: vi.fn() };
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    render(<EffortPicker vendor="claude" model={{ efforts: ["high"] }} value="high" testId="effort" onChange={() => {}} />);
    fireEvent.click(pill()!);
    await screen.findByRole("slider");
    act(() => { media.matches = true; for (const listener of listeners) listener(); });
    expect(cancel).toHaveBeenCalledWith(9);
    expect(context.clearRect).toHaveBeenCalled();
    getContext.mockRestore();
  });

  it("can explicitly pick the model default even when it is the only level", async () => {
    const onChange = vi.fn();
    render(<EffortPicker vendor="codex" model={{ efforts: ["high"], defaultEffort: "high" }} value={undefined} testId="effort" onChange={onChange} />);
    fireEvent.click(pill()!);
    const dial = await screen.findByRole("slider");
    fireEvent.keyDown(dial, { key: "End" });
    expect(onChange).toHaveBeenCalledWith("high");
  });

  it("opens a keyboard-accessible dial with only reported levels", async () => {
    const onChange = vi.fn();
    render(<EffortPicker vendor="codex" model={{ efforts: ["low", "high", "xhigh"], defaultEffort: "high" }} value={undefined} testId="effort" onChange={onChange} />);
    fireEvent.click(pill()!);
    const dial = await screen.findByRole("slider");
    expect(dial.getAttribute("aria-valuetext")).toBe("High");
    expect(dial.getAttribute("aria-valuemax")).toBe("2");
    fireEvent.keyDown(dial, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("xhigh");
    fireEvent.keyDown(dial, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("low");
  });

  it("resets a stale choice even when no levels are reported", async () => {
    const onChange = vi.fn();
    render(<EffortPicker vendor="codex" model={{ efforts: [] }} value="max" testId="effort" onChange={onChange} />);
    fireEvent.click(pill()!);
    const reset = await screen.findByRole("button", { name: "Reset to default" });
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(reset);
    expect(onChange).toHaveBeenCalledWith("default");
  });

  it("shows the CLI's levels", () => {
    render(<EffortPicker vendor="claude" model={{ efforts: ["low", "max"] }} value={undefined} testId="effort" onChange={() => {}} />);
    expect(pill()).not.toBeNull();
  });

  it("hides itself when nothing was reported and nothing was picked", () => {
    render(<EffortPicker vendor="codex" model={undefined} value={undefined} testId="effort" onChange={() => {}} />);
    expect(pill()).toBeNull();
  });

  it("keeps a level picked earlier on screen, so it can be cleared", () => {
    render(<EffortPicker vendor="codex" model={undefined} value="high" testId="effort" onChange={() => {}} />);
    expect(pill()?.textContent).toContain("High");
  });
});


it.each(["claude", "codex"] as const)("uses the catalog default for %s and resets to the actual level", async (vendor) => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const onChange = vi.fn();
  render(<EffortPicker vendor={vendor} model={{ efforts: ["low", "high"], defaultEffort: "high" }} value="low" testId="effort" onChange={onChange} />);
  fireEvent.click(screen.getByTestId("effort"));
  fireEvent.click(await screen.findByRole("button", { name: "Reset to default" }));
  expect(onChange).toHaveBeenCalledWith("high");
  expect(screen.getByRole("slider").getAttribute("aria-valuemax")).toBe("1");
  vi.unstubAllGlobals();
});

it("shares the leftmost position with implicit Default while keeping the lowest effort selectable", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const onChange = vi.fn();
  const view = render(<EffortPicker vendor="codex" model={{ efforts: ["low", "high"] }} value={undefined} testId="effort" onChange={onChange} />);
  fireEvent.click(screen.getByTestId("effort"));
  const dial = await screen.findByRole("slider");
  expect(dial.getAttribute("aria-valuetext")).toBe("Default");
  expect(document.querySelector('[data-effort-stop="default"]')).toBeNull();
  expect(document.querySelector(".effort-thumb")?.getAttribute("style")).toBe(document.querySelector('[data-effort-stop="low"]')?.getAttribute("style"));
  fireEvent.keyDown(dial, { key: "ArrowRight" });
  expect(onChange).toHaveBeenLastCalledWith("low");
  view.rerender(<EffortPicker vendor="codex" model={{ efforts: ["low", "high"] }} value="high" testId="effort" onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
  expect(onChange).toHaveBeenLastCalledWith("default");
  vi.unstubAllGlobals();
});
