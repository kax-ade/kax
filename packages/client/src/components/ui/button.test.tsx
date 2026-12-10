import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { Button, buttonVariants } from "./button.js";
import { SelectTrigger, Select } from "./select.js";

/*
  An outline button sets its own text colour. It used to inherit one, so inside a muted container
  (the plugin tab placeholder) its label was `muted-foreground` on `bg-accent`, below 4.5:1.
*/
it("gives an outline button its own foreground rather than an inherited one", () => {
  expect(buttonVariants({ variant: "outline" }).split(/\s+/)).toContain("text-foreground");
});

const height = (classes: string) => classes.split(/\s+/).find((c) => /^h-\d/.test(c));

/*
  `xs` is the inline action in a notice, a banner, a card footer or the session header. Those were
  hand-written 20px pills; a compact button now shares one height with the compact picker, so the
  two line up wherever they sit side by side.
*/
it("sizes xs to the compact picker's height, in text-xs", () => {
  render(
    <Select>
      <SelectTrigger size="xs" aria-label="pick" />
    </Select>,
  );
  const trigger = screen.getByRole("combobox", { name: "pick" });
  const xs = buttonVariants({ size: "xs" });
  expect(height(xs)).toBe(height(trigger.className));
  expect(xs.split(/\s+/)).toContain("text-xs");
});

it("renders xs at the compact height, without interactive outlines and with a real disabled state", () => {
  render(<Button size="xs" disabled>Dismiss</Button>);
  const button = screen.getByRole("button", { name: "Dismiss" });
  expect(button.className.split(/\s+/)).toEqual(expect.arrayContaining(["h-7", "text-xs", "outline-none"]));
  expect(button.className).not.toContain("h-9");
  expect(button.className).not.toContain("focus-visible:[outline:");
  expect(button).toHaveProperty("disabled", true);
});
