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
    const settings = page.locator("[data-cadre-machine-settings]");
    await expect(settings).toBeVisible();
    expect(await page.evaluate(({ x, y }) => {
      // Hit testing skips pointer-transparent text. Include it briefly to measure its paint order.
      const noticeElement = document.querySelector<HTMLElement>("[data-occupied-composer-notice]")!;
      const pointerEvents = noticeElement.style.pointerEvents;
      noticeElement.style.pointerEvents = "auto";
      const elements = document.elementsFromPoint(x, y);
      noticeElement.style.pointerEvents = pointerEvents;
      // The dialog or its full-window backdrop: at a wide viewport the notice sits beside the
      // centred dialog, under the backdrop, which is outside the dialog's own marker.
      // Only one dialog is ever open, and it is the machine one (asserted visible above), so a
      // full-window fixed layer here is its backdrop; App settings must not be up at the same time.
      if (document.querySelector('[role="dialog"]:not(:has([data-cadre-machine-settings]))') !== null) return false;
      const settings = elements.findIndex((el) => el.closest("[data-cadre-machine-settings]") !== null
        || (getComputedStyle(el).position === "fixed" && el.getBoundingClientRect().width >= window.innerWidth
          && el.getBoundingClientRect().height >= window.innerHeight));
      const notice = elements.findIndex((el) => el.matches("[data-occupied-composer-notice]"));
      return settings >= 0 && (notice < 0 || settings < notice);
    }, point)).toBe(true);
    await page.screenshot({ path: `screenshots/occupied-settings-${layout}-${width}.png` });
    // Machine settings is a modal dialog now (owner, 2026-10-20): close it before reaching the rail.
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await page.getByRole("button", { name: "open settings", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  });

  test(`an occupied ${layout} mirror cannot change provider or model at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, `occupied-provider-fork-${layout}`);
    await expect(page.getByTestId("composer-provider")).toHaveCount(0);
    await expect(page.getByTestId("composer-model")).toBeDisabled();
    await expect(page.getByTestId("composer-permission-mode")).toBeDisabled();
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) =>
      ["session.takeover", "session.setModel", "session.branch", "session.input"].includes(command.type)))).toEqual([]);
  });
}
