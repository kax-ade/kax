// Invoked by the explicit Rust phone browser proof. Binds loopback only.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const [url, artifacts] = process.argv.slice(2);
assert.equal(new URL(url).hostname, '127.0.0.1');
const browser = await chromium.launch({channel: 'chrome', headless: true});
const watchdog = setTimeout(() => { void browser.close().finally(() => process.exit(1)); }, 30000);
try {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  const reports = [];
  page.on('request', request => {
    if (request.url() === `${url}metrics` && request.method() === 'POST') { const body=request.postData(); if(body)reports.push(JSON.parse(body)); }
  });
  await page.goto(url);
  const game = page.frameLocator('#game');
  await game.locator('#game').waitFor();
  await page.waitForFunction(() => document.querySelector('#state').textContent === 'Reporting browser cadence');
  await game.locator('body').evaluate(() => { setTimeout(() => { throw new Error('phone-proof-runtime-error'); }, 50); });
  await page.waitForTimeout(4300);
  assert.ok(reports.some(report => report.frames > 0 && report.errors.includes('Uncaught Error: phone-proof-runtime-error')));
  assert.ok(reports.every((report, index) => index === 0 || report.sequence > reports[index - 1].sequence));
  await mkdir(artifacts, {recursive: true});
  await page.screenshot({path: `${artifacts}/phone-wrapper.png`});
  await page.getByRole('button', {name: 'Stop reporting'}).click();
  await page.waitForTimeout(300);
  // Beacon bodies may be omitted by CDP; the Rust server asserts the received closed report.
  assert.equal(await page.locator('#game').getAttribute('src'), 'about:blank');
  console.log(`Real Chromium: ${reports.length} reports, RAF callbacks, runtime error, closed report and iframe teardown verified.`);
} finally {
  clearTimeout(watchdog);
  await browser.close();
}
