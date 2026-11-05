import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import type { Page } from "@playwright/test";

async function allow(page: Page) { await page.getByRole("dialog").getByRole("button", { name: "Allow once", exact: true }).click(); }

test("projectless design preserves engine and references through an explicit prepared handover", async ({ page }) => {
  await gotoScenario(page, "game-ideas-dark");
  const view = page.frameLocator('iframe[title="Game Ideas"]');
  await view.getByRole("button", { name: "New idea", exact: true }).click();
  await view.getByLabel("Idea title").fill("Rooftop rain garden"); await view.getByLabel("Game engine").selectOption("web");
  await view.getByLabel("Idea message", { exact: true }).fill("A gentle rooftop garden with rain to collect.");
  await view.getByRole("button", { name: "Send idea message", exact: true }).click(); await allow(page);
  await expect(view.getByText("Try collecting rain to grow a little rooftop garden.", { exact: true })).toBeVisible();
  await expect(view.getByLabel("Concept", { exact: true })).toHaveValue("");
  await view.getByRole("button", { name: "Apply suggested brief", exact: true }).click();
  await expect(view.getByLabel("Art style", { exact: true })).toHaveValue(/paper textures/);
  const png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d")!; context.fillStyle = "#8cb99a"; context.fillRect(0, 0, 64, 64); return canvas.toDataURL().split(",")[1]!; });
  await view.getByLabel("Add reference image").setInputFiles({ name: "mood.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await expect(view.getByLabel("Use mood.png")).toBeChecked();
  await view.getByLabel("Caption for mood.png").fill("Warm rain and green paper rooftops");
  await view.getByRole("button", { name: "Check design", exact: true }).click(); await allow(page);
  await expect(view.getByText("Current check", { exact: true })).toBeVisible();
  await expect(view.getByText(/Top risk: The growing loop/)).toBeVisible();
  expect(await page.evaluate(() => window.__gameIdeasFixture!.writes)).toEqual([]);
  await view.getByText(/Top risk: The growing loop/).scrollIntoViewIfNeeded();
  await page.screenshot({ path: "screenshots/game-ideas-check.png" });
  await view.locator("body").evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: "screenshots/game-ideas-dark.png" });
  await view.getByRole("button", { name: "Make it a game", exact: true }).click(); await allow(page);
  await expect(view.getByText(/Project created: \/games\/rooftop-rain-garden-/)).toBeVisible();
  const result = await page.evaluate(() => window.__gameIdeasFixture!);
  expect(result.calls).toBe(2); expect(result.writes.some(path => path.endsWith("index.html"))).toBe(true);
  expect(result.writes.some(path => path.endsWith("project.godot"))).toBe(false);
  expect(result.writes.some(path => /references\/.+\.png$/.test(path))).toBe(true);
  expect(result.writes.some(path => path.endsWith(".cadre-game.json"))).toBe(true);
  expect(result.draft!.prompt).toContain("Web (HTML/CSS/JavaScript)");
  expect(await page.evaluate(() => window.__cadreScenario?.sent.some(command => command.type === "session.spawn" || command.type === "session.input"))).toBe(false);
});

test("real IndexedDB persists original bytes and serializes stale writes and scoped deletion", async ({ page }) => {
  await page.goto("/scenarios.html");
  const result = await page.evaluate(async () => {
    const path = "/src/plugins/gameIdeasStore.ts", { IndexedIdeasRepository } = await import(path);
    const repo = new IndexedIdeasRepository(), scope = "fixture-isolated-storage";
    const idea = { id: "storage-one", revision: 0, title: "Saved game", engine: "web", brief: {}, messages: [],
      references: [{ id: "ref-one", name: "mood.png", mime: "image/png", size: 3, caption: "Green", inUse: true }] };
    await repo.update(scope, idea.id, undefined, () => ({ idea, images: { "ref-one": new Uint8Array([9, 8, 7]) } }));
    const outcomes = await Promise.allSettled([repo.update(scope, idea.id, 0, (row: { idea: { title: string } }) => { row.idea.title = "First write"; return row; }),
      repo.update(scope, idea.id, 0, (row: { idea: { title: string } }) => { row.idea.title = "Stale write"; return row; })]);
    const fresh = new IndexedIdeasRepository(), saved = await fresh.read(scope, idea.id);
    const other = await fresh.list("another-viewer");
    let staleDelete = ""; try { await fresh.remove(scope, idea.id, 0); } catch (error) { staleDelete = String(error); }
    await fresh.remove(scope, idea.id, saved.idea.revision);
    return { outcomes: outcomes.map(row => row.status), title: saved.idea.title, bytes: Array.from(saved.images["ref-one"]), other, staleDelete, after: await fresh.list(scope) };
  });
  expect(result).toMatchObject({ outcomes: ["fulfilled", "rejected"], title: "First write", bytes: [9, 8, 7], other: [], after: [] });
  expect(result.staleDelete).toContain("changed");
});

