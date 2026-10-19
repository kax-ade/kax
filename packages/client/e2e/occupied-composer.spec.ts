import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const { layout, width } of ["workbench", "buddy"].flatMap((layout) =>
  [1440, 560].map((width) => ({ layout, width })))) {
  test(`settings cover an occupied composer in ${layout} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, `occupied-provider-fork-${layout}`);
    const notice = page.locator("[data-occupied-composer-notice]");
    await expect(notice).toBeVisible();
    const point = await notice.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.getByRole("button", { name: "Machine settings", exact: true }).click();
    const settings = page.locator('[data-cadre-workspace-page="machine"]');
    await expect(settings).toBeVisible();
    expect(await page.evaluate(({ x, y }) => {
      // Hit testing skips pointer-transparent text. Include it briefly to measure its paint order.
      const noticeElement = document.querySelector<HTMLElement>("[data-occupied-composer-notice]")!;
      const pointerEvents = noticeElement.style.pointerEvents;
      noticeElement.style.pointerEvents = "auto";
      const elements = document.elementsFromPoint(x, y);
      noticeElement.style.pointerEvents = pointerEvents;
      const settings = elements.findIndex((el) => el.matches('[data-cadre-workspace-page="machine"]'));
      const notice = elements.findIndex((el) => el.matches("[data-occupied-composer-notice]"));
      return settings >= 0 && (notice < 0 || settings < notice);
    }, point)).toBe(true);
    await page.screenshot({ path: `screenshots/occupied-settings-${layout}-${width}.png` });
    await page.getByRole("button", { name: "open settings", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  });

  test(`an occupied ${layout} session can fork and choose a destination model at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, `occupied-provider-fork-${layout}`);
    const provider = page.getByTestId("composer-provider");
    const model = page.getByTestId("composer-model");
    const permissions = page.getByTestId("composer-permission-mode");
    await expect(provider).toBeEnabled();
    await expect(model).toBeDisabled();
    await expect(permissions).toBeDisabled();
    expect(await model.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThanOrEqual(0.5);
    expect(await permissions.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThanOrEqual(0.5);
    expect(await provider.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1);
    await page.screenshot({ path: `screenshots/occupied-composer-${layout}-${width}.png` });
    await provider.click();
    await page.getByRole("option", { name: "codex", exact: true }).click();
    await page.getByRole("button", { name: "Switch provider", exact: true }).click();
    const draft = page.getByTestId("provider-fork-draft");
    await expect(draft).toBeVisible();
    const nextModel = draft.getByRole("combobox", { name: "Model for the next message", exact: true });
    await expect(nextModel).toBeEnabled();
    await nextModel.click();
    const target = page.getByRole("option", { name: "GPT-5", exact: true });
    await target.click();
    await expect(nextModel).toHaveText("GPT-5");
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) =>
      ["session.takeover", "session.setModel", "session.branch", "session.input"].includes(command.type)))).toEqual([]);
    await draft.getByRole("textbox").fill("Continue in the new model");
    await draft.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.find((command) =>
      command.type === "session.branch"))).toMatchObject({ vendor: "codex", model: "gpt-5", deferInput: true });
  });
}
