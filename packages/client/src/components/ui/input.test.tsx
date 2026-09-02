import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Input } from "./input.js";

/**
 * The two input attributes the primitive decides on behalf of 23 call sites, and the one it
 * deliberately refuses to decide.
 *
 * Both halves are worth pinning, because the second is the one a later tidy-up is likely to
 * "fix": defaulting `autoComplete` to `off` alongside `spellCheck` looks symmetrical and would
 * silently break password-manager fill on the sign-in form, which is drawn with this same
 * component. A test that only asserted the `spellCheck` default would watch that happen.
 */
describe("Input's attribute defaults", () => {
  it("turns spellcheck off, because none of its fields hold prose", () => {
    render(<Input aria-label="a field" />);
    expect(screen.getByLabelText("a field").getAttribute("spellcheck")).toBe("false");
  });

  it("still lets a caller ask for spellcheck back", () => {
    render(<Input aria-label="a field" spellCheck />);
    expect(screen.getByLabelText("a field").getAttribute("spellcheck")).toBe("true");
  });

  it("sets no autoComplete of its own, so credential fields keep theirs", () => {
    render(<Input aria-label="a field" />);
    expect(screen.getByLabelText("a field").hasAttribute("autocomplete")).toBe(false);
  });

  it("passes a caller's autoComplete through untouched", () => {
    render(<Input aria-label="a password" type="password" autoComplete="current-password" />);
    expect(screen.getByLabelText("a password").getAttribute("autocomplete")).toBe(
      "current-password",
    );
  });
});