test("light layout retains saved brief and message drafts when switching ideas and reloads storage", async ({ page }) => {
  await gotoScenario(page, "game-ideas-light"); const view = page.frameLocator('iframe[title="Game Ideas"]');
  await view.getByRole("button", { name: "New idea", exact: true }).click();
  await view.getByLabel("Idea title").fill("My first idea"); await view.getByLabel("Concept", { exact: true }).fill("Grow a garden");
  await view.getByLabel("Idea message", { exact: true }).fill("Keep this unsent thought");
  await view.getByRole("button", { name: "New idea", exact: true }).click();
  await view.getByRole("button", { name: "My first idea · Godot", exact: true }).click();
  await expect(view.getByLabel("Concept", { exact: true })).toHaveValue("Grow a garden");
  await expect(view.getByLabel("Idea message", { exact: true })).toHaveValue("Keep this unsent thought");
  await expect(view.locator("body")).toHaveCSS("font-family", /system-ui/);
  await page.screenshot({ path: "screenshots/game-ideas-light.png" });
  expect(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 760, height: 800 });
  expect(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "screenshots/game-ideas-narrow.png" });
  await page.reload(); await view.getByRole("button", { name: "My first idea · Godot", exact: true }).click();
  await expect(view.getByLabel("Concept", { exact: true })).toHaveValue("Grow a garden");
  expect(await page.evaluate(() => window.__gameIdeasFixture!.calls)).toBe(0);
});

test("a completely full saved conversation can still check and hand over", async ({ page }) => {
  await gotoScenario(page, "game-ideas-light"); const view = page.frameLocator('iframe[title="Game Ideas"]');
  await view.getByRole("button", { name: "New idea", exact: true }).click(); await expect(view.getByLabel("Idea title")).toHaveValue("Untitled idea");
  await page.evaluate(async () => {
    const path = "/src/plugins/gameIdeasStore.ts", { IndexedIdeasRepository } = await import(path);
    const MAX_CONVERSATION_BYTES = 256 * 1024;
    const repo = new IndexedIdeasRepository(), scope = JSON.stringify(["local", "machine-studio", "fixture-viewer"]);
    const [summary] = await repo.list(scope), document = await repo.read(scope, summary.id);
    await repo.update(scope, summary.id, document.idea.revision, (row: { idea: { brief: Record<string, string>; messages: { text: string }[]; revision: number } }) => {
      for (const key of Object.keys(row.idea.brief)) row.idea.brief[key] = "雨".repeat(1200);
      row.idea.messages = Array.from({ length: 40 }, (_, index) => ({ id: `turn-${index}`, role: "user", text: "雨".repeat(1900) }));
      const { revision: _revision, ...conversation } = row.idea;
      row.idea.messages[39]!.text += "a".repeat(MAX_CONVERSATION_BYTES - new TextEncoder().encode(JSON.stringify(conversation)).length); return row;
    });
  });
  await view.getByRole("button", { name: "Save brief", exact: true }).click();
  await view.getByRole("button", { name: "Reload saved idea", exact: true }).click();
  await view.getByRole("button", { name: "Check design", exact: true }).click(); await allow(page);
  await expect(view.getByText("Current check", { exact: true })).toBeVisible();
  const saved = await page.evaluate(async () => {
    const path = "/src/plugins/gameIdeasStore.ts", { IndexedIdeasRepository } = await import(path);
    const repo = new IndexedIdeasRepository(), scope = JSON.stringify(["local", "machine-studio", "fixture-viewer"]), [summary] = await repo.list(scope);
    const document = await repo.read(scope, summary.id);
    return { messages: document.idea.messages.length, size: new TextEncoder().encode(JSON.stringify(document.idea)).length };
  });
  expect(saved.messages).toBe(40); expect(saved.size).toBeGreaterThan(256 * 1024);
  await view.getByRole("button", { name: "Make it a game", exact: true }).click(); await allow(page);
  await expect(view.getByText(/Project created: \/games\//)).toBeVisible();
});
