import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CopyField } from "./CopyField.js";

afterEach(() => vi.unstubAllGlobals());

// Generating another invite code used to keep the previous code's "copied" beside the new one,
// which says the reader has something on their clipboard that they do not.
it("forgets that it copied when the value changes", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const { rerender } = render(<CopyField label="Invite code" value="AAAA-1111" />);

  await userEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("copied"));
  expect(writeText).toHaveBeenCalledWith("AAAA-1111");

  rerender(<CopyField label="Invite code" value="BBBB-2222" />);
  expect(screen.getByRole("status").textContent).toBe("");
});
