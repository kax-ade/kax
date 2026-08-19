import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The workspace-level home the shell did not have**, driven in a real browser.
 *
 * `WorkspaceSettingsModal.test.tsx` mounts the modal directly and asserts what each role may press.
 * What it cannot assert is the part that made this a restructure rather than a new component: that the
 * header is really gone, and that a user can still *reach* what used to be in it. Both of those are
 * claims about the shell, so both are here.
 *
 * Its own file because CI shards by file and the suite is `fullyParallel`. Nothing below shares state,
 * so no `describe.serial`.
 */

/** The one door onto all of this: the sidebar dropdown, which now names the workspace. */
async function openMenu(page: import("@playwright/test").Page): Promise<void> {
  await page.getByLabel("active workspace").click();
  await expect(page.getByRole("menuitem", { name: "workspace settings" })).toBeVisible();
}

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
 */
test("Invite people opens workspace settings on a page that can mint an invite", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await openMenu(page);

  await page.getByRole("menuitem", { name: "invite people" }).click();

  const dialog = page.getByRole("dialog", { name: "Workspace settings" });
  await expect(dialog).toBeVisible();
  const nav = dialog.getByRole("navigation", { name: "workspace sections" });
  // The opening asked for a page, so the modal opens on it rather than on General.
  await expect(nav.getByRole("button", { name: "Invite" })).toHaveAttribute("aria-current", "page");

  // The scenario's role is `owner`, so the controls are live. `owner` itself is absent from the role
  // list rather than disabled: the relay answers 400 for it, and a greyed-out entry would read as
  // "ask someone with more authority" instead of "this is not a thing".
  await expect(dialog.getByLabel("invite role")).toBeEnabled();
  await expect(dialog.getByLabel("invite role").getByRole("option", { name: "owner" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "create invite" })).toBeEnabled();
});

/**
 * The five pages, and the two that came out of the retired header. Named here because a section that
 * silently stops being offered is exactly the kind of loss this restructure could hide: the roster and
 * the Connect pair had no other home, so their entries in this list are the evidence they survived.
 */
test("workspace settings offers the pages the header contents moved into", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await openMenu(page);

  await page.getByRole("menuitem", { name: "workspace settings" }).click();

  const nav = page.getByRole("dialog", { name: "Workspace settings" }).getByRole("navigation", {
    name: "workspace sections",
  });
  await expect(nav.getByRole("button")).toHaveText(["General", "Members", "Invite", "Connection", "Machines"]);
  await expect(nav.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
  // The workspace is named at the top of the column, so the page says which one it is configuring.
  await expect(nav.getByText("Core")).toBeVisible();
});
