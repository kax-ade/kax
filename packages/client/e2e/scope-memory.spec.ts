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

/**
 * The session the editor is showing, as the sidebar draws it.
 *
 * Which project a workspace is in is no longer a word on a control -- the project is *derived* from
 * the focused conversation (design 2026-09-12 §2). So the thing to read is which row is lit, and
 * which project's group it sits in; `aria-current="page"` is what the active row carries.
 */
function activeSession(page: Page) {
  return page.getByRole("region", { name: "chats" }).locator("[aria-current='page']");
}

/**
 * Put the workspace in a project, the only way a reader can: open a conversation in it.
 *
 * There is no project selector to click. This is not a workaround for a missing control -- it *is*
 * the gesture, and a test that poked the store instead would stop testing what a user can do.
 */
async function enterProject(page: Page, project: string): Promise<void> {
  await page.getByRole("group", { name: project, exact: true })
    .getByRole("button", { name: /^open session / }).first().click();
  await expectInProject(page, project);
}

/** The lit row is under this project's heading, which is what "the workspace is in it" means now. */
async function expectInProject(page: Page, project: string): Promise<void> {
  await expect(
    page.getByRole("group", { name: project, exact: true }).locator("[aria-current='page']"),
  ).toHaveCount(1);
}

test.describe.serial("scope selection memory", () => {
  /*
    **The two project-memory cases that stood here are gone, and the claim they made is not.**

    They drove the project switcher: pick `Beacon`, switch workspace, come back, read the trigger.
    Since 2026-09-12 nothing picks a project -- it is derived from the focused conversation -- so the
    gesture they were written around does not exist, and the nearest end-to-end equivalent (open a
    chat in Beacon, switch away, come back, check which row is lit) cannot be driven here: this
    scenario renders the app with a stub controller, so clicking a row never lights one.

    A test that cannot pose its own question is worse than no test, so the claim moved to where it
    can be stated exactly: `store/store.selection.test.ts` drives `setDerivedProjectKey` -- the
    action the sidebar actually calls -- and asserts both halves, that a derived project is
    remembered across a launch and that clearing the scope for a plugin tab does not erase it. That
    second half is the regression this change introduced and fixed; it was never covered here.

    What stays below is the half that is still end-to-end and still about the rail.
  */

  /*
    The rail on Local. This used to be an empty stack and a `@` in the corner, so stepping onto this
    machine cost you sight of the server you are a member of - and the way back was a hunt through
    the corner's menu.
  */
  test("stepping onto Local keeps the account's workspaces reachable", async ({ page }) => {
    await gotoScenario(page, "scope-memory");
    const trigger = page.getByLabel("Switch machine");

    await page.getByRole("button", { name: "local workspace" }).click();
    /*
      The switcher still names a machine, and that is right rather than leakage: this box is reachable
      from Local and from the relay workspace alike, so stepping onto Local does not take it away.
      The scope that changed is the workspace, which the rail below is what asserts.
    */
    await expect(trigger).toContainText("Studio Workstation");

    const north = page.getByRole("button", { name: "North", exact: true });
    await expect(north).toBeVisible();
    // Present but not current: Local holds the active marker, which is what says where you are.
    await expect(north).toHaveAttribute("aria-current", "false");
    await expect(page.getByRole("button", { name: "local workspace" })).toHaveAttribute("aria-current", "true");

    // And it is a way back, not just a label. Before this it dispatched the local context with a
    // relay workspace id - a scope nothing can connect to.
    await north.click();
    await expectWorkspace(page, "North");
    // Back on North, with its projects listed again.
    await expect(page.getByRole("group", { name: "Atlas" })).toBeVisible();
  });
});
