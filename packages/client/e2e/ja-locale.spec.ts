import { mkdirSync } from "node:fs";
import { test, expect } from "./_fixtures.js";
import { gotoScenario, waitForScenarioReady } from "./_ready.js";

// Each case owns its browser storage; no state is shared across parallel workers.
test.beforeAll(() => { mkdirSync("screenshots", { recursive: true }); });

test("selects Japanese, persists through reload and can return to English", async ({ page }) => {
  await gotoScenario(page, "settings-appearance");
  await page.getByLabel("language", { exact: true }).click();
  await page.getByRole("option", { name: "日本語", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(page.getByLabel("言語", { exact: true })).toHaveText("日本語");
  await expect(page.getByLabel("エージェントの返信言語", { exact: true })).toHaveText("未設定");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").locale)).toBe("ja");
  await page.screenshot({ path: "screenshots/ja-settings-light.png" });
  await page.reload();
  await waitForScenarioReady(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(page.getByLabel("言語", { exact: true })).toHaveText("日本語");
  await page.getByLabel("言語", { exact: true }).click();
  await page.getByRole("option", { name: "English", exact: true }).click();
  await expect(page.getByLabel("language", { exact: true })).toHaveText("English");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test.describe("Japanese system language", () => {
  test.use({ locale: "ja-JP" });

  test("detects ja-JP and renders dark settings with the System preference", async ({ page }) => {
    await gotoScenario(page, "settings-appearance-dark");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await expect(page.getByLabel("言語", { exact: true })).toContainText("日本語");
    await expect(page.getByLabel("言語", { exact: true })).toContainText("システム");
    await expect(page.getByRole("button", { name: "ダーク", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: "screenshots/ja-settings-dark.png" });
  });

  test("renders Japanese transcript controls with user and agent content intact", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await gotoScenario(page, "session-summary-card-wide");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await expect(page.locator("body")).toContainText("Move the plan and the agents into a Codex-style summary card.");
    await expect(page.locator("body")).toContainText("目標");
    await page.screenshot({ path: "screenshots/ja-transcript-dark.png" });
  });

  test("renders rich translated text at a narrow width and preserves monospace markup", async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 900 });
    await gotoScenario(page, "local-daemon-unreachable");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await expect(page.getByText("接続できるデーモンがありません", { exact: true })).toBeVisible();
    await expect(page.locator("span.font-mono").filter({ hasText: /^cadred$/ })).toBeVisible();
    await expect(page.locator("body")).toContainText("デーモンをエンジンとしてエージェントを実行します");
    await expect(page.locator("body")).not.toContainText("<mono>");
    await page.screenshot({ path: "screenshots/ja-connection-narrow.png" });
  });
});
