import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The two view controls in a machine's `...`, and the rows they govern.**
 *
 * The hook, the persistence and the filter each have their own unit coverage; what is only true in
 * a browser is the pair of things below. The first is that the controls are *reachable* -- they live
 * inside a Radix menu, which in jsdom is a shimmed approximation and in Chromium is a real popover
 * with real focus management, and a control nobody can open is a control that does not exist. That
 * gap is not hypothetical here: written first as a submenu, these received no events at all under
 * jsdom, which is why they are drawn flat. The second is accessibility: no visible text says "sort"
 * or "show" beside the machine's name, so the only thing that says what either group is for is the
 * name the browser computes from its `aria-label`. A jsdom query for that attribute passes whether
 * or not the browser would agree.
 *
 * Not `serial`, and not because nothing here is stored -- the choice is very much persisted. Every
 * case navigates to the scenario, and `createScenarioContext` clears `machineSessionViews` on the
 * way in, precisely so the gallery's shared origin cannot carry one case's choice into the next.
 *
 * Its own file rather than a case in `scenarios.spec.ts`, which CI already shards as one worker.
 */
test.describe("machine session horizon", () => {
  const MENU = "more actions for Studio Workstation";
  const HORIZON = "how far back Studio Workstation's sessions go";
  const SORT = "sort Studio Workstation's sessions";

  /** Open the machine's `...`. Every control below is behind it now. */
  async function openMenu(page: Page): Promise<void> {
    await page.getByLabel(MENU).first().click();
    await expect(page.getByRole("menu").first()).toBeVisible();
  }

  /** Pick one of the flat radio options, then wait for the menu to take itself away. */
  async function choose(page: Page, option: string): Promise<void> {
    await page.getByRole("menuitemradio", { name: option }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
  }

  test("trims a months-old machine to the last week, and names the cut", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    /*
      Both current answers are readable the moment the menu opens, with no hover and no second click.
      That is the property the old second line had for free and the reason these are flat rather than
      behind a submenu -- so it is asserted here rather than left to the unit suite.
    */
    await openMenu(page);
    await expect(page.getByRole("menuitemradio", { name: "Last 7 days" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("menuitemradio", { name: "Last response" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByLabel(HORIZON)).toBeVisible();
    await expect(page.getByLabel(SORT)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    await expect(page.getByRole("button", { name: /^open session Fix the transport race/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);
  });

  test("reaches back one step at a time as the horizon widens", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await openMenu(page);
    await choose(page, "Last month");

    // Nine days in: inside a month, outside a week. The step is visible rather than a jump to all.
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);

    await openMenu(page);
    await choose(page, "All time");

    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toBeVisible();
  });

  /**
   * The horizon is measured on last response under either order, so switching the sort reorders the
   * list without changing which sessions are in it. Asserted because the alternative -- a window
   * that follows whichever key is sorted on -- makes the two controls interfere in a way nothing on
   * screen explains.
   */
  test("reorders without changing membership when the sort changes", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    const before = await page.getByRole("button", { name: /^open .*session, / }).count();

    await openMenu(page);
    await choose(page, "Date created");

    await openMenu(page);
    await expect(page.getByRole("menuitemradio", { name: "Date created" })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    await expect(page.getByRole("button", { name: /^open .*session, / })).toHaveCount(before);
  });

  /**
   * A machine whose every session predates the horizon would otherwise read as a machine nobody has
   * used -- the count beside its name is hidden while it is expanded, so nothing else contradicts it.
   */
  test("says why a machine its own default emptied is empty, and widens in one click", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await expect(page.getByText("No sessions in the last 7 days")).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toHaveCount(0);

    await page.getByRole("button", { name: "Show all" }).click();

    await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toBeVisible();
    await expect(page.getByText("No sessions in the last 7 days")).toHaveCount(0);
  });

  /**
   * A machine is one row **either way**, which is the claim that replaced "the second line goes away
   * when it folds".
   *
   * The controls used to vanish with the fold because they lived on a line that only existed while
   * expanded. They no longer do, and that is the better behaviour rather than a leftover: setting an
   * order before unfolding a machine is a reasonable thing to want, and the menu is the same one
   * control in both states. What is asserted instead is the height -- unchanged by folding, because
   * there was never anything under the heading to take away.
   */
  test("is one row folded and unfolded alike", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");
    const header = page.locator("h3:has([aria-label='more actions for Studio Workstation'])").first();
    const expanded = (await header.boundingBox())!.height;

    await page.getByRole("button", { name: /collapse Studio Workstation/i }).click();

    const folded = (await header.boundingBox())!.height;
    expect(Math.abs(folded - expanded)).toBeLessThanOrEqual(0.5);
    // ...and the menu is still the way to both controls, rather than something the fold took away.
    await openMenu(page);
    await expect(page.getByLabel(HORIZON)).toBeVisible();
    await expect(page.getByLabel(SORT)).toBeVisible();
  });
});
