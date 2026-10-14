import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EffortPicker } from "./EffortPicker.js";

/**
 * The effort pill offers only what the CLI reported. With nothing reported it has nothing to offer —
 * unless a level was picked earlier, which it must still show and let a person clear.
 */
describe("EffortPicker", () => {
  const pill = () => screen.queryByTestId("effort");

  it("shows the CLI's levels", () => {
    render(<EffortPicker vendor="claude" model={{ efforts: ["low", "max"] }} value={undefined} testId="effort" onChange={() => {}} />);
    expect(pill()).not.toBeNull();
  });

  it("hides itself when nothing was reported and nothing was picked", () => {
    render(<EffortPicker vendor="codex" model={undefined} value={undefined} testId="effort" onChange={() => {}} />);
    expect(pill()).toBeNull();
  });

  it("keeps a level picked earlier on screen, so it can be cleared", () => {
    render(<EffortPicker vendor="codex" model={undefined} value="high" testId="effort" onChange={() => {}} />);
    expect(pill()?.textContent).toContain("High");
  });
});
