/**
 * Taking an address back from an unconfirmed sign-up, end to end, against a real `cadre-api` (#880).
 *
 * Somebody registers the owner's address and never confirms it. The owner tries to register, is
 * told the address is taken, follows the offer to reclaim it, reads the link out of the mail, sets
 * their own password, and logs in with it. The squatter's password and confirmation link are both
 * dead afterwards.
 *
 * One `cadre-api` with confirmation required and the proof of work **off**: the squatter registers
 * with a plain request, standing in for a script, and the proof of work is signin.spec.ts's subject.
 */

import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { freshEmail, startStack, type Stack } from "./stack.js";

let stack: Stack;

test.beforeAll(async () => {
  stack = await startStack({ altcha: false, verification: true });
});

test.afterAll(async () => {
  await stack?.stop();
});

const SQUATTER_PASSWORD = "squatter password long";
const OWNER_PASSWORD = "owner password long";

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${stack.apiOrigin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function wcagViolations(page: import("@playwright/test").Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return results.violations.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0]?.html ?? ""}`);
}

test("the owner of an address reclaims it from an unconfirmed sign-up", async ({ page }) => {
  const email = freshEmail("reclaim");

  const squat = await post("/auth/register", { email, password: SQUATTER_PASSWORD, displayName: "Squatter" });
  expect(squat.status, stack.log()).toBe(200);
  const squatterLink = await stack.verificationLink(email);

  // The owner arrives to register and is told the address is taken -- and offered the way out.
  await page.goto(`${stack.origin}/register`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Display name").fill("Owner");
  await page.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD);
  await page.getByLabel("Confirm password").fill(OWNER_PASSWORD);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("An account already exists for that email address. Log in instead.");
  await page.getByRole("link", { name: /Reclaim it/ }).click();

  await expect(page).toHaveURL(/\/reclaim\?email=/);
  await expect(page.getByLabel("Email")).toHaveValue(email);
  expect(await wcagViolations(page)).toEqual([]);
  await page.getByRole("button", { name: "Email me a link" }).click();
  await expect(page.getByRole("status")).toContainText("If an unconfirmed account uses this address");

  const link = await stack.mailedLink(email, "/reclaim#token=");
  await page.goto(link);
  // The token travels in the fragment, and is read and then taken out of the address bar.
  expect(new URL(link).hash).toMatch(/^#token=/);
  await expect(page).toHaveURL(`${stack.origin}/reclaim`);
  expect(await wcagViolations(page)).toEqual([]);
  await page.getByLabel("Display name").fill("Owner");
  await page.getByLabel("New password").fill(OWNER_PASSWORD);
  await page.getByLabel("Confirm password").fill(OWNER_PASSWORD);
  await page.getByRole("button", { name: "Reclaim address" }).click();
  await expect(page.getByRole("status")).toHaveText("The address is yours. Log in with your new password.");

  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(OWNER_PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(`${stack.origin}/`);
  expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBeTruthy();

  // What the squatter held is gone: the password, and the confirmation link.
  expect((await post("/auth/login", { email, password: SQUATTER_PASSWORD })).status).toBe(401);
  await page.goto(squatterLink);
  await expect(page.getByRole("status")).toHaveText(
    "This confirmation link has already been used or has expired. Log in if your address was confirmed.",
  );

  // And the reclaim link was single-use.
  await page.goto(link);
  await page.getByLabel("Display name").fill("Squatter");
  await page.getByLabel("New password").fill(SQUATTER_PASSWORD);
  await page.getByLabel("Confirm password").fill(SQUATTER_PASSWORD);
  await page.getByRole("button", { name: "Reclaim address" }).click();
  await expect(page.getByRole("alert")).toHaveText("This link has already been used or has expired. Ask for a new one.");
});

test("a confirmed address is never reclaimed, and the request says nothing about it", async () => {
  const email = freshEmail("confirmed");
  expect((await post("/auth/register", { email, password: OWNER_PASSWORD, displayName: "Owner" })).status).toBe(200);
  const confirm = await fetch(`${stack.apiOrigin}/auth/verify?token=${new URL(await stack.verificationLink(email)).searchParams.get("token")}`);
  expect(confirm.status).toBe(200);

  const answers = await Promise.all(
    [email, freshEmail("nobody")].map(async (address) => {
      const response = await post("/auth/reclaim", { email: address });
      return `${response.status} ${await response.text()}`;
    }),
  );
  expect(answers[0]).toBe(answers[1]);
  await expect(stack.mailedLink(email, "/reclaim#token=")).rejects.toThrow(/no \/reclaim#token= mail/);
  expect((await post("/auth/login", { email, password: OWNER_PASSWORD })).status).toBe(200);
});
