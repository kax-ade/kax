import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openPixelStudio, pixelStudio, canvasPixels, drawPixel, downloadedBytes } from "./_aseprite.js";

async function watchFrameReload(page: Page): Promise<void> {
  await page.locator('iframe[title="Pixel Studio"]').evaluate((element) => {
    document.documentElement.dataset.asepriteFrameLoads = "0";
    element.addEventListener("load", () => {
      const count = Number(document.documentElement.dataset.asepriteFrameLoads ?? 0);
      document.documentElement.dataset.asepriteFrameLoads = String(count + 1);
    });
  });
}

/** Moving a real editor group reparents the iframe and makes Chromium load its srcdoc again. */
async function reloadThroughLayout(page: Page): Promise<void> {
  await page.evaluate(() => window.__cadreWorkbench!.setLayoutMode("workbench"));
  await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.moveActiveEditorGroupUp"));
  await expect(page.locator("html")).toHaveAttribute("data-aseprite-frame-loads", /^[1-9]\d*$/);
}

test.describe("Pixel Studio draft durability", () => {
  test("an accepted snapshot survives native frame reload before IndexedDB commits", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    await watchFrameReload(page);
    await page.evaluate(() => {
      const original = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const transaction = original.apply(this, args);
        if (this.name === "cadre.aseprite" && args[1] === "readwrite") {
          const deadline = Date.now() + 20_000;
          // Pending real IDB requests keep this transaction from committing. Other databases and
          // reads are untouched; the test explicitly releases it after checking the recovered image.
          const keepAlive = () => {
            if (document.documentElement.dataset.asepriteReleaseWrite === "true" || Date.now() > deadline) return;
            transaction.objectStore("drafts").get("e2e-keep-transaction-open").onsuccess = keepAlive;
          };
          keepAlive();
          document.documentElement.dataset.asepriteWriteHeld = "true";
          transaction.addEventListener("complete", () => { document.documentElement.dataset.asepriteWriteCommitted = "true"; });
        }
        return transaction;
      };
    });
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    const expected = await canvasPixels(canvas);
    expected.splice((4 * 128 + 4) * 4, 4, 255, 0, 127, 255);
    await drawPixel(canvas, 4, 4);
    await expect(page.locator("html")).toHaveAttribute("data-aseprite-write-held", "true");
    await reloadThroughLayout(page);
    const restored = pixelStudio(page).getByLabel("Pixel canvas", { exact: true });
    await expect(restored).toBeVisible();
    await expect.poll(() => canvasPixels(restored)).toEqual(expected);
    // The image must have come from the complete accepted snapshot, not a later database read.
    await expect(page.locator("html")).not.toHaveAttribute("data-aseprite-write-committed", "true");
    await page.evaluate(() => { document.documentElement.dataset.asepriteReleaseWrite = "true"; });
    await expect(page.locator("html")).toHaveAttribute("data-aseprite-write-committed", "true");
  });

  test("a quota-failed draft survives reload and a browser download cannot silently discard it", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    await watchFrameReload(page);
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.transaction.db.name === "cadre.aseprite") throw new DOMException("E2E quota exhausted", "QuotaExceededError");
        return original.apply(this, args);
      };
    });
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    const expected = await canvasPixels(canvas);
    expected.splice((4 * 128 + 4) * 4, 4, 255, 0, 127, 255);
    await drawPixel(canvas, 4, 4);
    await expect(studio.getByRole("alert")).toContainText(/save|storage/i);
    await reloadThroughLayout(page);
    const restored = pixelStudio(page);
    await expect(restored.getByLabel("Pixel canvas", { exact: true })).toBeVisible();
    await expect.poll(() => canvasPixels(restored.getByLabel("Pixel canvas", { exact: true }))).toEqual(expected);
    const download = page.waitForEvent("download");
    await restored.getByRole("button", { name: /^Export project/ }).click();
    const bytes = await downloadedBytes(await download);
    expect(bytes.readUInt16LE(4)).toBe(0xa5e0);
    await expect(restored.locator(".px-dot.dirty")).toBeVisible();
    await restored.getByRole("button", { name: "New", exact: true }).click();
    await expect(restored.getByRole("dialog", { name: "Replace this project?", exact: true })).toBeVisible();
    await restored.getByRole("button", { name: "Keep editing", exact: true }).click();
    expect(await canvasPixels(restored.getByLabel("Pixel canvas", { exact: true }))).toEqual(expected);
    // Closing the host tab has its own durability decision; requesting a browser download must
    // not clear that guard merely because an <a download> click was dispatched.
    const confirmation = page.waitForEvent("dialog");
    const closing = page.getByRole("tab", { name: /^Pixel Studio(?:,|$)/ }).getByRole("button", { name: /^Close/ }).click();
    const prompt = await confirmation;
    expect(prompt.type()).toBe("confirm");
    expect(prompt.message()).toContain("This Pixel Studio draft has not been saved.");
    expect(prompt.message()).toContain("A browser download cannot confirm that a file was saved.");
    await prompt.dismiss(); // Keep editing in the browser's native host confirmation.
    await closing;
    await expect(restored.getByLabel("Pixel canvas", { exact: true })).toBeVisible();
    expect(await canvasPixels(restored.getByLabel("Pixel canvas", { exact: true }))).toEqual(expected);
  });
});
