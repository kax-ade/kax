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
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeDefined();
    expect(screen.getByText("body")).toBeDefined();
  });

  it("calls onClose when Radix requests close (Escape)", () => {
    const onClose = vi.fn();
    render(<Modal open title="Settings" onClose={onClose}><p>body</p></Modal>);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
