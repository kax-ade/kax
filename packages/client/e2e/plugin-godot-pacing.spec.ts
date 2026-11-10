import {test,expect} from "./_fixtures.js";
import {gotoScenario} from "./_ready.js";

for(const width of [390,1280])test(`Godot pacing shows authored targets and labelled bot comparisons at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:1100});await gotoScenario(page,"buddy-game-preview");
  const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await frame.getByRole("button",{name:"Read pace targets",exact:true}).click();
  await expect(frame.locator(".pacing-status")).toContainText("Authored targets");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.some(c=>c.method==="pace.start"))).toBe(false);
  await expect(frame.locator(".pacing-results")).toContainText("Round checkpoint · from round");
  await frame.getByRole("button",{name:"Measure three profiles",exact:true}).click();
  await expect(frame.locator(".pacing-status")).toContainText("Completed");
  await expect(frame.locator(".pacing-results")).toContainText("20 s · early");
  await expect(frame.locator(".pacing-results")).toContainText("30 s · met");
  await expect(frame.locator(".pacing-results")).toContainText("45 s · late (capped)");
  await expect(frame.locator(".pacing-results")).toContainText("— · unreached");
  await expect(frame.locator(".pacing-notice")).toContainText("local owner access after confirmation");
  const methods=await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.map(c=>c.method));
  expect(methods.indexOf("fixture.pacing.confirm")).toBeLessThan(methods.indexOf("pace.start"));expect(methods).not.toContain("run.start");
  await frame.locator(".preview-pacing").scrollIntoViewIfNeeded();
  await page.screenshot({path:`screenshots/godot-pacing-${width}.png`,animations:"disabled"});
  expect(await frame.locator(".preview-pacing").evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
});
test("Godot pacing remains unavailable for an unsupported desktop",async({page})=>{
  await gotoScenario(page,"buddy-game-preview-unsupported");const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await expect(frame.getByRole("button",{name:"Read pace targets",exact:true})).toBeDisabled();
  await expect(frame.getByRole("button",{name:"Measure three profiles",exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.some(c=>c.method.startsWith("pace.")))).toBe(false);
});
