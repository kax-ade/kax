import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The whole join, walked: corner -> dialog -> probe -> account -> enrolment -> a rail of workspaces.
 *
 * The `virtual-server` scenario exists to be *browsed* (see `virtualServerScenario`), and a preview
 * nobody asserts on is a preview that breaks quietly - the chain it walks crosses eight relay
 * routes, the enrolment state machine and two controller seams, and any of them can rot without a
 * single unit test noticing. So this spec is the scenario's smoke alarm as much as it is a test of
 * joining: it fails the moment the fake relay and the client stop agreeing about what a relay says.
 *
 * The only fakes are the ones the scenario installs (`virtual-relay.ts`, and a `switchContext` that
 * does not dial). The keypair, the Argon2 over the recovery code and the signature over the
 * challenge are all real, which is why the timeout below is generous rather than tight.
 */
test("a virtual server can be joined from the corner, and the rail fills", async ({ page }) => {
  test.setTimeout(120_000);
  await gotoScenario(page, "virtual-server");

  await page.getByRole("button", { name: "servers" }).click();
  await page.getByRole("menuitem", { name: "join a server" }).click();

  /*
   * Straight onto the password form, with no chooser and no `Continue` in between.
   *
   * This walk used to check a radio and press a button first. The dev server defines an official
   * relay (`http://localhost:3000` — see CADRE_OFFICIAL_RELAY_URL in vite.config.ts, and note the
   * fake relay below is what answers it), so the dialog probes it on open and lands here itself.
   * That the tab is visible at all is the assertion: it means the auto-probe ran and passed.
   */
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Create account" })).toBeVisible();
  await page.getByRole("tab", { name: "Create account" }).click();
  await page.getByLabel("email").fill("ada@example.com");
  await page.getByLabel("display name").fill("Ada Lovelace");
  await page.getByLabel("password", { exact: true }).fill("preview-password");
  // The register tab asks twice. Without the second box the button stays disabled, so this line is
  // load-bearing rather than thorough.
  await page.getByLabel("confirm password").fill("preview-password");
  await page.getByRole("button", { name: "Create account" }).click();

  // #980: a new account is not shown a recovery code; the sign-in finishes on its own. The
  // provisioning (keypair, Argon2, signature) still runs, hence the generous timeout below.

  // The roster the connection would have delivered, which the scenario seeds on the switch: the
  // rail lists the server just joined, not the pins of one that was there before.
  // `exact`, because this workspace's project is called "Acme App" and its heading now carries three
  // controls whose accessible names all contain "Acme". The rail's workspace button is the subject.
  await expect(page.getByRole("button", { name: "Acme", exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Design Guild" })).toBeVisible();

  // And the corner now names the membership rather than offering only a way in.
  await page.getByRole("button", { name: "servers" }).click();
  await expect(page.getByRole("menuitemradio", { name: /localhost:3000/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // `+` lands on that server too, which is the other seam the scenario replaces.
  await page.getByRole("button", { name: "add workspace" }).click();
  await page.getByLabel("new workspace name").fill("Preview Team");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: "Preview Team" })).toBeVisible();

  // And a name already on the rail cannot be added a second time. Two workspaces with one name are
  // two icons nobody can tell apart, which is what the guard in `WorkspaceDialog` exists to stop.
  await page.getByRole("button", { name: "add workspace" }).click();
  await page.getByLabel("new workspace name").fill("acme");
  await expect(page.getByRole("alert")).toHaveText("“Acme” is already a workspace on this server.");
  await expect(page.getByRole("button", { name: "Create workspace" })).toBeDisabled();
});
