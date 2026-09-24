/**
 * The browser sign-in flow, end to end, against a real `cadre-api`.
 *
 * # This is #745's acceptance test
 *
 * "Browser registration succeeds against a relay with `ALTCHA_HMAC_KEY` set, and still succeeds
 * with it unset." Both directions are here, because one without the other is not a fix: a client
 * that always sends a proof cannot register against a relay that asks for none (the field is
 * optional, so it would work -- but the *challenge fetch* is a 501 there, and a client that treated
 * that as a failure would break the ordinary development deployment). The suite shipped a bug of
 * exactly that shape once already: `GO_RELAY_CONFORMANCE` was satisfied by nobody and skipped
 * everywhere (#245).
 *
 * It fails on `main`: the register page there never fetches a challenge, so `cadre-api` answers
 * `400 altcha required` and the page prints that wire string. The first case asserts the account
 * exists afterwards (by logging in with it), which only a proof the server accepted produces.
 *
 * # Three `cadre-api` processes
 *
 * `ALTCHA_HMAC_KEY` and `CADRE_API_REQUIRE_EMAIL_VERIFICATION` are boot-time settings, so each
 * combination that matters gets its own process:
 *
 *   - ALTCHA on, verification off -- the #745 fix, then log in and approve a device code
 *   - ALTCHA on, verification on  -- register, read the link out of the console mail, verify, log in
 *   - ALTCHA off, verification off -- the deployment that must keep working
 *
 * The accessibility group reuses the first.
 *
 * The device-code flow is in the first group: it is the page `cadre login` sends people to, and it
 * needs a logged-in user, not a different server.
 */

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { freshEmail, startStack, type Stack } from "./stack.js";

/*
 * Not `describe.serial`: the cases share servers but not state -- each registers its own address --
 * so one failing must not skip the rest, which is what serial mode does. `workers: 1` in the config
 * keeps them sequential; a failure restarts the worker, which re-runs `beforeAll` for fresh stacks.
 */

let altchaOn: Stack;
let altchaOff: Stack;
let verifying: Stack;

test.beforeAll(async () => {
  // Sequential rather than Promise.all: each stack migrates the shared database on boot, and goose
  // takes a lock. Three simultaneous first-boots is a race with nothing to gain from winning it.
  altchaOn = await startStack({ altcha: true, verification: false });
  altchaOff = await startStack({ altcha: false, verification: false });
  verifying = await startStack({ altcha: true, verification: true });
});

test.afterAll(async () => {
  await Promise.all([altchaOn?.stop(), altchaOff?.stop(), verifying?.stop()]);
});

/** Fills the register form. The proof of work, if any, is solved by the page itself. */
async function fillRegister(page: Page, email: string, password = "correct horse battery"): Promise<void> {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Display name").fill("E2E Person");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
}

/** Clicks submit and waits for the page to leave the form -- or to show a refusal. */
async function submitRegister(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Create account", exact: true }).click();
}

