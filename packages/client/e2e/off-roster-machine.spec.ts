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

  test("reports its liveness as unknown rather than painting it offline", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");

    const unknown = page.getByRole("img", { name: "liveness unknown", exact: true });
    await expect(unknown).toHaveCount(1);

    /*
      Hollow, which is what "nobody has said" looks like: no fill at all, as against the filled grey
      an *offline* machine gets and the filled green beside it. Comparing to the online dot on the
      same screen is what makes this a claim about the difference rather than about one hex value.
    */
    const fill = (name: string) =>
      page.getByRole("img", { name, exact: true }).first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(await fill("liveness unknown")).toBe("rgba(0, 0, 0, 0)");
    expect(await fill("machine online")).not.toBe("rgba(0, 0, 0, 0)");

    // No refusal invented either. `GET /machines/access` has no row for a machine it cannot list, and
    // an unanswered question must not be drawn as "no access".
    await expect(page.getByText("no access")).toHaveCount(0);
  });
});
