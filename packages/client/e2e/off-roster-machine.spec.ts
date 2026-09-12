import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The switcher's trigger, which is where the roster lives now. */
const SWITCHER = "Switch machine";

async function openMenu(page: Page): Promise<void> {
  await page.getByLabel(SWITCHER).click();
  await expect(page.getByRole("menu").first()).toBeVisible();
}

/**
 * **A machine only a session names is still a machine you can name.**
 *
 * The reported symptom is a row in a project reading "Unknown machine". That label was invented in
 * `machine-overview` one line away from the `machineId` it stood in for, and #404 rescued only the
 * *checkout* half of it -- through the active project's candidate paths, which a session on a machine
 * no checkout mentions never reaches. So this fixture has no checkout on the box at all.
 *
 * Where the row is has changed (design 2026-09-12): the chat list's headings are projects now, and
 * the roster is the machine switcher's menu. So the id has to survive into a menu entry and onto the
 * switcher's trigger, and the machine's one session has to be there once it is selected. The bug is
 * the same bug -- a machine the client can name perfectly well being shown as nothing at all -- and
 * this is where naming it now happens.
 *
 * A browser rather than a component test because the switcher is a real Radix popover with real focus
 * management, and because the `+`'s refusal is a *platform* claim: `aria-disabled` without the native
 * `disabled`, so the button stays in the focus order and the sentence explaining it can be read.
 *
 * Its own file because CI shards by file. Nothing here writes stored state beyond the machine
 * selection each case makes for itself, so it stays `fullyParallel`.
 */
test.describe("a machine only a session names", () => {
  test("names it by its machine id, never a placeholder", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");

    await openMenu(page);
    const entry = page.getByRole("menuitem", { name: "show DESKTOP-2ULEA0L", exact: true });
    await expect(entry).toBeVisible();
    // The whole of the bug, stated as its absence.
    await expect(page.getByText("Unknown machine")).toHaveCount(0);

    await entry.click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByLabel(SWITCHER)).toContainText("DESKTOP-2ULEA0L");

    // And the session is there, which is why the synthetic row exists at all.
    await expect(page.getByRole("button", { name: /^open session Rebuild the ingest index/ })).toBeVisible();

    /*
      Still not an offer: nothing can confirm the machine, so the `+` beside the switcher refuses and
      says which box. `aria-disabled` rather than the native `disabled` -- a disabled button leaves
      the focus order, leaving the sentence below unreachable by the readers most likely to need it,
      so the button stays enabled as the platform sees it and guards its own click.
    */
    const spawn = page.getByLabel("new chat on DESKTOP-2ULEA0L");
    /*
      Reachable, stated the way only a browser can: the native `disabled` attribute is absent, so the
      button is still in the focus order and the sentence explaining the refusal can actually be
      read. `toBeEnabled` is no use here -- it asks the accessibility tree, where `aria-disabled` is
      exactly what we *want* to be true.
    */
    expect(await spawn.evaluate((el: HTMLButtonElement) => el.disabled)).toBe(false);
    await spawn.focus();
    await expect(spawn).toBeFocused();
    await expect(spawn).toHaveAttribute("aria-disabled", "true");
    await expect(spawn).toHaveAttribute("title", "DESKTOP-2ULEA0L is not in this workspace's machine list");
  });

  /*
    A machine the roster never described has never reported liveness *either way*, and the switcher
    has two words and no third. It says `offline` -- "we have not heard from it" is nearer to
    unreachable than to reachable, and `online` is the half a reader acts on, so a box that might not
    answer must not be offered there.

    This used to be a hollow dot on the row, whose emptiness was the whole claim: no fill, against the
    filled grey of a genuinely offline machine and the filled green beside it. The dot went when
    reachability became the heading (design 2026-09-02) and the heading went when the roster became a
    menu (design 2026-09-12).

    **What the dot carried has now gone with it.** Between those two designs the row still said
    "liveness unknown" as its `title`, because a heading reading OFFLINE over a machine nobody
    reported on is a claim the row has to walk back. The switcher's menu prints `online`/`offline`
    from a boolean and carries no third state, so the sidebar no longer distinguishes "reported down"
    from "never heard of". That is a real loss and it is written here rather than asserted away; the
    three-way mark still exists on the surface that has no categories to group by
    (`workspace/MachinesSection.tsx`). What this case holds down is the half that still has teeth:
    the switcher must not claim such a machine is up.
  */
  test("files a machine of unknown liveness under offline rather than claiming it is up", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");

    await openMenu(page);
    const entry = page.getByRole("menuitem", { name: "show DESKTOP-2ULEA0L", exact: true });
    await expect(entry).toContainText("offline");
    await expect(entry).not.toContainText("online");
    // Against the machine that *did* report, so "offline" is the fixture's answer rather than the
    // only word the menu can print.
    await expect(page.getByRole("menuitem", { name: "show Studio Workstation", exact: true })).toContainText("online");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // And no liveness dot came back with it, under any of the sentences it used to be able to say.
    const chats = page.getByLabel("chats", { exact: true });
    for (const name of ["liveness unknown", "machine online", "machine offline"]) {
      await expect(chats.getByRole("img", { name, exact: true })).toHaveCount(0);
    }

    // No refusal invented either. `GET /machines/access` has no row for a machine it cannot list, and
    // an unanswered question must not be drawn as "no access".
    await expect(page.getByText("no access")).toHaveCount(0);
    await expect(page.getByRole("img", { name: "You have no access to this machine", exact: true })).toHaveCount(0);
  });
});
