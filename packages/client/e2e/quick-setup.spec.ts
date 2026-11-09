import { mkdirSync } from "node:fs";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  for (const mode of ["light", "dark"]) {
    test(`invalid Node path stays saved and replaces Continue with an error at ${width}px in ${mode}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, "quick-setup-complete", { query: { mode } });
      await page.getByRole("button", { name: "Node runtime", exact: true }).click();
      const runtime = page.getByTestId("node-runtime-settings");
      await runtime.getByRole("radio", { name: /^Path/ }).check();
      const path = runtime.getByLabel("node path", { exact: true });
      await expect(runtime.getByTestId("node-runtime-status")).toContainText("Available");
      await path.fill("/missing/node");
      await path.press("Enter");
      await expect(runtime.getByTestId("node-runtime-status")).toContainText("Node executable was not found at this path.");
      const error = page.getByRole("alert", { name: "Node.js error", exact: true });
      await expect(error).toBeVisible();
      await expect(error).toHaveClass(/text-destructive/);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Agents", exact: true })).toBeDisabled();
      await expect(runtime.locator('[data-node-source="custom"] input[type="radio"]')).toBeChecked();
      await expect(path).toHaveValue("/missing/node");
      await page.screenshot({ path: `screenshots/quick-setup-node-error-${width}-${mode}.png`, animations: "disabled" });
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(path).toHaveValue("/missing/node");
      await expect(error).toBeVisible();
      await runtime.locator('[data-node-source="system"] input[type="radio"]').check();
      await expect(error).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
    });
  }
}

test("fresh launch owns the whole app, defers, and reopens from one General settings button", async ({ page }) => {
  await gotoScenario(page, "quick-setup-first-run");
  const shell = page.locator(".quick-setup-shell");
  await expect(shell).toBeVisible();
  const box = await shell.boundingBox();
  expect(box).toMatchObject({ x: 0, y: 0, width: 1280, height: 800 });
  const title = shell.getByRole("heading", { level: 1 });
  await expect(title).toHaveText("Appearance");
  await expect(title).toHaveCSS("font-size", "18px");
  await expect(shell.locator("header")).toHaveCount(0);
  const toolbar = page.locator(".setup-toolbar");
  await expect(toolbar.getByText("Setup this machine", { exact: true })).toBeVisible();
  const steps = page.locator(".setup-steps");
  await expect(steps).toBeVisible();
  const stepBox = await steps.boundingBox();
  const contentBoxBeforeExit = await shell.locator("main").boundingBox();
  expect(stepBox!.y + stepBox!.height).toBeLessThanOrEqual(contentBoxBeforeExit!.y);
  const toolbarBox = await toolbar.boundingBox();
  expect(toolbarBox!.height).toBeLessThanOrEqual(64);
  const pageTitleBox = await title.boundingBox();
  expect(pageTitleBox!.x).toBeGreaterThanOrEqual(64);
  expect(pageTitleBox!.y - contentBoxBeforeExit!.y).toBeGreaterThanOrEqual(32);
  await page.screenshot({ path: "screenshots/quick-setup-appearance.png", animations: "disabled" });
  await page.keyboard.press("Control+Shift+f");
  await expect(shell).toBeVisible();
  await page.getByRole("button", { name: "Set up later", exact: true }).click();
  await expect(shell).toHaveCount(0);
  // App settings from the rail's gear (the home page's link is Machine settings now, owner
  // 2026-10-20). It opens on Daemon, which is where the setup button lives with This machine's own
  // sections gone to the Machine settings dialog.
  await page.getByRole("button", { name: "open settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Daemon", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: "Quick setups", exact: true })).toHaveCount(0);
  await expect(page.locator('[data-quick-setup-target]')).toHaveCount(1);
  await expect(page.locator('#machine-folders-heading')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Browse…", exact: true })).toHaveCount(0);
  const setupButton = page.locator('[data-quick-setup-target="full"]');
  await setupButton.scrollIntoViewIfNeeded();
  const setupBox = await setupButton.boundingBox();
  const contentBox = await page.locator('.settings-content').boundingBox();
  expect(setupBox?.x).toBe((contentBox?.x ?? 0) + 16);
  expect(setupBox?.height).toBe(36);
  await page.locator('[data-quick-setup-target="full"]').click();
  await expect(shell).toBeVisible();
  await page.getByRole("button", { name: "Import sessions", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Import sessions", exact: true })).toBeVisible();
  await expect(page.getByPlaceholder("/absolute/path")).toHaveCount(0);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Import sessions", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Set up later", exact: true }).click();
  await expect(page.locator('[data-quick-setup-target="full"]')).toBeFocused();
  await page.screenshot({ path: "screenshots/quick-setup-general-entry.png", animations: "disabled" });
});

test("appearance choices survive leaving and revisiting the first page", async ({ page }) => {
  await gotoScenario(page, "quick-setup-first-run");
  await page.getByRole("combobox", { name: "theme", exact: true }).click();
  await page.getByRole("option", { name: "Warm Refined", exact: true }).click();
  await page.getByRole("button", { name: "dark", exact: true }).click();
  await page.getByRole("combobox", { name: "language", exact: true }).click();
  await page.getByRole("option", { name: "简体中文", exact: true }).click();
  await page.getByRole("button", { name: "继续", exact: true }).click();
  await expect(page.getByRole("heading", { name: "守护进程", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "上一步", exact: true }).click();
  await expect(page.getByRole("heading", { name: "外观", exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "语言", exact: true })).toContainText("简体中文");
  await expect(page.getByRole("combobox", { name: "主题", exact: true })).toContainText("Warm Refined");
  await expect(page.getByRole("button", { name: "深色", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "screenshots/quick-setup-appearance-zh-CN.png", animations: "disabled" });
});

test("completed resources are recognized and revisiting sends no mutation", async ({ page }) => {
  await gotoScenario(page, "quick-setup-complete");
  await expect(page.getByRole("heading", { name: "Import sessions", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Daemon", exact: true })).toBeVisible();
  await expect(page.getByLabel("daemon url", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("daemon versions")).toContainText("cadred");
  await expect(page.getByText("Process ID", { exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/quick-setup-engine-running.png", animations: "disabled" });
  await page.getByRole("button", { name: "Connection settings", exact: true }).click();
  await expect(page.locator("#settings-daemon-url")).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Node runtime", exact: true })).toBeVisible();
  await expect(page.getByTestId("node-runtime-status").getByText("Version", { exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/quick-setup-runtime-ready.png", animations: "disabled" });
  const commands = await page.evaluate(() => window.__cadreScenario?.sent.map((command) => command.type));
  expect(commands?.filter((type) => /node\.(install|write)|project.add|providers.write/.test(type))).toEqual([]);
});

test("setup and Settings render the same daemon, runtime and agent configuration panels", async ({ page }) => {
  await gotoScenario(page, "quick-setup-first-run");
  const appearance = page.getByTestId("appearance-settings");
  await expect(appearance.getByRole("combobox", { name: "language", exact: true })).toBeVisible();
  await expect(appearance.getByRole("combobox")).toHaveCount(2);
  await expect(appearance.getByRole("switch")).toHaveCount(0);
  await expect(appearance.getByRole("button", { name: /export theme/i })).toHaveCount(0);
  await expect(appearance.getByRole("combobox", { name: "language", exact: true })).toHaveText("System (English)");
  await expect(appearance.getByRole("group", { name: "Mode", exact: true }).getByRole("button")).toHaveText(["System", "light", "dark"]);
  const themeText = await appearance.getByRole("combobox", { name: "theme", exact: true }).innerText();
  await page.getByRole("button", { name: "Daemon", exact: true }).click();
  const daemon = page.getByLabel("local daemon", { exact: true });
  await expect(daemon.getByLabel("daemon versions")).toBeVisible();
  const engineText = await daemon.innerText();
  await page.getByRole("button", { name: "Node runtime", exact: true }).click();
  const runtime = page.getByTestId("node-runtime-settings");
  await expect(runtime.getByTestId("node-runtime-status")).toBeVisible();
  const runtimeText = await runtime.innerText();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("radio", { name: /^Claude\b/ }).click();
  const provider = page.getByTestId("provider-settings");
  await expect(provider.getByRole("heading", { name: "Executable / CLI", exact: true })).toBeVisible();
  const providerText = await provider.innerText();

  await page.getByRole("button", { name: "Set up later", exact: true }).click();
  await page.getByRole("button", { name: "open settings", exact: true }).click();
  await page.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(daemon).toHaveText(engineText, { useInnerText: true });
  // This machine's own sections are the Machine settings dialog's; the door replaces App settings.
  await page.getByRole("button", { name: "Machine settings…", exact: true }).click();
  const machine = page.locator("[data-cadre-machine-settings]");
  await expect(machine).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toHaveCount(0);
  await machine.getByRole("button", { name: "Node runtime", exact: true }).click();
  await expect(runtime).toHaveText(runtimeText, { useInnerText: true });
  await machine.getByRole("button", { name: "Claude", exact: true }).click();
  await expect(provider).toHaveText(providerText, { useInnerText: true });
  await page.keyboard.press("Escape");
  await expect(machine).toHaveCount(0);
  await page.getByRole("button", { name: "open settings", exact: true }).click();
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await expect(appearance.getByRole("combobox", { name: "theme", exact: true })).toHaveText(themeText);
  await expect(appearance.getByRole("combobox", { name: "language", exact: true })).toHaveText("System (English)");
  await expect(appearance.getByRole("group", { name: "Mode", exact: true }).getByRole("button")).toHaveText(["System", "light", "dark"]);
  await expect(appearance.getByRole("combobox", { name: "display font", exact: true })).toBeVisible();
  await expect(appearance.getByRole("combobox", { name: "transcript detail level", exact: true })).toBeVisible();
  await expect(appearance.getByRole("switch")).toBeVisible();
  await expect(appearance.getByRole("button", { name: /export theme/i })).toBeVisible();
});

test("restored work suppresses first-run setup while engine recovery can still open Settings", async ({ page }) => {
  await gotoScenario(page, "quick-setup-recovery-with-work");
  await expect(page.locator(".quick-setup-shell")).toHaveCount(0);
  await expect(page.getByLabel("close settings")).toBeVisible();
  await expect(page.getByLabel("local daemon")).toBeVisible();
});

for (const width of [390, 1280]) {
  for (const locale of ["en", "zh-CN"]) {
    test(`tutorial layout ${width} ${locale}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, "quick-setup-agent", { query: { mode: width === 390 ? "dark" : "light" } });
      await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      await page.getByRole("combobox", { name: "language", exact: true }).click();
      await page.getByRole("option", { name: locale === "en" ? "English" : "简体中文", exact: true }).click();
      await expect(page.getByRole("heading", { name: locale === "en" ? "Appearance" : "外观", exact: true })).toBeVisible();
      await page.screenshot({ path: `screenshots/quick-setup-appearance-${width}-${locale}.png`, animations: "disabled" });
      await page.getByRole("button", { name: locale === "en" ? "Agents" : "智能体", exact: true }).click();
      await expect(page.locator(".quick-setup-shell footer")).toBeInViewport();
      await expect(page.locator(".setup-steps")).toBeVisible();
      await expect(page.locator('.setup-steps [aria-current="step"]')).toBeInViewport();
      expect(await page.locator(".quick-setup-shell").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expect(page.getByRole("radio", { name: /^Claude\b/ })).toBeVisible();
      await expect(page.locator('label:has(input[name="setup-vendor"][value="codex"])')).toContainText("0.147.0");
      await page.getByRole("radio", { name: /^Claude\b/ }).click();
      await expect(page.getByRole("heading", { name: "Claude", exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: locale === "en" ? "Executable / CLI" : "可执行文件 / CLI", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: locale === "en" ? "Test again" : "重新测试", exact: true })).toHaveCount(0);
      mkdirSync("screenshots", { recursive: true });
      await page.screenshot({ path: `screenshots/quick-setup-agent-${width}-${locale}.png`, animations: "disabled" });
    });
  }
}

