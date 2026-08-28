import { expect, test, type Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/*
  What a workspace switch does to the left column, driven through the real rail and the real
  switcher rather than through the store.

  `serial` because every case here walks the same window through a sequence of switches and reads
  what the previous one left behind - the state under test *is* the accumulated history, so these
  cannot share a worker in parallel. (`fullyParallel` is on for the suite; see CLAUDE.md.)
*/
/**
 * Which workspace is current, read from the rail rather than from the switcher.
 *
 * The switcher named the workspace on its title line until 2026-08-28, when it was cut to one line
 * naming the *project* -- the thing it selects. The rail is where the workspace lives now, and its
 * `aria-current` is a stronger claim than the old text match ever was: it says "this one is
 * active", where matching a name only said the word appeared somewhere in the trigger.
 */
async function expectWorkspace(page: Page, name: string): Promise<void> {
  await expect(page.getByRole("button", { name, exact: true })).toHaveAttribute("aria-current", "true");
}

test.describe.serial("scope selection memory", () => {
  /*
    **This case passes without the fix, and that is recorded rather than hidden.** With a single
    switch the stale key does not resolve in the target workspace, so `buildChatListModel` falls
    back to `entries[0]` - which is the same project a clean workspace lands on. The defect only
    becomes visible once a *second* workspace has a choice of its own to carry back, which is what
    the next case drives. Kept anyway: it pins the clean-start half, and the assertion that South
    never shows `Beacon` is what would catch a restore keyed too loosely.
  */
  test("a workspace never visited starts clean, and coming back restores what was chosen", async ({ page }) => {
    await gotoScenario(page, "scope-memory");
    const trigger = page.getByLabel("active workspace");
    // North's first project, which is what a clean workspace lands on.
    await expect(trigger).toContainText("Atlas");
    await expectWorkspace(page, "North");

    // The *second* project, so the choice is distinguishable from the first-entry fallback.
    await trigger.click();
    await page.getByRole("menuitem", { name: "select project Beacon" }).click();
    await expect(trigger).toContainText("Beacon");

    await page.getByRole("button", { name: "South", exact: true }).click();
    await expectWorkspace(page, "South");
    // Clean: South's own default, and emphatically not North's Beacon.
    await expect(trigger).toContainText("Cinder");
    await expect(trigger).not.toContainText("Beacon");

    await page.getByRole("button", { name: "North", exact: true }).click();
    await expect(trigger).toContainText("Beacon");
  });

  /* The falsifying case: revert `setActiveScope`'s restore and this goes red, where the one above
     does not. Two workspaces each holding a choice is the smallest shape that exposes it. */
  test("each workspace keeps its own project across repeated switches", async ({ page }) => {
    await gotoScenario(page, "scope-memory");
    const trigger = page.getByLabel("active workspace");

    await trigger.click();
    await page.getByRole("menuitem", { name: "select project Beacon" }).click();
    await page.getByRole("button", { name: "South", exact: true }).click();
    await trigger.click();
    await page.getByRole("menuitem", { name: "select project Drift" }).click();
    await expect(trigger).toContainText("Drift");

    await page.getByRole("button", { name: "North", exact: true }).click();
    await expect(trigger).toContainText("Beacon");
    await page.getByRole("button", { name: "South", exact: true }).click();
    await expect(trigger).toContainText("Drift");
  });

  /*
    The rail on Local. This used to be an empty stack and a `@` in the corner, so stepping onto this
    machine cost you sight of the server you are a member of - and the way back was a hunt through
    the corner's menu.
  */
  test("stepping onto Local keeps the account's workspaces reachable", async ({ page }) => {
    await gotoScenario(page, "scope-memory");
    const trigger = page.getByLabel("active workspace");

    await page.getByRole("button", { name: "local workspace" }).click();
    // Local has nothing checked out, so the switcher says so rather than naming a project.
    await expect(trigger).toContainText("Nothing running yet");

    const north = page.getByRole("button", { name: "North", exact: true });
    await expect(north).toBeVisible();
    // Present but not current: Local holds the active marker, which is what says where you are.
    await expect(north).toHaveAttribute("aria-current", "false");
    await expect(page.getByRole("button", { name: "local workspace" })).toHaveAttribute("aria-current", "true");

    // And it is a way back, not just a label. Before this it dispatched the local context with a
    // relay workspace id - a scope nothing can connect to.
    await north.click();
    await expectWorkspace(page, "North");
    await expect(trigger).toContainText("Atlas");
  });
});
