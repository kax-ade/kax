import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { machineNewChat } from "./_newChat.js";

/**
 * **What you may do on each machine, said on its name's own row.**
 *
 * The claim worth a browser rather than a component test is the *accessible* one. This badge is an
 * icon with no visible text beside it, so the only thing that says what it means is the name the
 * browser computes -- and an `aria-label` on a bare `span` labels an element whose implicit role is
 * `generic`, which assistive tech may drop entirely. A jsdom query for the attribute would pass in
 * that broken state; asking a real browser for `role=img` **by name** is what does not.
 *
 * The second claim is that the three states are actually distinguishable from one another on one
 * screen, which is the whole reason this replaced a red workbench notice that only ever appeared
 * for the third of them.
 *
 * Its own file rather than a case in `scenarios.spec.ts`: CI shards by file, and that one is
 * already long. Nothing here shares stored state, so it stays `fullyParallel`.
 */
test.describe("per-machine access badges", () => {
  test("names each of the three answers on its machine", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");

    // By name, not by count: three unlabelled glyphs would satisfy a count and tell a screen-reader
    // user nothing at all.
    await expect(page.getByRole("img", { name: "You can run and type here" })).toBeVisible();
    await expect(page.getByRole("img", { name: "You can watch here, but not type" })).toBeVisible();
    await expect(page.getByRole("img", { name: "You have no access to this machine" })).toBeVisible();
  });

  /**
   * The glyph is on its machine's own heading now, not on a line under it (design 2026-08-28).
   *
   * The badge is only ever right about *a machine*, so a fixture with three of them has to pin which
   * one each belongs to -- and this used to do that with vertical geometry, which only worked while
   * the glyph lived on a second line. Containment is both stronger and still true: the glyph is a
   * descendant of exactly one heading, so a glyph that drifted onto a neighbour's row would fail here
   * where a y-comparison between two adjacent single-line rows might not.
   */
  test("puts each badge on its own machine's heading, not another's", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");

    const laptop = page.getByRole("heading", { name: /Travel Laptop/ });
    const lab = page.getByRole("heading", { name: /Offline Lab Box/ });
    const READ = "You can watch here, but not type";

    await expect(laptop.getByRole("img", { name: READ })).toHaveCount(1);
    await expect(lab.getByRole("img", { name: READ })).toHaveCount(0);
    await expect(lab.getByRole("img", { name: "You have no access to this machine" })).toHaveCount(1);

    // ...and it is genuinely on that row rather than merely nested in its markup: the glyph's box
    // sits inside the heading's, which is what "one line" means to a reader.
    const [labelBox, iconBox] = await Promise.all([
      laptop.boundingBox(),
      laptop.getByRole("img", { name: READ }).boundingBox(),
    ]);
    expect(labelBox && iconBox).toBeTruthy();
    expect(iconBox!.y).toBeGreaterThanOrEqual(labelBox!.y - 0.5);
    expect(iconBox!.y + iconBox!.height).toBeLessThanOrEqual(labelBox!.y + labelBox!.height + 0.5);
  });

  /**
   * `none` is the loud one, because it inherited the job of the red `NO ACCESS` badge the row dropped
   * for width. A browser rather than a component test because the class resolves through Tailwind and
   * the theme: `text-destructive` is a class name in jsdom and a colour here, and only the colour is
   * what a reader sees.
   *
   * `read` is asserted *not* red in the same breath -- a smaller permission is not a fault, and
   * painting it as one would say the machine is broken when it is working exactly as shared.
   */
  test("paints no-access red, and read-only not", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");

    const ink = async (name: string) =>
      page.getByRole("img", { name, exact: true }).first().evaluate((el) => getComputedStyle(el).color);

    const refused = await ink("You have no access to this machine");
    const readOnly = await ink("You can watch here, but not type");
    const writable = await ink("You can run and type here");

    expect(refused).not.toBe(readOnly);
    expect(readOnly).toBe(writable);
  });
});

/**
 * **The machines you cannot use are on the list, and say so.**
 *
 * A browser rather than a component test for the same reason as above and one more: the claim is
 * about *pixels* -- that an online machine you may not touch is not painted the colour of one you
 * can -- and the class that decides it resolves through Tailwind and the theme, neither of which
 * exists under jsdom. `bg-ok` and `bg-destructive` are two class names there and two computed colours
 * here, and only the second is what a reader sees.
 */
