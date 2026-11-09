import {test,expect} from './_fixtures.js';
import type {Locator,Page} from '@playwright/test';
import {gotoScenario} from './_ready.js';

async function captureVisibleCards(page:Page,cards:Locator,path:string){
 const bounds=await cards.boundingBox(),viewport=page.viewportSize();
 if(!bounds||!viewport)throw new Error('Action cards are not visible.');
 const y=Math.max(0,bounds.y),height=Math.min(viewport.height,bounds.y+bounds.height)-y;
 if(height<=0)throw new Error('Action cards are outside the viewport.');
 await page.screenshot({path,clip:{x:bounds.x,y,width:bounds.width,height}});
}

test.use({viewport:{width:1920,height:1080}});
test('offline actions render a real service-produced skinned preview before an explicit confirmed apply',async({page})=>{
 await gotoScenario(page,'buddy-model-actions');
 const frame=page.locator('[data-cadre-plugin-pane] iframe').contentFrame(),viewer=frame.getByTestId('3d-previewer');
 await expect(viewer).toHaveAttribute('data-pbr-ready','1');
 await viewer.getByRole('option',{name:/^assets\/models\/humanoid.glb/}).click();
 const panel=frame.getByRole('region',{name:'Game model actions'});
 await expect(panel.getByText('52 skin joints · 0 clips')).toBeVisible();
 await panel.getByText('Offline action library · 252 free motions',{exact:true}).click();
 await panel.getByLabel('Search offline actions',{exact:true}).fill('sword');
 await panel.getByRole('button',{name:'Search offline actions',exact:true}).click();
 await expect(panel.locator('.library-action-card svg')).toHaveCount(32);
 await expect(panel.getByText('Library-person poses. Preview a motion on your model before applying it.',{exact:true})).toBeVisible();
 const attack=panel.getByLabel('Sword Attack · 1.5s',{exact:true});
 await attack.focus();await page.keyboard.press('Space');
 await expect(attack).toBeChecked();
 await expect(attack).toBeFocused();
 await panel.getByRole('button',{name:'Preview Sword Attack',exact:true}).click();
 await expect(viewer).toHaveAttribute('data-pbr-preview','1');
 await expect(viewer.getByLabel('Animation clip',{exact:true}).locator('option')).toHaveCount(1);
 await expect(viewer.getByLabel('Animation clip',{exact:true})).toContainText('ual1-sword-attack');
 await expect(attack).toBeChecked();
 const singleCalls=await page.evaluate(()=>window.__cadreThreeDPreviewerFixture?.modelCalls);
 expect(singleCalls?.filter(call=>call.method==='model.preview').at(-1)?.params).toMatchObject({actions:['ual1-sword-attack']});
 expect(singleCalls?.some(call=>call.method==='model.apply')).toBe(false);
 await captureVisibleCards(page,panel.locator('.library-action-cards'),'screenshots/offline-action-thumbnail-cards-dark.png');
 await panel.getByLabel('Sword Attack · 1.5s',{exact:true}).check();
 await panel.getByLabel('Sword Aerial Combo Loop · 1.0s · loop',{exact:true}).check();
 await panel.getByRole('button',{name:'Preview selected offline actions',exact:true}).click();
 await expect(viewer).toHaveAttribute('data-pbr-preview','1').catch(async error=>{console.log('Preview status:',await panel.locator('[role=status]').allTextContents());throw error;});
 await expect(viewer.getByLabel('Animation clip',{exact:true})).toContainText('ual1-sword-attack');
 const calls=await page.evaluate(()=>window.__cadreThreeDPreviewerFixture?.modelCalls);
 expect(calls?.some(call=>call.method==='model.apply')).toBe(false);
 await expect(panel.getByText(/In-memory preview only/)).toBeVisible();
 await viewer.getByRole('button',{name:'Pause animation',exact:true}).click();
 const time=viewer.getByLabel('Animation time',{exact:true});
 const paused=await time.getAttribute('data-time');await page.waitForTimeout(150);await expect(time).toHaveAttribute('data-time',paused!);
 await viewer.getByLabel('Animation clip',{exact:true}).selectOption('1');
 await viewer.getByRole('button',{name:'Play animation',exact:true}).click();
 await expect(time).not.toHaveAttribute('data-time','0.000');
 await page.screenshot({path:'screenshots/offline-actions-preview.png'});
 await panel.getByRole('button',{name:'Apply selected offline actions',exact:true}).click();
 const confirmation=page.getByRole('dialog');await expect(confirmation).toBeVisible();
 await confirmation.getByRole('button',{name:/allow|confirm|continue/i}).last().click();
 await expect(viewer).toHaveAttribute('data-pbr-model',/assets\/imported\/models\/[a-f0-9]{64}\.glb/);
 await expect(panel.getByText('52 skin joints · 2 clips')).toBeVisible();
 await expect(viewer).not.toHaveAttribute('data-pbr-preview','1');
 await panel.getByText('Retained model versions',{exact:true}).click();
 await expect(panel.getByRole('button',{name:'Roll back game thing',exact:true})).toBeVisible();
 await page.screenshot({path:'screenshots/offline-actions-applied.png'});
});

test('offline action thumbnails remain legible in the light theme',async({page})=>{
 await gotoScenario(page,'buddy-model-actions',{query:{mode:'light'}});
 const frame=page.locator('[data-cadre-plugin-pane] iframe').contentFrame(),viewer=frame.getByTestId('3d-previewer');
 await expect(viewer).toHaveAttribute('data-pbr-ready','1');
 await viewer.getByRole('option',{name:/^assets\/models\/humanoid.glb/}).click();
 const panel=frame.getByRole('region',{name:'Game model actions'});
 await panel.getByText('Offline action library · 252 free motions',{exact:true}).click();
 await panel.getByLabel('Search offline actions',{exact:true}).fill('sword');
 await panel.getByRole('button',{name:'Search offline actions',exact:true}).click();
 await expect(panel.locator('.library-action-card svg')).toHaveCount(32);
 await captureVisibleCards(page,panel.locator('.library-action-cards'),'screenshots/offline-action-thumbnail-cards-light.png');
 expect((await page.evaluate(()=>window.__cadreThreeDPreviewerFixture?.modelCalls))?.some(call=>['model.preview','model.apply'].includes(call.method))).toBe(false);
});
