import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.js";

// Bounded like the dialog, the menus and the select: a tall popover (a large project's folders, a
// long roster) scrolls inside the window instead of running off it.
it("bounds a popover to the available height and scrolls inside it", () => {
  render(
    <Popover open>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent aria-label="panel">content</PopoverContent>
    </Popover>,
  );
  const panel = screen.getByLabelText("panel");
  expect(panel.className).toContain("max-h-[var(--radix-popover-content-available-height)]");
  expect(panel.className).toContain("overflow-y-auto");
});
