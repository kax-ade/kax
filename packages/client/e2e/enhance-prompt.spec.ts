import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **Enhance prompt, in an engine that does layout** (#1001).
 *
 * The component suites pin the behaviour. What they cannot answer is whether the action is on screen
 * and clickable beside Send in a real layout, whether the busy state is what a reader sees while the
 * machine works, and whether undo is reachable afterwards. Each case loads its own scenario, so
 * nothing is shared between them and no `describe.serial` is needed.
 */

const DRAFT_START = "将TODO List修改成可以多agent并行的list";
const REWRITE_START = "将现有 TODO List 重构为支持多 Agent 并行执行的任务清单";

test("the sparkle sits beside Send, rewrites the draft for review, and undo restores it", async ({ page }) => {
  await gotoScenario(page, "draft-enhance-prompt");
  const field = page.getByLabel("message", { exact: true });
  await expect(field).toHaveValue(new RegExp(`^${DRAFT_START}`));
  await page.screenshot({ path: "screenshots/draft-enhance-prompt-before.png" });

  const enhance = page.getByRole("button", { name: "enhance prompt" });
  await expect(enhance).toBeVisible();
  await enhance.click();

  // Busy: the sparkle is now the cancel control, and the draft is untouched until the answer.
  await expect(page.getByRole("button", { name: "cancel enhancement" })).toBeVisible();
  await expect(field).toHaveValue(new RegExp(`^${DRAFT_START}`));

  await expect(field).toHaveValue(new RegExp(`^${REWRITE_START}`));
  await expect(page.getByText("Enhanced — review it, then send.")).toBeVisible();
  // For review: the draft is still a draft, and Send is still there to press.
  await expect(page.getByLabel("start chat")).toBeVisible();
  await page.screenshot({ path: "screenshots/draft-enhance-prompt-done.png" });

  await page.getByRole("button", { name: "restore the original draft" }).click();
  await expect(field).toHaveValue(new RegExp(`^${DRAFT_START}`));
});

test("cancel leaves the draft exactly as it was", async ({ page }) => {
  await gotoScenario(page, "draft-enhance-prompt");
  const field = page.getByLabel("message", { exact: true });
  const before = await field.inputValue();
  await page.getByRole("button", { name: "enhance prompt" }).click();
  await page.getByRole("button", { name: "cancel enhancement" }).click();
  await expect(page.getByRole("button", { name: "enhance prompt" })).toBeVisible();
  // Past the stand-in's delay: a cancelled rewrite must never land later.
  await page.waitForTimeout(1500);
  await expect(field).toHaveValue(before);
  await expect(page.getByRole("button", { name: "restore the original draft" })).toHaveCount(0);
});

test("the settings page shows the machine's choice", async ({ page }) => {
  await gotoScenario(page, "machine-settings-prompt-enhancement");
  await expect(page.getByRole("switch", { name: "offer enhance prompt" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByLabel("prompt enhancement model")).toContainText("claude-sonnet-5");
  await expect(page.getByTestId("prompt-enhancement-status")).toHaveText(
    "The composer offers Enhance prompt for chats on this machine.",
  );
});