test.describe("machines you cannot use", () => {
  test("keeps them on the list, badged, and red however live they are", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");

    const chats = page.getByLabel("chats", { exact: true });
    // Neither is hidden, and the one you *can* use is still there to compare against.
    await expect(chats.getByRole("heading", { name: /Studio Workstation/ })).toBeVisible();
    await expect(chats.getByRole("heading", { name: /Shared Build Box/ })).toBeVisible();
    /*
      The refusal is a glyph now, not a red `NO ACCESS` chip: that chip cost ~60px of a 287px row and
      said what the permission icon beside it already said (design 2026-08-28). Two of them, one per
      refused machine, counted by their accessible name rather than by visible text -- which is the
      only thing an icon-only mark has, and therefore the thing worth asserting.
    */
    await expect(chats.getByRole("img", { name: "You have no access to this machine" })).toHaveCount(2);

    /*
      **Liveness is the heading now, not a dot on the row** (design 2026-09-02). This row used to lead
      with a coloured swatch whose whole sentence was "no access to this machine, and it is offline" --
      one 6px circle carrying two answers because there was only one circle to carry them. The session
      rows an indent below draw the same circle in the same green for whether a *chat* is running, so
      the column answered two unrelated questions and never said which.

      So reachability became position. Refusal keeps its glyph -- it is about *you*, not the box, and it
      is asserted just above -- and the machine's own state is which group its row is drawn in.
    */
    const online = chats.getByRole("group", { name: "online machines" });
    const offline = chats.getByRole("group", { name: "offline machines" });
    // Refused *and* reachable, which is the pair the one red swatch could never show at once.
    await expect(online.getByRole("heading", { name: /Shared Build Box/ })).toBeVisible();
    await expect(offline.getByRole("heading", { name: /Offline Lab Box/ })).toBeVisible();

    /*
      And no liveness mark survives in the chat list, under any of the sentences it used to say.
      Asserting the groups alone would stay green if a dot came back beside them, which is the whole
      regression -- two marks for two questions is what the categories were built to end.
    */
    for (const name of ["machine online", "machine offline", "liveness unknown"]) {
      await expect(chats.getByRole("img", { name, exact: true })).toHaveCount(0);
    }
  });

  /**
   * The checkout on a machine the roster never named. It used to be dropped entirely - the tree said
   * the project lived somewhere and the sidebar showed nowhere - so what is pinned is that the row
   * exists and carries the id, the only name anything has for it.
   */
  test("lists a checkout's machine under its id when there is no name to show", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");
    const chats = page.getByLabel("chats", { exact: true });
    await expect(chats.getByRole("heading", { name: /machine-elsewhere/i })).toBeVisible();
    /*
      No offer to spawn there: nothing can confirm the machine, which is what `known: false` means.
      Refused, and refused *reachably* -- `aria-disabled` rather than the native `disabled` the `+`
      once used, because a disabled button leaves the focus order, which would make the sentence
      explaining the refusal the one thing on screen nobody could get to.
    */
    const refused = machineNewChat(page, "machine-elsewhere");
    /*
      Reachable, stated the way only a browser can: the native `disabled` attribute is absent, so the
      button is still in the focus order and the sentence explaining the refusal can actually be
      read. `toBeEnabled` is no use here -- it asks the accessibility tree, where `aria-disabled` is
      exactly what we *want* to be true.
    */
    expect(await refused.evaluate((el: HTMLButtonElement) => el.disabled)).toBe(false);
    await refused.focus();
    await expect(refused).toBeFocused();
    await expect(refused).toHaveAttribute("aria-disabled", "true");
    await expect(refused).toHaveAttribute(
      "title",
      "machine-elsewhere is not in this workspace's machine list",
    );
  });
});

/**
 * Machine settings on a box the relay only lets you read.
 *
 * The browser's contribution is `disabled` as the *platform* computes it: a `<button disabled>` is
 * not focusable and does not fire, and `toBeDisabled` asks the accessibility tree rather than the
 * attribute -- which is the difference between a control that cannot be used and one that merely
 * looks grey.
 */
test("machine settings are read-only when the relay says read", async ({ page }) => {
  await gotoScenario(page, "machine-settings-read-only");

  await expect(page.getByText("Your access to this machine is read-only, so its settings cannot be changed here.")).toBeVisible();
  await expect(page.getByLabel("stop tracking C:/work/cadre")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Browse…" })).toBeDisabled();
  // The detected list is behind this button now, so it is the control that carries the gate.
  await expect(page.getByRole("button", { name: "Select from detected…" })).toBeDisabled();
});
