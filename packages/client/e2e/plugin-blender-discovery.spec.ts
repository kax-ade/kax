import { mkdirSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';

test.beforeAll(() => mkdirSync('screenshots', { recursive: true }));

async function programControls(page: Page): Promise<Locator> {
  await gotoScenario(page, 'buddy-model-actions');
  const frame = page.locator('[data-cadre-plugin-pane] iframe').contentFrame();
  await expect(frame.getByTestId('3d-previewer')).toHaveAttribute('data-pbr-ready', '1');
  const programs = frame.locator('details:has(> summary:text-is("Blender program"))');
  await programs.locator('summary').click();
  await expect(programs.getByRole('button', { name: 'Find installed Blender', exact: true })).toBeEnabled();
  await expect(programs.getByRole('button', { name: 'Check and remember Blender', exact: true })).toBeEnabled();
  await expect(programs.getByRole('status')).toContainText('No remembered Blender');
  return programs;
}

async function confirm(page: Page) {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /allow|confirm|continue/i }).last().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

for (const width of [1280, 1920]) {
  test(`Blender discovery selects only after explicit confirmation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1200 });
    const programs = await programControls(page);
    await programs.getByRole('button', { name: 'Find installed Blender', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await programs.getByRole('button', { name: 'Use this Blender path', exact: true }).click();
    const input = programs.getByRole('textbox', { name: 'Remembered Blender executable path', exact: true });
    await expect(input).toHaveValue('/Applications/Blender 4.5.app/Contents/MacOS/Blender');
    await expect(programs.getByRole('status')).toContainText('No remembered Blender');
    await programs.getByRole('button', { name: 'Check and remember Blender', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('/Applications/Blender 4.5.app/Contents/MacOS/Blender');
    await expect(programs.getByRole('status')).toContainText('No remembered Blender');
    await confirm(page);
    await expect(programs.getByRole('status')).toContainText('Remembered: /Applications/Blender 4.5.app');
    await expect(programs.getByRole('status')).toContainText('Blender 4.5.3');
    await page.screenshot({ path: `screenshots/blender-discovery-${width}.png` });
    await programs.screenshot({ path: `screenshots/blender-discovery-controls-${width}.png` });
    await programs.getByRole('button', { name: 'Forget remembered Blender', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await confirm(page);
    await expect(programs.getByRole('status')).toContainText('No remembered Blender');
    await expect(programs.getByRole('button', { name: 'Forget remembered Blender', exact: true })).toBeDisabled();
  });
}

test('failed explicit Blender check preserves remembered evidence and Find preserves typed input', async ({ page }) => {
  const programs = await programControls(page);
  const input = programs.getByRole('textbox', { name: 'Remembered Blender executable path', exact: true });
  await programs.getByRole('button', { name: 'Use this Blender path', exact: true }).click();
  await programs.getByRole('button', { name: 'Check and remember Blender', exact: true }).click();
  await confirm(page);
  await expect(programs.getByRole('status')).toContainText('Remembered: /Applications/Blender 4.5.app');
  await input.fill('/Applications/Other.app/Contents/MacOS/Blender');
  await programs.getByRole('button', { name: 'Find installed Blender', exact: true }).click();
  await expect(input).toHaveValue('/Applications/Other.app/Contents/MacOS/Blender');
  await programs.getByRole('button', { name: 'Check and remember Blender', exact: true }).click();
  await confirm(page);
  await expect(programs.getByRole('status')).toHaveText('the plugin bridge could not complete this request');
  await expect(input).toHaveValue('/Applications/Other.app/Contents/MacOS/Blender');
  await expect(programs.getByRole('button', { name: 'Forget remembered Blender', exact: true })).toBeEnabled();
  await programs.getByRole('button', { name: 'Find installed Blender', exact: true }).click();
  await expect(programs.getByRole('status')).toContainText('Remembered: /Applications/Blender 4.5.app');
  await expect(input).toHaveValue('/Applications/Other.app/Contents/MacOS/Blender');
});

for (const width of [1280, 1920]) {
  test(`native Blender chooser fills without execution and preserves cancel at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1200 });
    const programs = await programControls(page);
    const picker = programs.getByRole('button', { name: 'Choose Blender application', exact: true });
    await expect(picker).toBeEnabled();
    const input = programs.getByRole('textbox', { name: 'Remembered Blender executable path', exact: true });
    await picker.click();
    await expect(input).toHaveValue('/Applications/Blender Picked.app/Contents/MacOS/Blender');
    await expect(programs.getByRole('status')).toContainText('Chosen path only');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(programs.getByRole('button', { name: 'Forget remembered Blender', exact: true })).toBeDisabled();
    await picker.click();
    await expect(input).toHaveValue('/Applications/Blender Picked.app/Contents/MacOS/Blender');
    await programs.getByRole('button', { name: 'Check and remember Blender', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('/Applications/Blender Picked.app/Contents/MacOS/Blender');
    await confirm(page);
    await expect(programs.getByRole('status')).toContainText('Remembered: /Applications/Blender Picked.app');
    await page.screenshot({ path: `screenshots/blender-picker-${width}.png` });
    await programs.screenshot({ path: `screenshots/blender-picker-controls-${width}.png` });
    await picker.click();
    await expect(programs.getByRole('status')).toHaveText('the plugin bridge could not complete this request');
    await expect(input).toHaveValue('/Applications/Blender Picked.app/Contents/MacOS/Blender');
  });
}
