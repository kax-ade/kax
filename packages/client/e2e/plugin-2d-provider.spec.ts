// 2D Asset Studio with a paid image provider: the key check, the model picker that lists only what
// the key can call, and the cost estimate asked about before a generation starts (#1388, #1389, #1392).
import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';
import type { Page } from '@playwright/test';

async function studio(page: Page, paid: { threshold: number; keyValid: boolean; readinessFails?: boolean }) {
  await page.addInitScript((value) => { window.__cadre2dPaid = value; }, paid);
  await gotoScenario(page, 'buddy-plugin-pane-open');
  const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
  await expect(view.getByLabel('Pixel canvas', { exact: true })).toBeVisible();
  await view.getByRole('button', { name: 'AI & History', exact: true }).click();
  return view;
}
const generations = (page: Page) => page.evaluate(() => window.__cadre2dFixture!.generations);

test('a checked key lists its models with version and price, and a paid generation asks with its estimate first', async ({ page }) => {
  const view = await studio(page, { threshold: 0, keyValid: true });
  const setup = view.getByRole('region', { name: 'Image provider setup' });
  await expect(setup.getByRole('status')).toHaveText('Key works · 2 image models available');
  const picker = setup.getByRole('combobox', { name: 'Image model' });
  await expect(picker.locator('option')).toHaveText(['GPT Image 2.5 Sunburst · v2.5 · best available', 'GPT Image 2 · v2']);
  // The configured default is kept while the key offers it.
  await expect(picker).toHaveValue('gpt-image-2');
  await picker.selectOption('gpt-image-2.5-sunburst');
  await expect(setup).toContainText('≈$0.006 low · $0.013 medium · $0.053 high per image');
  await expect(setup.getByLabel('Estimated cost')).toContainText('about $0.053 per candidate (high quality). You will be asked before it starts.');

  await view.getByRole('textbox', { name: 'AI prompt', exact: true }).fill('Make the shirt blue');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  const dialog = view.getByTestId('cadre-frame-dialog');
  await expect(dialog).toContainText('Generate with GPT Image 2.5 Sunburst?');
  await expect(dialog).toContainText('Estimated cost: about $0.053 (high quality');
  await expect(dialog).toContainText('as of 2026-10-22');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(view.locator('.studio2d-footer')).toContainText('Generation cancelled · nothing was charged');
  expect(await generations(page)).toEqual([]);

  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await view.getByTestId('cadre-frame-dialog').getByRole('button', { name: 'OK' }).click();
  await expect(view.getByAltText('AI candidate')).toBeVisible({ timeout: 15000 });
  expect(await generations(page)).toEqual([{ method: 'editAsset', model: 'gpt-image-2.5-sunburst' }]);
});

test('a generation within the no-confirm amount starts without asking, and a dearer model still asks', async ({ page }) => {
  const view = await studio(page, { threshold: 0.1, keyValid: true });
  const picker = view.getByRole('combobox', { name: 'Image model' });
  await picker.selectOption('gpt-image-2.5-sunburst');
  await expect(view.getByLabel('Estimated cost')).toContainText('Starts without asking (at or below $0.10).');
  await view.getByRole('textbox', { name: 'AI prompt', exact: true }).fill('Make the shirt blue');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await expect(view.getByAltText('AI candidate')).toBeVisible({ timeout: 15000 });
  await expect(view.getByTestId('cadre-frame-dialog')).toHaveCount(0);
  expect(await generations(page)).toEqual([{ method: 'editAsset', model: 'gpt-image-2.5-sunburst' }]);

  await picker.selectOption('gpt-image-2');
  await expect(view.getByLabel('Estimated cost')).toContainText('about $0.21 per candidate');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await expect(view.getByTestId('cadre-frame-dialog')).toContainText('Estimated cost: about $0.21');
});

test('a refused key says what is wrong and what to do, and offers no models', async ({ page }) => {
  const view = await studio(page, { threshold: 0, keyValid: false });
  const setup = view.getByRole('region', { name: 'Image provider setup' });
  await expect(setup.getByRole('status')).toHaveText('Key problem');
  await expect(setup.getByRole('alert')).toContainText('The key was refused (401).');
  await expect(setup.getByRole('alert')).toContainText('Create a new key with your provider');
  await expect(setup.getByRole('combobox', { name: 'Image model' })).toHaveCount(0);
  await setup.getByText('What do I need?').click();
  await expect(setup).toContainText('OpenRouter, a service that resells many AI models under one key, is not supported here yet.');
});

test('when the provider cannot be read, a generation still asks before it starts', async ({ page }) => {
  const view = await studio(page, { threshold: 0, keyValid: true, readinessFails: true });
  await view.getByRole('textbox', { name: 'AI prompt', exact: true }).fill('Make the shirt blue');
  await view.getByRole('button', { name: 'Create candidate', exact: true }).click();
  await expect(view.getByTestId('cadre-frame-dialog')).toContainText('Generate with GPT Image 2?');
  await view.getByTestId('cadre-frame-dialog').getByRole('button', { name: 'Cancel' }).click();
  expect(await generations(page)).toEqual([]);
});
