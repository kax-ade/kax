import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("General leads grouped machine settings and excludes local folders and View", async ({ page }) => {
  await gotoScenario(page, "machine-settings-from-row");
  await page.getByRole("navigation", {name:"workspace", exact:true}).getByRole("button", {name:"Machine settings",exact:true}).click();
  const settings=page.locator("[data-cadre-machine-settings]");
  const nav=settings.getByRole("navigation",{name:"machine settings sections"});
  await expect(nav.getByRole("button").first()).toHaveText("General");
  await expect(nav.getByRole("button",{name:"General",exact:true})).toHaveAttribute("aria-current","page");
  for(const group of ["Basics","Agents","System"]) await expect(nav.getByRole("group",{name:group,exact:true})).toBeVisible();
  await expect(settings.getByRole("heading",{name:"Local folders",exact:true})).toHaveCount(0);
  await expect(settings.getByRole("button",{name:"View",exact:true})).toHaveCount(0);
  await expect(settings.getByRole("button",{name:"Browse…",exact:true})).toHaveCount(0);
  await page.keyboard.press("Escape");
  // These are list preferences, available directly in the machine selector rather than settings.
  await page.getByLabel("Switch machine").click();
  const recent = page.getByRole("menuitemradio", { name: "Last 7 days", exact: true });
  const created = page.getByRole("menuitemradio", { name: "Date created", exact: true });
  await expect(recent).toHaveAttribute("aria-checked", "false");
  await recent.click();
  await created.click();
  await expect(recent).toHaveAttribute("aria-checked", "true");
  await expect(created).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio",{name:"All time",exact:true}).click();
  await expect(page.getByRole("menuitemradio",{name:"All time",exact:true})).toHaveAttribute("aria-checked","true");
  await expect(created).toHaveAttribute("aria-checked", "true");
});

test("local workspace permissions lists only the local owner",async({page})=>{
  await gotoScenario(page,"machine-settings-local-no-relay");
  await page.getByRole("navigation",{name:"machine settings sections"}).getByRole("button",{name:"Permissions",exact:true}).click();
  const people=page.getByRole("list",{name:"People",exact:true});
  await expect(people.getByRole("listitem")).toHaveCount(1);
  await expect(people).toContainText("Owner");
  await expect(people).toContainText("Full access");
  await expect(page.getByRole("switch")).toHaveCount(0);
  await page.screenshot({path:"screenshots/machine-settings-local-owner.png",animations:"disabled"});
});

for(const width of [390,1100]) {
  test(`providers use a narrow name/logo picker beside settings at ${width}px`,async({page})=>{
    await page.setViewportSize({width,height:850});
    await gotoScenario(page,"machine-settings-providers");
    const nav=page.getByTestId("provider-list");
    await expect(nav.getByRole("button")).toHaveText(["Claude","Codex","Gemini"]);
    await expect(nav.locator("[data-provider-icon]")).toHaveCount(3);
    for(const vendor of ["Claude","Codex","Gemini"]){
      await nav.getByRole("button",{name:vendor,exact:true}).click();
      await expect(nav.getByRole("button",{name:vendor,exact:true})).toHaveAttribute("aria-current","page");
      await expect(page.getByRole("radiogroup", { name: `how CADRE finds the ${vendor} executable` })).toBeVisible();
    }
    const box=await nav.boundingBox();
    const detail=await page.getByTestId("provider-settings-detail").boundingBox();
    expect(box!.width).toBeLessThan(detail!.width);
    expect(box!.x+box!.width).toBeLessThan(detail!.x);
    expect(Math.abs(box!.y-detail!.y)).toBeLessThan(2);
    const overflow=await page.locator(".settings-frame").evaluate(el=>el.scrollWidth-el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await nav.getByRole("button",{name:"Claude",exact:true}).click();
    // A wrapped account action must fit the detail column, even while disabled; root scrollWidth
    // alone cannot detect a descendant clipped by the settings viewport.
    const escaped = await page.getByTestId("provider-settings-detail").evaluate(root => {
      const edge=root.getBoundingClientRect().right;
      return [...root.querySelectorAll("button")].filter(button => button.getBoundingClientRect().right > edge + 1)
        .map(button=>button.textContent);
    });
    expect(escaped).toEqual([]);
    await page.screenshot({path:`screenshots/machine-settings-provider-columns-${width}.png`,animations:"disabled"});
  });
}
