import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1280,720]) {
  test(`source sync states and separate push at ${width}px`,async ({page})=>{
    await page.setViewportSize({width,height:1000});
    await gotoScenario(page,"buddy-gear-zero-sync",{query:{syncState:"cloud"}});
    const iframe=page.locator('iframe[title="Gear Zero Sync"]');
    const view=iframe.contentFrame();
    await expect(view.locator("#changes")).toHaveText("云端有新修改，请先同步。");
    await expect(view.locator("#upload")).toBeDisabled();
    await iframe.screenshot({path:`screenshots/gear-zero-source-cloud-${width}.png`});
    await view.locator("#pull").click();
    await expect(view.locator("#changes")).toHaveText("云端已是最新，可以推送本地修改。");
    await expect(view.locator("#log")).not.toContainText("推送成功");
    await expect(view.locator("#upload")).toBeEnabled();
    await view.locator("#upload").click();
    await expect(view.locator("#changes")).toHaveText("代码已同步，无需操作。");
    await expect(view.locator("#upload")).toBeDisabled();
    await expect(view.locator("#log")).toContainText("推送成功");
    await iframe.screenshot({path:`screenshots/gear-zero-source-pushed-${width}.png`});
  });
  test(`source conflict and uncertain result at ${width}px`,async ({page})=>{
    await page.setViewportSize({width,height:1000});
    await gotoScenario(page,"buddy-gear-zero-sync",{query:{syncState:"conflicts"}});
    let view=page.locator('iframe[title="Gear Zero Sync"]').contentFrame();
    await expect(view.locator("#changes")).toHaveText("有 1 个文件需要处理。");
    await expect(view.locator("#upload")).toBeDisabled();
    await view.getByRole("button",{name:"保留本地",exact:true}).click();
    await expect(view.locator(".conflict")).toHaveCount(0);
    await expect(view.locator("#upload")).toBeEnabled();
    await expect(view.locator("#log")).not.toContainText("推送成功");
    await gotoScenario(page,"buddy-gear-zero-sync",{query:{syncState:"confirming"}});
    view=page.locator('iframe[title="Gear Zero Sync"]').contentFrame();
    await expect(view.locator("#changes")).toContainText("推送结果确认中");
    await expect(view.locator("#upload")).toHaveText("重试推送");
    await expect(view.locator("#cancel")).toBeHidden();
    await page.locator('iframe[title="Gear Zero Sync"]').screenshot({path:`screenshots/gear-zero-source-confirming-${width}.png`});
    expect(await view.locator("main").evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  });
}
