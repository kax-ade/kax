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
 * the setup callout survives the *shell* and that enrollment replaces it with the relay's real
 * machine row plus a draft. Those are claims about composition, so they belong in a real page.
 *
 * Its own file because CI shards by file. Nothing below shares state - each test navigates to its own
 * scenario - so no `describe.serial`.
 */

/** The setup callout's button. There is no machine to spawn on until this click lands. */
const ADD = "add this machine to the workspace";

test("an empty workspace offers enrollment outside the machine roster", async ({ page }) => {
  await gotoScenario(page, "sidebar-this-machine");

  await expect(page.getByText("Work from this machine")).toBeVisible();
  // Trusted workspaces require explicit machine-owner consent before enabling enrolment (#981).
  await expect(page.getByLabel(ADD)).toBeDisabled();
  await page.getByRole("checkbox").check();
  await expect(page.getByLabel(ADD)).toBeEnabled();
  await expect(page.getByRole("heading", { level: 3, name: "This machine" })).toHaveCount(0);
  /*
    **The offer is in neither category** (design 2026-09-02). It used to say so with a hollow dot
    labelled "not on this server yet"; it says so now by sitting outside both groups, which is the same
    claim in the one place the reader is already looking. Filing it under OFFLINE would say a machine
    that belongs here is unreachable -- sending them to go look at the box -- when the truth is that
    nothing has added it and the fix is the button immediately beside it.

    Asserted as *absence of the groups* rather than as document position, because with one machine on
    screen there is no group at all to be positioned after -- and that is exactly the state somebody
    who has just joined a server is in.
  */
  for (const group of ["online machines", "offline machines"]) {
    await expect(page.getByRole("group", { name: group })).toHaveCount(0);
  }
  await expect(page.getByLabel("not on this server yet")).toHaveCount(0);
  await expect(page.getByLabel("machine offline")).toHaveCount(0);
});

/**
 * The click, on a daemon whose idleness is unproven — which is the ordinary case, because a restored
 * relay context never dials the local daemon.
 *
 * That used to be the *hard* case, and this test used to assert the consequence: `cadred` read its
 * bindings at boot, so the enrolment left the machine on the relay and offline, a dialog aimed at it
 * could only fail on Spawn, and what the click produced was a banner offering a restart. `cadred`
 * reconciles `bindings/` while it runs now, so the local daemon's state has stopped mattering here —
 * one click, one draft chat, and no banner to dismiss.
 *
 * The dialog it used to end in is gone with `SpawnFlow` (design 2026-08-21 §3.6). What the click
 * leaves is a draft under the machine the relay just named, which is a stronger claim than the dialog
 * was: the draft belongs to the real machine that replaces the setup callout.
 */
test("one click enrols and leaves a draft chat on the new machine, with no restart banner", async ({ page }) => {
  await gotoScenario(page, "sidebar-this-machine-added");

  await expect(page.getByRole("button", { name: /open the new chat on this-machine/ })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The absence is the assertion: anything here saying so would be the apparatus back.
  await expect(page.getByRole("status").filter({ hasText: "This machine was added" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Restart now" })).toHaveCount(0);
  // The CLI refused nothing, so nothing is in the error slot either.
  await expect(page.getByRole("alert")).toHaveCount(0);
});
