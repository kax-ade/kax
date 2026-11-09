import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
test.beforeAll(() => { mkdirSync("screenshots", { recursive: true }); });
async function allow(page: Page) { await page.getByRole("dialog").getByRole("button", { name: "Allow once", exact: true }).click(); }
test("authored skills and lessons reach a frozen flow snapshot and an explicit unsent chat", async ({ page }) => {
  await gotoScenario(page, "game-build-dark"); const view = page.frameLocator('iframe[title="Game Build"]');
  await view.getByRole("button", { name: "Lessons", exact: true }).click();
  await view.getByRole("button", { name: "New lesson", exact: true }).click();
  await view.getByLabel("Title", { exact: true }).fill("Keep the lesson"); await view.getByLabel("Instructions", { exact: true }).fill("Keep the camera steady during jumps."); await view.getByRole("button", { name: "Save item", exact: true }).click();
  await view.getByRole("button", { name: "Skills", exact: true }).click();
  await view.getByLabel("Import SKILL.md", { exact: true }).setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from("---\nname: input-feedback\ndescription: Input changes\n---\nCheck keyboard and pointer feedback.") });
  await expect(view.getByRole("button", { name: "input-feedback · Enabled", exact: true })).toBeVisible();
  await view.getByRole("button", { name: "Read framing", exact: true }).click(); await expect(view.getByText(/Check the camera during play/)).toBeVisible();
  await view.getByRole("button", { name: "Disable framing for future chats", exact: true }).click(); await allow(page);
  await expect.poll(() => page.evaluate(() => window.__gameBuildFixture!.enabled)).toBe(false);
  await view.getByRole("button", { name: "Flows", exact: true }).click(); await view.getByRole("button", { name: "New flow", exact: true }).click();
  await view.getByLabel("Title", { exact: true }).fill("My puzzle flow"); await view.getByLabel("Instructions", { exact: true }).fill("Make one playable change and verify the rules.");
  await view.getByRole("button", { name: "Add focus", exact: true }).click();
  await view.getByLabel("Focus name", { exact: true }).fill("puzzle"); await view.getByLabel("Focus instructions", { exact: true }).fill("Make every legal action readable."); await view.getByRole("button", { name: "Save item", exact: true }).click();
  await view.getByRole("button", { name: "Prepare", exact: true }).click(); await view.getByRole("combobox", { name: "Flow", exact: true }).selectOption({ label: "My puzzle flow · build" }); await view.getByRole("combobox", { name: "Genre focus", exact: true }).selectOption("puzzle");
  await view.getByRole("button", { name: "Choose project", exact: true }).click(); await view.getByLabel("Work request", { exact: true }).fill("Improve puzzle feedback"); await view.getByRole("button", { name: "Freeze prepared snapshot", exact: true }).click();
  const prompt = view.locator("pre"); await expect(prompt).toContainText("Make every legal action readable."); await expect(prompt).toContainText("Keep the camera steady during jumps."); await expect(prompt).toContainText("Check keyboard and pointer feedback.");
  await page.screenshot({ path: "screenshots/game-build-snapshot-dark.png" });
  await view.getByRole("button", { name: "Flows", exact: true }).click(); await view.getByRole("button", { name: "My puzzle flow · Enabled", exact: true }).click(); await view.getByLabel("Instructions", { exact: true }).fill("LATER FLOW EDIT"); await view.getByRole("button", { name: "Save item", exact: true }).click();
  await view.getByRole("button", { name: "Snapshots", exact: true }).click(); await expect(view.locator("pre")).not.toContainText("LATER FLOW EDIT");
  await view.getByRole("button", { name: "Open unsent build chat", exact: true }).click(); await allow(page);
  await expect(view.getByRole("status")).toContainText("The frozen instructions are in an unsent chat.");
  const draft = await page.evaluate(() => window.__gameBuildFixture!.draft!); expect(draft.path).toBe("/games/puzzle-garden"); expect(draft.prompt).toContain("Check keyboard and pointer feedback."); expect(draft.prompt).not.toContain("LATER FLOW EDIT");
  expect(await page.evaluate(() => window.__cadreScenario?.sent.some(command => command.type === "session.spawn" || command.type === "session.input"))).toBe(false);
});
test("host IndexedDB serializes conflicting writes and keeps account scopes separate", async ({ page }) => {
  await page.goto("/scenarios.html");
  const result = await page.evaluate(async () => {
    const module = "/src/plugins/gameBuildStore.ts", { IndexedBuildRepository } = await import(module);
    const repo = new IndexedBuildRepository(), scope = `storage-test-${crypto.randomUUID()}`;
    const first = await repo.update(scope, 0, (library: { entries: unknown[] }) => { library.entries.push({ id: "lesson", kind: "lesson", title: "Original", body: "User finding", enabled: true }); });
    const outcomes = await Promise.allSettled([repo.update(scope, first.revision, (library: { entries: { body: string }[] }) => { library.entries[0]!.body = "First edit"; }), repo.update(scope, first.revision, (library: { entries: { body: string }[] }) => { library.entries[0]!.body = "Stale overwrite"; })]);
    const fresh = new IndexedBuildRepository(), saved = await fresh.read(scope), other = await fresh.read(`${scope}-other`);
    return { outcomes: outcomes.map(row => row.status), saved, other };
  });
  expect(result.outcomes).toEqual(["fulfilled", "rejected"]); expect(result.saved.entries[0].body).toBe("First edit"); expect(result.other.entries).toEqual([]);
});
test("failure recipes are retrieved only when relevant and the light library renders", async ({ page }) => {
  await gotoScenario(page, "game-build-light"); const view = page.frameLocator('iframe[title="Game Build"]');
  await view.getByRole("button", { name: "Recipes", exact: true }).click(); await view.getByRole("button", { name: "New recipe", exact: true }).click();
  await view.getByLabel("Title", { exact: true }).fill("Ground contact"); await view.getByLabel("Instructions", { exact: true }).fill("Inspect the feet against the floor."); await view.getByLabel("Matching words (comma separated)", { exact: true }).fill("ground, contact"); await view.getByRole("button", { name: "Save item", exact: true }).click();
  await view.getByRole("button", { name: "Prepare", exact: true }).click(); await expect(view.getByRole("button", { name: "Find recipes", exact: true })).toBeDisabled();
  await view.getByLabel("Reported defect", { exact: true }).fill("ground contact is floating"); await view.getByRole("button", { name: "Find recipes", exact: true }).click(); await expect(view.getByText("Inspect the feet against the floor.", { exact: true })).toBeVisible();
  await view.getByText("Inspect the feet against the floor.", { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: "screenshots/game-build-recipes-light.png" });
});

