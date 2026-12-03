import { mkdirSync } from 'node:fs';
import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';
import type { Page } from '@playwright/test';
test.beforeAll(()=>mkdirSync('screenshots',{recursive:true}));
async function confirm(page:Page){const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();await dialog.getByRole('button',{name:/allow|confirm|continue/i}).last().click();}
for(const width of [390,1280]){
 test(`original-chat save cards require separate export and put-back at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:1000});await gotoScenario(page,'buddy-blender-save-cards');
  const evidence=page.getByRole('region',{name:'Blender save evidence'});
  await expect(evidence).toBeVisible();await expect(evidence.getByRole('article')).toHaveCount(3);
  await expect(evidence).toContainText('Each new card keeps an owner-only byte snapshot for explicit review');
  const card=evidence.getByRole('article',{name:'Blender save 3 for hero'});await card.scrollIntoViewIfNeeded();
  expect(await evidence.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await page.screenshot({path:`screenshots/blender-save-cards-${width}.png`});
  await card.getByRole('button',{name:'Review current retained document',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('88888888-8888-4888-8888-000000000003');
  await expect(card.getByRole('button',{name:'Put reviewed edits back',exact:true})).toHaveCount(0);await confirm(page);
  await expect(card).toContainText('reviewed');await card.getByText('Inspect export and recovery report',{exact:true}).click();
  await page.screenshot({path:`screenshots/blender-save-review-${width}.png`});
  await card.getByRole('button',{name:'Put reviewed edits back',exact:true}).click();await confirm(page);
  await expect(evidence.getByRole('status')).toContainText('Reviewed edits put back');await expect(card).toContainText('imported asset assets/imported/models/blender-fixture.glb');
  await expect(card.getByRole('checkbox')).not.toBeChecked();await expect(card.getByRole('button',{name:'Close inspected review',exact:true})).toBeDisabled();await card.getByRole('checkbox').check();
  await card.getByRole('button',{name:'Close inspected review',exact:true}).click();await confirm(page);await expect(card).toContainText('review closed (imported)');
  expect(await page.evaluate(()=>(window as unknown as {__cadreBlenderSaveSends:number}).__cadreBlenderSaveSends)).toBe(0);
 });
}
test('Not now dismisses the selected observation without export or agent input',async({page})=>{
 await gotoScenario(page,'buddy-blender-save-cards');const evidence=page.getByRole('region',{name:'Blender save evidence'}),card=evidence.getByRole('article',{name:'Blender save 3 for hero'});
 await card.getByRole('button',{name:'Not now',exact:true}).click();await confirm(page);await expect(card).toContainText('dismissed');
 const calls=await page.evaluate(()=>(window as unknown as {__cadreBlenderSaveCalls:{method:string}[]}).__cadreBlenderSaveCalls);
 expect(calls.some(call=>['blender.editor.export','blender.importing','model.replace'].includes(call.method))).toBe(false);expect(await page.evaluate(()=>(window as unknown as {__cadreBlenderSaveSends:number}).__cadreBlenderSaveSends)).toBe(0);
});
