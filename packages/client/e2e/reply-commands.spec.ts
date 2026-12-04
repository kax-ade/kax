import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("runs only on request and keeps output folded until opened", async ({page}) => {
  await gotoScenario(page,"reply-commands");
  await expect(page.getByRole("button",{name:"Run",exact:true})).toHaveCount(2);
  await expect(page.getByRole("button",{name:"Open terminal",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Run",exact:true}).first().click();
  await expect(page.getByText("Exited (0)",{exact:true})).toBeVisible();
  const output = page.locator("[data-reply-command] details");
  await expect(output).not.toHaveAttribute("open");
  await output.locator("summary").click();
  await expect(output.locator("textarea")).toBeVisible();
  await expect(output.locator("textarea")).toHaveValue("Hello from Cadre\n");
  await page.getByRole("button",{name:"Run again",exact:true}).click();
  await expect(page.getByText("Exited (0)",{exact:true})).toBeVisible();
});
test("Open terminal uses the same running command and accepts input",async({page})=>{
  await gotoScenario(page,"reply-commands");
  await page.getByRole("button",{name:"Run",exact:true}).nth(1).click();
  await page.getByRole("button",{name:"Open terminal",exact:true}).click();
  const terminal = page.locator("[data-reply-command-terminal]");
  await expect(terminal.locator(".xterm")).toBeVisible();
  await terminal.locator("textarea").focus();
  await page.keyboard.type("Cadre"); await page.keyboard.press("Enter");
  await expect(terminal).toContainText("Hello, terminal!");
  await page.getByRole("button",{name:"Close",exact:true}).click();
  await expect(page.getByText("Exited (0)",{exact:true})).toBeVisible();
});
test("Stop preserves a stopped completion and exposes Run again",async({page})=>{
  await gotoScenario(page,"reply-commands");
  await page.getByRole("button",{name:"Run",exact:true}).nth(1).click();
  await page.getByRole("button",{name:"Stop",exact:true}).click();
  await expect(page.getByText("Stopped",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Run again",exact:true})).toBeEnabled();
});
test("reply command controls fit a narrow window",async({page})=>{
  await page.setViewportSize({width:390,height:800}); await gotoScenario(page,"reply-commands");
  await page.getByRole("button",{name:"Run",exact:true}).first().click();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test("a completed live transcript reply exposes the same actions",async({page})=>{
  await gotoScenario(page,"reply-commands-transcript");
  await page.getByRole("button",{name:"Run",exact:true}).click();
  await expect(page.getByText("Exited (0)",{exact:true})).toBeVisible();
  await page.getByText("Command output",{exact:true}).click();
  await expect(page.locator("[data-reply-command] details textarea")).toBeVisible();
  await expect(page.locator("[data-reply-command] details textarea")).toHaveValue("hello");
});

test("a live reply still streaming never exposes Run",async({page})=>{
  await gotoScenario(page,"reply-commands-transcript",{query:{streaming:"1"}});
  await expect(page.getByRole("button",{name:"Copy code",exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Run",exact:true})).toHaveCount(0);
});

test("Windows host reply actions run, retain output and stop the same command", async ({page}) => {
  // Deterministic wire fixture; the separate native tests require an actual Windows host.
  await gotoScenario(page,"reply-commands",{query:{windows:"1"}});
  await expect(page.getByRole("button",{name:"Run",exact:true})).toHaveCount(2);
  await page.getByRole("button",{name:"Run",exact:true}).first().click();
  await expect(page.getByText("Exited (0)",{exact:true})).toBeVisible();
  await page.getByText("Command output",{exact:true}).click();
  await expect(page.locator("[data-reply-command] details textarea")).toBeVisible();
  await expect(page.locator("[data-reply-command] details textarea")).toHaveValue("Hello from Cadre\n");
  await page.getByRole("button",{name:"Run",exact:true}).click();
  await page.getByRole("button",{name:"Stop",exact:true}).click();
  await expect(page.getByText("Stopped",{exact:true})).toBeVisible();
});
