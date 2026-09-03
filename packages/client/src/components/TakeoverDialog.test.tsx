import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { TakeoverDialog } from "./TakeoverDialog.js";

function show(over: Partial<Parameters<typeof TakeoverDialog>[0]> = {}) {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  render(
    <TakeoverDialog
      open
      process="Process 4821, working in /x, is running it."
      caveat="Taking over asks process 4821 to finish what it is writing and exit."
      confirmLabel="Take over (stops process 4821)"
      onConfirm={onConfirm}
      onClose={onClose}
      {...over}
    />,
  );
  return { onConfirm, onClose };
}

describe("TakeoverDialog", () => {
  it("names the process and the caveat, and confirms with the label it was given", () => {
    const { onConfirm, onClose } = show();
    const dialog = screen.getByRole("dialog", { name: "Take over this conversation?" });
    expect(dialog.textContent).toMatch(/process 4821, working in \/x/i);
    expect(dialog.textContent).toMatch(/finish what it is writing/i);
    fireEvent.click(screen.getByRole("button", { name: "Take over (stops process 4821)" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  /**
   * Cancel takes focus on open. The dialog exists because the reader pressed something one tick
   * ago, and the answer that ends nothing is the one a stray Enter should land on - the same rule
   * `TakeKeyboardConfirm` follows for the other take-over.
   */
  it("cancels without confirming, and focus starts on Cancel", () => {
    const { onConfirm, onClose } = show();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("renders nothing while closed", () => {
    show({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
