import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const SECTION = "[data-cadre-plugin-section='cadre.git-panel:cadre.git-panel.summary']";

async function openPanel(page: import("@playwright/test").Page, id = "plugin-git-panel") {
  await page.setViewportSize({ width: 1500, height: 1000 });
  await gotoScenario(page, id);
  const section = page.locator(SECTION);
  const panel = section.locator("[data-cadre-native-panel]");
  await expect(panel.getByRole("button", { name: "Git", exact: true })).toBeVisible();
  return { section, panel };
}

test("Git uses native sections and rows; its sandbox only supplies data", async ({ page }) => {
  const { section, panel } = await openPanel(page);
  await expect(panel.getByText("summary-git-width", { exact: true })).toBeVisible();
  await expect(panel.getByText(/to origin\/main/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Branch", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Uncommitted changes", exact: true })).toBeVisible();
  await expect(panel.locator("[data-panel-flat-section]")).toHaveCount(4);
  const prs = panel.locator("[data-panel-flat-section][data-summary-section$='.prs']");
  await expect(prs.getByRole("heading", { name: "Pull requests", exact: true })).toBeVisible();
  await expect(prs.getByRole("button", { name: "Pull requests", exact: true })).toHaveAttribute("aria-expanded", "true");
  expect(await prs.evaluate((node) => getComputedStyle(node).borderTopWidth)).toBe("1px");
  await expect(panel.locator("[data-panel-row^='change:']")).toHaveCount(5);
  const controller = section.locator("iframe");
  await expect(controller).toHaveAttribute("sandbox", "allow-scripts");
  await expect(controller).toBeHidden();
  await panel.getByRole("button", { name: "Git", exact: true }).evaluate((node) => node.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: "screenshots/plugin-git-native-panel.png" });
});

test("session commits show bounded-search help only when requested", async ({ page }, testInfo) => {
  const { panel } = await openPanel(page, "plugin-git-panel-partial");
  const heading = panel.getByRole("heading", { name: "Commits by this chat", exact: true });
  await expect(heading).toBeVisible();
  const mine = panel.locator("[data-panel-row^='session:']");
  await expect(mine).toHaveCount(2);
  await expect(mine.nth(0)).toContainText("4f2a1c9");
  await expect(mine.nth(1)).toContainText("2d0a9f7");
  const help = heading.locator("[data-panel-help]");
  const tooltip = page.getByRole("tooltip").filter({ hasText: "The search was not exhaustive" });
  await expect(panel.getByText(/The search was not exhaustive/)).toHaveCount(0);
  await expect(help).toHaveCSS("opacity", "0");
  await heading.hover();
  await expect(help).toHaveCSS("opacity", "1");
  await help.hover();
  await expect(tooltip).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("task-panel-help.png"), animations: "disabled" });
  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);
  await expect(help).toHaveCSS("opacity", "0");
  await help.focus();
  await expect(tooltip).toBeVisible();
  await expect(help).toHaveCSS("opacity", "1");
  const prs = panel.getByRole("heading", { name: "Pull requests", exact: true });
  const prHelp = prs.locator("[data-panel-help]");
  await expect(panel.getByText(/Only this session's recent history/)).toHaveCount(0);
  await expect(prHelp).toHaveCSS("opacity", "0");
  await prHelp.hover();
  await expect(prHelp).toHaveCSS("opacity", "1");
  await expect(page.getByRole("tooltip").filter({ hasText: "Only this session's recent history" })).toBeVisible();
});

