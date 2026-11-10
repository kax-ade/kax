import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';

test.beforeAll(() => mkdirSync('screenshots', { recursive: true }));
async function controls(page: Page, mode = '') {
  await gotoScenario(page, 'buddy-model-actions', mode ? { query: { blenderInstall: mode } } : undefined);
  const frame = page.locator('[data-cadre-plugin-pane] iframe').contentFrame();
  await expect(frame.getByTestId('3d-previewer')).toHaveAttribute('data-pbr-ready', '1');
  const panel = frame.locator('details:has(> summary:text-is("Blender program"))');
  await panel.locator('summary').click();
  return panel;
}
async function confirm(page: Page) { const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible(); await dialog.getByRole('button', { name: /allow|confirm|continue/i }).last().click(); await expect(dialog).toHaveCount(0); }
for (const width of [390, 1280]) test(`official private Blender install fills path after confirmation at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1200 });
  const panel = await controls(page);
  const install = panel.getByRole('button', { name: 'Install official Blender 5.2.1 privately', exact: true });
  await expect(install).toBeEnabled(); await install.click();
  const dialog = page.getByRole('dialog');
  await expect(panel.getByRole('button', { name: 'Cancel Blender installation', exact: true })).toBeHidden();
  await expect(dialog).toContainText('5.2.1'); await expect(dialog).toContainText('download.blender.org'); await expect(dialog).toContainText('6409e21de80994db');
  await page.screenshot({ path: `screenshots/blender-installer-confirm-${width}.png` });
  await confirm(page);
  await expect(panel.getByRole('button', { name: 'Cancel Blender installation', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Check and remember Blender', exact: true })).toBeDisabled();
  const input = panel.getByRole('textbox', { name: 'Remembered Blender executable path', exact: true });
  await expect(input).toHaveValue(/private\/cadre\/blender-toolchains/);
  await expect(panel.getByRole('status')).toContainText('Check and remember separately');
  await expect(panel.getByRole('button', { name: 'Forget remembered Blender', exact: true })).toBeDisabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await panel.screenshot({ path: `screenshots/blender-installer-controls-${width}.png` });
});
test('cancellation settles cleanup without filling or remembering an executable', async ({ page }) => {
  const panel = await controls(page); const input = panel.getByRole('textbox', { name: 'Remembered Blender executable path', exact: true });
  const before = await input.inputValue(); await panel.getByRole('button', { name: 'Install official Blender 5.2.1 privately', exact: true }).click(); await confirm(page);
  await panel.getByRole('button', { name: 'Cancel Blender installation', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText('cleanup complete'); await expect(input).toHaveValue(before);
  await expect(panel.getByRole('button', { name: 'Check and remember Blender', exact: true })).toBeEnabled();
});
for (const mode of ['unsupported', 'interrupted', 'fail']) test(`private Blender ${mode} keeps manual recovery`, async ({ page }) => {
  const panel = await controls(page, mode); const install = panel.getByRole('button', { name: 'Install official Blender 5.2.1 privately', exact: true });
  if (mode === 'fail') { await expect(install).toBeEnabled(); await install.click(); await confirm(page); await expect(panel.getByRole('status')).toContainText('digest mismatch'); }
  else if (mode === 'unsupported') await expect(install).toBeHidden();
  else await expect(install).toBeDisabled();
  const input = panel.getByRole('textbox', { name: 'Remembered Blender executable path', exact: true }); await input.fill('/manual/Blender'); await expect(input).toHaveValue('/manual/Blender');
  await expect(panel.getByRole('link', { name: 'Official Blender downloads' })).toHaveAttribute('href', 'https://www.blender.org/download/');
});
