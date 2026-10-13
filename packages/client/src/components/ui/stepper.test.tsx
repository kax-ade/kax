import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Stepper, StepperItem, StepperNav, StepperTrigger } from "./stepper.js";

it("moves keyboard focus between available steps and changes pages only on activation", async () => {
  const change = vi.fn();
  render(<Stepper value={1} onValueChange={change}><StepperNav aria-label="Setup pages">
    <StepperItem step={1}><StepperTrigger>Appearance</StepperTrigger></StepperItem>
    <StepperItem step={2} disabled><StepperTrigger>Daemon</StepperTrigger></StepperItem>
    <StepperItem step={3}><StepperTrigger>Agents</StepperTrigger></StepperItem>
  </StepperNav></Stepper>);
  const user = userEvent.setup();
  const appearance = screen.getByRole("button", { name: "Appearance" });
  const agents = screen.getByRole("button", { name: "Agents" });
  appearance.focus();
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(agents);
  expect(change).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(change).toHaveBeenCalledWith(3);
  await user.keyboard("{Home}");
  expect(document.activeElement).toBe(appearance);
  expect(appearance.getAttribute("aria-current")).toBe("step");
});