test("the Git group and its aligned subsections share right-side chevrons and folds", async ({ page }) => {
  const { panel } = await openPanel(page);
  const group = panel.getByRole("button", { name: "Git", exact: true });
  const chevron = group.locator("[data-disclosure-chevron]");
  await expect(chevron).toHaveCSS("opacity", "0");
  await group.hover();
  await expect(chevron).toHaveCSS("opacity", "1");
  const foldAnimations = () => group.evaluate((button) => {
    const element = document.getElementById(button.getAttribute("aria-controls")!)!;
    const frames: unknown[][] = [];
    const original = element.animate.bind(element);
    element.animate = (keyframes, options) => {
      if (Array.isArray(keyframes)) frames.push(keyframes);
      return original(keyframes, options);
    };
    (button as HTMLButtonElement).click();
    return new Promise<unknown[][]>((resolve) => requestAnimationFrame(() => resolve(frames)));
  });
  expect(await foldAnimations()).toEqual([[expect.objectContaining({ height: expect.stringMatching(/^[1-9]/) }), expect.objectContaining({ height: "0px" })]]);
  await expect(panel.getByText("summary-git-width", { exact: true })).toHaveCount(0);
  await expect(panel.locator("[data-panel-row^='pr:']")).toHaveCount(0);
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await page.mouse.move(0, 0);
  await expect(chevron).toHaveCSS("opacity", "0");
  await group.click();
  await expect(panel.getByText("summary-git-width", { exact: true })).toBeVisible();
  await expect(panel.locator("[data-panel-row^='pr:']")).toHaveCount(1);
  await expect(panel.getByRole("button", { name: "Branch", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Commits by this chat", exact: true })).toBeVisible();
  const offsets = await panel.locator("[data-panel-flat-section]").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().left));
  expect(new Set(offsets).size).toBe(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await foldAnimations()).toEqual([]);
  await expect(panel.getByText("summary-git-width", { exact: true })).toHaveCount(0);
});

test("refresh keeps content and subsection overflow in place", async ({ page }) => {
  const { panel } = await openPanel(page);
  const more = panel.locator("[data-summary-section$='.changes']").getByTestId("summary-more");
  await expect(more).toHaveCSS("padding-left", "0px");
  await expect(more.locator("[data-reveal-more-rest]")).toBeVisible();
  await expect(more.locator("[data-reveal-more-label]")).toBeHidden();
  await more.hover();
  await expect(more.locator("[data-reveal-more-label]")).toBeVisible();
  await more.click();
  await panel.getByRole("button", { name: "Refresh git status" }).click();
  await expect(panel.getByText("summary-git-width", { exact: true })).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(panel.locator("[data-panel-row^='change:']")).toHaveCount(7);
});

test("reopening shows cached Git rows before a slow read and replaces them with the fresh result", async ({ page }) => {
  const { panel } = await openPanel(page, "plugin-git-panel-cache");
  await expect(panel.getByRole("heading", { name: "Pull requests", exact: true })).toBeVisible();
  await page.getByTestId("summary-toggle").click();
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "Show the chat summary", exact: true }).click();
  const refresh = panel.getByRole("button", { name: "Refresh git status" });
  await expect(panel.getByText("summary-git-width", { exact: true })).toBeVisible({ timeout: 2_000 });
  await expect(refresh).toBeDisabled();
  const pr = panel.locator("[data-panel-row^='pr:']").first();
  await expect(pr).toBeVisible();
  await expect(panel.getByRole("button", { name: /Summary card: goals/ })).toHaveCount(0);
  await expect(panel.getByText("refreshed-branch", { exact: true })).toBeVisible();
  await expect(refresh).toBeEnabled();
  await expect(panel.getByRole("button", { name: /Summary card: goals/ })).toBeVisible();
});

test("pull requests preserve their sources and open through a host link gesture", async ({ page }) => {
  const { panel } = await openPanel(page);
  const row = panel.locator("[data-panel-row^='pr:']");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Opened by this session, open now");
  await expect(row).toContainText("Summary card: goals, subagents and git");
  await row.click();
  await expect.poll(() => page.evaluate(() => window.__cadreOpenExternal)).toContain("https://github.com/AlayaGear/gear-cadre/pull/1061");
});

test("a chat with no commits states the earned absence", async ({ page }) => {
  const { panel } = await openPanel(page, "plugin-git-panel-no-commits");
  await expect(panel.getByText("This chat has not made any commits in this repository", { exact: true })).toBeVisible();
  await expect(panel.locator("[data-panel-row^='session:']")).toHaveCount(0);
});

