import {test,expect} from './_fixtures.js';
import {gotoScenario} from './_ready.js';

test('own Tripo credits require a full public-output review, retain the original job, and download without a new send',async({page},info)=>{
 await gotoScenario(page,'tripo-membership-chat');let view=page.frameLocator('iframe[title="Tripo Membership"]');await expect(view.getByText('100 Tripo credits',{exact:true})).toBeVisible();const prompt='A wooden garden bird '+ '完整提示 '.repeat(120)+'END OF EXACT PROMPT';await view.getByLabel('Model prompt',{exact:true}).fill(prompt);await view.getByRole('button',{name:'Review and generate',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText('PUBLIC');await expect(dialog).toContainText('END OF EXACT PROMPT');await expect(dialog).toContainText('tripo-original');expect(await page.evaluate(()=>window.__tripoFixture!.sends)).toBe(0);await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await expect(view.locator('[data-job-id]')).toContainText('working');expect(await page.evaluate(()=>window.__tripoFixture!.sends)).toBe(1);await view.getByRole('button',{name:'Read progress / retrieve output',exact:true}).click();await expect(view.locator('[data-job-id]')).toContainText('completed');await page.reload();view=page.frameLocator('iframe[title="Tripo Membership"]');await expect(view.locator('[data-job-id]')).toContainText('completed');const download=page.waitForEvent('download');await view.getByRole('button',{name:'Download original GLB',exact:true}).click();expect((await download).suggestedFilename()).toMatch(/^tripo-.*\.glb$/);expect(await page.evaluate(()=>({sends:window.__tripoFixture!.sends,exports:window.__tripoFixture!.exports}))).toEqual({sends:1,exports:1});await page.screenshot({path:info.outputPath('tripo-membership-complete.png'),fullPage:true});
});

test('uncertain recovery needs explicit unverified candidate review and keeps the charge warning after retrieval',async({page},info)=>{
 await page.setViewportSize({width:430,height:932});await gotoScenario(page,'tripo-membership-uncertain');const view=page.frameLocator('iframe[title="Tripo Membership"]');await expect(view.locator('[data-job-id]')).toContainText('original charge remains uncertain');await view.getByRole('button',{name:'Read recovery candidates',exact:true}).click();await view.getByRole('button',{name:'Review this exact recovery candidate',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText('NOT verified');await expect(dialog).toContainText('does not refund, settle or resend');await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await view.getByRole('button',{name:'Read progress / retrieve output',exact:true}).click();await expect(view.locator('[data-job-id]')).toContainText('completed');await expect(view.locator('[data-job-id]')).toContainText('New generation on this account is blocked');expect(await page.evaluate(()=>window.__tripoFixture!.sends)).toBe(0);expect(await view.locator('body').evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath('tripo-recovery-narrow.png'),fullPage:true});
});

test('automatic Toolbox text models use the ready own account and copy verified GLB separately from game import',async({page},info)=>{
 await gotoScenario(page,'toolbox-tripo-chat');const view=page.frameLocator('iframe[title="Toolbox"]');await view.getByLabel('Operation',{exact:true}).selectOption('tripo.text');await view.getByLabel('Request words',{exact:true}).fill('An own-credit wooden bird');await view.getByRole('button',{name:'Save request draft',exact:true}).click();await expect(view.getByLabel('Execution provider')).toHaveValue('auto');await view.getByRole('button',{name:'Start saved request',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText('your own Tripo Studio account');await expect(dialog).toContainText('PUBLIC');await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await expect(view.locator('[data-execution-id]')).toContainText('tripo');await view.getByRole('button',{name:'Refresh provider jobs',exact:true}).click();await expect(view.locator('[data-execution-id]')).toContainText('completed');await view.getByRole('button',{name:'Copy verified result 1 to shelf',exact:true}).click();await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await expect(view.locator('[data-result-id]')).toHaveCount(1);expect(await page.evaluate(()=>window.__toolboxFixture!.imports)).toEqual([]);expect(await page.evaluate(()=>({sends:window.__tripoFixture!.sends,coins:window.__tripoFixture!.coins}))).toEqual({sends:1,coins:0});await page.screenshot({path:info.outputPath('toolbox-tripo-result.png'),fullPage:true});
});

test('explicit Toolbox coin route records a second exact own-account exception before coin dispatch',async({page})=>{
 await gotoScenario(page,'toolbox-tripo-chat');
 const view=page.frameLocator('iframe[title="Toolbox"]');
 const dialog=page.getByRole('dialog');
 await view.getByLabel('Total Gear Zero chat allowance (coins)').fill('20');
 await view.getByRole('button',{name:'Review finite Gear Zero allowance',exact:true}).click();
 await expect(dialog).toContainText('total allowance to 20 Gear Zero coins');
 await dialog.getByRole('button',{name:'Set allowance',exact:true}).click();
 await view.getByLabel('Operation',{exact:true}).selectOption('tripo.text');
 await view.getByLabel('Request words',{exact:true}).fill('Owner specifically chooses coins');
 await view.getByRole('button',{name:'Save request draft',exact:true}).click();
 await view.getByLabel('Saved request provider',{exact:true}).selectOption('gear-zero');
 await view.getByRole('button',{name:'Start saved request',exact:true}).click();
 await expect(dialog).toContainText('exact server coin price');
 await dialog.getByRole('button',{name:'Allow once',exact:true}).click();
 await expect(dialog).toContainText('once-only route exception');
 await expect(dialog).toContainText('person_asked');
 expect(await page.evaluate(()=>window.__tripoFixture!.coins)).toBe(0);
 await dialog.getByRole('button',{name:'Allow once',exact:true}).click();
 await expect(view.locator('[data-execution-id]')).toContainText('queued');
 expect(await page.evaluate(()=>({sends:window.__tripoFixture!.sends,coins:window.__tripoFixture!.coins}))).toEqual({sends:0,coins:1});
});
