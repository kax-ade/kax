import { readFile } from "node:fs/promises";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const [width, mode] of [[390, "light"], [1280, "light"], [1280, "dark"]] as const) {
  test(`feedback reviews and downloads only chosen context at ${width}px ${mode}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, "settings-about", { query: { mode } });
    await page.getByRole("button", { name: "Prepare feedback", exact: true }).click();
    const dialog = page.getByTestId("feedback-dialog");
    await dialog.getByLabel("Subject", { exact: true }).fill("View failed password=private-fixture");
    await dialog.getByLabel("What happened? What did you expect?", { exact: true }).fill("Expected the preview at /Users/private-person/project to open.");
    await expect(dialog.getByRole("button", { name: "Save report (.json)", exact: true })).toBeDisabled();
    // A real raster made in the browser, through the production decoder/canvas path.
    const data = await page.evaluate(() => {
      const canvas = document.createElement("canvas"); canvas.width = 4; canvas.height = 4;
      const ctx = canvas.getContext("2d")!; ctx.fillStyle = "#5ba588"; ctx.fillRect(0, 0, 4, 4);
      return canvas.toDataURL("image/png").split(",")[1]!;
    });
    await dialog.getByLabel("Choose a screenshot (optional)", { exact: true }).setInputFiles({ name: "private-screenshot-name.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") });
    await expect(dialog.getByRole("img", { name: "Screenshot included in feedback" })).toBeVisible();
    await dialog.getByRole("button", { name: "Review report", exact: true }).click();
    const preview = await dialog.getByLabel("Report text (redacted)", { exact: true }).inputValue();
    expect(preview).not.toContain("private-fixture");
    expect(preview).not.toContain("private-person");
    expect(preview).not.toContain("Diagnostics");
    await page.screenshot({ path: `test-results/feedback-${width}-${mode}.png` });
    const downloadPromise = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Save report (.json)", exact: true }).click();
    const download = await downloadPromise;
    const contents = await readFile((await download.path())!, "utf8");
    const report = JSON.parse(contents);
    expect(report.text).toBe(preview);
    expect(report.screenshot).toMatchObject({ width: 4, height: 4 });
    expect(report.screenshot.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(contents).not.toContain("private-screenshot-name");
    await dialog.getByLabel("Include redacted diagnostics", { exact: true }).check();
    await expect(dialog.getByLabel("Report text (redacted)", { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Save report (.json)", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: "Review report", exact: true }).click();
    await expect(dialog.getByLabel("Report text (redacted)", { exact: true })).toContainText("--- Diagnostics ---");
    await dialog.getByRole("button", { name: "Remove screenshot", exact: true }).click();
    await expect(dialog.getByRole("img")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Save report (.json)", exact: true })).toBeDisabled();
  });
}

test("invalid raster selection reports an error without discarding the feedback", async ({ page }) => {
  await gotoScenario(page, "settings-about");
  await page.getByRole("button", { name: "Prepare feedback", exact: true }).click();
  const dialog = page.getByTestId("feedback-dialog");
  await dialog.getByLabel("Subject", { exact: true }).fill("Keep this draft");
  await dialog.getByLabel("Choose a screenshot (optional)", { exact: true }).setInputFiles({ name: "bad.png", mimeType: "image/png", buffer: Buffer.from("not an image") });
  await expect(dialog.getByRole("alert")).toContainText("Could not prepare this screenshot");
  await expect(dialog.getByLabel("Subject", { exact: true })).toHaveValue("Keep this draft");
  await expect(dialog.getByRole("img")).toHaveCount(0);
});

for (const mime of ["image/jpeg", "image/webp"]) {
  test(`feedback accepts a real ${mime} and converts it to PNG`, async ({ page }) => {
    await gotoScenario(page, "settings-about");
    await page.getByRole("button", { name: "Prepare feedback", exact: true }).click();
    const dialog = page.getByTestId("feedback-dialog");
    const data = await page.evaluate((mime) => {
      const canvas = document.createElement("canvas"); canvas.width = 20; canvas.height = 10;
      return canvas.toDataURL(mime).split(",")[1]!;
    }, mime);
    await dialog.getByLabel("Choose a screenshot (optional)", { exact: true }).setInputFiles({ name: "screenshot", mimeType: mime, buffer: Buffer.from(data, "base64") });
    await expect(dialog.getByRole("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });
}
