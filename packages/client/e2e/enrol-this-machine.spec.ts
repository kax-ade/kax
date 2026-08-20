import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **"Join a server, join a workspace, click your own machine, start working"** (#51), in a browser.
 *
 * ## What was broken
 *
 * Signing in registers a *credential*. A **machine** is a separate relay row, minted by redeeming a
 * workspace auth key, and nothing in the GUI ever did it - so a user who joined a server and a
 * workspace saw an empty roster with no way to add themselves, and the only route was three CLI
 * commands the app never mentioned.
 *
 * ## Why here and not only in a component test
 *
 * `AddThisMachine.test.tsx` mounts `ChatList` and asserts the branches. What it cannot assert is that
 * the offer survives the *shell*: the row is drawn by the sidebar's own host grouping, the spawn dialog
 * is hoisted out of the row it came from (because a successful enrolment is exactly what removes that
 * row), and the restart banner sits in the same scroll region as the list. All three are claims about
 * composition, so they belong in a real page.
 *
 * Its own file because CI shards by file. Nothing below shares state - each test navigates to its own
 * scenario - so no `describe.serial`.
 */

/** The row's `+`. Not a spawn button: there is no machine to spawn on until this click lands. */
const ADD = "add this machine to the workspace";

test("an empty workspace offers this box as a row you can add", async ({ page }) => {
  await gotoScenario(page, "sidebar-this-machine");

  // `.first()`: the row's own label, not the `+`'s screen-reader name, which repeats it.
  await expect(page.getByText("This machine").first()).toBeVisible();
  await expect(page.getByLabel(ADD)).toBeEnabled();
  /*
    The dot's sentence, which is the part a component test cannot photograph and a user acts on. "Offline"
    would say a machine that belongs here is unreachable - sending them to go look at the box - when the
    truth is that nothing has added it, and the fix is the button immediately beside it.
  */
  await expect(page.getByLabel("not on this server yet")).toBeVisible();
  await expect(page.getByLabel("machine offline")).toHaveCount(0);
});

/**
 * The click, on a daemon whose idleness is unproven - which is the ordinary case, because a restored
 * relay context never dials the local daemon.
 *
 * So: enrolled, restart *offered* rather than taken (a stop is graceful-then-force whatever is running
 * under it), and **no spawn dialog** - `cadred` read its bindings at boot, so the machine is on the
 * relay and still offline, and a dialog aimed at it could only fail on Spawn.
 */
test("one click enrols and asks before restarting, without opening a dead spawn dialog", async ({ page }) => {
  await gotoScenario(page, "sidebar-this-machine-restart");

  const banner = page.getByRole("status").filter({ hasText: "This machine was added" });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button", { name: "Restart now" })).toBeEnabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The CLI refused nothing, so nothing is in the error slot: the banner is the whole answer.
  await expect(page.getByRole("alert")).toHaveCount(0);
});

/** Dismiss leaves the enrolment standing - the binding keeps until the daemon next boots. */
test("the banner can be dismissed without restarting", async ({ page }) => {
  await gotoScenario(page, "sidebar-this-machine-restart");

  await page.getByRole("button", { name: "Dismiss" }).click();

  await expect(page.getByRole("status").filter({ hasText: "This machine was added" })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
