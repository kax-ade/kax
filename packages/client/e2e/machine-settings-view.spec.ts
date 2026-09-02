import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The machine's name opens its settings, and the settings carry the view controls.**
 *
 * Those two sentences are one claim, and it is the claim that makes removing the row's `⋯`
 * defensible. The order and horizon used to live only behind a control that appeared on hover and
 * a `contextmenu` event that touch devices do not produce -- #529's finding, and the reason the `⋯`
 * came back. Design 2026-08-30 removes it again on the grounds that the name is a plain button and
 * the page behind it holds everything the menu held. If either half of that stopped being true, the
 * controls would be mouse-only again and nothing in the unit suites would say so: they can assert
 * that a click *asks* for a route, but not that a route lands somewhere with the controls on it.
 *
 * Driven through the real sidebar rather than by rendering the page directly, which is exactly what
 * the `machine-settings-*` scenarios do and why they cannot make this claim.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */
test("the machine name opens settings, and View carries the order and horizon", async ({ page }) => {
  // The **whole app**, not `sidebarFrame()`: `WorkspacePageHost` is mounted in `AppShell`, so a
  // sidebar-only scenario would set the route and paint nothing, and this test would be asserting
  // against the scenario's frame rather than against the product.
  await gotoScenario(page, "machine-settings-from-row");

  const header = page.getByRole("heading", { level: 3, name: /STUDIO WORKSTATION/i });
  await expect(header).toBeVisible();

  // Nothing on the row opens a menu any more. Scoped past the 0x0 `aria-hidden` anchor the context
  // menu positions against, which carries `aria-haspopup` and is not a control.
  await expect(header.getByRole("button", { name: /^more actions for/ })).toHaveCount(0);

  await header.getByRole("button", { name: "settings for Studio Workstation" }).click();

  // The page, by the stable handle `WorkspacePageHost` puts on every one of them, rather than by a
  // translated title.
  const settings = page.locator("[data-cadre-workspace-page='machine']");
  await expect(settings).toBeVisible();
  // It names the machine. A settings page that never says which of six boxes it is changing is the
  // defect the rail heading used to answer, and the header answers now.
  await expect(settings).toContainText("Studio Workstation");

  // Landing section is General, not View: pressing a machine's name means "show me this machine",
  // and General carries both its name and its folders (design 2026-09-02). The rail runs General,
  // Permissions, the three agents under Providers, then View -- asserted whole, because the order
  // is the design and a spec that only found each entry would pass with them shuffled.
  await expect(settings.getByRole("button", { name: "General", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(settings.getByRole("navigation", { name: "machine settings sections" }).getByRole("button"))
    .toHaveText(["General", "Permissions", "Claude", "Codex", "Gemini", "View"]);
  // The folders are on the landing page, with both ways of adding one; the detected list itself is
  // behind the second button (`machine-settings-detected.spec.ts` drives it).
  await expect(settings.getByRole("heading", { name: "Local folders" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Browse…" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Select from detected…" })).toBeVisible();

  await settings.getByRole("button", { name: "View", exact: true }).click();

  /*
    The two groups, by the accessible names they have carried across all three of their homes -- the
    second line, the `...` menu, and now this page. Reusing the names is what lets
    `machine-session-horizon.spec.ts` keep testing the menu with the same vocabulary.
  */
  const sort = settings.getByRole("radiogroup", { name: "sort Studio Workstation's sessions" });
  const horizon = settings.getByRole("radiogroup", { name: "how far back Studio Workstation's sessions go" });
  await expect(sort).toBeVisible();
  await expect(horizon).toBeVisible();

  // The default, marked without a hover: a reader arriving here has to be able to see what the list
  // is currently cut to, which is the one thing moving these into a menu cost.
  await expect(horizon.getByRole("radio", { name: "Last 7 days" })).toHaveAttribute("aria-checked", "true");

  await horizon.getByRole("radio", { name: "All time" }).click();
  await expect(horizon.getByRole("radio", { name: "All time" })).toHaveAttribute("aria-checked", "true");
  await expect(horizon.getByRole("radio", { name: "Last 7 days" })).toHaveAttribute("aria-checked", "false");

  /*
    General, and the one thing about it that only the **whole app** can say.

    The link to Settings > Connection is offered for the box this window runs on and nobody else's,
    because that page edits *this* machine whatever machine is on screen. `machine-studio` is a
    relay roster row and not this box, so there must be no link here -- and the assertions are paired
    with a positive one so the absence cannot pass by the section having failed to render at all.
  */
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await expect(settings.getByLabel("machine's own name")).toBeVisible();
  await expect(settings.getByRole("button", { name: /Open Settings/ })).toHaveCount(0);

  // And Escape puts the chat back, like every other workspace page.
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
});
