import { expect, test, type Locator } from "@playwright/test";
import { gotoScenario } from "./_ready";

async function expandDetails(details: Locator): Promise<void> {
  if ((await details.getAttribute("open")) === null) {
    await details.locator("summary").click();
  }
}

test("permission prompt exposes allow and deny actions", async ({ page }) => {
  await gotoScenario(page, "permission-prompt");
  await expect(page.getByRole("button", { name: "Allow" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible();
});

test("multi-machine roster shows both seeded machines", async ({ page }) => {
  await gotoScenario(page, "multi-machine-roster");
  await expect(page.locator("li").filter({ hasText: "Studio Workstation" }).first()).toBeVisible();
  await expect(page.locator("li").filter({ hasText: "Travel Laptop" }).first()).toBeVisible();
});

test("machine overview groups machines and selects sessions", async ({ page }) => {
  await gotoScenario(page, "machine-overview");
  await expect(page.getByLabel("machine overview")).toBeVisible();
  await expect(page.getByText("Offline Lab Box")).toBeVisible();
  await expect(page.getByText("no sessions")).toBeVisible();
  await expect(page.getByLabel("read-only")).toBeVisible();

  const laptopRow = page.getByRole("button", { name: /open codex session api on Travel Laptop/i });
  await expect(laptopRow).toBeVisible();
  await laptopRow.click();
  await expect(laptopRow).toHaveClass(/bg-accent/);
});

test("transport p2p scenario shows privacy indicator", async ({ page }) => {
  await gotoScenario(page, "transport-p2p");
  await expect(page.getByLabel("transport")).toContainText("P2P");
  await expect(page.getByText("relay-only")).toBeVisible();
});

test("read-only mirror shows badge and takeover control", async ({ page }) => {
  await gotoScenario(page, "read-only-mirror");
  await expect(page.getByLabel(/read-only/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /take over/i })).toBeVisible();
});

test("archived session renders decrypted transcript", async ({ page }) => {
  await gotoScenario(page, "archived-session");
  await expect(page.getByText("Archived transcript restored from MinIO.")).toBeVisible();
});

test("relay picker shows machine capability chips", async ({ page }) => {
  await gotoScenario(page, "relay-picker");
  await expect(page.getByText("codex").first()).toBeVisible();
});

test("workspace rail switches between pinned relay workspaces", async ({ page }) => {
  await gotoScenario(page, "workspace-rail");
  await expect(page.getByRole("button", { name: "local workspace" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Acme" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Side" })).toBeVisible();

  await page.getByRole("button", { name: "Side" }).click();

  await expect(page.getByText("Side Project")).toBeVisible();
});

test("multi-human presence shows viewer and turn state", async ({ page }) => {
  await gotoScenario(page, "multi-human-presence");
  await expect(page.getByText("Viewing:")).toBeVisible();
  await expect(page.getByLabel("role for Bea")).toBeVisible();
  await expect(page.getByText(/Bea holds the keyboard/)).toBeVisible();
  await expect(page.getByText(/lease until 09:35/)).toBeVisible();
  await expect(page.getByLabel("verified").first()).toBeVisible();
});

test("local boot is usable with no relay account and no login gate", async ({ page }) => {
  await gotoScenario(page, "local-boot");

  // The gate is open: no login overlay, the dock is reachable.
  await expect(page.getByLabel("relay login")).toHaveCount(0);
  await expect(page.getByLabel("daemon unavailable")).toHaveCount(0);
  await expect(page.locator(".dv-dockview")).toBeVisible();

  // One synthesized machine, the local session grouped under it, no "Unknown machine".
  const overview = page.getByLabel("machine overview");
  await expect(overview).toBeVisible();
  await expect(overview.getByText("This machine")).toBeVisible();
  await expect(overview.getByRole("button", { name: /open claude session cadre on This machine/i })).toBeVisible();
  await expect(overview.getByText("Unknown machine")).toHaveCount(0);

  await expect(page.getByLabel("transport")).toContainText("Direct");

  // Relay chrome is absent; exactly one relay entry point remains.
  await expect(page.getByRole("button", { name: "Relay" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "add workspace" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "accounts" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "sign in" })).toBeVisible();
});

test("no daemon reachable shows the url, the cadre up hint and a retry", async ({ page }) => {
  await gotoScenario(page, "local-daemon-unreachable");

  const panel = page.getByLabel("daemon unavailable");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("No daemon reachable")).toBeVisible();
  const url = panel.getByText("ws://127.0.0.1:7878");
  await expect(url).toBeVisible();
  await expect(url).toHaveClass(/font-mono/);
  await expect(panel.getByText("cadre up")).toBeVisible();

  // Not a login problem, and the rail stays interactive outside the overlay.
  await expect(page.getByLabel("relay login")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "sign in" })).toBeVisible();
});

test("a failed connect shows the reason verbatim and no cadre up hint", async ({ page }) => {
  await gotoScenario(page, "local-daemon-failed");

  const panel = page.getByLabel("daemon unavailable");
  await expect(panel.getByText("Couldn't connect to the daemon")).toBeVisible();
  await expect(panel.getByText("invalid url scheme")).toBeVisible();
  await expect(panel.getByText("ws://127.0.0.1:7878")).toBeVisible();
  await expect(panel.getByText("cadre up")).toHaveCount(0);
});

test("local sign-in modal hosts the shared login panel over the shell", async ({ page }) => {
  await gotoScenario(page, "local-sign-in-modal");

  const dialog = page.getByRole("dialog", { name: "sign in" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("relay url")).toBeVisible();
});

test("local connection settings keep local fields and drop the relay toggle", async ({ page }) => {
  await gotoScenario(page, "local-relay-ui-absent");

  await expect(page.getByLabel("daemon url")).toBeVisible();
  await expect(page.getByLabel("display name")).toBeVisible();
  await expect(page.getByLabel("relay-only (hide IP from peers)")).toHaveCount(0);
});

test("tool-calls scenario exposes tool inputs and results", async ({ page }) => {
  await gotoScenario(page, "tool-calls");

  const readDetails = page.locator("details").filter({ hasText: "Read" }).first();
  await expandDetails(readDetails);
  await expect(readDetails.locator("pre").filter({ hasText: "packages/client/src/components/TranscriptView.tsx" })).toBeVisible();

  const resultDetails = page.locator("details").filter({ hasText: "tool-read-transcript" }).first();
  await expandDetails(resultDetails);
  await expect(resultDetails.locator("pre").filter({ hasText: "currently routes every event through lineFor" })).toBeVisible();

  const objectResultDetails = page.locator("details").filter({ hasText: "tool-summary" }).first();
  await expandDetails(objectResultDetails);
  await expect(objectResultDetails.locator("pre").filter({ hasText: '"complete": true' })).toBeVisible();
});
