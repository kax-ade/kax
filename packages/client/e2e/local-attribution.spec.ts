import { mkdirSync } from "node:fs";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * #893 in the real transcript, in both catalogs: a session whose working directory is too broad is
 * told file writes are disabled, and a local approval names its decider as claimed and unverified.
 */
const EXPECTED = {
  "en-US": {
    notice: "File writes are disabled for this working directory.",
    approval: "Ann (local, unverified) approved r-1",
  },
  "zh-CN": {
    notice: "此工作目录已禁用文件写入。",
    approval: "Ann（本地，未验证）",
  },
} as const;

for (const [locale, expected] of Object.entries(EXPECTED)) test.describe(locale, () => {
  test.use({ locale });
  test("shows the disabled-writes notice and the unverified local approver", async ({ page }) => {
    await gotoScenario(page, "local-attribution");
    await expect(page.getByText(expected.notice)).toBeVisible();
    await expect(page.getByText(expected.approval)).toBeVisible();
    mkdirSync("screenshots", { recursive: true });
    await page.screenshot({ path: `screenshots/local-attribution-${locale}.png`, fullPage: false });
  });
});
