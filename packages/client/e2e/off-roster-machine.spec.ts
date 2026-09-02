import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { machineNewChat } from "./_newChat.js";

/**
 * **A machine only a session names is still a machine you can name.**
 *
 * The reported symptom is a row in a project reading "Unknown machine". That label was invented in
 * `machine-overview` one line away from the `machineId` it stood in for, and #404 rescued only the
 * *checkout* half of it -- through the active project's candidate paths, which a session on a machine
 * no checkout mentions never reaches. So this fixture has no checkout on the box at all.
 *
 * A browser rather than a component test for the second claim, which is about *pixels*: the dot for a
 * machine nobody has reported on is drawn hollow, not in the offline swatch, and "hollow" is a
 * Tailwind class that resolves to a computed colour only here. `bg-muted-foreground` and a bare
 * border are two class strings under jsdom and two different things to look at in a window.
 *
 * Its own file because CI shards by file. Nothing here writes stored state, so it stays
 * `fullyParallel`.
 */
test.describe("a machine only a session names", () => {
  test("names the row by its machine id, never a placeholder", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");
    const chats = page.getByLabel("chats", { exact: true });

    await expect(chats.getByRole("heading", { name: /DESKTOP-2ULEA0L/ })).toBeVisible();
    // The whole of the bug, stated as its absence.
    await expect(chats.getByText("Unknown machine")).toHaveCount(0);
    // And the session is under it, which is why the synthetic row exists at all.
    await expect(chats.getByRole("button", { name: /^open session Rebuild the ingest index/ })).toBeVisible();
    /*
      Still not an offer: nothing can confirm the machine, so the row's `+` refuses and says which
      box. `aria-disabled` rather than the native `disabled` -- a disabled button leaves the focus
      order, leaving the sentence below unreachable by the readers most likely to need it, so the
      button stays enabled as the platform sees it and guards its own click.
    */
    const spawn = machineNewChat(page, "DESKTOP-2ULEA0L");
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
    A machine the roster never described has never reported liveness *either way*, and the chat list
    has two groups and no third. It goes under OFFLINE -- "we have not heard from it" is nearer to
    unreachable than to reachable, and ONLINE is the half a reader acts on, so a box that might not
    answer must not be offered there.

    This used to be a hollow dot on the row, whose emptiness was the whole claim: no fill, against the
    filled grey of a genuinely offline machine and the filled green beside it. The dot went when
    reachability became the heading (design 2026-09-02) -- it drew the same 6px circle in the same
    green that the session rows one indent below draw for whether a *chat* is running, so the column
    answered two questions and said which one neither time.

    What the dot carried has not gone with it, though it did for a few hours: the row still says
    "liveness unknown", now as its `title`, because a heading reading OFFLINE over a machine nobody
    reported on is a claim the row has to walk back. What is genuinely lost is the *glance* -- it
    takes a hover now instead of a colour. `MachineRowMarks` still draws the three-way mark on the
    surface that has no categories to group by (`workspace/MachinesSection.tsx`).
  */
  test("files a machine of unknown liveness under offline rather than claiming it is up", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");

    const chats = page.getByLabel("chats", { exact: true });
    const offline = chats.getByRole("group", { name: "offline machines" });
    const row = offline.getByRole("heading", { name: /DESKTOP-2ULEA0L/i });
    await expect(row).toBeVisible();
    // The heading groups it with the unreachable; the row itself refuses to agree that it was
    // reported down. Both halves, or the pane is confidently wrong about one machine in it.
    await expect(row).toHaveAttribute("title", "liveness unknown");
    await expect(
      chats.getByRole("group", { name: "online machines" }).getByRole("heading", { name: /DESKTOP-2ULEA0L/i }),
    ).toHaveCount(0);

    // And no liveness dot came back with it, under any of the sentences it used to be able to say.
    for (const name of ["liveness unknown", "machine online", "machine offline"]) {
      await expect(chats.getByRole("img", { name, exact: true })).toHaveCount(0);
    }

    // No refusal invented either. `GET /machines/access` has no row for a machine it cannot list, and
    // an unanswered question must not be drawn as "no access".
    await expect(page.getByText("no access")).toHaveCount(0);
  });
});
