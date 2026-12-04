import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * #1443: steering a running turn. The reader's waiting message offers 立即引导, the one the agent
 * holds unread offers 等这一轮结束再发, and a steer already read is drawn inside the running round.
 */
test("the steer controls send steer and defer for the right message", async ({ page }) => {
  await gotoScenario(page, "session-steer-mid-turn");
  const round = page.locator("[data-round-running]");
  await expect(round.locator("[data-round-header] button")).toHaveAttribute("aria-expanded", "false");
  await expect(round.getByText("Steer from Ann:")).toBeVisible();
  await expect(round.getByText("改成只看 Source 目录")).toBeVisible();
  await expect(round.locator('[data-tool-run="steer-before"]')).toBeHidden();
  await expect(page.getByText("Steering", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Steer now" }).click();
  await page.getByRole("button", { name: "Send after this turn" }).click();
  await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent
    .filter((c) => c.type === "session.queue.steer" || c.type === "session.queue.defer")
    .map((c) => `${c.type}:${(c as { queuedId?: string }).queuedId}`)))
    .toEqual(["session.queue.steer:q-2", "session.queue.defer:q-1"]);
});
