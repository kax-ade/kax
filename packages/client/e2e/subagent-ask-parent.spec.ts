/**
 * #999: a subagent tab's "Ask the parent" drafts a message in the parent chat's composer, addressed to
 * that subagent, and sends nothing. Claude and Codex children each name their vendor's own tool.
 *
 * `serial`: every case opens editors into one persisted buddy layout (see `subagents.spec.ts`).
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const RUNNING = "agent-a1d1f8561a527f516";
const CODEX = "019ed048-1212-75e2-b6b0-7417d7c26b7f";
const PARENT_COMPOSER = "[data-session-panel='session-editor'] textarea[data-cadre-composer]";

test.describe.serial("a subagent asks its parent to message it", () => {
  test("a Claude child drafts a SendMessage request in the parent's focused composer", async ({ page }) => {
    await gotoScenario(page, "buddy-subagent-ask-parent-claude-light");
    const composer = page.locator(PARENT_COMPOSER);
    await expect(composer).toHaveValue(/SendMessage/);
    await expect(composer).toHaveValue(/Refactor the parser tests/);
    await expect(composer).toHaveValue(/a1d1f8561a527f516/);
    await expect(composer).toBeFocused();
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
    // Unsent: the parent's transcript does not hold the draft as a message.
    // Counted outside the composer: Playwright's `getByText` also matches the field holding the draft.
    const sent = await page.evaluate(() =>
      [...document.querySelectorAll("[data-session-panel='session-editor'] *")]
        .filter((node) => node.tagName !== "TEXTAREA" && node.closest("[data-cadre-composer-root]") === null)
        .filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && /Please use SendMessage/.test(child.textContent ?? "")))
        .length);
    expect(sent).toBe(0);
    // The button sits in the child's header, enabled for a writer of a live parent.
    const button = page.locator(`[data-cadre-subagent-pane][data-session-id='${RUNNING}'] [data-testid='subagent-ask-parent']`);
    await expect(button).not.toHaveAttribute("aria-disabled", "true");
  });

  test("a Codex child names send_input and its thread id", async ({ page }) => {
    await gotoScenario(page, "buddy-subagent-ask-parent-codex-light");
    const composer = page.locator(PARENT_COMPOSER);
    await expect(composer).toHaveValue(/send_input/);
    await expect(composer).toHaveValue(new RegExp(CODEX));
  });
});
