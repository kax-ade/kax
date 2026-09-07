import { test, expect } from "./_fixtures.js";
import { openPixelStudio, pixelStudio, canvasPixels, drawPixel, downloadedBytes, decodePng } from "./_aseprite.js";

// Every test receives a new browser context: drafts do not cross between cases, even with fullyParallel.
test.describe("Pixel Studio real editing", () => {
  test("pencil changes actual pixels and undo/redo restores both versions", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const before = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByRole("button", { name: "Pencil", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    await drawPixel(canvas, 4, 4);
    await expect.poll(() => canvasPixels(canvas)).not.toEqual(before);
    const after = await canvasPixels(canvas);
    expect(after.slice((4 * 128 + 4) * 4, (4 * 128 + 4) * 4 + 4)).toEqual([255, 0, 127, 255]);
    await studio.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).toEqual(before);
    await studio.getByRole("button", { name: "Redo", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).toEqual(after);
  });

  test("saved and restored drafts require confirmation before replacement", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const original = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    await drawPixel(canvas, 4, 4);
    const edited = await canvasPixels(canvas);
    await expect(studio.getByRole("status")).toHaveText("Draft saved to Cadre");
    await expect(studio.locator(".px-dot.dirty")).toHaveCount(0);

    const confirmation = studio.getByRole("dialog", { name: "Replace this project?", exact: true });
    for (const name of ["✦ Load example", "New"]) {
      await studio.getByRole("button", { name, exact: true }).click();
      await expect(confirmation).toContainText("also replaces its saved draft");
      await confirmation.getByRole("button", { name: "Keep editing", exact: true }).click();
      expect(await canvasPixels(canvas)).toEqual(edited);
    }
    await studio.getByRole("button", { name: "◇ Workflow", exact: true }).click();
    const workflow = studio.getByRole("dialog", { name: "Pixel workflow", exact: true });
    await workflow.getByRole("button", { name: "Run workflow", exact: true }).click();
    await workflow.getByRole("button", { name: "Open as new sprite", exact: true }).click();
    await expect(confirmation).toBeVisible();
    await confirmation.getByRole("button", { name: "Keep editing", exact: true }).click();
    expect(await canvasPixels(canvas)).toEqual(edited);

    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await expect(page.locator('iframe[title="Pixel Studio"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await page.getByRole("menuitem", { name: "Pixel Studio", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).toEqual(edited);
    await studio.getByRole("button", { name: "✦ Load example", exact: true }).click();
    await expect(confirmation).toBeVisible();
    await confirmation.getByRole("button", { name: "Keep editing", exact: true }).click();
    expect(await canvasPixels(canvas)).toEqual(edited);
    await studio.getByRole("button", { name: "✦ Load example", exact: true }).click();
    await confirmation.getByRole("button", { name: "Replace project", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).toEqual(original);
  });

  test("hotkeys during a stroke cannot switch its frame or drawing tool", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const first = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "Frame 2", exact: true }).click();
    const second = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "Frame 1", exact: true }).click();
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error("Canvas did not render");
    const screen = (x: number) => ({ x: bounds.x + (x + 0.5) * bounds.width / 128, y: bounds.y + 4.5 * bounds.height / 96 });
    const from = screen(4), to = screen(8);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.keyboard.press("Space");
    for (const key of ["b", "e", "l"]) await page.keyboard.press(key);
    await page.waitForTimeout(200);
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.mouse.up();
    await expect(studio.getByRole("button", { name: "Play animation", exact: true })).toBeVisible();
    await expect(studio.getByRole("button", { name: "Pencil", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(studio.getByRole("button", { name: "Frame 1", exact: true })).toHaveAttribute("aria-pressed", "true");
    for (let x = 4; x <= 8; x++) first.splice((4 * 128 + x) * 4, 4, 255, 0, 127, 255);
    expect(await canvasPixels(canvas)).toEqual(first);
    await studio.getByRole("button", { name: "Frame 2", exact: true }).click();
    expect(await canvasPixels(canvas)).toEqual(second);
  });

  test("layer visibility changes the composite and can be restored", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const before = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "Hide Moon courier", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).not.toEqual(before);
    await studio.getByRole("button", { name: "Show Moon courier", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).toEqual(before);
  });

  test("duplicate/remove frame preserve artwork and playback advances the actual canvas", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const before = await canvasPixels(canvas);
    const frames = studio.getByRole("button", { name: /^Frame \d+$/ });
    await expect(frames).toHaveCount(8);
    await studio.getByRole("button", { name: "Duplicate frame", exact: true }).click();
    await expect(frames).toHaveCount(9);
    expect(await canvasPixels(canvas)).toEqual(before);
    await studio.getByRole("button", { name: "Delete frame", exact: true }).click();
    await expect(frames).toHaveCount(8);
    await studio.getByRole("button", { name: "Play animation", exact: true }).click();
    await expect.poll(() => canvasPixels(canvas)).not.toEqual(before);
    await studio.getByRole("button", { name: "Pause animation", exact: true }).click();
    const stopped = await canvasPixels(canvas);
    // Wait over one full frame duration; a pause that only relabels its button must fail.
    await page.waitForTimeout(300);
    expect(await canvasPixels(canvas)).toEqual(stopped);
  });

  test("PNG and editable Aseprite exports round-trip all frame pixels and layers", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const original = await canvasPixels(canvas);
    const pngDownload = page.waitForEvent("download");
    await studio.getByRole("button", { name: "PNG frame ↗", exact: true }).click();
    const png = await downloadedBytes(await pngDownload);
    const decoded = await decodePng(page, png);
    expect([decoded.width, decoded.height]).toEqual([128, 96]);
    expect(decoded.pixels).toEqual(original);

    const aseDownload = page.waitForEvent("download");
    await studio.getByRole("button", { name: /^Export project/ }).click();
    const ase = await downloadedBytes(await aseDownload);
    expect(ase.readUInt32LE(0)).toBe(ase.length);
    expect(ase.readUInt16LE(4)).toBe(0xa5e0);
    expect(ase.readUInt16LE(6)).toBe(8);
    expect([ase.readUInt16LE(8), ase.readUInt16LE(10)]).toEqual([128, 96]);
    const framePixels: number[][] = [];
    for (let index = 1; index <= 8; index++) {
      await studio.getByRole("button", { name: `Frame ${index}`, exact: true }).click();
      framePixels.push(await canvasPixels(canvas));
    }

    // Import the flattened PNG first, so re-opening the .aseprite must reconstruct its layers and frames.
    await studio.locator('input[type="file"]').setInputFiles({ name: "flat.png", mimeType: "image/png", buffer: png });
    await expect(studio.getByRole("button", { name: /^Frame \d+$/ })).toHaveCount(1);
    expect(await canvasPixels(canvas)).toEqual(original);
    await studio.locator('input[type="file"]').setInputFiles({ name: "roundtrip.aseprite", mimeType: "application/octet-stream", buffer: ase });
    await studio.getByRole("dialog").getByRole("button", { name: "Replace project", exact: true }).click();
    await expect(studio.getByRole("button", { name: /^Frame \d+$/ })).toHaveCount(8);
    for (const name of ["Midnight sky", "Moon & skyline", "Rooftop garden", "Moon courier", "Fireflies"]) {
      await expect(studio.getByRole("button", { name: "Select layer " + name, exact: true })).toBeVisible();
    }
    for (let index = 1; index <= 8; index++) {
      await studio.getByRole("button", { name: `Frame ${index}`, exact: true }).click();
      expect(await canvasPixels(canvas)).toEqual(framePixels[index - 1]);
    }
  });

  test("sprite sheet contains each animation frame at native pixel size", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const frames: number[][] = [];
    for (let index = 1; index <= 8; index++) {
      await studio.getByRole("button", { name: `Frame ${index}`, exact: true }).click();
      frames.push(await canvasPixels(canvas));
    }
    const download = page.waitForEvent("download");
    await studio.getByRole("button", { name: "Sprite sheet ↗", exact: true }).click();
    const sheet = await decodePng(page, await downloadedBytes(await download));
    expect([sheet.width, sheet.height]).toEqual([1024, 96]);
    for (let index = 0; index < 8; index++) {
      const pixels: number[] = [];
      for (let y = 0; y < 96; y++) {
        const from = (y * sheet.width + index * 128) * 4;
        pixels.push(...sheet.pixels.slice(from, from + 128 * 4));
      }
      expect(pixels).toEqual(frames[index]);
    }
  });

  test("ASK sends the selected pixels and prompt to the bound Cadre session", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const before = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "Select", exact: true }).click();
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error("Canvas did not render");
    const screen = (x: number, y: number) => ({ x: bounds.x + (x + 0.5) * bounds.width / 128, y: bounds.y + (y + 0.5) * bounds.height / 96 });
    const from = screen(57, 34), to = screen(77, 60);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
    await studio.getByRole("button", { name: "✦ Ask about selection", exact: true }).click();
    const dialog = studio.getByRole("dialog", { name: "Ask Cadre", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Send to Cadre", exact: true })).toBeDisabled();
    await dialog.getByLabel("Ask prompt", { exact: true }).fill("Give the courier a brighter scarf; keep the pixel scale.");
    await dialog.getByRole("button", { name: "Send to Cadre", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const requests = await page.evaluate(() => window.__cadreAsepriteFixture!.requests);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.machineId).toBe("machine-studio");
    expect(request.sessionId).toBe("session-editor");
    expect(request.prompt).toBe("Give the courier a brighter scarf; keep the pixel scale.\n\nPixel Studio selection: x=57, y=34, width=21, height=27.");
    expect(request.fileName).toBe("moonlit-courier-selection.png");
    const png = Buffer.from(request.pngBase64, "base64");
    expect(png.length).toBe(request.bytes);
    const sent = await decodePng(page, png);
    expect([sent.width, sent.height]).toEqual([168, 216]);
    const expected: number[] = [];
    for (let y = 0; y < sent.height; y++) for (let x = 0; x < sent.width; x++) {
      const source = ((34 + Math.floor(y / 8)) * 128 + 57 + Math.floor(x / 8)) * 4;
      expected.push(...before.slice(source, source + 4));
    }
    expect(sent.pixels).toEqual(expected);
    expect(await canvasPixels(canvas)).toEqual(before);
  });

  test("the blueprint workflow previews, exports, and opens an editable sprite", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const original = await canvasPixels(canvas);
    await studio.getByRole("button", { name: "◇ Workflow", exact: true }).click();
    const dialog = studio.getByRole("dialog", { name: "Pixel workflow", exact: true });
    await dialog.getByLabel("Workflow source", { exact: true }).selectOption("layer");
    await dialog.getByLabel("Workflow preset", { exact: true }).selectOption("crop-outline");
    await dialog.getByRole("button", { name: "Run workflow", exact: true }).click();
    await expect(dialog.getByRole("img", { name: "Workflow result", exact: true })).toBeVisible();
    expect(await canvasPixels(canvas)).toEqual(original);
    const download = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Export workflow PNG", exact: true }).click();
    const result = await decodePng(page, await downloadedBytes(await download));
    expect(result.width).toBeGreaterThan(10);
    expect(result.width).toBeLessThan(128);
    expect(result.height).toBeGreaterThan(10);
    expect(result.height).toBeLessThan(96);
    expect(result.pixels.some((value, index) => index % 4 === 3 && value === 0)).toBe(true);
    expect(result.pixels.some((value, index) => index % 4 === 3 && value === 255)).toBe(true);
    await dialog.getByRole("button", { name: "Open as new sprite", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(canvas).toHaveAttribute("width", String(result.width));
    await expect(canvas).toHaveAttribute("height", String(result.height));
    expect(await canvasPixels(canvas)).toEqual(result.pixels);
    await expect(studio.getByRole("button", { name: /^Frame \d+$/ })).toHaveCount(1);
    await expect(studio.getByRole("button", { name: /^Select layer / })).toHaveCount(1);
  });

  test("a failed file import leaves the current artwork editable", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    const before = await canvasPixels(canvas);
    await studio.locator('input[type="file"]').setInputFiles({ name: "broken.aseprite", mimeType: "application/octet-stream", buffer: Buffer.from("not an Aseprite file") });
    await expect(studio.getByRole("alert")).toBeVisible();
    expect(await canvasPixels(canvas)).toEqual(before);
    await expect(studio.getByRole("button", { name: /^Frame \d+$/ })).toHaveCount(8);
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByRole("button", { name: "Pencil", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    await drawPixel(canvas, 4, 4);
    await expect.poll(() => canvasPixels(canvas)).not.toEqual(before);
  });

  test("switching plugin tabs immediately after a stroke retains the edit", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    const edited = await canvasPixels(canvas);
    edited.splice((4 * 128 + 4) * 4, 4, 255, 0, 127, 255);
    await drawPixel(canvas, 4, 4);
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await page.getByRole("menuitem", { name: "2D Asset Studio", exact: true }).click();
    await expect(page.locator('iframe[title="2D Asset Studio"]')).toBeVisible();
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await page.getByRole("menuitem", { name: "Pixel Studio", exact: true }).click();
    await expect.poll(() => canvasPixels(pixelStudio(page).getByLabel("Pixel canvas", { exact: true }))).toEqual(edited);
  });

  test("an edit survives immediately closing and reopening the real plugin panel", async ({ page }) => {
    const studio = await openPixelStudio(page);
    const canvas = studio.getByLabel("Pixel canvas", { exact: true });
    await studio.getByRole("button", { name: "Select layer Fireflies", exact: true }).click();
    await studio.getByRole("button", { name: "Pencil", exact: true }).click();
    await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
    const edited = await canvasPixels(canvas);
    edited.splice((4 * 128 + 4) * 4, 4, 255, 0, 127, 255);
    await drawPixel(canvas, 4, 4);
    // Do not wait for Saved: closing immediately must not drop the newly committed stroke.
    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await expect(page.locator('iframe[title="Pixel Studio"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await page.getByRole("menuitem", { name: "Pixel Studio", exact: true }).click();
    const reopened = pixelStudio(page);
    await expect(reopened.getByLabel("Pixel canvas", { exact: true })).toBeVisible();
    await expect.poll(() => canvasPixels(reopened.getByLabel("Pixel canvas", { exact: true }))).toEqual(edited);
    await expect(reopened.getByRole("button", { name: /^Frame \d+$/ })).toHaveCount(8);
  });
});
