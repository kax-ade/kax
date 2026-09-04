import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The workspace-level home the shell did not have**, driven in a real browser.
 *
 * `WorkspaceSettingsPage.test.tsx` mounts the page directly and asserts what each role may press.
 * What it cannot assert is the part that made this a restructure rather than a new component: that the
 * connection header is really gone, and that a user can still *reach* what used to be in it. Both of
 * those are claims about the shell, so both are here.
 *
 * Its own file because CI shards by file and the suite is `fullyParallel`. Nothing below shares state,
 * so no `describe.serial`.
 */

/** The one door onto all of this: the sidebar dropdown, which now names the workspace. */
async function openMenu(page: import("@playwright/test").Page): Promise<void> {
  await page.getByLabel("active workspace").click();
  await expect(page.getByRole("menuitem", { name: "workspace settings" })).toBeVisible();
}

/** The page as the shell frames it: an overlay on the editor area, not a dialog over the window. */
const settingsPage = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: "Workspace settings" });

/**
 * The header is deleted, not hidden.
 *
 * Every one of these was a fixture of the top strip - the wordmark, the endpoint, the transport chip,
 * the Disconnect button - and the ask was to reclaim the row they sat in. Asserted by absence in the
 * shell rather than by a screenshot, because a strip that survives at zero height would photograph as
 * gone while still taking the first four tab stops in the document.
 */
test("the window has no connection header left", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await expect(page.getByLabel("active workspace")).toBeVisible();

  await expect(page.getByText("Gear Cadre")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Disconnect" })).toHaveCount(0);
  await expect(page.getByRole("status", { name: "connection state" })).toHaveCount(0);
  await expect(page.getByLabel("transport", { exact: true })).toHaveCount(0);
  // The endpoint went with it. It is still one click away - `scenarios.spec.ts` opens the page and
  // asserts this exact string on it - and it is no longer spending a row of the window.
  await expect(page.getByText("http://relay.test", { exact: true })).toHaveCount(0);
});

/**
 * The gap this whole change started from: the relay has minted workspace invites since Phase 3R and
 * the GUI had no button that called it. So the assertion is the route, end to end - the dropdown a
 * user is already in offers Invite people, and choosing it lands on a page that can mint one.
 *
 * The menu item is also the reason the page takes an anchor at all: the modal it replaced opened
 * directly on its Invite section, and a flat page that dumped you at the top would have lost that.
 */
test("Invite people opens workspace settings scrolled to the invite section", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await openMenu(page);

  await page.getByRole("menuitem", { name: "invite people" }).click();

  const settings = settingsPage(page);
  await expect(settings).toBeVisible();
  // Scrolled to, not switched to: every section is on the page, and this one is the one in view.
  await expect(settings.locator("[data-workspace-section='invite']")).toBeInViewport();

  // The scenario's role is `owner`, so the controls are live. `owner` itself is absent from the role
  // list rather than disabled: the relay answers 400 for it, and a greyed-out entry would read as
  // "ask someone with more authority" instead of "this is not a thing".
  await expect(settings.getByLabel("invite role")).toBeEnabled();
  // The menu has to be **opened** to look in it. Radix renders the rows only while it is open and
  // portals them to `body`, so both halves of the old assertion were wrong once this stopped being
  // a native `<select>`: scoped inside the trigger it matched nothing whatever the list held, and
  // `toHaveCount(0)` then passed for the wrong reason.
  await settings.getByLabel("invite role").click();
  await expect(page.getByRole("option", { name: "member" })).toBeVisible();
  await expect(page.getByRole("option", { name: "owner" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(settings.getByRole("button", { name: "create invite" })).toBeEnabled();
});

/**
 * The sections, and the two that came out of the retired header. Named here because a section that
 * silently stops being offered is exactly the kind of loss this restructure could hide: the Connect
 * pair had no other home, so its entry in this list is the evidence it survived.
 *
 * Members is deliberately *not* among them any more. It is a page of its own beside this one, which
 * `workspace-nav.spec.ts` reaches, and a roster in both places would be two of everything to keep
 * working.
 */
test("workspace settings stacks its sections on one page, with Members gone from it", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await openMenu(page);

  await page.getByRole("menuitem", { name: "workspace settings" }).click();

  const settings = settingsPage(page);
  const order = await settings
    .locator("[data-workspace-section]")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-workspace-section")));
  expect(order).toEqual(["general", "invite", "connection", "machines"]);
  // All four at once, which is what removed the section nav: there is nothing left to choose.
  await expect(page.getByRole("navigation", { name: "workspace sections" })).toHaveCount(0);
  await expect(settings.getByLabel("workspace members")).toHaveCount(0);
  // The workspace is named at the top of the page, so it says which one it is configuring. `first()`
  // because General's rename field is filled with the same name - that is the field, this is the
  // heading, and the heading is the claim here.
  await expect(settings.getByText("Core", { exact: true }).first()).toBeVisible();
});
