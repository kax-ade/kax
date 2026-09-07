import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';
import { canvasPixels, drawPixel, decodePng } from './_pixels.js';
import type { Page } from '@playwright/test';
async function studio(page: Page) {
  await gotoScenario(page, 'buddy-plugin-pane-open');
  const frame = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
  await expect(frame.getByLabel('Pixel canvas', { exact: true })).toBeVisible();
  return frame;
}
test('discovers workspace PNGs, preserves drafts per file, and writes the edited pixels only on Save', async ({ page }) => {
  const view = await studio(page), canvas = view.getByLabel('Pixel canvas', { exact: true });
  await view.getByLabel('Brush color', { exact: true }).fill('#ff007f'); await drawPixel(canvas, 4, 4);
  const edited = await canvasPixels(canvas);
  await expect(view.locator('.studio2d-footer')).toContainText('Draft saved');
  expect(await page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(0);
  await view.getByRole('button', { name: 'Resources', exact: true }).click();
  await view.getByRole('option', { name: /item.png/ }).click();
  await expect(view.locator('.studio2d-savebar')).toContainText('art/item.png');
  await view.getByRole('button', { name: 'Resources', exact: true }).click();
  await view.getByRole('option', { name: /hero.png/ }).click();
  await expect.poll(() => canvasPixels(canvas)).toEqual(edited);
  await view.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(1);
  const bytes = await page.evaluate(() => Array.from(window.__cadre2dFixture!.files.get('art/hero.png')!.bytes));
  expect((await decodePng(page, Buffer.from(bytes))).pixels).toEqual(edited);
});
test('external writes conflict with dirty edits and never overwrite the draft', async ({ page }) => {
  const view = await studio(page), canvas = view.getByLabel('Pixel canvas', { exact: true });
  await drawPixel(canvas, 2, 2); const edited = await canvasPixels(canvas);
  await page.evaluate(() => window.__cadre2dFixture!.change('art/hero.png'));
  await expect(view.getByRole('alert').filter({ hasText: 'source changed outside' })).toBeVisible({ timeout: 10000 });
  expect(await canvasPixels(canvas)).toEqual(edited);
  await view.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(view.getByRole('alert').filter({ hasText: 'CONFLICT' })).toBeVisible();
  expect(await page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(0);
});
test('AI candidates require explicit acceptance and an accepted result is a new editable layer', async ({ page }) => {
  const view = await studio(page), canvas = view.getByLabel('Pixel canvas', { exact: true });
  const original = await canvasPixels(canvas);
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await view.getByRole('textbox', { name: 'AI prompt', exact: true }).fill('Make the shirt blue');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await expect(view.getByAltText('AI candidate')).toBeVisible({ timeout: 15000 });
  expect(await canvasPixels(canvas)).toEqual(original);
  await view.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(view.getByRole('button', { name: 'Select layer AI candidate', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(0);
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await view.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(1);
  await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  await page.getByRole('menuitem', { name: '2D Asset Studio', exact: true }).click();
  await expect(view.getByRole('button', { name: 'Select layer AI candidate', exact: true })).toBeVisible();
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await expect(view.locator('.studio2d-history')).toHaveCount(1);
});
test('pixel animation opens with its editable layers and timing intact', async ({ page }) => {
  const view = await studio(page);
  await view.getByRole('button', { name: 'Resources', exact: true }).click();
  await view.getByRole('option', { name: /courier.aseprite/ }).click();
  await expect(view.locator('.px-frame')).toHaveCount(8);
  await expect(view.getByRole('button', { name: 'Select layer Fireflies', exact: true })).toBeVisible();
  await view.getByRole('button', { name: 'Export .aseprite', exact: true }).click();
});
test('explicit source reload replaces the saved dirty draft and survives switching files', async ({ page }) => {
  const view = await studio(page), canvas = view.getByLabel('Pixel canvas', { exact: true });
  await drawPixel(canvas, 2, 2);
  await expect(view.locator('.studio2d-footer')).toContainText('Draft saved');
  await page.evaluate(() => window.__cadre2dFixture!.change('art/hero.png'));
  await view.getByRole('button', { name: 'Reload source', exact: true }).click({ timeout: 10000 });
  await view.getByTestId('cadre-frame-dialog').getByRole('button', { name: 'OK', exact: true }).click();
  await expect(view.locator('.studio2d-footer')).toContainText('Source loaded');
  const reloaded = await canvasPixels(canvas);
  for (const name of [/item.png/, /hero.png/]) {
    await view.getByRole('button', { name: 'Resources', exact: true }).click();
    await view.getByRole('option', { name }).click();
    await expect(view.locator('.studio2d-footer')).toContainText('Source loaded');
  }
  expect(await canvasPixels(canvas)).toEqual(reloaded);
  await expect(view.getByRole('button', { name: 'Reload source', exact: true })).toHaveCount(0);
});
test('late AI candidates never apply to a newer edit and accepted drafts survive closing the pane', async ({ page }) => {
  const view = await studio(page), canvas = view.getByLabel('Pixel canvas', { exact: true });
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await view.getByLabel('AI prompt').fill('Change the shirt');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await expect(view.getByAltText('AI candidate')).toBeVisible({ timeout: 15000 });
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await drawPixel(canvas, 4, 4); const edited = await canvasPixels(canvas);
  await expect(view.locator('.studio2d-footer')).toContainText('Draft saved');
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await view.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(view.getByRole('alert')).toContainText('earlier document state');
  expect(await canvasPixels(canvas)).toEqual(edited);
  await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  await page.getByRole('menuitem', { name: '2D Asset Studio', exact: true }).click();
  await expect.poll(() => canvasPixels(canvas)).toEqual(edited);
});
test('a high-entropy 4K image crosses the segmented bridge and saves at its original dimensions', async ({ page }) => {
  test.setTimeout(180000);
  const view = await studio(page);
  const encodedSize = await page.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 4096;
    const context = canvas.getContext('2d')!, image = context.createImageData(4096, 4096);
    const random = new Uint8Array(image.data.buffer);
    for (let offset = 0; offset < random.length; offset += 65536) crypto.getRandomValues(random.subarray(offset, offset + 65536));
    for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
    context.putImageData(image, 0, 0);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    window.__cadre2dFixture!.files.set('large.png', { bytes, mime: 'image/png', mtime: 1 });
    return bytes.length;
  });
  expect(encodedSize).toBeGreaterThan(32 * 1024 * 1024);
  await view.getByRole('button', { name: 'Resources', exact: true }).click();
  await view.getByRole('button', { name: 'Refresh resources', exact: true }).click();
  await view.getByRole('option', { name: /large.png/ }).click();
  const canvas = view.getByLabel('Pixel canvas', { exact: true });
  await expect(canvas).toHaveAttribute('width', '4096', { timeout: 60000 });
  await view.getByLabel('Brush color', { exact: true }).fill('#ff007f');
  await drawPixel(canvas, 1024, 1024);
  await expect(view.locator('.studio2d-footer')).toContainText('Draft saved', { timeout: 60000 });
  await view.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__cadre2dFixture!.writes), { timeout: 60000 }).toBe(1);
  expect(await page.evaluate(async () => {
    const bytes = window.__cadre2dFixture!.files.get('large.png')!.bytes;
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
    const dimensions = [bitmap.width, bitmap.height]; bitmap.close(); return dimensions;
  })).toEqual([4096, 4096]);
});

test('Agent output remains discoverable when the resource catalogue omits its path', async ({ page }) => {
  const view = await studio(page);
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  await view.getByLabel('Run with').selectOption('agent');
  await view.getByLabel('AI prompt').fill('Change the shirt with the session Agent');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await expect(view.getByRole('status').filter({ hasText: 'Waiting for Agent output' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__cadreAssetStudioFixture!.calls.some(call => call.startsWith('sendInput:')))).toBe(true);
  await page.evaluate(() => {
    const request = window.__cadreAssetStudioFixture!.calls.find(call => call.startsWith('sendInput:'))!;
    const output = request.match(/Write the candidate PNG to (.+?) in the current workspace/)![1]!;
    const fixture = window.__cadre2dFixture!;
    fixture.unlisted.add(output);
    fixture.files.set(output, { ...fixture.files.get('art/item.png')! });
  });
  await expect(view.getByAltText('AI candidate')).toBeVisible({ timeout: 15000 });
  expect(await page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(0);
});

test('recovers a legacy Pixel Studio draft as an editable copy and retains its original data', async ({ page }) => {
  const view = await studio(page);
  const seeded = await page.evaluate(async () => {
    const fixture = window.__cadre2dFixture!, bytes = fixture.files.get('courier.aseprite')!.bytes, identity = fixture.identity!;
    // The store key's layout (`pluginScopeKey`): a session tab keys by its chat even though it now carries its directory too.
    const key = identity.contextId === undefined ? [identity.machineId, identity.sessionId!] : ['scope', JSON.stringify([identity.contextId, identity.machineId, identity.sessionId !== undefined ? 'session' : 'project', identity.sessionId ?? identity.workspacePath])];
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('cadre.aseprite', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('drafts');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result, tx = database.transaction('drafts', 'readwrite');
        tx.objectStore('drafts').put({ name: 'Recovered courier', bytes }, key);
        tx.oncomplete = () => { database.close(); resolve(); }; tx.onerror = () => reject(tx.error);
      };
    });
    return { size: bytes.length, key };
  });
  await view.getByRole('button', { name: 'Resources', exact: true }).click();
  await view.getByRole('button', { name: 'Recover Pixel Studio draft', exact: true }).click();
  await expect(view.locator('.studio2d-savebar')).toContainText('Recovered courier.aseprite');
  await expect(view.locator('.px-frame')).toHaveCount(8);
  expect(await page.evaluate(key => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('cadre.aseprite', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result, read = database.transaction('drafts').objectStore('drafts').get(key);
      read.onsuccess = () => { resolve(read.result?.bytes.length ?? 0); database.close(); }; read.onerror = () => reject(read.error);
    };
  }), seeded.key)).toBe(seeded.size);
  expect(await page.evaluate(() => window.__cadre2dFixture!.writes)).toBe(0);
});

test('workspace polling pauses while the pane is hidden and resumes immediately when revealed', async ({ page }) => {
  await studio(page);
  const frame = page.locator('iframe[title="2D Asset Studio"]');
  await frame.evaluate(element => { element.style.display = 'none'; });
  // Let the browser deliver its visibility observer and settle the already-started read.
  await page.waitForTimeout(500);
  const hidden = await page.evaluate(() => window.__cadre2dFixture!.resourceCalls);
  await page.waitForTimeout(6000); // covers both the 2 s source check and 5 s catalogue interval
  expect(await page.evaluate(() => window.__cadre2dFixture!.resourceCalls)).toBe(hidden);
  await frame.evaluate(element => { element.style.display = ''; });
  await expect.poll(() => page.evaluate(() => window.__cadre2dFixture!.resourceCalls), { timeout: 1500 }).toBeGreaterThan(hidden);
});