test("import selects folders, retains selection across Back, and sends only selected paths", async ({ page }) => {
  await gotoScenario(page, "quick-setup-import");
  const api = page.getByRole("checkbox", { name: "C:/work/api", exact: true });
  await api.uncheck();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(api).not.toBeChecked();
  await expect(page.getByPlaceholder("/absolute/path")).toHaveCount(0);
  await page.getByRole("button", { name: "Import selected folders (1)", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => window.__cadreScenario?.sent.filter((command) => command.type === "project.add").map((command) => command.path))).toEqual(["C:/scratch/notes"]);
  await page.screenshot({ path: "screenshots/quick-setup-import.png", animations: "disabled" });
});

test("engine, runtime and import details fit a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await gotoScenario(page, "quick-setup-complete");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByTestId("node-runtime-status").getByText("Version", { exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/quick-setup-runtime-390.png", animations: "disabled" });
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByLabel("daemon versions")).toBeVisible();
  await expect(page.locator("#settings-daemon-url")).toHaveCount(0);
  await expect(page.locator(".quick-setup-shell footer")).toBeInViewport();
  expect(await page.locator(".quick-setup-shell main").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: "screenshots/quick-setup-engine-390.png", animations: "disabled" });
  await gotoScenario(page, "quick-setup-import");
  await expect(page.getByRole("checkbox", { name: "C:/work/api", exact: true })).toBeVisible();
  await expect(page.locator(".quick-setup-shell footer")).toBeInViewport();
  expect(await page.locator(".quick-setup-shell main").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: "screenshots/quick-setup-import-390.png", animations: "disabled" });
});
