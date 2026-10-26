import { mkdirSync } from "node:fs";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/*
 * The phone shell (src/mobile/) at an iPhone's viewport. Small on purpose -- CI shards by file --
 * and serial because one case drives the drawer through several states on one page.
 */
test.describe.serial("mobile shell", () => {
  test.beforeAll(() => {
    mkdirSync("screenshots", { recursive: true });
  });
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("a chat fills the screen and the drawer opens over it", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-session");
    await expect(page.getByTestId("mobile-title")).toHaveText("Fix the transport race");
    const drawer = page.locator("#mobile-drawer");
    await expect(drawer).toHaveAttribute("data-open", "false");
    // The drawer is off-canvas, not merely transparent: nothing in it can take a tap.
    await expect(drawer).toHaveAttribute("inert", "");
    await page.screenshot({ path: "screenshots/mobile-shell-session-390.png", animations: "disabled" });

    await page.getByRole("button", { name: "Open sidebar" }).click();
    await expect(drawer).toHaveAttribute("data-open", "true");
    await expect(drawer.getByTestId("mobile-machine")).toHaveValue("machine-studio");
    await expect(drawer.getByRole("button", { name: "Fix the transport race" })).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: "screenshots/mobile-shell-drawer-390.png", animations: "disabled" });

    // Choosing a chat closes the drawer and puts that chat on screen.
    await drawer.getByRole("button", { name: "Sketch the ingest endpoint" }).click();
    await expect(drawer).toHaveAttribute("data-open", "false");
    await expect(page.getByTestId("mobile-title")).toHaveText("Sketch the ingest endpoint");
  });

  test("the open drawer is modal: focus moves in, the chat behind it is inert, and focus comes back", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-session");
    const opener = page.getByRole("button", { name: "Open sidebar" });
    await opener.click();
    await expect(page.getByRole("button", { name: "Close sidebar" })).toBeFocused();
    await expect(page.locator("[data-mobile-shell] main")).toHaveAttribute("inert", "");
    await expect(page.locator("[data-mobile-shell] header")).toHaveAttribute("inert", "");
    await page.keyboard.press("Escape");
    await expect(page.locator("#mobile-drawer")).toHaveAttribute("data-open", "false");
    await expect(page.locator("[data-mobile-shell] main")).not.toHaveAttribute("inert", "");
    await expect(opener).toBeFocused();
  });

  test("switching machine lists that machine's chats", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-session");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    const drawer = page.locator("#mobile-drawer");
    await drawer.getByTestId("mobile-machine").selectOption("machine-laptop");
    await expect(drawer.getByRole("button", { name: "Port the CLI smoke test" })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Sketch the ingest endpoint" })).toHaveCount(0);
  });

  test("the workspace picker lists where this client can go", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-session");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.getByTestId("mobile-workspace").click();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await page.screenshot({ path: "screenshots/mobile-shell-workspaces-390.png", animations: "disabled" });
  });

  test("the workspace list signs out of the server it names", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-signed-in");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.getByTestId("mobile-workspace").click();
    await page.screenshot({ path: "screenshots/mobile-shell-signout-390.png", animations: "disabled" });

    await page.getByRole("button", { name: "Sign out of relay.test" }).click();

    // Gone from the list, and the drawer's next server is the one it offers to leave now.
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.getByTestId("mobile-workspace").click();
    await expect(page.getByRole("button", { name: "Sign out of relay.test" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out of other.test" })).toBeVisible();
  });

  test("new chat opens the machine's draft in place of the chat", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-session");
    await page.getByRole("button", { name: "New chat on Studio Workstation" }).click();
    await expect(page.getByTestId("mobile-title")).toHaveText("New chat");
    await page.screenshot({ path: "screenshots/mobile-shell-draft-390.png", animations: "disabled" });
  });

  test("nothing open shows the empty state", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-empty");
    await expect(page.getByTestId("mobile-empty")).toBeVisible();
    await page.screenshot({ path: "screenshots/mobile-shell-empty-390.png", animations: "disabled" });
  });

  test("the page never scrolls sideways at phone width", async ({ page }) => {
    await gotoScenario(page, "mobile-shell-session");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
