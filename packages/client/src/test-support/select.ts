/**
 * Picking an option out of a Radix `Select`, for component tests.
 *
 * `userEvent.selectOptions` does not apply here and never will: it drives a native `<select>`'s
 * `change` event, and a Radix select is a `button` that opens a listbox in a **portal on
 * `document.body`**. So the gesture is the reader's -- click the trigger, click the row -- which is
 * what the four suites that already had a private copy of this helper were doing. This is that
 * copy, once.
 *
 * Two details worth keeping:
 *
 * - The row is found by `role="option"` rather than by text, because the closed trigger displays
 *   the current value: a `findByText` matches the trigger *and* the menu entry the moment the two
 *   agree, and every call becomes ambiguous.
 * - `screen` rather than a `within(dialog)` scope, even for a select inside a dialog. The menu is
 *   not in the dialog's subtree, so scoping the query to it finds nothing.
 */
import { screen } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";

type User = ReturnType<typeof userEvent.setup>;

/** Open the select whose trigger is `trigger`, then click the option named `option`. */
export async function pickOption(
  user: User,
  trigger: HTMLElement,
  option: string | RegExp,
): Promise<void> {
  await user.click(trigger);
  await user.click(await screen.findByRole("option", { name: option }));
}

/** {@link pickOption}, addressing the trigger by its accessible name. */
export async function pickByLabel(
  user: User,
  label: string | RegExp,
  option: string | RegExp,
): Promise<void> {
  await pickOption(user, screen.getByLabelText(label), option);
}
