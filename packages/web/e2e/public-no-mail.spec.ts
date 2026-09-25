import { expect, test } from "@playwright/test";
import { freshEmail, startStack, type Stack } from "./stack.js";

/*
 * A public deployment with no mail server (owner decision, 2026-09-26): the real `cadre-api` boots
 * with `CADRE_API_DEPLOYMENT=public`, ALTCHA on and no email settings at all, warns that it is doing
 * so, and a browser registration completes with no "check your email" step. The flows that need mail
 * -- address reclaim (#880) -- are not offered.
 *
 * Its own file, and its own stack, because the subject is a boot-time setting.
 */

let stack: Stack;

test.beforeAll(async () => {
  stack = await startStack({ altcha: true, verification: false, publicNoMail: true });
});

test.afterAll(async () => {
  await stack?.stop();
});

test("boots in public mode without verification, and says so", async () => {
  expect(stack.log()).toContain("public mode without email verification: no SMTP configured");
  expect(stack.log()).toMatch(/deployment=public register=\\"served, no email verification\\"/);

  const config = await fetch(`${stack.apiOrigin}/auth/config`);
  expect(await config.json()).toEqual({ emailVerificationRequired: false });
});

test("registration from the browser completes with no verification step", async ({ page }) => {
  const email = freshEmail("public-no-mail");
  const password = "correct horse battery";

  await page.goto(`${stack.origin}/register`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Display name").fill("E2E Person");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();

  // Signed in and on the welcome page -- not stranded on "Check your email".
  await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBeTruthy();
  await expect(page.getByText("Check your email")).toHaveCount(0);

  // The account signs in again from nothing.
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${stack.origin}/login`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Register", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBeTruthy();
});

test("offers no address reclaim, which would need mail", async ({ page }) => {
  // Wait for the page's read of /auth/config before asserting an absence, or the assertion could
  // pass on a page that has not decided yet.
  const configRead = page.waitForResponse((response) => response.url().endsWith("/auth/config"));
  await page.goto(`${stack.origin}/login`);
  await configRead;
  await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Someone else registered your email address?" })).toHaveCount(0);

  await page.goto(`${stack.origin}/reclaim`);
  await expect(page.getByText("This server does not send email")).toBeVisible();
  await expect(page.getByRole("button", { name: "Email me a link" })).toHaveCount(0);
});
