import { test,expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
for(const theme of ["light","dark"])test(`Settings alone enables and disables automatic spending (${theme})`,async({page})=>{
 await page.setViewportSize({width:1100,height:900});await gotoScenario(page,`settings-gear-zero-automatic-${theme}`);
 const settings=page.getByRole("region",{name:"Gear Zero automatic spending"});await expect(settings).toContainText("Off by default");
 expect(await page.evaluate(()=>window.__automaticSpendingFixture!.confirms)).toBe(0);
 await settings.getByRole("button",{name:"Review unlimited automatic spending"}).click();
 const review=page.getByRole("dialog").filter({hasText:"NO TOTAL COIN LIMIT"});await expect(review).toContainText("owner-account");await expect(review).toContainText("https://zero.example");await expect(review).toContainText("Toolbox and game ideas");
 expect(await page.evaluate(()=>window.__automaticSpendingFixture!.enabled)).toBe(false);
 await page.screenshot({path:`/tmp/cadre-automatic-spending-review-${theme}.png`});
 await review.getByRole("button",{name:"Enable unlimited automatic spending",exact:true}).click();await expect(settings).toContainText("Enabled — no total coin limit");
 expect(await page.evaluate(()=>window.__automaticSpendingFixture!.confirms)).toBe(1);
 await settings.getByRole("button",{name:"Disable automatic spending for owner-account"}).click();await expect(settings.getByRole("button",{name:"Disable automatic spending for owner-account"})).toHaveCount(0);
 expect(await page.evaluate(()=>window.__automaticSpendingFixture!.enabled)).toBe(false);
});
test("narrow Settings cancellation authorizes nothing and fits the panel",async({page})=>{
 await page.setViewportSize({width:430,height:932});await gotoScenario(page,"settings-gear-zero-automatic-light");
 const settings=page.getByRole("region",{name:"Gear Zero automatic spending"});await settings.getByRole("button",{name:"Review unlimited automatic spending"}).click();
 const review=page.getByRole("dialog").filter({hasText:"NO TOTAL COIN LIMIT"});await review.getByRole("button",{name:"Don't allow",exact:true}).click();await expect(review).toHaveCount(0);await expect(page.getByRole("dialog").filter({has:settings})).toBeVisible();await expect(page.getByRole("dialog")).toHaveCount(1);
 expect(await page.evaluate(()=>window.__automaticSpendingFixture!.confirms)).toBe(0);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await settings.scrollIntoViewIfNeeded();await page.screenshot({path:"/tmp/cadre-automatic-spending-narrow-cancel.png"});
});
test("generation panel retains automatic jobs and their original refund after Settings is disabled",async({page})=>{
 await page.setViewportSize({width:1440,height:1000});await gotoScenario(page,"buddy-gear-zero-generation-light");
 const view=page.frameLocator('iframe[title="Asset Library"]');await expect(view.locator(".generation-panel summary")).toContainText("0 coins remaining");
 await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());await page.getByRole("button",{name:/^Maximize (Top|Right) Pane/}).click();await view.locator(".generation-panel summary").click();
 await page.evaluate(()=>{window.__gearZeroAssetsFixture!.generationAutomatic=true;});
 await view.getByRole("button",{name:"Refresh allowance and jobs"}).click();await expect(view.locator(".generation-panel summary")).toContainText("automatic · no total coin limit");
 await expect(view.getByRole("button",{name:"Review allowance",exact:true})).toHaveCount(0);
 await view.getByLabel("Image generation prompt").fill("A cloud sprite");await view.getByRole("button",{name:"Generate image · 10 coins",exact:true}).click();await expect(view.getByRole("button",{name:"Read request"})).toHaveCount(1);
 await page.evaluate(()=>{window.__gearZeroAssetsFixture!.generationAutomatic=false;window.__gearZeroAssetsFixture!.generationRefund=true;});
 await view.getByRole("button",{name:"Refresh allowance and jobs"}).click();await expect(view.locator(".generation-panel summary")).toContainText("0 coins remaining");
 await expect(view.getByRole("button",{name:"Read request"})).toHaveCount(1);await view.getByRole("button",{name:"Read request"}).click();
 await expect(view.getByRole("list",{name:"Chat generation requests"})).toContainText("refunded");
 expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts)).toBe(1);
 expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationFundingReads)).toEqual(["66666666-6666-4666-8666-666666666666"]);
});
test("generation history pages retain access to older automatic requests",async({page})=>{
 test.setTimeout(90_000);
 await page.setViewportSize({width:1440,height:1000});await gotoScenario(page,"buddy-gear-zero-generation-light");
 const view=page.frameLocator('iframe[title="Asset Library"]');await expect(view.locator(".generation-panel summary")).toContainText("0 coins remaining");
 await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());await page.getByRole("button",{name:/^Maximize (Top|Right) Pane/}).click();await view.locator(".generation-panel summary").click();
 await page.evaluate(()=>{window.__gearZeroAssetsFixture!.generationAutomatic=true;});await view.getByRole("button",{name:"Refresh allowance and jobs"}).click();await expect(view.locator(".generation-panel summary")).toContainText("no total coin limit");
 await view.getByLabel("Image generation prompt").fill("A paged cloud sprite");
 for(let n=0;n<9;n++) {const generate=view.getByRole("button",{name:"Generate image · 10 coins",exact:true});await expect(generate).toBeEnabled();await generate.click();await expect.poll(()=>page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts)).toBe(n+1);}
 await expect(view.getByText("Request history · 1–8 of 9",{exact:true})).toBeVisible();await view.getByRole("button",{name:"Older requests"}).click();
 await expect(view.getByText("Request history · 9–9 of 9",{exact:true})).toBeVisible();await expect(view.getByRole("button",{name:"Read request"})).toHaveCount(1);
 await page.evaluate(()=>{window.__gearZeroAssetsFixture!.generationRefund=true;});await view.getByRole("button",{name:"Read request"}).click();await expect(view.getByRole("list",{name:"Chat generation requests"})).toContainText("refunded");
 await expect(view.getByText("Request history · 9–9 of 9",{exact:true})).toBeVisible();await view.getByRole("button",{name:"Newer requests"}).click();await expect(view.getByText("Request history · 1–8 of 9",{exact:true})).toBeVisible();
 expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts)).toBe(9);
});
