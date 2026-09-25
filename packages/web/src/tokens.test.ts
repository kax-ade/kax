/**
 * The account pages declare the desktop's design tokens (see `styles.ts`); this is what keeps them
 * the desktop's. It reads the default theme straight out of the client package - Quiet Editorial,
 * the palette a fresh desktop install paints - and fails the moment a value here stops matching it.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STYLES } from "./styles.js";

const theme = JSON.parse(
  readFileSync(resolve(__dirname, "../../client/src/theme/builtins/quiet-editorial.json"), "utf8"),
) as { radius: string; light: Record<string, string> };

function rootTokens(css: string): Record<string, string> {
  const block = /:root\s*\{([\s\S]*?)\n\s*\}/.exec(css);
  if (!block) throw new Error("styles.ts has no :root block");
  const out: Record<string, string> = {};
  for (const [, name, value] of block[1]!.matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) out[name!] = value!.trim();
  return out;
}

describe("the account pages use the desktop's default palette", () => {
  const tokens = rootTokens(STYLES);
  const light = theme.light;

  it.each([
    ["--background", light.bg],
    ["--foreground", light.fg],
    ["--card", light.surface],
    ["--muted-foreground", light.muted],
    ["--primary", light.accent],
    ["--primary-foreground", light.accentFg],
    ["--destructive", light.err],
    ["--destructive-foreground", light.accentFg],
    ["--color-ok", light.ok],
    ["--color-warn", light.warn],
    ["--radius", theme.radius],
  ])("%s is Quiet Editorial's", (token, expected) => {
    expect(tokens[token]?.toLowerCase()).toBe(expected!.toLowerCase());
  });

  // The derived tokens, derived as the desktop derives them (theme/contrast.ts): the field and quiet
  // button fill is an 8% foreground wash, its hover 14%, and the focus ring is the primary.
  it.each([
    ["--accent", "color-mix(in srgb, var(--foreground) 8%, transparent)"],
    ["--accent-hover", "color-mix(in srgb, var(--foreground) 14%, transparent)"],
    ["--ring", "var(--primary)"],
  ])("derives %s as the desktop does", (token, expected) => {
    expect(tokens[token]).toBe(expected);
  });

  // Colour lives in the token block and nowhere else: a hex below it is a colour no token governs,
  // which is how the old stylesheet ended up with a palette of its own. The one exception is the
  // black a button mixes towards on hover, and only in that exact shape.
  it("names no hex colour outside the :root block", () => {
    const body = STYLES.replace(/:root\s*\{[\s\S]*?\n\s*\}/, "").replace(
      /color-mix\(in srgb, var\(--(?:primary|destructive)\) 88%, #000\)/g,
      "",
    );
    const stray = [...body.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
    expect(stray).toEqual([]);
  });
});
