import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

for (const width of [1280, 390]) {
  test(`draft plan stays bounded with reachable approval at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "draft-plan-review");
    const original = await page.getByLabel("message", { exact: true }).inputValue();
    await page.getByRole("button", { name: "Review next plan" }).click();
    await page.getByLabel("start chat").click();
    await expect(page.getByRole("heading", { name: "Proposed plan" })).toBeVisible();
    const card = page.locator("[data-plan-review]");
    await expect(card.getByText(/Assistance: Claude/)).toBeVisible();
    await expect(card.getByText("Approve and start")).toBeInViewport();
    expect(await page.evaluate(() => window.__cadreScenario?.sent.some((command) => command.type === "session.spawn"))).toBe(false);
    expect(await page.locator("[data-plan-body]").evaluate((body) => body.scrollHeight > body.clientHeight)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `screenshots/plan-review-${width}.png` });
    await card.getByText("Make changes").click();
    await expect(card.getByText("Approve and start")).toBeDisabled();
    await card.getByLabel("What should change?").fill("add rollback");
    await card.getByText("Generate revised plan").click();
    await expect(page.getByRole("heading", { name: "Revised plan" })).toBeVisible();
    expect(await page.evaluate(() => window.__cadreScenario?.sent.some((command) => command.type === "session.spawn"))).toBe(false);
    await page.getByText("Cancel plan").click();
    await expect(page.getByLabel("message", { exact: true })).toHaveValue(original);
    await expect(page.locator("[data-plan-review]")).toHaveCount(0);
  });
}

test("a Codex working chat sends only the approved plan; cancelling generation preserves text", async ({ page }) => {
  await gotoScenario(page, "session-plan-review");
  const field = page.getByRole("textbox", { name: "Message" });
  await field.fill("Fix the parser and add regression coverage.");
  await page.getByRole("button", { name: "Review next plan" }).click();
  await field.press("Enter");
  await page.getByText("Cancel plan").click();
  await expect(field).toHaveValue("Fix the parser and add regression coverage.");
  await page.getByRole("button", { name: "Review next plan" }).click();
  await field.press("Control+Enter");
  await expect(page.getByRole("heading", { name: "Proposed plan" })).toBeVisible();
  expect(await page.evaluate(() => window.__cadreScenario?.sent.filter((command) => command.type === "session.input").length)).toBe(0);
  await page.getByText("Approve and start").click();
  await expect.poll(() => page.evaluate(() => window.__cadreScenario?.sent.filter((command) => command.type === "session.input").length)).toBe(1);
  const sent = await page.evaluate(() => window.__cadreScenario?.sent.find((command) => command.type === "session.input"));
  expect(sent).toMatchObject({ type: "session.input", sessionId: "session-plan-review", text: expect.stringContaining("Approved plan (revision 1):") });
});
