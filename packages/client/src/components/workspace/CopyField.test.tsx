import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CopyField } from "./CopyField.js";

// `navigator.clipboard` is replaced per case and put back exactly as it was, absent included.
let original: PropertyDescriptor | undefined;
beforeEach(() => { original = Object.getOwnPropertyDescriptor(navigator, "clipboard"); });
afterEach(() => {
  if (original) Object.defineProperty(navigator, "clipboard", original);
  else Reflect.deleteProperty(navigator, "clipboard");
});
function fakeClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

// Generating another invite code used to keep the previous code's "copied" beside the new one,
// which says the reader has something on their clipboard that they do not.
it("forgets that it copied when the value changes", async () => {
  const writeText = vi.fn(async () => {});
  fakeClipboard(writeText);
  const { rerender } = render(<CopyField label="Invite code" value="AAAA-1111" />);

  await userEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("copied"));
  expect(writeText).toHaveBeenCalledWith("AAAA-1111");

  rerender(<CopyField label="Invite code" value="BBBB-2222" />);
  expect(screen.getByRole("status").textContent).toBe("");
});

// And a write still in flight for the old value must not land its "copied" on the new one.
it("does not report a copy of the old value against the new one", async () => {
  let finish!: () => void;
  fakeClipboard(() => new Promise<void>((resolve) => { finish = resolve; }));
  const { rerender } = render(<CopyField label="Invite code" value="AAAA-1111" />);

  await userEvent.click(screen.getByRole("button"));
  rerender(<CopyField label="Invite code" value="BBBB-2222" />);
  await act(async () => { finish(); });

  expect(screen.getByRole("status").textContent).toBe("");
});
