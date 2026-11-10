import { test, expect } from './_fixtures.js';
import { gotoScenario } from './_ready.js';
test.use({ viewport: { width: 1920, height: 1200 } });
test('retained fixed Blender history requires confirmed restore and a separate import', async ({ page }) => {
 await gotoScenario(page, 'buddy-model-actions');
 const frame=page.locator('[data-cadre-plugin-pane] iframe').contentFrame();
 const viewer=frame.getByTestId('3d-previewer');await expect(viewer).toHaveAttribute('data-pbr-ready','1');
 await frame.getByRole('option',{name:/assets\/models\/crate\.glb/}).click();
 const panel=frame.getByRole('region',{name:'Game model actions'});
 await panel.getByText('Local Blender mesh tools',{exact:true}).click();
 await panel.getByRole('button',{name:'Refresh retained Blender history',exact:true}).click();
 const ready=panel.getByRole('article',{name:'Retained Blender 22222222-2222-4222-8222-222222222222'});
 const interrupted=panel.getByRole('article',{name:'Retained Blender 33333333-3333-4333-8333-333333333333'});
 await expect(ready.getByText(/ready · repair/)).toBeVisible();
 await expect(interrupted.getByRole('button',{name:/Restore/})).toHaveCount(0);
 await ready.scrollIntoViewIfNeeded();await page.screenshot({path:'screenshots/blender-durable-history.png'});
 await ready.getByRole('button',{name:'Restore retained Blender result for review',exact:true}).click();
 let dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();
 await expect(panel.getByRole('button',{name:'Import Blender result as new asset',exact:true})).toHaveCount(0);
 await dialog.getByRole('button',{name:/allow|confirm|continue/i}).last().click();
 await expect(panel.getByRole('status')).toContainText('Restored for review only');
 await expect(viewer).not.toHaveAttribute('data-pbr-model','assets/imported/models/blender-fixture.glb');
 await panel.getByRole('button',{name:'Import Blender result as new asset',exact:true}).click();dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();await dialog.getByRole('button',{name:/allow|confirm|continue/i}).last().click();
 await expect(viewer).toHaveAttribute('data-pbr-model','assets/imported/models/blender-fixture.glb');
});
test('an uncertain Blender import names the duplicate risk before reconciliation', async({page})=>{
 await gotoScenario(page,'buddy-model-actions');const frame=page.locator('[data-cadre-plugin-pane] iframe').contentFrame();await expect(frame.getByTestId('3d-previewer')).toHaveAttribute('data-pbr-ready','1');await frame.getByRole('option',{name:/assets\/models\/crate\.glb/}).click();const panel=frame.getByRole('region',{name:'Game model actions'});await panel.getByText('Local Blender mesh tools',{exact:true}).click();await panel.getByRole('button',{name:'Refresh retained Blender history',exact:true}).click();await expect(panel.getByRole('status')).toContainText('already imported');const row=panel.getByRole('article',{name:'Retained Blender 44444444-4444-4444-8444-444444444444'});await row.getByRole('button',{name:'Reconcile uncertain import and restore (may duplicate)',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();await dialog.getByRole('button',{name:/allow|confirm|continue/i}).last().click();await expect(panel.getByRole('status')).toContainText('No job was rerun');await expect(panel.getByRole('button',{name:'Import Blender result as new asset',exact:true})).toBeVisible();
});
test('global private capacity cleanup is separately confirmed and grants no foreign restore',async({page})=>{
 await gotoScenario(page,'buddy-model-actions');const frame=page.locator('[data-cadre-plugin-pane] iframe').contentFrame();await expect(frame.getByTestId('3d-previewer')).toHaveAttribute('data-pbr-ready','1');await frame.getByRole('option',{name:/assets\/models\/crate\.glb/}).click();const panel=frame.getByRole('region',{name:'Game model actions'});await panel.getByText('Local Blender mesh tools',{exact:true}).click();await panel.getByRole('button',{name:'Review private Blender storage capacity',exact:true}).click();await expect(panel.getByRole('status')).toContainText('64 of 64');await expect(panel.getByRole('button',{name:'Restore retained Blender result for review',exact:true})).toHaveCount(0);await panel.getByRole('button',{name:'Forget other-workspace private Blender custody',exact:true}).click();const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();await dialog.getByRole('button',{name:/allow|confirm|continue/i}).last().click();await expect(panel.getByRole('status')).toContainText('Sources and imported assets are kept');await expect(panel.getByRole('button',{name:'Forget other-workspace private Blender custody',exact:true})).toHaveCount(0);
});
