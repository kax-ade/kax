import { test, expect } from "./_fixtures.js";
import { gotoScenario, waitForScenarioReady } from "./_ready.js";

test("only the provider cell widens while models stay visible", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  const model = page.getByTestId("composer-model");
  const access = page.getByTestId("composer-permission-mode");
  await access.focus();
  await page.keyboard.press("Tab");
  await expect(model).toBeFocused();
  await model.click();
  const combined = page.locator(".effort-panel").getByRole("button", { name: "Sonnet", exact: true });
  await expect(combined.locator('[data-provider-icon="claude"]')).toHaveCount(1);
  await expect(page.getByTestId("composer-provider")).toHaveCount(0);
  await combined.click();
  const area = page.locator(".model-provider-columns");
  const models = page.getByRole("listbox");
  const current = page.getByRole("navigation").getByRole("button", { name: "Claude", exact: true });
  const before = (await area.boundingBox())!;
  const listBefore = await models.boundingBox();
  await current.hover();
  await expect.poll(async () => (await current.boundingBox())!.width).toBeGreaterThan(120);
  expect((await current.boundingBox())!.width).toBeLessThan(before.width);
  await expect(models).toBeVisible();
  await expect(models).not.toHaveAttribute("inert");
  expect(await models.boundingBox()).toEqual(listBefore);
  expect(await area.boundingBox()).toEqual(before);
  await models.getByRole("option", { selected: true }).hover();
  await expect.poll(async () => (await current.boundingBox())!.width).toBeLessThanOrEqual(32);
  await page.keyboard.press("Shift+Tab");
  await current.focus();
  await expect.poll(async () => (await current.boundingBox())!.width).toBeGreaterThan(120);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(current).toHaveCSS("transition-duration", "0s");
});

test("provider icons stay fixed while a long model list scrolls", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-many");
  if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();
  const models = page.getByRole("listbox");
  const rail = page.getByRole("navigation", { name: "Provider running this session" });
  const before = await rail.boundingBox();
  const current = rail.getByRole("button", { name: "Claude", exact: true });
  const iconBefore = await current.boundingBox();
  await expect(models.getByRole("option")).toHaveCount(40);
  expect(await models.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await models.hover();
  await page.mouse.wheel(0, 900);
  await expect.poll(() => models.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  expect(await rail.boundingBox()).toEqual(before);
  expect(await current.boundingBox()).toEqual(iconBefore);
  await expect(current).toBeVisible();
  await page.keyboard.press("End");
  await expect(models.getByRole("option").last()).toBeFocused();
  expect(await rail.boundingBox()).toEqual(before);
  await page.screenshot({ path: test.info().outputPath("model-scroll-fixed-providers.png") });
});



/**
 * The reasoning-effort pill, immediately right of the model in a chat's composer: it offers the
 * vendor's levels, a pick shows on the pill, and the level is saved as what that vendor's next new
 * chat starts at.
 */
test("picking a reasoning effort shows on the pill and is saved for the vendor", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");

  const pill = page.getByTestId("composer-model");
  await expect(pill.locator(":scope > span")).toHaveText("Sonnet");
  expect((await pill.locator(":scope > span").boundingBox())!.width).toBeGreaterThan(20);
  await expect(pill).toContainText("Default");
  await expect(page.getByTestId("composer-effort")).toHaveCount(0);
  const named = page.getByTestId("composer-model-effort");
  expect(await named.evaluate((element) => getComputedStyle(element).color)).not.toBe(await pill.evaluate((element) => getComputedStyle(element).color));
  await pill.click();
  const dial = page.getByRole("slider");
  await expect(dial).toBeVisible();
  await expect(dial).toBeFocused();
  await expect(dial).toHaveAccessibleDescription(/Whatever the agent is configured for/);
  await dial.press("End");
  await expect(dial).toHaveAttribute("aria-valuetext", "Max");
  await expect(dial).toHaveAccessibleDescription(/Thinks at great length/);
  await page.screenshot({ path: test.info().outputPath("effort-menu.png") });
  await expect(named).toHaveText("Max");
  const saved = await page.evaluate(() => localStorage.getItem("cadre.settings"));
  expect(JSON.parse(saved ?? "{}").effortByVendor).toEqual({ claude: "max" });
  await page.getByRole("button", { name: "Reset to default" }).click();
  await expect(named).toHaveText("Default");
  await page.keyboard.press("Escape");
  await expect(pill).toBeFocused();
});

/** The pill lives in a chat's composer only; the new-chat card has none. */
test("the new-chat card has no reasoning-effort pill", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-1m-on");
  await expect(page.getByRole("combobox", { name: "model", exact: true })).toBeVisible();
  await expect(page.getByTestId("draft-effort")).toHaveCount(0);
  await expect(page.getByTestId("composer-effort")).toHaveCount(0);
});

test("one popup navigates between effort and the model list with keyboard focus", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  const trigger = page.getByTestId("composer-model");
  await trigger.click();
  await expect(page.getByRole("slider")).toBeFocused();
  await page.locator(".effort-panel").getByRole("button", { name: "Sonnet", exact: true }).click();
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(page.getByRole("option", { selected: true })).toBeFocused();
  await page.getByRole("option", { selected: true }).press("o");
  await expect(page.getByRole("option", { name: "Opus", exact: true })).toBeFocused();
  await expect(page.getByRole("option").locator('xpath=self::*[@tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press("End");
  await expect(page.getByRole("option").last()).toBeFocused();
  await page.getByRole("button", { name: "Reasoning effort for the next message", exact: true }).click();
  await expect(page.getByRole("slider")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.locator(".effort-panel").getByRole("button", { name: "Sonnet", exact: true }).click();
  await page.keyboard.press("d");
  await expect(page.getByRole("option", { name: /^Default/ })).toBeFocused();
});

test("a saved unsupported effort is explained and resettable", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-model").click();
  await page.getByRole("slider").press("End");
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}");
    settings.effortByVendor = { claude: "ultra" };
    settings.sessionEfforts = {};
    localStorage.setItem("cadre.settings", JSON.stringify(settings));
  });
  await page.reload();
  await waitForScenarioReady(page);
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-model").click();
  await expect(page.getByRole("status", { name: "" }).filter({ hasText: "This model does not take this level" })).toBeVisible();
  await page.getByRole("button", { name: "Reset to default" }).click();
  await expect(page.getByTestId("composer-model-effort")).toHaveText("Default");
});

test("sparks stop and clear when reduced motion changes while the panel is open", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-model").click();
  await page.getByRole("slider").press("End");
  const hasSparks = () => page.locator(".effort-sparks").evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    return pixels.some((value, index) => index % 4 === 3 && value > 0);
  });
  await expect.poll(hasSparks).toBe(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(hasSparks).toBe(false);
});

test("effort dial supports pointer dragging and reduced motion in a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 740 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-model").click();
  const dial = page.getByRole("slider");
  const box = await dial.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 14, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width - 14, box!.y + box!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(dial).toHaveAttribute("aria-valuetext", "Max");
  const bounds = await page.locator(".effort-panel").boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(520);
  expect(await page.locator(".effort-thumb").evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  await page.screenshot({ path: test.info().outputPath("effort-narrow.png") });
});
