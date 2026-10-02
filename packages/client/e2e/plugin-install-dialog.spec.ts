/**
 * **The sentence between a person and a package that runs with the daemon's authority.**
 *
 * There is no manifest to show at this point: the archive is opened by the daemon, not by this
 * window, so before an install there is no name, no version and no declared permission list
 * (`PluginInstallDialog`'s header says why showing one would mean trusting a file name). What the
 * dialog can say is where the package comes from, in full, and what installing one *means in this
 * release* — that permissions are granted as declared and a `service` runs as a child of the daemon
 * with the daemon's own access. That is the whole security disclosure the product currently has, so
 * the assertion here is on the sentence itself: delete or reword it and this case goes red.
 *
 * The other half is the refusal. A URL this page will not accept is reported **beside the box** and
 * never sent — `parseInstallUrl`, whose `http`/`https` guard exists because the daemon *fetches* the
 * field, so a scheme its fetch stack might resolve locally turns "download this package" into "read
 * the daemon's own disk". `window.__cadrePluginInstalls` is what makes "never sent" checkable:
 * "nothing was installed" would also be true of a send whose effect happened not to show.
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/** Verbatim. A paraphrase here would let the product's only permission disclosure be edited away. */
const DISCLOSURE =
  "This release grants every permission a plugin declares — including session and git data — and mostly does not enforce them: it does not check which data permissions a plugin declared, so one declaring session data can still read git data. It does refuse every data method to a plugin declaring no data permission at all. A plugin's actions on a chat go through a confirmation you see first, and you can turn those confirmations off in Settings. Neither covers a plugin that runs a background service: it runs with the same access as the daemon. Every turn a plugin sends into a chat is labelled as coming from that plugin — including when the confirmations above are turned off; the label records who acted, so the bypass skips the question and not the record.";

const GOOD = "https://packages.example.com/hello-frame-1.0.0.tgz";

/** Every source the page put on the wire, as the scenario's stub recorded it. */
async function sent(page: import("@playwright/test").Page): Promise<string[]> {
  return page.evaluate(() => window.__cadrePluginInstalls ?? []);
}

