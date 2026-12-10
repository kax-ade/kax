/**
 * The composer's focus outline, pinned against the two files that actually decide it.
 *
 * Neither Playwright nor a component test can see this defect. VS Code's workbench stylesheet paints
 * a 1px accent `outline` on any focused `textarea` or `button` beneath a `.monaco-workbench-part`,
 * and a scenario mounts the composer with no part above it - so the ring the desktop app drew into
 * the chat card was reproducible only in the shipped shell, and three passes over
 * `composer-chrome.ts` went straight past it because no class of ours outranked the rule.
 *
 * So the coupling is asserted directly instead: the vendor rule still exists and still resolves to
 * the palette accent, and `styles.css` still un-applies it for the card. If a monaco-vscode-api
 * upgrade drops or renames that rule, this fails and the override can go; if somebody deletes the
 * override or the `cadre-composer-card` hook, this fails and says why.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { COMPOSER_CARD } from "./composer-chrome.js";

const require = createRequire(import.meta.url);

/** The workbench's own `style.css`, from the installed package rather than a guessed path. */
function workbenchStyleSheet(): string {
  const root = dirname(require.resolve("@codingame/monaco-vscode-api"));
  return readFileSync(join(root, "vscode/src/vs/workbench/browser/media/style.css"), "utf8");
}

const ours = (): string => readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

describe("composer focus outline", () => {
  it("is still drawn by the workbench for focused controls under a part", () => {
    const css = workbenchStyleSheet();
    // The declaration block our override exists to cancel.
    expect(css).toContain('.monaco-workbench-part textarea:focus');
    expect(css).toContain('.monaco-workbench-part button:focus');
    expect(css).toMatch(/outline-color:\s*var\(--vscode-focusBorder\)/);
  });

  it("is the palette accent, which is what made it read as blue", () => {
    const theme = readFileSync(resolve(process.cwd(), "src/workbench/theme.ts"), "utf8");
    expect(theme).toMatch(/\["--primary-ink",\s*"focusBorder"\]/);
  });

  it("is un-applied across workbench parts, including composer controls and toolbar hover", () => {
    expect(COMPOSER_CARD.split(/\s+/)).toContain("cadre-composer-card");
    const css = ours();
    expect(css).toMatch(/html \.monaco-workbench-part textarea:focus[\s\S]*?outline:\s*none;/);
    expect(css).toMatch(/html \.monaco-workbench-part button:focus[\s\S]*?outline:\s*none;/);
    expect(css).toMatch(/html \.monaco-workbench-part \[tabindex="0"\]:focus[\s\S]*?outline:\s*none;/);
    expect(css).toMatch(
      /html \.monaco-workbench-part \.monaco-action-bar:not\(\.vertical\) \.action-item \.action-label:hover:not\(\.disabled\)[\s\S]*?outline:\s*none;/,
    );
  });

  /*
   * The card draws no ring of its own, and keeps its firmer edge and inner bevel on focus.
   */
  it("draws no outline of its own, while keeping the focus edge and bevel", () => {
    expect(COMPOSER_CARD).not.toContain("outline");
    expect(COMPOSER_CARD).toContain(
      "has-[textarea:focus]:border-[color-mix(in_srgb,var(--input)_85%,var(--foreground))]",
    );
    expect(COMPOSER_CARD).toContain("has-[textarea:focus]:shadow-[inset_0_1px_2px_");
  });

  it("transitions the bevel as well as the edge", () => {
    expect(COMPOSER_CARD).toContain("transition-[border-color,box-shadow]");
    expect(COMPOSER_CARD.split(/\s+/)).not.toContain("transition-colors");
  });

  it("does not re-introduce focus outlines on Radix triggers or workbench pane buttons", () => {
    const css = ours();
    expect(css).not.toMatch(/\.cadre-composer-card \[data-state\]:focus\s*\{[^}]*outline:\s*\d+px/);
    expect(css).not.toMatch(/\[data-markdown-mode-button\]:focus[^{]*\{[^}]*outline:\s*\d+px/);
  });
});
