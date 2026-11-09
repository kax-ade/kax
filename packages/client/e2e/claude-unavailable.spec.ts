import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **Claude unavailable is said, not hidden** (#1366).
 *
 * Installers 0.2.20 to 0.2.22 shipped without the Claude host, and the daemon refused Claude with a
 * sentence naming the missing script. People who met it reported "the engine only offers Codex":
 * the provider menu faded the row and the Providers page looked healthy, because the `claude` CLI,
 * its sign-in and its models were all fine. These cases pin the two surfaces the issue names.
 *
 * Two scenarios, one case each, and neither writes state the other reads — no `describe.serial`.
 */

const REASON = "the Claude host script was not found (claude-host/host.mjs)";

test("the new-chat provider menu names Claude unavailable, with the daemon's reason and a way to fix it", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-claude-host-missing");
  await page.getByRole("combobox", { name: "provider" }).click();

  const claude = page.getByRole("option", { name: /claude/ });
  await expect(claude).toBeVisible();
  await expect(claude).toHaveAttribute("data-disabled", "");
  await expect(claude).toContainText("Claude unavailable");
  await expect(claude).toContainText(REASON);
  await expect(claude).toContainText("Reinstall Gear Cadre");
  // Announced, not only painted: a screen reader must hear why the disabled row is refused.
  await expect(claude).toHaveAccessibleDescription(/Claude unavailable.*Claude host script was not found/);
  // The way out: the page that can explain and fix it, from the menu that refused.
  await expect(page.getByRole("option", { name: "Configure providers…" })).toBeVisible();
  // Codex is still offered: the refusal is about Claude alone.
  await expect(page.getByRole("option", { name: /^codex/ })).not.toHaveAttribute("data-disabled", "");
});

test("the Claude providers page says Claude is unavailable at the top, in the daemon's words", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers-claude-unavailable");
  const alert = page.getByRole("alert", { name: "Claude unavailable" });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Claude unavailable on Studio Workstation");
  await expect(alert).toContainText(REASON);
});
