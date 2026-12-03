import {test,expect} from './_fixtures.js';
import {gotoScenario} from './_ready.js';

test('native Toolbox dispatch is host-reviewed once and survives reload into verified copy and separate import',async({page},info)=>{
 await gotoScenario(page,'toolbox-execution-chat');let view=page.frameLocator('iframe[title="Toolbox"]');await view.getByLabel('Request words',{exact:true}).fill('A native gardener reference');await view.getByRole('button',{name:'Save request draft',exact:true}).click();await view.getByRole('button',{name:'Start saved request',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText('ChatGPT included limits');await expect(dialog).toContainText('3–5×');expect(await page.evaluate(()=>window.__toolboxFixture!.generations)).toBe(0);await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await expect(view.locator('[data-execution-id]')).toContainText('queued');await view.getByRole('button',{name:'Refresh provider jobs',exact:true}).click();await expect(view.locator('[data-execution-id]')).toContainText('completed');expect(await page.evaluate(()=>window.__toolboxFixture!.generations)).toBe(1);await page.reload();view=page.frameLocator('iframe[title="Toolbox"]');await expect(view.locator('[data-execution-id]')).toContainText('completed');await expect(view.getByRole('button',{name:'Start saved request',exact:true})).toBeDisabled();await view.getByRole('button',{name:'Copy verified result 1 to shelf',exact:true}).click();await expect(dialog).toContainText('does not bind or replace');await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await expect(view.locator('[data-result-id]')).toHaveCount(1);expect(await page.evaluate(()=>window.__toolboxFixture!.results[0]!.source)).toMatch(/^references\/imported\//);expect(await page.evaluate(()=>window.__toolboxFixture!.imports)).toEqual([]);await page.screenshot({path:info.outputPath('toolbox-native-execution.png'),fullPage:true});await view.getByRole('button',{name:'Import this version',exact:true}).click();await view.getByTestId('cadre-frame-dialog').getByRole('button',{name:'OK',exact:true}).click();await expect.poll(()=>page.evaluate(()=>window.__toolboxFixture!.imports)).toHaveLength(1);
});

test('Toolbox decline cannot dispatch and an explicit API route retains the selected model and actual job',async({page})=>{
 await gotoScenario(page,'toolbox-execution-chat');let view=page.frameLocator('iframe[title="Toolbox"]');await view.getByLabel('Request words',{exact:true}).fill('A reviewed API reference');await view.getByRole('button',{name:'Save request draft',exact:true}).click();await view.getByLabel('Execution provider').selectOption('api');await view.getByRole('button',{name:'Start saved request',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toContainText('fake-image-v1');await expect(dialog).toContainText('0.1');await dialog.getByRole('button',{name:"Don't allow",exact:true}).click();expect(await page.evaluate(()=>window.__toolboxFixture!.generations)).toBe(0);await expect(view.locator('[data-execution-id]')).toHaveCount(0);await page.reload();view=page.frameLocator('iframe[title="Toolbox"]');await view.getByLabel('Execution provider').selectOption('api');await view.getByRole('button',{name:'Start saved request',exact:true}).click();await dialog.getByRole('button',{name:'Allow once',exact:true}).click();await expect(view.locator('[data-execution-id]')).toHaveCount(1);await view.getByRole('button',{name:'Refresh provider jobs',exact:true}).click();await expect(view.locator('[data-execution-id]')).toContainText('completed');expect(await page.evaluate(()=>Object.values(window.__toolboxFixture!.providerJobs!)[0]!.model)).toBe('fake-image-v1');expect(await page.evaluate(()=>window.__toolboxFixture!.generations)).toBe(1);
});

test('model, video and audio Toolbox operations use reviewed Gear Zero allowance and actual callbacks',async({page},info)=>{
 await page.setViewportSize({width:430,height:932});
 await gotoScenario(page,'toolbox-execution-chat');
 const view=page.frameLocator('iframe[title="Toolbox"]');
 const dialog=page.getByRole('dialog');
 await view.getByLabel('Total Gear Zero chat allowance (coins)').fill('50');
 await view.getByRole('button',{name:'Review finite Gear Zero allowance',exact:true}).click();
 await expect(dialog).toContainText('total allowance to 50 Gear Zero coins');
 await dialog.getByRole('button',{name:'Set allowance',exact:true}).click();
 for(const operation of ['tripo.text','seedance.text','elevenlabs.sfx']){
  const prompt=`Fake provider ${operation}`;
  await view.getByLabel('Operation',{exact:true}).selectOption(operation);
  await view.getByLabel('Request words',{exact:true}).fill(prompt);
  await view.getByRole('button',{name:'Save request draft',exact:true}).click();
  const draft=view.locator('[data-request-id]').filter({hasText:prompt});
  await draft.getByLabel('Saved request provider',{exact:true}).selectOption('gear-zero');
  await draft.getByRole('button',{name:'Start saved request',exact:true}).click();
  await expect(dialog).toContainText('10');
  await expect(dialog).toContainText('toolbox-account');
  await dialog.getByRole('button',{name:'Allow once',exact:true}).click();
  await view.getByRole('button',{name:'Refresh provider jobs',exact:true}).click();
 }
 await expect(view.locator('[data-execution-id]')).toHaveCount(3);
 for(const row of await view.locator('[data-execution-id]').all())await expect(row).toContainText('completed');
 expect(await page.evaluate(()=>window.__toolboxFixture!.generations)).toBe(3);
 expect(await page.evaluate(()=>window.__toolboxFixture!.imports)).toEqual([]);
 await view.locator('[data-execution-id]').first().screenshot({path:info.outputPath('toolbox-model-callback.png')});
 expect(await view.locator('body').evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:info.outputPath('toolbox-execution-narrow.png'),fullPage:true});
});

test('independent host stores atomically preserve concurrent result copy intents and snapshot identities',async({page})=>{
 await gotoScenario(page,'toolbox-execution-chat');
 const retained=await page.evaluate(async()=>{
  const {IndexedToolboxExecutions}=await import(/* @vite-ignore */ String('/src/plugins/toolboxExecutions.ts')) as typeof import('../src/plugins/toolboxExecutions.js');
  const first=new IndexedToolboxExecutions(),second=new IndexedToolboxExecutions(),id=crypto.randomUUID(),key='concurrent-copy-test';
  await first.begin({id,key,requestId:crypto.randomUUID(),fingerprint:'fingerprint',route:'gear-zero',operation:'tripo.text',createdAt:Date.now(),phase:'tracked',status:'completed'});
  await Promise.all([first.update(key,id,{copies:[{source:'genasset_one',path:'references/imported/one.glb'}]}),second.update(key,id,{copies:[{source:'genasset_two',path:'references/imported/two.glb'}]})]);
  const snapshotId=crypto.randomUUID();await first.update(key,id,{copies:[{source:'genasset_one',path:'references/imported/one.glb',snapshotId}]});
  await second.update(key,id,{copies:[{source:'genasset_one',path:'references/imported/one.glb'}]});
  const claims=await Promise.allSettled([first.update(key,id,{copies:[{source:'genasset_three',path:'references/imported/three.glb'}]},{claimCopySource:'genasset_three'}),second.update(key,id,{copies:[{source:'genasset_three',path:'references/imported/three.glb'}]},{claimCopySource:'genasset_three'})]);
  return {copies:(await first.list(key))[0]!.copies,snapshotId,claims:claims.map(result=>result.status)};
 });
 expect(retained.copies).toHaveLength(3);expect(retained.claims.sort()).toEqual(['fulfilled','rejected']);expect(retained.copies!.find(copy=>copy.source==='genasset_one')!.snapshotId).toBe(retained.snapshotId);
});
