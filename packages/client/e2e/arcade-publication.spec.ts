import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
for (const mode of ['dark','light'] as const) test(`Arcade requires a host gesture for publication and remix (${mode})`,async({page})=>{
  await page.goto(`/scenarios.html?scenario=gear-zero-arcade${mode==='light'?'&theme=light':''}`);
  const frame=page.frameLocator('iframe[title="Gear Zero Arcade"]');
  await expect(frame.getByRole('button',{name:'Review public publication',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>window.__gearZeroArcadeFixture!.calls)).toEqual(['arcade.inspect']);
  await frame.getByRole('button',{name:'Review public publication',exact:true}).click();
  const dialog=page.getByRole('dialog');await expect(dialog).toContainText('Publish uploaded version 3 (v3)');await expect(dialog).toContainText('Pond & Plate (fixture_game)');await expect(dialog).toContainText('each public change');await expect(dialog).not.toContainText('opens a web address');
  expect((await page.evaluate(()=>window.__gearZeroArcadeFixture!.calls)).includes('arcade.commit')).toBe(false);
  await mkdir('screenshots',{recursive:true});await page.screenshot({path:`screenshots/arcade-${mode}-confirmation.png`});
  await dialog.getByRole('button',{name:/allow once/i}).click();
  await expect(frame.getByRole('status')).toContainText('Publication confirmed');await expect(frame.getByRole('button',{name:'Review public publication',exact:true})).toBeDisabled();
  await frame.getByRole('button',{name:'Review enabling remix',exact:true}).click();await expect(dialog).toContainText('Allow other players to remix');await dialog.getByRole('button',{name:/allow once/i}).click();
  await expect(frame.getByRole('button',{name:'Review disabling remix',exact:true})).toBeEnabled();
  await page.screenshot({path:`screenshots/arcade-${mode}.png`});
  await page.setViewportSize({width:760,height:1450});await expect(frame.getByRole('button',{name:'Review disabling remix',exact:true})).toBeInViewport();await page.screenshot({path:`screenshots/arcade-narrow-${mode}.png`});
});
test('Arcade cancellation and cloud changes never claim publication',async({page})=>{
  await page.goto('/scenarios.html?scenario=gear-zero-arcade');const frame=page.frameLocator('iframe[title="Gear Zero Arcade"]');
  await frame.getByRole('button',{name:'Review public publication',exact:true}).click();const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:"Don't allow",exact:true}).click();
  await expect(frame.getByRole('status')).not.toContainText('Publication confirmed');expect((await page.evaluate(()=>window.__gearZeroArcadeFixture!.calls)).includes('arcade.commit')).toBe(false);
  await expect(frame.getByRole('button',{name:'Review public publication',exact:true})).toBeDisabled();
});
test('Arcade refuses cloud state changed after the review',async({page})=>{
  await page.goto('/scenarios.html?scenario=gear-zero-arcade');const frame=page.frameLocator('iframe[title="Gear Zero Arcade"]');
  await frame.getByRole('button',{name:'Review public publication',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();
  await page.evaluate(()=>window.__gearZeroArcadeFixture!.change());await dialog.getByRole('button',{name:/allow once/i}).click();
  await expect(frame.getByRole('status')).toContainText('game changed');await expect(frame.getByRole('button',{name:'Review public publication',exact:true})).toBeDisabled();
});
