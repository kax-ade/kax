import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The two menus on a machine's header line, and the rows they govern.**
 *
 * The hook, the persistence and the filter each have their own unit coverage; what is only true in
 * a browser is the pair of things below. The first is that the menus are *reachable* -- they are
 * Radix `Select`s, which in jsdom are a shimmed approximation and in Chromium are a real popover
 * with real focus management, and a control nobody can open is a control that does not exist. The
 * second is accessibility: neither trigger carries visible label text, deliberately, so the only
 * thing that says what either one is for is the name the browser computes from its `aria-label`.
 * A jsdom query for that attribute passes whether or not the browser would agree.
 *
 * Not `serial`, and not because nothing here is stored -- the choice is very much persisted. Every
 * case navigates to the scenario, and `createScenarioContext` clears `machineSessionViews` on the
 * way in, precisely so the gallery's shared origin cannot carry one case's choice into the next.
 *
 * Its own file rather than a case in `scenarios.spec.ts`, which CI already shards as one worker.
 */
test.describe("machine session horizon", () => {
  const HORIZON = "how far back Studio Workstation's sessions go";
  const SORT = "sort Studio Workstation's sessions";

  test("trims a months-old machine to the last week, and names the cut", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    // The value is the label: no text says "Display", so the chosen option has to carry it.
    await expect(page.getByLabel(HORIZON)).toHaveText(/Last 7 days/);
    await expect(page.getByLabel(SORT)).toHaveText(/Last response/);

    await expect(page.getByRole("button", { name: /^open session Fix the transport race/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);
  });

  test("reaches back one step at a time as the horizon widens", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await page.getByLabel(HORIZON).click();
    await page.getByRole("option", { name: "Last month" }).click();

    // Nine days in: inside a month, outside a week. The step is visible rather than a jump to all.
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);

    await page.getByLabel(HORIZON).click();
    await page.getByRole("option", { name: "All time" }).click();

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

    await page.getByLabel(SORT).click();
    await page.getByRole("option", { name: "Date created" }).click();

    await expect(page.getByLabel(SORT)).toHaveText(/Date created/);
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

  /** Folded, a machine is one line. Both menus are about a list that is no longer on screen. */
  test("takes the whole second line away when the machine is folded", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");
    await expect(page.getByLabel(HORIZON)).toBeVisible();

    await page.getByRole("button", { name: /collapse Studio Workstation/i }).click();

    await expect(page.getByLabel(HORIZON)).toHaveCount(0);
    await expect(page.getByLabel(SORT)).toHaveCount(0);
  });
});
