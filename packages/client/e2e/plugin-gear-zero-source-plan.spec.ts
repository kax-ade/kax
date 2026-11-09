import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// The real frame/host bridge with explicit source metadata doubles. No upload occurs.
for (const width of [1120, 360]) test(`source plan reviews held paths before consent at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 1200 });
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe=page.locator('iframe[title="Gear Zero Sync"]');const view=iframe.contentFrame();
  await view.locator("#upload-open").click();
  await iframe.evaluate((element,width)=>element.style.setProperty("width",`${width}px`,"important"),width);
  await page.evaluate(()=>window.__gearZeroSyncFixture!({phase:"source-plan",action:"push",operation:"aabbcc",sourcePlan:{revision:"plan-one",confirmed:false,plan:{taken:[{path:"main.gd",bytes:1024}],heldBack:[{path:`references/chat/${"x".repeat(180)}<img src=x>.png`,bytes:8388608}],bytes:1024,carried:[],recipeBytes:null,over:null}}},false));
  await expect(view.locator("#source-plan-summary")).toContainText("1 included files · 1.0 KiB; 1 held-back files · 8.00 MiB");
  await expect(view.locator("#source-plan-held")).toContainText("<img src=x>.png");
  await expect(view.locator("#source-plan-held img")).toHaveCount(0);
  await expect(view.locator("#resume")).toBeDisabled();
  await expect(view.locator("#source-plan-confirm")).toBeEnabled();
  expect(await page.evaluate(()=>window.__gearZeroSourcePlanCalls)).toEqual([]);
  await view.locator("#source-plan-review").scrollIntoViewIfNeeded();
  expect(await view.locator("#source-plan-review").evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  expect(await view.locator("#source-plan-held").evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await iframe.screenshot({path:`screenshots/gear-zero-source-plan-${width}.png`});
  await view.locator("#source-plan-confirm").click();
  await expect.poll(()=>page.evaluate(()=>window.__gearZeroSourcePlanCalls!.map(call=>call.method))).toEqual(["scope.confirm","task.start"]);
  const calls=await page.evaluate(()=>window.__gearZeroSourcePlanCalls!);
  expect(calls[0].params).toMatchObject({sourcePlanRevision:"plan-one"});
  expect(calls[1].params).toMatchObject({action:"resume"});
});

test("source required overlimit remains blocked and names its largest paths",async({page})=>{
  await gotoScenario(page,"buddy-gear-zero-sync");const view=page.locator('iframe[title="Gear Zero Sync"]').contentFrame();await view.locator("#upload-open").click();
  await page.evaluate(()=>window.__gearZeroSyncFixture!({phase:"source-plan",action:"push",operation:"aabbcc",sourcePlan:{revision:"blocked",confirmed:false,plan:{taken:[{path:"required.gd",bytes:268435457}],heldBack:[],bytes:268435457,carried:[],recipeBytes:null,over:{limit:"file",allowed:268435456,files:1,bytes:268435457,largest:[{path:"required.gd",bytes:268435457}]}}}},false));
  await expect(view.locator("#source-plan-blocker")).toContainText("required.gd");await expect(view.locator("#source-plan-confirm")).toBeDisabled();
  await expect(view.locator("#cancel")).toBeEnabled();expect(await page.evaluate(()=>window.__gearZeroSourcePlanCalls)).toEqual([]);
});
