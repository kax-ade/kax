import { fileURLToPath } from 'node:url';
import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';

test('a service failure is actionable and never claims there are no files or that permissions are read-only', async ({ page }) => {
  await gotoScenario(page, 'buddy-plugin-pane-open');
  const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
  await expect(view.getByLabel('Pixel canvas', {exact:true})).toBeVisible();
  await page.evaluate(() => { window.__cadre2dFixture!.scanError = 'The plugin service is missing'; window.__cadreWorkbench!.closeActiveEditor(); });
  await page.getByRole('button', {name:'Plugins',exact:true}).click();
  await page.getByRole('menuitem', {name:'2D Asset Studio',exact:true}).click();
  await expect(view.getByRole('alert')).toContainText('The plugin service is missing');
  await expect(view.getByText('Connecting…', {exact:true})).toHaveCount(0);
  await expect(view.getByText('Read-only workspace', {exact:true})).toHaveCount(0);
  await expect(view.getByText('No supported 2D resources in this workspace.', {exact:true})).toHaveCount(0);
  await page.evaluate(() => { window.__cadre2dFixture!.scanError = ''; });
  await view.getByRole('button', {name:'Retry resource scan'}).click();
  await expect(view.getByLabel('Pixel canvas', {exact:true})).toBeVisible();
  await expect(view.getByRole('button', {name:'Save',exact:true})).toBeEnabled();
});

test('large catalogues render a bounded window and search beyond the first page', async ({ page }) => {
  await gotoScenario(page, 'buddy-plugin-pane-open');
  const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
  await expect(view.getByLabel('Pixel canvas', {exact:true})).toBeVisible();
  await page.evaluate(() => { const state = window.__cadre2dFixture!, image = state.files.get('art/hero.png')!; for (let i = 0; i < 410; i++) state.files.set(`nested/assets/resource-${i}.png`, {...image}); });
  await view.getByRole('button', {name:'Resources',exact:true}).click();
  await view.getByRole('button', {name:'Refresh resources'}).click();
  await expect.poll(() => view.getByRole('listbox', {name:'2D resources'}).getByRole('option').count()).toBeLessThan(40);
  await view.getByLabel('Search resources').fill('resource-409');
  await expect(view.getByRole('option', {name:/resource-409.png/})).toBeVisible();
  await view.getByRole('option', {name:/resource-409.png/}).click();
  await expect(view.locator('.studio2d-savebar')).toContainText('resource-409.png');
});


test('the asset list stays visible beside the editor in a narrow pane', async ({ page }) => {
  await page.setViewportSize({width: 1000, height: 800});
  await gotoScenario(page, 'buddy-plugin-pane-open');
  const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
  await expect(view.getByRole('listbox', {name:'2D resources'})).toBeVisible();
  await expect(view.getByRole('option', {name:/hero.png/})).toBeVisible();
  await expect(view.getByLabel('Pixel canvas', {exact:true})).toBeVisible();
  const list = await view.getByRole('listbox', {name:'2D resources'}).boundingBox();
  const editor = await view.locator('.studio2d-center').boundingBox();
  expect(list!.x + list!.width).toBeLessThanOrEqual(editor!.x);
  await view.getByRole('option', {name:/hero.png/}).click();
  await expect(view.getByRole('listbox', {name:'2D resources'})).toBeVisible();
  const longPath = 'evidence/improvement/before/assets/moonwood/characters/long-path.png';
  await page.evaluate(path => { const state = window.__cadre2dFixture!; state.files.set(path, {...state.files.get('art/hero.png')!}); }, longPath);
  await view.getByLabel('Search resources').fill('long-path');
  const row = view.getByRole('option', {name:/long-path.png/});
  await expect(row).toBeVisible();
  const bounds = await row.boundingBox(), caption = await row.locator('small').boundingBox();
  expect(caption!.y + caption!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height);
  await expect(row).toHaveAttribute('title', longPath);
  await page.screenshot({path: fileURLToPath(new URL('../screenshots/2d-permanent-asset-list.png', import.meta.url))});
});
