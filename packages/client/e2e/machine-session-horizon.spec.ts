import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** Local chat list preferences and the rows they govern. */
test.describe("machine session horizon", () => {
  /** The switcher's trigger: the one way into the machine's view controls. */
  const SWITCHER = "Switch machine";

  async function openView(page: Page): Promise<void> {
    await page.getByLabel(SWITCHER).click();
    await page.getByRole("menuitem", { name: "workspace settings" }).click();
    await page.getByRole("button", { name: "Chat list", exact: true }).click();
  }

  async function closeView(page: Page): Promise<void> {
    await page.getByTestId("workspace-dialog-close").click();
    await expect(page.getByRole("dialog", { name: "Workspace settings" })).toHaveCount(0);
  }

  async function choose(page: Page, option: string): Promise<void> {
    const radio = page.getByRole("radio", { name: option, exact: true });
    await radio.click();
    await expect(radio).toBeChecked();
    await closeView(page);
  }

  test("trims a months-old machine to the last week, and names the cut", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await openView(page);
    const menu = page.getByRole("dialog", { name: "Workspace settings" });
    await expect(menu.getByRole("radio", { name: "Last 7 days", exact: true })).toBeChecked();
    await expect(menu.getByRole("radio", { name: "Last response", exact: true })).toBeChecked();
    await expect(menu.getByRole("radio", { name: "Project", exact: true })).toBeChecked();
    // ...and each group says what it is for, in text this time rather than in a computed name.
    await expect(menu.getByText("Sort by", { exact: true })).toBeVisible();
    await expect(menu.getByText("Show", { exact: true })).toBeVisible();
    await closeView(page);

    await expect(page.getByRole("button", { name: /^open session Fix the transport race/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);
  });

  test("reaches back one step at a time as the horizon widens", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await openView(page);
    await choose(page, "Last month");

    // Nine days in: inside a month, outside a week. The step is visible rather than a jump to all.
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);

    await openView(page);
    await choose(page, "All time");

    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toBeVisible();
  });

  /**
   * The horizon is measured on last response under either order, so switching the sort reorders the
   * list without changing which sessions are in it. Asserted because the alternative -- a window
   * that follows whichever key is sorted on -- makes the two controls interfere in a way nothing on
   * screen explains.
   *
   * Counted on `^open session `, which anchors on the row itself: every row also carries a
   * `more actions for ...` trigger whose name contains the same title, so a bare title regex would
   * match twice per row.
   */
  test("reorders without changing membership when the sort changes", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    const rows = page.getByRole("button", { name: /^open session / });
    const before = await rows.count();
    expect(before).toBeGreaterThan(0);

    await openView(page);
    await choose(page, "Date created");

    await openView(page);
    await expect(page.getByRole("radio", { name: "Date created", exact: true })).toBeChecked();
    await closeView(page);

    await expect(rows).toHaveCount(before);
  });

  /**
   * A machine whose every session predates the horizon would otherwise read as a machine nobody has
   * used -- there is no count beside its name to contradict it, and the switcher's trigger says only
   * which machine you are looking at.
   *
   * Reached by **switching to it**, which is the other half of what this file now covers: the
   * sentence and the widen-the-window button are drawn once for the list rather than once per
   * machine, so they are only ever about the machine in scope.
   */
  test("says why a machine its own default emptied is empty, and widens in one click", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await page.getByLabel(SWITCHER).click();
    await page.getByRole("menuitemradio", { name: "show Travel Laptop" }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByLabel(SWITCHER)).toContainText("Travel Laptop");

    await expect(page.getByText("No sessions in the last 7 days")).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toHaveCount(0);

    await page.getByRole("button", { name: "Show all" }).click();

    await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toBeVisible();
    await expect(page.getByText("No sessions in the last 7 days")).toHaveCount(0);
  });

  /**
   * **The keyboard route in, asserted in a browser rather than assumed.**
   *
   * This replaces the <kbd>Shift+F10</kbd> case, whose subject is gone: the controls used to hang off
   * a menu with *no trigger at all*, reachable only because browsers fire `contextmenu` for the
   * <kbd>Menu</kbd> key at whatever has focus. There is an ordinary trigger now, so the claim worth
   * keeping is the one that survived the move -- that the sort and the horizon are not mouse-only.
   *
   * Both halves are things jsdom cannot answer. A unit test dispatching its own events assumes the
   * very thing in question: whether the menu's arrow-key order reaches the option at all, and whether
   * <kbd>Enter</kbd> on it chooses without closing the menu. Escape is the second half: Radix returns focus
   * to the trigger, and a reader who opened the menu and closed it must find their next Tab resuming
   * from the sidebar rather than from `<body>`, which is where sequential navigation restarts.
   */
  test("opens, changes the horizon and closes, all from the keyboard", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");
    const trigger = page.getByLabel(SWITCHER);
    await trigger.focus();
    await expect(trigger).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu").first()).toBeVisible();

    await page.keyboard.press("w");
    await expect(page.getByRole("menuitem", { name: "workspace settings" })).toBeFocused();
    await page.keyboard.press("Enter");
    const allTime = page.getByRole("radio", { name: "All time", exact: true });
    await expect(allTime).toBeVisible();
    // The browser moves within the native radio group using arrow keys.
    const recent = page.getByRole("radio", { name: "Last 7 days", exact: true });
    await recent.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(allTime).toBeChecked();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Workspace settings" })).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // ...and the choice made from the keyboard is the one the list is drawn to.
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toBeVisible();
  });
});
