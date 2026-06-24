import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Modal } from "./Modal.js";

describe("Modal", () => {
  it("renders nothing when closed", () => {
    render(<Modal open={false} title="X" onClose={vi.fn()}><p>body</p></Modal>);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders a labelled dialog with children when open", () => {
    render(<Modal open title="Settings" onClose={vi.fn()}><p>body</p></Modal>);
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).toBeDefined();
    expect(screen.getByText("body")).toBeDefined();
  });

  it("closes on Escape and on backdrop click but not on card click", () => {
    const onClose = vi.fn();
    render(<Modal open title="Settings" onClose={onClose}><p>body</p></Modal>);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("body"));
    expect(onClose).toHaveBeenCalledTimes(1); // card click does not close

    const backdrop = screen.getByRole("dialog").parentElement!;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
