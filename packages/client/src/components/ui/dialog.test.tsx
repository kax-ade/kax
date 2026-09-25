import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "./dialog.js";

/*
  The dialog is `fixed` and centred, so content taller than the window pushed its own buttons past
  both edges, where nothing could scroll to them - the page under a modal does not scroll. It is
  bounded to the viewport and scrolls inside itself, and a caller that lays out its own scrolling
  body can still override both.
*/
it("bounds the dialog to the viewport and scrolls inside it", () => {
  render(
    <Dialog open>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Title</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  const content = screen.getByRole("dialog");
  expect(content.className).toContain("max-h-[calc(100dvh-2rem)]");
  expect(content.className).toContain("overflow-y-auto");
});

it("lets a caller replace the overflow with its own", () => {
  render(
    <Dialog open>
      <DialogContent aria-describedby={undefined} className="overflow-hidden">
        <DialogTitle>Title</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  const content = screen.getByRole("dialog");
  expect(content.className).toContain("overflow-hidden");
  expect(content.className).not.toContain("overflow-y-auto");
});

// The narrow (stacked) footer had no spacing between its buttons: it came from `sm:space-x-2` only.
it("spaces footer buttons in both orientations", () => {
  render(<DialogFooter data-testid="footer" />);
  const footer = screen.getByTestId("footer");
  expect(footer.className).toContain("gap-2");
  expect(footer.className).not.toContain("space-x-2");
});

// The close control is absolute in the corner, so the header reserves its width: a long or
// translated title used to run underneath it.
it("keeps a dialog title clear of the close control", async () => {
  const { DialogHeader } = await import("./dialog.js");
  render(<DialogHeader data-testid="header" />);
  expect(screen.getByTestId("header").className).toContain("pr-6");
});
