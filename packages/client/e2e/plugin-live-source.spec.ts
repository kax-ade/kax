import {test,expect} from "./_fixtures.js";
import {gotoScenario} from "./_ready.js";

for(const width of [390,1280]) test(`source tuning requires explicit preview and save at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:1000});
  await gotoScenario(page,"buddy-game-preview");
  await page.evaluate(()=>window.__cadreGamePreviewFixture!.enableSourceBinding());
  const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await frame.getByRole("button",{name:"Play",exact:true}).click();
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await frame.getByRole("button",{name:"Read controls",exact:true}).click();
  await frame.locator('[data-value-id="motion.speed"]').fill("120");
  await frame.getByRole("button",{name:"Apply Movement speed",exact:true}).click();
  await expect(frame.locator('[data-value-id="motion.speed"]')).toHaveValue("120");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.some(c=>c.method.startsWith("game.source.")))).toBe(false);
  await expect(frame.getByRole("button",{name:"Save current values to source",exact:true})).toHaveCount(0);
  await frame.getByRole("button",{name:"Read source changes",exact:true}).click();
  await expect(frame.locator(".live-source")).toContainText("motion.speed: 60 → 120");
  await frame.locator(".live-source").scrollIntoViewIfNeeded();
  await page.screenshot({path:`screenshots/live-source-preview-${width}.png`,animations:"disabled"});
  expect(await frame.locator(".live-source").evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await frame.getByRole("button",{name:"Save current values to source",exact:true}).click();
  await expect(frame.locator(".live-source")).toContainText("Rebuild and reload");
  await expect(frame.getByRole("button",{name:"Read source changes",exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(c=>c.method==="game.source.save").length)).toBe(1);
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(c=>c.method==="run.start").length)).toBe(1);
  await page.screenshot({path:`screenshots/live-source-saved-${width}.png`,animations:"disabled"});
});
