import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { CommandPreviewView } from "./CommandPreview.js";

it("keeps combined batch output separate from an individual command's output", () => {
  render(<CommandPreviewView details={{
    command: "printf 'test'",
    language: "shellscript",
    output: "individual result",
    combinedOutput: "combined result",
    failed: false,
  }} />);
  const cli = screen.getByRole("heading", { name: "CLI output" }).parentElement;
  const batch = screen.getByRole("heading", { name: "Combined output for this batch" }).parentElement;
  expect(cli?.textContent).toContain("individual result");
  expect(cli?.textContent).not.toContain("combined result");
  expect(batch?.textContent).toContain("combined result");
});
