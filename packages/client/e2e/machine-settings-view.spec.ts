import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The sidebar's Machine settings row opens the machine's settings, and they carry the view controls.**
 *
 * Those two sentences are one claim, and it is the claim that keeps the order and the horizon from
 * being mouse-only trivia buried in a popover. They used to live only behind a control that appeared
 * on hover and a `contextmenu` event that touch devices do not produce -- #529's finding. Design
 * 2026-08-30 answered that by making the machine's *name* on its row a button; design 2026-09-12
 * deleted the row outright; the route in is now the sidebar's **Machine settings** row (the switcher's
 * menu keeps only workspace settings, owner 2026-10-19). If either
 * half of that stopped being true, the controls would be reachable only from a dropdown again and
 * nothing in the unit suites would say so: they can assert that a click *asks* for a route, but not
 * that a route lands somewhere with the controls on it.
 *
 * Driven through the real sidebar rather than by rendering the page directly, which is exactly what
 * the `machine-settings-*` scenarios do and why they cannot make this claim.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */
test("the sidebar row opens machine settings, and View carries the order and horizon", async ({ page }) => {
  // The **whole app**, not `sidebarFrame()`: `MachineSettingsDialog` is mounted in `AppShell`, so a
  // sidebar-only scenario would open the dialog store and paint nothing, and this test would be
  // asserting against the scenario's frame rather than against the product.
  await gotoScenario(page, "machine-settings-from-row");

  const trigger = page.getByLabel("Switch machine");
  await expect(trigger).toContainText("Studio Workstation");
  /*
    And the machine is *only* the switcher. A `<h3>` naming it would mean the old machine heading had
    survived the inversion beside its replacement -- two surfaces claiming the same scope, with the
    settings route ambiguous between them. Paired with the positive assertion above so the absence
    cannot pass by the sidebar having failed to render at all.
  */
  await expect(page.getByRole("heading", { level: 3, name: /STUDIO WORKSTATION/i })).toHaveCount(0);

  // The switcher's menu no longer offers it: workspace settings is its only settings entry.
  await trigger.click();
  await expect(page.getByRole("menu").first()).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Machine settings…" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: /workspace settings/i })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.getByRole("navigation", { name: "workspace", exact: true }).getByRole("button", { name: "Machine settings" }).click();

  // The dialog (owner, 2026-10-20), by the stable handle `MachineSettingsDialog` puts on it, rather
  // than by a translated title.
  const settings = page.locator("[data-cadre-machine-settings]");
  await expect(settings).toBeVisible();
  // It names the machine. A settings page that never says which of six boxes it is changing is the
  // defect the rail heading used to answer, and the header answers now.
  await expect(settings).toContainText("Studio Workstation");

  // Landing section is General, not View: opening a machine's settings means "show me this machine",
  // and General carries both its name and its folders (design 2026-09-02). The rail runs General,
  // Permissions, the three agents under Providers, Prompt enhancement, Node.js, then View -- asserted whole, because the
  // order is the design and a spec that only found each entry would pass with them shuffled.
  await expect(settings.getByRole("button", { name: "General", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(settings.getByRole("navigation", { name: "machine settings sections" }).getByRole("button"))
    .toHaveText(["General", "Permissions", "Node runtime", "Claude", "Codex", "Gemini Experimental", "Prompt enhancement", "Computer use", "View"]);
  // The folders are on the landing page, with both ways of adding one; the detected list itself is
  // behind the second button (`machine-settings-detected.spec.ts` drives it).
  await expect(settings.getByRole("heading", { name: "Local folders" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Browse…" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Select from detected…" })).toBeVisible();

  await settings.getByRole("button", { name: "View", exact: true }).click();

  /*
    The two groups, by the accessible names they have carried across all four of their homes -- the
    second line, the `...` menu, the row's context menu, and now this page.

    This is the **only** surface left that names them. The switcher's menu draws the same two choices
    under visible `Sort by` / `Show` labels rather than labelled `radiogroup`s, so the sentence a
    screen reader hears for either group exists here and nowhere else --
    `machine-session-horizon.spec.ts` covers the menu by its visible text instead.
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
    General again, and what is *not* on it any more.

    The machine's own name used to be a read-only line with a link to Settings > Connection, offered
    for the box this window runs on and nobody else's. It is a field of this page now, for every
    machine (design 2026-09-07 §D3) -- so no link, for any machine. Paired with a positive assertion
    so the absence cannot pass by the section having failed to render at all.
  */
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await expect(settings.getByLabel("machine name", { exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: /Open Settings/ })).toHaveCount(0);

  // And Escape closes the dialog, like every other dialog.
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
});
