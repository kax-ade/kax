import { describe, expect, it } from "vitest";
import {
  FOCUS_RING,
  FOCUS_RING_ALWAYS,
  FOCUS_RING_FIELD,
  FOCUS_RING_FIELD_ALWAYS,
  FOCUS_RING_INSET,
  FOCUS_RING_ROW,
} from "./focus.js";

const ALL_TOKENS = {
  FOCUS_RING,
  FOCUS_RING_ALWAYS,
  FOCUS_RING_FIELD,
  FOCUS_RING_FIELD_ALWAYS,
  FOCUS_RING_INSET,
  FOCUS_RING_ROW,
} as const;

describe("shared focus tokens", () => {
  it("never draw outlines, rings, or interactive borders", () => {
    for (const [name, value] of Object.entries(ALL_TOKENS)) {
      const classes = value.split(/\s+/);
      expect(classes, `${name} suppresses outlines`).toContain("outline-none");
      expect(value, `${name} has no outline shorthand`).not.toMatch(/\[outline:/);
      expect(value, `${name} has no box-shadow ring`).not.toMatch(/(^|\s|:)ring-/);
      expect(value, `${name} has no interactive border`).not.toMatch(/(^|\s|:)border-/);
    }
  });

  it("provide non-border focus-visible state cues", () => {
    for (const [name, value] of Object.entries(ALL_TOKENS)) {
      expect(value, `${name} includes a focus-visible visual state`).toMatch(
        /focus-visible:(?:bg-|text-|brightness-|font-)/,
      );
    }
  });
});
