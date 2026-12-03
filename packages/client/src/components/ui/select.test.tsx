import { fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it } from "vitest";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.js";

/**
 * **The chevron points the way the menu opens.**
 *
 * Two halves, and only one of them can be asserted here. The *declared* direction is pure React --
 * `dropUp` on the root seeds the arrow through a context, no layout involved -- so it belongs in
 * jsdom. The *observed* direction is Radix's collision decision, which needs an engine that
 * measures boxes: jsdom lays nothing out and reports every rect as zero, so a `data-side` read
 * there would be fiction. `e2e/select-chevron.spec.ts` covers that half in Chromium.
 *
 * Asserted on lucide's own `lucide-chevron-up` / `-down` class rather than on a snapshot, because
 * the claim is *which glyph*, and a snapshot would fail for a padding change too.
 */
function pick(dropUp: boolean) {
  return render(
    <Select dropUp={dropUp} value="a">
      <SelectTrigger aria-label="thing">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="a">A</SelectItem>
      </SelectContent>
    </Select>,
  );
}

describe("select trigger chevron", () => {
  it("points down by default, which is where the menu goes", () => {
    const { container } = pick(false);

    expect(screen.getByLabelText("thing")).toBeTruthy();
    expect(container.querySelector(".lucide-chevron-down")).toBeTruthy();
    expect(container.querySelector(".lucide-chevron-up")).toBeNull();
  });

  /*
    The case the app is full of: the composer's toolbar is the bottom edge of its card, so its four
    pickers open upwards and used to point at the floor while doing it.
  */
  it("points up when the root declares that the menu opens upwards", () => {
    const { container } = pick(true);

    expect(container.querySelector(".lucide-chevron-up")).toBeTruthy();
    expect(container.querySelector(".lucide-chevron-down")).toBeNull();
  });
});

// A machine or session name need not contain a space. The item breaks it, and the menu is capped at
// the width Radix says is available, so a long one cannot push the menu past the viewport.
describe("select long names", () => {
  it("breaks an unbroken item label and caps the menu's width", () => {
    const name = "build-server-with-an-extremely-long-hostname-that-has-no-spaces-01";
    render(
      <Select open value="a">
        <SelectTrigger aria-label="machine">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">{name}</SelectItem>
        </SelectContent>
      </Select>,
    );
    const option = screen.getByRole("option");
    expect(option.querySelector(".\\[overflow-wrap\\:anywhere\\]")).toBeTruthy();
    // Radix sets the variable in popper mode only; item-aligned falls back to the viewport.
    expect(screen.getByRole("listbox").parentElement!.className).toContain("max-w-[min(var(--available-width),calc(100vw-1rem))]");
  });
});

it("stops listening for input after the select popup is detached", () => {
  const ref = createRef<HTMLDivElement>();
  const { unmount } = render(
    <Select open value="a">
      <SelectTrigger aria-label="thing"><SelectValue /></SelectTrigger>
      <SelectContent ref={ref}><SelectItem value="a">A</SelectItem></SelectContent>
    </Select>,
  );
  const popup = ref.current!;
  fireEvent.pointerMove(popup);
  expect(popup.getAttribute("data-input")).toBe("pointer");
  fireEvent.keyDown(popup, { key: "Shift" });
  expect(popup.getAttribute("data-input")).toBe("keyboard");

  unmount();
  popup.removeAttribute("data-input");
  fireEvent.pointerMove(popup);
  fireEvent.keyDown(popup, { key: "Shift" });
  expect(popup.hasAttribute("data-input")).toBe(false);
});
