import {test,expect} from "./_fixtures.js";
import type {Page} from "@playwright/test";
import {gotoScenario} from "./_ready.js";
test.setTimeout(90_000);
async function setup(page:Page,theme="light"){
 await gotoScenario(page,`buddy-gear-zero-generation-${theme}`);
 const view=page.frameLocator('iframe[title="Asset Library"]');
 await expect(view.locator(".generation-panel summary")).toContainText("0 coins remaining");
 await view.locator(".generation-panel summary").click();
 return view;
}
for(const theme of ["light","dark"])test(`finite grant, generation, revoke and exact refund (${theme})`,async({page})=>{
 await page.setViewportSize({width:1440,height:1000});const view=await setup(page,theme);
 await view.getByLabel("Image generation prompt").fill("A small forest sprite");
 await expect(view.getByRole("button",{name:"Generate image · 10 coins",exact:true})).toBeDisabled();
 await view.getByRole("button",{name:"Review +50 coins",exact:true}).click();
 const dialog=page.getByRole("dialog");await expect(dialog).toContainText("Confirm Gear Zero Assets chat allowance");
 await expect(dialog).toContainText("Account: admin");await expect(dialog).toContainText("total allowance to 50");
 await expect(dialog.getByRole("note")).toContainText("Future generations can use this allowance");
 await expect(dialog.getByRole("button",{name:"Allow for this chat",exact:true})).toHaveCount(0);
 expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts??0)).toBe(0);
 await page.screenshot({path:`/tmp/cadre-generation-allowance-confirm-${theme}.png`});
 await dialog.getByRole("button",{name:"Set allowance",exact:true}).click();
 await expect(view.locator(".generation-panel")).toContainText("Limit 50 · Spent 0 · Held 0 · Remaining 50");
 await view.getByRole("button",{name:"Generate image · 10 coins",exact:true}).click();
 await expect(view.locator(".generation-panel")).toContainText("Spent 10 · Held 0 · Remaining 40");
 await view.getByRole("button",{name:"Revoke allowance",exact:true}).click();
 await expect(view.getByRole("button",{name:"Generate image · 10 coins",exact:true})).toBeDisabled();
 await page.evaluate(()=>{window.__gearZeroAssetsFixture!.generationRefund=true;});
 await view.getByRole("button",{name:"Read request",exact:true}).click();
 await expect(view.getByRole("list",{name:"Chat generation requests"})).toContainText("refunded");
 await view.getByRole("button",{name:"Review allowance",exact:true}).click();await dialog.getByRole("button",{name:"Set allowance",exact:true}).click();
 await expect(view.locator(".generation-panel")).toContainText("Spent 0 · Held 0 · Remaining 50");
 expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts)).toBe(1);
 await view.locator(".generation-panel").screenshot({path:`screenshots/gear-zero-generation-${theme}.png`});
});
test("decline leaves zero allowance and interrupted submission remains held",async({page})=>{
 await page.setViewportSize({width:430,height:932});
 const view=await setup(page);await view.getByRole("button",{name:"Review +50 coins",exact:true}).click();
 await page.getByRole("dialog").getByRole("button",{name:"Don't allow",exact:true}).click();
 await expect(view.locator(".generation-panel")).toContainText("0 coins remaining");
 expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts??0)).toBe(0);
 // The host deliberately cools down denied gesture prompts; a new navigation is a new test document.
 await page.reload();await expect(view.locator(".generation-panel summary")).toContainText("0 coins remaining");await view.locator(".generation-panel summary").click();
 await view.getByRole("button",{name:"Review +50 coins",exact:true}).click();await page.getByRole("dialog").getByRole("button",{name:"Set allowance",exact:true}).click();
 await page.evaluate(()=>{window.__gearZeroAssetsFixture!.generationUncertain=true;});await view.getByLabel("Image generation prompt").fill("sprite");await view.getByRole("button",{name:"Generate image · 10 coins",exact:true}).click();
 await expect(view.getByRole("alert")).toContainText("Reservation retained");await expect(view.locator(".generation-panel")).toContainText("Spent 0 · Held 10 · Remaining 40");
 await view.getByRole("button",{name:"Read request",exact:true}).click();expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.generationPosts)).toBe(1);
 await page.screenshot({path:"/tmp/cadre-generation-allowance-narrow.png"});
});
