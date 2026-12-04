import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';
test.describe.serial('game assets catalogue', () => {
 test('Add draft appends to the bound composer and never sends it',async ({page})=>{
  await gotoScenario(page,'game-assets-chat');const frame=page.frameLocator('iframe[title="Game Assets"]');await frame.getByLabel('Select need:gardener',{exact:true}).check();await frame.getByRole('button',{name:'Add selection to chat',exact:true}).click();await frame.getByRole('button',{name:'Add draft to chat',exact:true}).click();await expect(frame.getByRole('status')).toContainText('bound chat composer');
  await expect(page.getByRole('textbox',{name:'Message',exact:true})).toHaveValue(/Rooftop gardener/);expect(await page.evaluate(()=>window.__gameAssetsFixture!.writes)).toEqual([]);expect(await page.evaluate(()=>window.__gameAssetsFixture!.prepared)).toBe(2);
 });
 for (const theme of ['dark', 'light']) test(`requirements, evidence and make preview render (${theme})`, async ({page}) => {
  await gotoScenario(page, `game-assets-${theme}`); const frame = page.frameLocator('iframe[title="Game Assets"]');
  await expect(frame.getByRole('heading', {name:'Game Assets',exact:true})).toBeVisible(); await expect(frame.getByText('Rooftop gardener',{exact:true})).toBeVisible();
  expect(await page.evaluate(() => window.__gameAssetsFixture!.writes)).toEqual([]);
  await page.screenshot({path:`screenshots/game-assets-${theme}.png`});
  await frame.locator('.gc-group').first().scrollIntoViewIfNeeded();await page.screenshot({path:`screenshots/game-assets-requirements-${theme}.png`});
  await frame.getByLabel('Select need:gardener',{exact:true}).check(); await frame.getByLabel('Select need:music',{exact:true}).check(); await frame.getByRole('button',{name:'Prepare make request',exact:true}).click();
  await expect(frame.getByLabel('Prepared request',{exact:true})).toHaveValue(/Rooftop gardener/); await expect(frame.getByLabel('Prepared request',{exact:true})).not.toHaveValue(/Evening theme/); await expect(frame.getByText('1 Final requirements excluded.',{exact:false})).toBeVisible();
  expect(await page.evaluate(() => window.__gameAssetsFixture!.writes)).toEqual([]); await frame.getByRole('button',{name:'Close request preview',exact:true}).click();
  await frame.getByRole('button',{name:'Files',exact:true}).click(); await expect(frame.getByText('Used · code reference',{exact:true}).first()).toBeVisible(); await expect(frame.getByText('New',{exact:true})).toBeVisible();
  await page.screenshot({path:`screenshots/game-assets-files-${theme}.png`});
  await page.setViewportSize({width:760,height:850}); expect(await frame.locator('body').evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true); await frame.locator('.gc-file-list').scrollIntoViewIfNeeded();expect(await frame.locator('.gc-file button').first().evaluate(button=>button.getBoundingClientRect().width)).toBeGreaterThan(100);await page.screenshot({path:`screenshots/game-assets-narrow-${theme}.png`});
 });
 test('a source conflict retains the draft and original baseline across refresh',async ({page})=>{
  await gotoScenario(page,'game-assets-dark');const frame=page.frameLocator('iframe[title="Game Assets"]');await frame.getByRole('button',{name:'Edit Rooftop gardener',exact:true}).click();await frame.getByLabel('Description',{exact:true}).fill('Keep my draft');await page.evaluate(()=>{window.__gameAssetsFixture!.snapshot.sources.needs.version='external';window.__gameAssetsFixture!.snapshot.rows[0]!.description='External source';});
  await frame.getByRole('button',{name:'Save requirement',exact:true}).click();const allow=page.getByRole('dialog').getByRole('button',{name:'Allow once',exact:true});if(await allow.isVisible())await allow.click();await expect(frame.getByRole('alert')).toContainText('changed');await frame.getByRole('button',{name:'Refresh files',exact:true}).click();await expect(frame.getByRole('status')).toContainText('Latest files loaded');await expect(frame.getByLabel('Description',{exact:true})).toHaveValue('Keep my draft');await frame.getByLabel('Description',{exact:true}).scrollIntoViewIfNeeded();await expect(frame.getByLabel('Description',{exact:true})).toBeVisible();await page.screenshot({path:'screenshots/game-assets-conflict.png'});expect(await page.evaluate(()=>window.__gameAssetsFixture!.writes)).toEqual([]);
 });
});
