import { expect, test } from "@playwright/test";
import { gotoScenario } from "./_ready";

test("allowing a permission request records a permission decision", async ({ page }) => {
  await gotoScenario(page, "permission-prompt");
  await page.getByRole("button", { name: "Allow" }).click();

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "permission.decision",
        sessionId: "session-permission",
        requestId: "request-1",
        decision: "allow",
      }),
    ]),
  );
});

test("submitting composer text records session input", async ({ page }) => {
  const text = "Run the browser scenario gate";
  await gotoScenario(page, "session-transcript");
  await page.getByPlaceholder(/Type a message/).fill(text);
  await page.keyboard.press("Enter");

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "session.input",
        sessionId: "session-claude",
        text,
      }),
    ]),
  );
});

test("opens settings from the rail and changes theme mode", async ({ page }) => {
  await gotoScenario(page, "connected-empty");

  await page.getByRole("button", { name: "open settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  // switch to Connection and back to Appearance
  await page.getByRole("button", { name: "Connection" }).click();
  await expect(page.getByLabel("daemon url")).toBeVisible();
  await page.getByRole("button", { name: "Appearance" }).click();

  // selecting Dark applies the .dark class to <html> via theme bootstrap
  await page.getByRole("button", { name: "dark", exact: true }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
});

test("retrying the daemon connection calls controller.connect", async ({ page }) => {
  await gotoScenario(page, "local-daemon-unreachable");
  await expect(page.getByLabel("daemon unavailable")).toBeVisible();

  await page.getByLabel("retry daemon connection").click();

  const calls = await page.evaluate(() => window.__cadreConnectCalls ?? 0);
  expect(calls).toBe(1);
  // The panel is not a trap: it clears as soon as the connection leaves the error state.
  await expect(page.getByLabel("daemon unavailable")).toHaveCount(0);
});

test("the rail sign-in opens a dismissible login modal without hiding the shell", async ({ page }) => {
  await gotoScenario(page, "local-boot");
  await expect(page.getByRole("dialog", { name: "sign in" })).toHaveCount(0);

  await page.getByRole("button", { name: "sign in" }).click();

  const dialog = page.getByRole("dialog", { name: "sign in" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("relay url")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "sign in" })).toHaveCount(0);
  // The shell is still behind the dismissed dialog, not blanked.
  await expect(page.getByLabel("chats", { exact: true })).toBeVisible();
});

test("worktree overflow menu triggers merge", async ({ page }) => {
  await gotoScenario(page, "worktree-actions");
  await page.getByRole("button", { name: "worktree actions feat/x" }).click();
  const merge = page.getByRole("menuitem", { name: "merge feat/x" });
  await expect(merge).toBeVisible();
  await merge.click();
  // selecting the item dispatches through the controller and closes the menu
  await expect(page.getByRole("menuitem", { name: "merge feat/x" })).toHaveCount(0);
});

test("Start daemon runs the engine's start and then reconnects through the controller", async ({ page }) => {
  await gotoScenario(page, "daemon-stopped");

  await page.getByLabel("start daemon").click();

  // The engine was asked to start, and the running result drove exactly one reconnect (7.8: a poll
  // that merely notices a daemon must not dial on its own).
  await expect(page.getByLabel("stop daemon")).toBeVisible();
  const calls = await page.evaluate(() => window.__cadreDaemonCalls ?? []);
  expect(calls).toContain("start");
  expect(await page.evaluate(() => window.__cadreDaemonReconnects ?? 0)).toBe(1);
});

test("Stop is sent only for a daemon this app started", async ({ page }) => {
  await gotoScenario(page, "daemon-app-started");
  await page.getByLabel("stop daemon").click();
  await expect
    .poll(async () => (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).includes("stop"))
    .toBe(true);
  await expect(page.getByLabel("daemon state")).toContainText("stopped");
});

test("an adopted daemon is never asked to stop, whatever the user clicks", async ({ page }) => {
  await gotoScenario(page, "daemon-adopted-foreground");

  await expect(page.getByLabel("stop daemon")).toHaveCount(0);
  // The log affordance is still there, so the panel is live rather than merely missing controls.
  await page.getByLabel("open daemon log folder").click();
  const calls = await page.evaluate(() => window.__cadreDaemonCalls ?? []);
  expect(calls).toContain("reveal");
  expect(calls).not.toContain("stop");
});

test("Retry re-probes the daemon as well as re-dialling it", async ({ page }) => {
  await gotoScenario(page, "daemon-error-port-in-use");
  const before = (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).length;

  await page.getByLabel("retry daemon connection").click();

  await expect
    .poll(async () => (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).length)
    .toBeGreaterThan(before);
});

test("the rail toggles a sidebar section off and persists the choice", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await expect(page.getByRole("region", { name: "chats" })).toBeVisible();

  await page.getByRole("button", { name: "toggle chats" }).click();

  await expect(page.getByRole("region", { name: "chats" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "projects" })).toBeVisible();
  const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").sidebarSections);
  // Still `explorer` on disk though the section reads "Projects": the id is a persisted settings
  // key, and renaming it would silently reset every existing user's choice.
  expect(persisted).toEqual({ chat: false, explorer: true });

  await page.getByRole("button", { name: "toggle chats" }).click();
  await expect(page.getByRole("region", { name: "chats" })).toBeVisible();
});

test("choosing a project re-scopes the chat list and persists the selection", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await expect(page.getByRole("region", { name: "chats" }).getByText("Fix the transport race")).toBeVisible();

  await page.getByLabel("active project").click();
  await page.getByRole("menuitem", { name: "select project api" }).click();

  await expect(page.getByLabel("active project")).toContainText("D:/scratch/api");
  await expect(page.getByRole("region", { name: "chats" }).getByText("Sketch the ingest endpoint")).toBeVisible();
  await expect(page.getByRole("region", { name: "chats" }).getByText("Fix the transport race")).toHaveCount(0);
  const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").activeProjectKey);
  expect(persisted).toBe("cwd:d:/scratch/api");
});

// Radix hands focus back to the menu trigger as it closes; opening a dialog in the same tick is
// the documented way to lose focus behind the modal. Typing straight into the dialog - no explicit
// click into the field - is what proves the handoff landed where the user expects.
test("Add project in the switcher opens a usable dialog and sends project.add", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  await page.getByLabel("active project").click();
  await page.getByRole("menuitem", { name: "add project" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // Focus is inside the dialog, not restored to the switcher trigger sitting behind the overlay.
  const focusInsideDialog = await page.evaluate(() => {
    const node = document.querySelector('[role="dialog"]');
    return !!node && !!document.activeElement && node.contains(document.activeElement);
  });
  expect(focusInsideDialog).toBe(true);

  await dialog.getByLabel("project path").fill("C:/work/new-thing");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "project.add", machineId: "machine-studio", path: "C:/work/new-thing" }),
    ]),
  );
});

test("renaming a session from its row sends session.rename", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  await page.getByRole("button", { name: "rename session Fix the transport race" }).click();
  const input = page.getByLabel("session name");
  await input.fill("Transport race");
  await input.press("Enter");

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "session.rename", sessionId: "chat-race", name: "Transport race" }),
    ]),
  );
});
