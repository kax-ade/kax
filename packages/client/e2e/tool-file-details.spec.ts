import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1100]) {
  test(`file edits have separate rows and direct diffs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, "tool-file-details");
    const group = page.locator("[data-tool-run] > button").first();
    if (await group.getAttribute("data-tool-toggle") === "false") await group.click();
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
    const relativePath = "application/client/src/components/window-layout/tool-details/App.tsx";
    const filePath = `C:/work/cadre/${relativePath}`;
    const chevron = buttons[0]!.locator("[data-tool-chevron]");
    await expect(chevron).toHaveCSS("opacity", "0");
    await rows.first().locator("[data-tool-target]").hover();
    await expect(chevron).toHaveCSS("opacity", "0.6");
    await expect(page.getByRole("tooltip")).toHaveText(filePath);
    if (width === 1100) {
      expect(await page.getByRole("tooltip").evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      })).toBe(1);
    }
    await page.mouse.move(width - 1, 1);
    await buttons[0]!.click();
    await expect(rows.nth(0).locator("[data-diff-line]")).toHaveCount(2);
    await expect(rows.nth(1).locator("[data-tool-diff]")).toHaveCount(0);
    await expect(rows.nth(2).locator("[data-tool-diff]")).toHaveCount(0);
    await expect(rows.locator("[data-tool-card], [data-tool-result], [data-tool-input]")).toHaveCount(0);
    await expect(rows.nth(0).locator("[data-tool-diff]")).toHaveCSS("border-top-width", "0px");
    const frame = rows.nth(0).locator("[data-tool-diff-frame]");
    await expect(frame).toHaveCSS("border-top-width", "1px");
    const heading = frame.locator("[data-tool-diff-heading]");
    await expect(heading.locator("[data-tooltip-label]")).toHaveText(relativePath);
    await expect(heading.locator("[data-diff-counts]")).toHaveAttribute("data-diff-counts", "+1 -1");
    await heading.locator("[data-tooltip-label]").hover();
    await expect(page.getByRole("tooltip")).toHaveText(filePath);
    await buttons[1]!.focus();
    await page.keyboard.press("Enter");
    await expect(rows.nth(1).locator("[data-diff-line]")).toHaveCount(1);
    await buttons[2]!.click();
    await expect(rows.nth(2).locator("[data-diff-line]")).toHaveCount(1);
    await page.mouse.move(width - 1, 1);
    await page.screenshot({ path: `screenshots/tool-file-details-${width}.png`, animations: "disabled" });
  });
}

test("tool failure labels appear on hover and a viewed image paints inside its card", async ({ page }) => {
  await gotoScenario(page, "tool-file-details");
  const group = page.locator("[data-tool-run] > button[data-tool-toggle]").first();
  const someFailed = group.locator("[data-tool-run-failed]");
  await expect(someFailed).toHaveCSS("opacity", "0");
  await group.hover();
  await expect(someFailed).toHaveCSS("opacity", "1");
  if (await group.getAttribute("data-tool-toggle") === "false") await group.click();

  const command = page.locator('[data-tool-call="Bash"]');
  const button = command.locator("[data-tool-toggle]");
  const failure = button.locator("[data-tool-failed]");
  await expect(button).not.toHaveAttribute("title");
  expect(await button.evaluate((element) => [element, ...element.querySelectorAll("*")].flatMap((node) =>
    node.getAttributeNames().filter((name) => name.startsWith("aria-"))))).toEqual([]);
  await expect(failure).toHaveCSS("opacity", "0");
  await button.hover();
  await expect(failure).toHaveText("Exit code 1");
  await expect(failure).toHaveCSS("opacity", "1");
  await button.click();
  const exitCode = command.locator("[data-tool-exit]");
  await expect(exitCode).toHaveCSS("opacity", "0");
  await exitCode.hover();
  await expect(exitCode).toHaveCSS("opacity", "1");

  const viewed = page.locator('[data-tool-call="view_image"]');
  await viewed.locator("[data-tool-toggle]").click();
  const image = viewed.locator('[data-tool-card] [data-chat-image="ready"] img');
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
});
