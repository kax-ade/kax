import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DockTab } from "./DockTab.js";

import type { IDockviewPanelHeaderProps } from "dockview";

// Minimal fake of dockview's IDockviewPanelHeaderProps for headless testing.
function makeProps(dirty: boolean, close = vi.fn()): IDockviewPanelHeaderProps {
  return { api: { id: "file:/p/a.ts", title: "a.ts", close }, params: { dirty }, containerApi: {} } as unknown as IDockviewPanelHeaderProps;
}

describe("DockTab", () => {
  it("renders the panel title and closes a clean tab without confirming", () => {
    const close = vi.fn();
    render(<DockTab {...makeProps(false, close)} />);
    expect(screen.getByText("a.ts")).toBeDefined();
    fireEvent.click(screen.getByLabelText("close a.ts"));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("confirms before closing a dirty tab and aborts on cancel", () => {
    const close = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<DockTab {...makeProps(true, close)} />);
    fireEvent.click(screen.getByLabelText("close a.ts"));
    expect(confirmSpy).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByLabelText("close a.ts"));
    expect(close).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  });

  it("forwards dockview's pointer handlers to the tab root so tab drag works", () => {
    const onPointerDown = vi.fn();
    // dockview passes onPointerDown/Up/Leave (its drag trigger) as props; the tab must forward them.
    render(<DockTab {...makeProps(false)} onPointerDown={onPointerDown} />);
    fireEvent.pointerDown(screen.getByText("a.ts").parentElement as HTMLElement);
    expect(onPointerDown).toHaveBeenCalled();
  });
});
