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
  await page.getByLabel("Switch machine").click();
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
  await expect(page.getByLabel("Switch machine")).toBeVisible();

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
 * The menu item is also the reason the page takes a section at all: the modal it replaced opened
 * directly on its Invite section, and a page that dumped you on General would have lost that.
 */
test("Invite people opens workspace settings on its invite section", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await openMenu(page);

  await page.getByRole("menuitem", { name: "invite people" }).click();

  const settings = settingsPage(page);
  await expect(settings).toBeVisible();
  // Selected on the rail, and the one section on screen.
  await expect(settings.locator("[data-workspace-section='invite']")).toBeVisible();
  await expect(
    settings.getByRole("navigation", { name: "workspace settings sections" }).getByRole("button", { name: "Invite" }),
  ).toHaveAttribute("aria-current", "page");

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
 * silently stops being offered is exactly the kind of loss a restructure could hide: the Connect pair
 * had no other home, so its row in this list is the evidence it survived.
 *
 * Members is back among them, as the rail's last row. It was a page of its own beside this one for a
 * while; one page with a rail is one place to look for everything about the workspace, and the
 * sidebar keeps a Members row that opens straight onto it (`workspace-nav.spec.ts`).
 */
test("workspace settings has a rail of its sections, ending in Members", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await openMenu(page);

  await page.getByRole("menuitem", { name: "workspace settings" }).click();

  const settings = settingsPage(page);
  const rail = settings.getByRole("navigation", { name: "workspace settings sections" });
  await expect(rail.getByRole("button")).toHaveText(["General", "Invite", "Connection", "Machines", "Members"]);
  // Lands on the first, and shows only that one: the rail is what chooses.
  await expect(rail.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(settings.locator("[data-workspace-section]")).toHaveCount(1);
  await expect(settings.locator("[data-workspace-section='general']")).toBeVisible();

  await rail.getByRole("button", { name: "Members" }).click();
  await expect(settings.locator("[data-workspace-section='members']")).toBeVisible();
  await expect(rail.getByRole("button", { name: "Members" })).toHaveAttribute("aria-current", "page");
  // Still the one page: the header did not change under the reader.
  await expect(settingsPage(page)).toHaveCount(1);

  // The workspace is named at the top of the rail, so it says which one it is configuring.
  await expect(rail.getByText("Core", { exact: true })).toBeVisible();
});
