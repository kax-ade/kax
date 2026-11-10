import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { test, expect } from "@playwright/test";
import { startStack, type Stack } from "./stack.js";

// Real browser, real API and Postgres; only the external Clerk instance is local.
test.describe.serial("Clerk OAuth login", () => {
  let stack: Stack;
  let provider: Server;
  let issuer: string;
  let subject = "user_cadre_e2e";
  const codes = new Map<string, { challenge: string; redirect: string }>();

  test.beforeAll(async () => {
    provider = createServer(async (req, res) => {
      const url = new URL(req.url!, issuer);
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/oauth/authorize") {
        if (
          url.searchParams.get("client_id") !== "cadre-web-e2e" ||
          url.searchParams.get("code_challenge_method") !== "S256"
        ) {
          res.writeHead(400).end();
          return;
        }
        const code = randomBytes(16).toString("hex");
        codes.set(code, {
          challenge: url.searchParams.get("code_challenge")!,
          redirect: url.searchParams.get("redirect_uri")!,
        });
        const callback = new URL(url.searchParams.get("redirect_uri")!);
        callback.searchParams.set("code", code);
        callback.searchParams.set("state", url.searchParams.get("state")!);
        res.writeHead(302, { Location: callback.href }).end();
        return;
      }
      if (url.pathname === "/oauth/token") {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(Buffer.from(part));
        const form = new URLSearchParams(Buffer.concat(parts).toString());
        const code = codes.get(form.get("code")!);
        codes.delete(form.get("code")!);
        if (
          !code ||
          code.redirect !== form.get("redirect_uri") ||
          code.challenge !==
            createHash("sha256")
              .update(form.get("code_verifier")!)
              .digest("base64url") ||
          req.headers.authorization !==
            "Basic " +
              Buffer.from("cadre-web-e2e:e2e-client-secret").toString("base64")
        ) {
          res.writeHead(401).end();
          return;
        }
        res.end(
          JSON.stringify({
            access_token: "e2e-clerk-token",
            token_type: "Bearer",
          }),
        );
        return;
      }
      if (
        url.pathname === "/oauth/userinfo" &&
        req.headers.authorization === "Bearer e2e-clerk-token"
      ) {
        res.end(
          JSON.stringify({
            sub: subject,
            name: "Clerk User",
            email: subject + "@example.com",
            email_verified: true,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    const address = provider.address();
    if (!address || typeof address === "string")
      throw new Error("no provider port");
    issuer = `http://127.0.0.1:${address.port}`;
    stack = await startStack({
      altcha: false,
      verification: false,
      clerk: { issuer, mode: "clerk" },
    });
  });
  test.afterAll(async () => {
    await stack?.stop();
    if (provider)
      await new Promise<void>((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
  });

  test("Clerk sign-in returns to and approves the real device request", async ({
    page,
    request,
  }, testInfo) => {
    const started = await request.post(stack.origin + "/auth/device/start", {
      data: { deviceKind: "cli" },
    });
    expect(started.ok()).toBe(true);
    const device = await started.json();
    await page.goto(stack.origin + "/device?user_code=" + device.userCode);
    await expect(
      page.getByRole("link", { name: "Continue with AlayaLab account" }),
    ).toBeVisible();
    await expect(page.getByLabel("Password")).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("clerk-login-desktop.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: testInfo.outputPath("clerk-login-mobile.png"),
      fullPage: true,
    });
    await page
      .getByRole("link", { name: "Continue with AlayaLab account" })
      .click();
    await expect(
      page.getByText(device.userCode, { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("approved");
    const polled = await request.post(stack.origin + "/auth/device/poll", {
      data: { deviceCode: device.deviceCode },
    });
    expect(polled.ok()).toBe(true);
    const credentials = await polled.json();
    expect(credentials.status).toBe("ok");
    expect(credentials.token).toBeTruthy();
    expect(credentials.refreshToken).toBeTruthy();
    const login = await request.post(stack.origin + "/auth/login", {
      data: { email: "clerk-e2e@example.com", password: "anything" },
    });
    expect(login.status()).toBe(403);
  });

  test("a passwordless user confirms and deletes their CADRE account in the browser", async ({ page }, testInfo) => {
    await page.goto(stack.origin + "/account");
    await page.getByRole("link", { name: "Continue with AlayaLab account" }).click();
    await expect(page.getByRole("button", { name: "Delete account permanently" })).toBeVisible();
    await expect(page.getByLabel("Your password")).toHaveCount(0);
    const originalToken = await page.evaluate(() => localStorage.getItem("cadre.relay.token"));
    subject = "another_clerk_account";
    await page.getByRole("button", { name: "Confirm with AlayaLab account" }).click();
    await expect(page.getByRole("alert")).toContainText("belongs to a different CADRE account");
    await page.screenshot({ path: testInfo.outputPath("clerk-account-mismatch.png"), fullPage: true });
    expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBe(originalToken);
    await page.getByRole("button", { name: "Delete account permanently" }).click();
    await expect(page.getByRole("alert")).toContainText("Confirm with your AlayaLab account");
    subject = "user_cadre_e2e";
    await page.getByRole("button", { name: "Confirm with AlayaLab account" }).click();
    await page.waitForURL(stack.origin + "/account");
    await expect(page.getByRole("button", { name: "Confirm with AlayaLab account" })).toBeEnabled();
    expect(await page.evaluate(() => localStorage.getItem("cadre.relay.token"))).toBe(originalToken);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: testInfo.outputPath("clerk-account-confirmed-mobile.png"), fullPage: true });
    await page.getByRole("button", { name: "Delete account permanently" }).click();
    await expect(page.getByText("Your account was deleted.", { exact: true })).toBeVisible();
  });
});
