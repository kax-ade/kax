import type { Download, Locator, Page } from "@playwright/test";
import { expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

export function pixelStudio(page: Page) {
  return page.locator('iframe[title="Pixel Studio"]').contentFrame();
}

export async function openPixelStudio(page: Page, scenario = "buddy-aseprite-open") {
  await gotoScenario(page, scenario);
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  const studio = pixelStudio(page);
  await expect(studio.locator(".px-studio")).toBeVisible();
  await expect(studio.getByLabel("Pixel canvas", { exact: true })).toBeVisible();
  return studio;
}

/** Read actual pixels, independent of React state and the export code. */
export async function canvasPixels(canvas: Locator): Promise<number[]> {
  return canvas.evaluate((element) => {
    const target = element as HTMLCanvasElement;
    return Array.from(target.getContext("2d")!.getImageData(0, 0, target.width, target.height).data);
  });
}

export async function drawPixel(canvas: Locator, x: number, y: number): Promise<void> {
  const size = await canvas.evaluate((element) => ({ width: (element as HTMLCanvasElement).width, height: (element as HTMLCanvasElement).height }));
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("Pixel canvas has no layout box");
  await canvas.click({ position: { x: (x + 0.5) * bounds.width / size.width, y: (y + 0.5) * bounds.height / size.height } });
}

export async function downloadedBytes(download: Download): Promise<Buffer> {
  expect(await download.failure()).toBeNull();
  const stream = await download.createReadStream();
  if (!stream) throw new Error("Export did not produce a readable download");
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Chromium's PNG decoder validates the file and its full pixel content without a new dependency. */
export async function decodePng(page: Page, bytes: Buffer) {
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return { width: canvas.width, height: canvas.height, pixels: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data) };
  }, bytes.toString("base64"));
}
