import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { DropdownMenu, DropdownMenuTrigger } from "./dropdown-menu.js";
import { Popover, PopoverTrigger } from "./popover.js";
import { FOCUS_RING } from "./focus.js";

// Radix draws no focus indicator on a trigger, and the hand-built ones (the machine switcher, the
// server corner, the row menus, the presence overflow) each forgot the shared one. The primitives
// carry it now, bare or merged onto an `asChild` child.
const ring = FOCUS_RING.split(" ")[0]!;

it("gives a bare dropdown trigger the shared focus ring", () => {
  render(<DropdownMenu><DropdownMenuTrigger className="h-9">Menu</DropdownMenuTrigger></DropdownMenu>);
  const trigger = screen.getByRole("button", { name: "Menu" });
  expect(trigger.className).toContain(ring);
  expect(trigger.className).toContain("h-9");
});

it("merges the ring onto an asChild dropdown trigger", () => {
  render(
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="rounded-full">Corner</button>
      </DropdownMenuTrigger>
    </DropdownMenu>,
  );
  expect(screen.getByRole("button", { name: "Corner" }).className).toContain(ring);
});

it("gives a popover trigger the shared focus ring", () => {
  render(<Popover><PopoverTrigger>+3</PopoverTrigger></Popover>);
  expect(screen.getByRole("button", { name: "+3" }).className).toContain(ring);
});