test.describe("plugin install dialog", () => {
  test("a URL this page cannot accept is refused beside the box and never sent", async ({ page }) => {
    await gotoScenario(page, "plugin-store-install-dialog");
    // The scenario renders the page on its own, so there is no workspace-page region to scope to --
    // `page` is the store. (The full-app specs scope by that region; this one cannot.)
    const store = page;
    await store.getByRole("button", { name: "Add a plugin package from a URL" }).click();
    const box = store.getByRole("textbox", { name: "Package URL" });
    await expect(box).toBeVisible();

    // Empty, unparsable, and a scheme the daemon must never be handed. Each is reported where it can
    // be corrected, and none of them opens a confirmation.
    for (const [typed, reason] of [
      ["", "Enter the URL of a plugin package."],
      ["   ", "Enter the URL of a plugin package."],
      ["not a url", "That is not a URL CADRE can read."],
      ["file:///C:/Users/someone/evil.tgz", "Only http and https URLs can be added."],
      ["ftp://example.com/p.tgz", "Only http and https URLs can be added."],
      [`https://example.com/${"a".repeat(2100)}.tgz`, "That URL is too long to send."],
    ] as const) {
      await box.fill(typed);
      await store.getByRole("button", { name: "Add", exact: true }).click();
      await expect(store.getByRole("alert")).toHaveText(reason);
      // No dialog, so the box is still there to be corrected -- which is the point of refusing here.
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(box).toBeVisible();
    }
    expect(await sent(page)).toEqual([]);
  });

  test("an admissible URL opens the confirmation, which names the source and says what installing grants", async ({ page }) => {
    await gotoScenario(page, "plugin-store-install-dialog");
    // The scenario renders the page on its own, so there is no workspace-page region to scope to --
    // `page` is the store. (The full-app specs scope by that region; this one cannot.)
    const store = page;
    await store.getByRole("button", { name: "Add a plugin package from a URL" }).click();
    await store.getByRole("textbox", { name: "Package URL" }).fill(GOOD);
    await store.getByRole("button", { name: "Add", exact: true }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Add this plugin package?")).toBeVisible();
    // Which machine, because "this machine" is ambiguous the moment a relay is in the picture.
    await expect(dialog.getByText("CADRE will download and unpack it on Studio Workstation.")).toBeVisible();
    // The archive's own name, and under it the whole URL untruncated -- the reader's only chance to
    // notice that the host is not the one they meant.
    await expect(dialog.getByText("hello-frame-1.0.0.tgz", { exact: true })).toBeVisible();
    await expect(dialog.getByText(GOOD, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("note")).toHaveText(DISCLOSURE);
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeVisible();

    // Cancel sends nothing. Asserted closed first: an open Radix dialog aria-hides the rest of the
    // page, so a later lookup would fail as "no such button" rather than as "the dialog stayed".
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await sent(page)).toEqual([]);

    // And Add sends exactly that source, once.
    await store.getByRole("button", { name: "Add a plugin package from a URL" }).click();
    await store.getByRole("textbox", { name: "Package URL" }).fill(GOOD);
    await store.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(() => sent(page)).toEqual([JSON.stringify({ kind: "url", url: GOOD })]);
  });
});

/**
 * The **re-raised** screen: spec 2026-09-30 §5.3's widening rule, end to end through the page.
 *
 * The scenario's daemon answers an install with `permissionsChanged` and an `addedPermissions` list,
 * having already left the plugin disabled on the machine. What this case pins is the pairing the rule
 * turns on — the screen says what changed, and the plugin is *off* while it is up — plus the two
 * answers, which are a state change and its absence rather than an install and its cancellation.
 */
test.describe("plugin install dialog, re-raised for a changed declaration", () => {
  /**
   * **The scenario drives the flow to the screen; this spec starts from it.**
   *
   * `plugin-store-permission-change` presses *Add from URL…*, submits the prompt and presses the
   * confirmation's *Add* itself, because `gotoScenario` is what a screenshot waits on and a capture
   * cannot photograph a state nobody navigated to. By the time this spec looks at the page the
   * re-raised screen is already up -- so the assertion below is about *that* screen, and the second
   * half (answering, then doing it again) drives the buttons this spec can reach.
   */
  test("asks about the added permissions and turns the plugin on only when answered", async ({ page }) => {
    await gotoScenario(page, "plugin-store-permission-change");
    const store = page;

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // A confirmation, not a prompt: the version is **installed**, and the plugin is off until the
    // answer. A screen that read like the first one would be asking about an install that already
    // happened.
    await expect(dialog.getByText("This update changes what the plugin may do")).toBeVisible();
    await expect(dialog.getByText(/0\.3\.0 is installed on/)).toBeVisible();
    // The delta, by the Store's own labels -- not the incoming set.
    await expect(dialog.getByTestId("plugin-install-added")).toHaveText("Session dataGit data");
    // The disclosure, unchanged: the second screen is the moment the grant just widened, so it is the
    // last place that should go quiet about what a package may do.
    await expect(dialog.getByRole("note")).toHaveText(DISCLOSURE);

    // Leave it off: no enable is sent, and the package stays on the machine -- declining is not an
    // uninstall, which is why the buttons do not say Cancel.
    await dialog.getByRole("button", { name: "Leave it off" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(store.getByRole("button", { name: "Enable 2D Asset Studio" })).toBeVisible();

    // The whole flow again, answering yes this time. The scenario's driver has already run once, and
    // its own `step` counter is spent -- so this re-add is the spec's, through the buttons.
    await store.getByRole("button", { name: "Add a plugin package from a URL" }).click();
    await store.getByRole("textbox", { name: "Package URL" }).fill("https://packages.example.com/asset-studio-0.3.0.tgz");
    await store.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn it on" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    /*
      **The machine bit moved.** Asserted on the Store's *status*, not on a Disable button: the row
      draws Enable/Disable only while `!isEnabled || editor === undefined` (`PluginStorePage.tsx`),
      and Asset Studio has an editor -- so a plugin that is enabled shows no toggle at all. "Is there
      a Disable button" would therefore have been an assertion that passes whether or not the enable
      landed, which is the shape of test this whole file exists to avoid.
    */
    await expect(store.getByRole("listitem").filter({ hasText: "2D Asset Studio" }).getByText("installed", { exact: false })).toBeVisible();
  });
});