for (const theme of ["dark", "light"]) test(`flow authoring stays usable at phone width (${theme})`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await gotoScenario(page, `game-build-${theme}`);
  const view = page.frameLocator('iframe[title="Game Build"]');
  await view.getByRole("button", { name: "Flows", exact: true }).click();
  await view.getByRole("button", { name: "New flow", exact: true }).click();
  await view.getByLabel("Title", { exact: true }).fill("Small-screen level iteration");
  await view.getByLabel("Instructions", { exact: true }).fill("Keep the existing level and verify the changed route.");
  await view.getByRole("button", { name: "Add focus", exact: true }).click();
  await view.getByLabel("Focus name", { exact: true }).fill("puzzle");
  await view.getByLabel("Focus instructions", { exact: true }).fill("Keep the puzzle rules readable.\nRetain controller support.");
  await expect(view.getByRole("button", { name: "Save item", exact: true })).toBeEnabled();
  await view.getByLabel("Focus name", { exact: true }).scrollIntoViewIfNeeded();
  expect(await view.locator("body").evaluate(body => body.scrollWidth > body.clientWidth + 1)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);
  await page.screenshot({ path: `screenshots/game-build-editor-${theme}-390.png` });
});

test("sandboxed library backups download saved content and deletion remains explicit", async ({ page }) => {
  await gotoScenario(page, "game-build-dark");
  const view = page.frameLocator('iframe[title="Game Build"]');
  await view.getByRole("button", { name: "Lessons", exact: true }).click();
  await view.getByRole("button", { name: "New lesson", exact: true }).click();
  await view.getByLabel("Title", { exact: true }).fill("Backup lesson");
  await view.getByLabel("Instructions", { exact: true }).fill("Retain this saved instruction.");
  await view.getByRole("button", { name: "Save item", exact: true }).click();
  await expect(view.getByRole("button", { name: "Backup lesson · Enabled", exact: true })).toBeVisible();
  const pending = page.waitForEvent("download");
  await view.getByRole("button", { name: "Export backup", exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("cadre-build-library.json");
  const stream = await download.createReadStream();
  let json = "";
  for await (const chunk of stream) json += chunk.toString();
  expect(JSON.parse(json).entries).toEqual([expect.objectContaining({ title: "Backup lesson", body: "Retain this saved instruction." })]);
  await view.getByRole("button", { name: "Backup lesson · Enabled", exact: true }).click();
  await view.getByRole("button", { name: "Delete item", exact: true }).click();
  await view.getByRole("button", { name: "Keep item", exact: true }).click();
  await expect(view.getByRole("button", { name: "Backup lesson · Enabled", exact: true })).toBeVisible();
  await view.getByRole("button", { name: "Delete item", exact: true }).click();
  await view.getByRole("button", { name: "Confirm item deletion", exact: true }).click();
  await expect(view.getByRole("button", { name: "Backup lesson · Enabled", exact: true })).toHaveCount(0);
});
