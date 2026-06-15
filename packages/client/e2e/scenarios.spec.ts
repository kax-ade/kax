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

test("read-only mirror shows badge and takeover control", async ({ page }) => {
  await gotoScenario(page, "read-only-mirror");
  await expect(page.getByLabel(/read-only/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /take over/i })).toBeVisible();
});

test("relay picker shows machine capability chips", async ({ page }) => {
  await gotoScenario(page, "relay-picker");
  await expect(page.getByText("codex").first()).toBeVisible();
});

test("multi-human presence shows viewer and turn state", async ({ page }) => {
  await gotoScenario(page, "multi-human-presence");
  await expect(page.getByText("Viewing:")).toBeVisible();
  await expect(page.getByLabel("role for Bea")).toBeVisible();
  await expect(page.getByText(/Bea holds the keyboard/)).toBeVisible();
  await expect(page.getByText(/lease until 09:35/)).toBeVisible();
  await expect(page.getByLabel("verified").first()).toBeVisible();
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
