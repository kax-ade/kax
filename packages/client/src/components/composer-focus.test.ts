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
    expect(theme).toMatch(/\["--primary",\s*"focusBorder"\]/);
  });

  it("is un-applied for the composer card, on the hook the card carries", () => {
    expect(COMPOSER_CARD.split(/\s+/)).toContain("cadre-composer-card");
    const css = ours();
    expect(css).toMatch(
      /\.monaco-workbench-part \.cadre-composer-card textarea:focus\s*\{\s*outline:\s*none;\s*\}/,
    );
    // Mouse focus on the paperclip and Send, which carry `FOCUS_RING` and so draw nothing of their
    // own on a click. Scoped to `button` and off the Radix triggers -- see the next case.
    expect(css).toMatch(
      /\.monaco-workbench-part \.cadre-composer-card button:focus:not\(:focus-visible\):not\(\[data-state\]\)\s*\{\s*outline:\s*none;\s*\}/,
    );
  });

  /*
   * The two cases below are the a11y half, and they are the ones that were missing.
   *
   * Taking the vendor outline off the field is only safe while *something else* indicates focus, and
   * the border alone could not: its state change is 2.45:1 on light and 2.66:1 on dark, under the
   * 3:1 of WCAG 2.4.13, and unbounded below on a palette whose `--border` sits near `--card`. So the
   * card draws `--ring`, the one token measured for this. Both assertions were watched failing
   * against the unpatched branch: the first has no `outline:` in `COMPOSER_CARD` at all, the second
   * finds the blanket `:focus:not(:focus-visible)` reset instead.
   */
  it("leaves the card drawing the measured ring while the field has focus", () => {
    // `--ring` and not a `color-mix`, because only `--ring` carries a guaranteed fallback: a palette
    // with no provably-visible colour gets `--ring-style: auto`, the UA's own two-tone ring.
    expect(COMPOSER_CARD).toContain(
      "has-[textarea:focus]:[outline:2px_var(--ring-style,solid)_var(--ring,currentColor)]",
    );
    expect(COMPOSER_CARD).toContain("has-[textarea:focus]:[outline-offset:2px]");
  });

  it("restores our own ring on the Radix triggers rather than deleting theirs", () => {
    const css = ours();
    /*
     * `COMPOSER_PILL` is a `SelectTrigger` and carries `FOCUS_RING_ALWAYS` because a closing menu
     * hands focus back without setting `:focus-visible` (`ui/focus.ts` says so). A blanket
     * `:focus:not(:focus-visible)` reset inside the card is (0,4,0) and cancels precisely that, so
     * the control that had just taken focus showed nothing at all.
     */
    expect(css).not.toMatch(
      /\.cadre-composer-card :focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;\s*\}/,
    );
    expect(css).toMatch(
      /\.monaco-workbench-part \.cadre-composer-card \[data-state\]:focus\s*\{[^}]*outline:\s*2px var\(--ring-style, solid\) var\(--ring, currentColor\)/,
    );
  });
});
