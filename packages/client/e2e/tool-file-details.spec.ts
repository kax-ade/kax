import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1100]) {
  test(`file edits have separate rows and direct diffs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, "tool-file-details");
    const group = page.locator("[data-tool-run] > button").first();
    if (await group.getAttribute("aria-expanded") === "false") await group.click();
    const rows = page.locator("[data-tool-file-row]");
    await expect(rows).toHaveCount(3);
    const buttons = [
      rows.nth(0).getByRole("button", { name: "Edited App.tsx", exact: true }),
      rows.nth(1).getByRole("button", { name: "Created new.ts", exact: true }),
      rows.nth(2).getByRole("button", { name: "Deleted gone.ts", exact: true }),
    ];
    for (const button of buttons) {
      await expect(button).toBeVisible();
      await expect(button).not.toHaveAttribute("aria-label");
      await expect(button).not.toHaveAttribute("title");
    }
    const boxes = await Promise.all(buttons.map((button) => button.boundingBox()));
    expect(boxes[0]!.y).toBeLessThan(boxes[1]!.y);
    expect(boxes[1]!.y).toBeLessThan(boxes[2]!.y);
    await rows.first().locator("[data-tool-target]").hover();
    await expect(page.getByRole("tooltip")).toHaveText("/workspace/client/src/App.tsx");
    await page.mouse.move(width - 1, 1);
    await buttons[0]!.click();
    await expect(rows.nth(0).locator("[data-diff-line]")).toHaveCount(2);
    await expect(rows.nth(1).locator("[data-tool-diff]")).toHaveCount(0);
    await expect(rows.nth(2).locator("[data-tool-diff]")).toHaveCount(0);
    await expect(rows.locator("[data-tool-card], [data-tool-result], [data-tool-input]")).toHaveCount(0);
    await expect(rows.nth(0).locator("[data-tool-diff]")).toHaveCSS("border-top-width", "0px");
    await buttons[1]!.focus();
    await page.keyboard.press("Enter");
    await expect(rows.nth(1).locator("[data-diff-line]")).toHaveCount(1);
    await buttons[2]!.click();
    await expect(rows.nth(2).locator("[data-diff-line]")).toHaveCount(1);
    await page.screenshot({ path: `screenshots/tool-file-details-${width}.png`, animations: "disabled" });
  });
}