for (const vendor of ["claude", "codex"] as const) test(`${vendor} supports Git data, refresh, overflow and PR links`, async ({ page }) => {
  const { panel } = await openPanel(page, vendor === "codex" ? "plugin-git-panel-codex" : "plugin-git-panel");
  await expect(panel.locator("[data-panel-row^='session:']")).toHaveCount(2);
  await panel.getByRole("button", { name: "Refresh git status" }).click();
  await panel.locator("[data-summary-section$='.changes']").getByTestId("summary-more").click();
  await expect(panel.locator("[data-panel-row^='change:']")).toHaveCount(7);
  const pr = panel.locator("[data-panel-row^='pr:']").first();
  for (const row of [pr, panel.locator("[data-panel-row^='session:']").first(), panel.locator("[data-panel-row^='change:']").first()]) {
    expect(await row.locator("span.block").first().evaluate((node) => getComputedStyle(node).fontSize)).toBe("12px");
  }
  expect(await pr.locator("span.block").nth(1).evaluate((node) => getComputedStyle(node).fontSize)).toBe("11px");
  expect(await panel.getByText("summary-git-width", { exact: true }).evaluate((node) => getComputedStyle(node).fontSize)).toBe("12px");
  // Codex has no Claude `pr-link` record: this label must come from its successful native command.
  await expect(pr).toContainText("Opened by this session, open now");
  await pr.click();
  await expect.poll(() => page.evaluate(() => window.__cadreOpenExternal)).toContain("https://github.com/AlayaGear/gear-cadre/pull/1061");
});

for (const width of [390, 1500]) for (const mode of ["light", "dark"]) {
  test(`native Git fits at ${width}px in ${mode} mode`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, "plugin-git-panel", { query: { mode } });
    if (width === 390) await page.getByRole("button", { name: "Show the chat summary", exact: true }).click();
    const panel = page.locator("[data-cadre-native-panel]");
    await expect(panel.getByText("summary-git-width", { exact: true })).toBeVisible();
    await expect(page.locator(SECTION).locator("iframe")).toBeHidden();
    await expect.poll(() => page.locator(SECTION).evaluate((node) => node.scrollWidth <= node.clientWidth || getComputedStyle(node).display === "contents")).toBe(true);
    await panel.getByRole("button", { name: "Git", exact: true }).evaluate((node) => node.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: `screenshots/plugin-git-native-${mode}-${width}.png` });
  });
}

test.describe.serial("Git rows open the existing Review tab", () => {
  for (const vendor of ["claude", "codex"] as const) for (const kind of ["commit", "change"] as const) test(`${vendor} ${kind} rows open their own diff`, async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 1000 });
    await gotoScenario(page, vendor === "codex" ? "plugin-git-panel-workbench-codex" : "plugin-git-panel-workbench");
    const summary = page.getByRole("button", { name: "Show the chat summary", exact: true });
    await expect(summary).toBeVisible();
    await summary.click();
    const panel = page.locator("[data-cadre-native-panel]");
    await panel.locator(kind === "commit" ? "[data-panel-row^='session:']" : "[data-panel-row^='change:']").first().click();
    const review = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(review.locator("[data-review-source='git']")).toHaveCount(1);
    await expect(review.locator("[data-review-git-scope]")).toHaveText(kind === "commit" ? /Commit/ : /Uncommitted changes/);
    await expect(review).toContainText(kind === "commit" ? "4f2a1c9" : "GitSections.tsx");
  });
});

/*
  #1157: the card's git section is the Git plugin's alone (#1226), so an install whose plugins were
  chosen before Git was a default must still get it -- through the settings loader's one-time add,
  not through anybody opening the Store.
*/
test("an upgraded install has the Git section without opening the Store", async ({ page }) => {
  const { panel } = await openPanel(page, "plugin-git-panel-upgraded-defaults");
  await expect(panel.getByText("summary-git-width", { exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Commits by this chat", exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/plugin-git-panel-upgraded-defaults.png" });
});