test.describe("ALTCHA on: the relay a public deployment runs", () => {
  test("registration from the browser completes, then log in and approve a device", async ({ page }) => {
    const email = freshEmail("altcha-on");

    await page.goto(`${altchaOn.origin}/register`);
    await fillRegister(page, email);
    await submitRegister(page);

    /*
     * Verification is off, so the page logs in with the password it already has and navigates. The
     * landing is the welcome page -- asserted explicitly, because "no error is shown" was the old
     * behaviour too: `main` passes every assertion up to this line if the relay happens to accept
     * the registration, and then strands the user on a page offering to register them again.
     */
    await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBeTruthy();

    // The wire string #745 put on screen.
    await expect(page.getByText("altcha required")).toHaveCount(0);

    // The account is real: log in with it in a fresh context, no token carried over.
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${altchaOn.origin}/login`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    await expect(page.getByRole("button", { name: "Register", exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBeTruthy();

    /*
     * The device flow, played from both ends: the CLI's half is a direct POST (the daemon does this,
     * not a browser), and the human's half is the page `cadre login` prints a link to.
     */
    const started = await fetch(`${altchaOn.apiOrigin}/auth/device/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceKind: "cli" }),
    });
    const startedBody = await started.text();
    expect(started.ok, startedBody).toBe(true);
    const { userCode } = JSON.parse(startedBody) as { userCode: string };

    await page.goto(`${altchaOn.origin}/device?user_code=${userCode}`);
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByText("Device approved. You can return to the app.")).toBeVisible();
  });

  test("a registration that lands on a taken address says so, in the reader's words", async ({ page }) => {
    const email = freshEmail("altcha-taken");
    const stack = altchaOn;

    await page.goto(`${stack.origin}/register`);
    await fillRegister(page, email);
    await submitRegister(page);
    await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();

    // A second registration with the same address. The proof is spent on the first, so this is a
    // fresh one -- which is the page's own refresh path, not something the test arranges.
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${stack.origin}/register`);
    await fillRegister(page, email);
    await submitRegister(page);

    const conflict = page.getByText("An account already exists for that email address. Log in instead.");
    await expect(conflict).toBeVisible();
    // The wire value is not what a person is shown.
    await expect(page.getByText("email already registered")).toHaveCount(0);

    // A sentence is not enough for the e2e to claim the *flow* works: the 409 must not have cost
    // the proof, so the third attempt with a different address still needs no interaction. This is
    // the "kept across a failed submit" behaviour, which is only correct because the relay rolls the
    // spend back with the failed transaction.
    await page.getByLabel("Email").fill(freshEmail("altcha-after-conflict"));
    await submitRegister(page);
    await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
  });
});

test.describe("ALTCHA off: the deployment that must keep working", () => {
  test("registration completes with the challenge route withdrawn", async ({ page }) => {
    const email = freshEmail("altcha-off");

    // The route really is withdrawn -- otherwise this group would pass for the wrong reason.
    const challenge = await fetch(`${altchaOff.apiOrigin}/auth/altcha/challenge`);
    expect(challenge.status).toBe(501);

    await page.goto(`${altchaOff.origin}/register`);
    await fillRegister(page, email);
    await submitRegister(page);

    await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBeTruthy();
  });
});

test.describe("ALTCHA on, email verification on", () => {
  test("register, follow the mailed link, then log in", async ({ page }) => {
    const email = freshEmail("verify-on");

    await page.goto(`${verifying.origin}/register`);
    await fillRegister(page, email);
    await submitRegister(page);

    // The terminal state: no token (the account cannot log in yet), and a sentence that says why.
    await expect(page.getByText("Check your email to verify your account.")).toBeVisible();

    // Logging in now is refused with a sentence, not with the relay's "email not verified".
    await page.goto(`${verifying.origin}/login`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    await expect(page.getByText("Check your email and confirm your address before logging in.")).toBeVisible();
    await expect(page.getByText("email not verified")).toHaveCount(0);

    // The token the deployment mailed, redeemed through the web `/verify` page -- the page under
    // test -- and then the login that was refused before. (The mail's own link points at the API
    // route `/auth/verify`, not at this page; see the note in e2e/stack.ts.)
    const token = await verifying.verificationToken(email);
    await page.goto(`${verifying.origin}/verify?token=${encodeURIComponent(token)}`);
    await expect(page.getByRole("status")).toHaveText("Email verified. You can now log in.");

    // The page's own "Log in" button, so the whole path is the pages' navigation, not the test's.
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    await expect(page.getByRole("button", { name: "Register", exact: true })).toBeVisible();

    // A mailed link is single-use. Following it twice says so in words.
    await page.goto(`${verifying.origin}/verify?token=${encodeURIComponent(token)}`);
    await expect(page.getByRole("status")).toContainText("already been used or has expired");
  });
});

test.describe("accessibility", () => {
  /*
   * Each page in the state a person actually sees it in. `/device` needs a token *and* a code, or it
   * redirects to `/login` and the audit silently runs against the login page twice -- which is what
   * the first version of this loop did. The final URL is asserted so that cannot recur unnoticed.
   */
  const pages = [
    { path: "/register", signedIn: false },
    { path: "/login", signedIn: false },
    { path: "/verify?token=not-a-real-token", signedIn: false },
    { path: "/device?user_code=ABCD-1234", signedIn: true },
  ] as const;

  for (const { path, signedIn } of pages) {
    test(`${path.split("?")[0]} has no axe violations and names every control`, async ({ page }) => {
      if (signedIn) {
        // A token the page will send and the relay will refuse on approve -- which is fine: the
        // audit is of the page as rendered, not of an approval.
        await page.addInitScript(() => localStorage.setItem("cadre.relay.token", "e2e-audit-token"));
      }
      await page.goto(`${altchaOn.origin}${path}`);
      await expect(page).toHaveURL(new RegExp(`${path.split("?")[0]}(\\?|$)`));
      // Let the page settle into its steady state (the verify page's round trip, the proof status).
      await page.waitForLoadState("networkidle");

      // Every WCAG 2.1 A/AA rule, colour contrast included: axe reads computed styles, so the inline
      // stylesheet in App.tsx is no obstacle, and contrast is the check most likely to regress on
      // a page styled by hand.
      const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(results.violations.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0]?.html ?? ""}`)).toEqual([]);

      // Every form control has an accessible name -- the check a `<label>` wrapping an `<input>`
      // satisfies and a bare `<input>` does not, which is the mistake this would catch.
      const unnamed = await page.evaluate(() =>
        Array.from(document.querySelectorAll("input, button"))
          .filter((element) => !element.getAttribute("aria-label") && !element.getAttribute("aria-labelledby") && !(element as HTMLInputElement).labels?.length && !element.textContent?.trim())
          .map((element) => element.outerHTML.slice(0, 80)),
      );
      expect(unnamed).toEqual([]);
    });
  }

  test("the register form is completable with the keyboard alone", async ({ page }) => {
    await page.goto(`${altchaOn.origin}/register`);
    const email = freshEmail("keyboard");

    // Tab order, not `fill`: the point is that nothing depends on a mouse. Sending the keys into
    // the focused element is also how a screen-reader user operates the form.
    await expect(page.getByLabel("Email")).toBeFocused();
    await page.keyboard.type(email);
    await page.keyboard.press("Tab");
    await page.keyboard.type("Keyboard Person");
    await page.keyboard.press("Tab");
    await page.keyboard.type("correct horse battery");
    await page.keyboard.press("Tab");
    await page.keyboard.type("correct horse battery");
    // Implicit submission: Enter in a field submits the form through its default button, which is
    // how most keyboard users submit. The button is disabled until the proof of work is ready, and
    // a disabled default button blocks implicit submission, so wait for it rather than race it.
    await expect(page.getByRole("button", { name: "Create account", exact: true })).toBeEnabled({ timeout: 45_000 });
    await page.keyboard.press("Enter");

    await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
  });
});
