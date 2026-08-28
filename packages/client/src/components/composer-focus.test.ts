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
    // Mouse focus on the paperclip, Send and the pills - but not keyboard focus, which keeps a ring.
    expect(css).toMatch(
      /\.monaco-workbench-part \.cadre-composer-card :focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;\s*\}/,
    );
  });
});
