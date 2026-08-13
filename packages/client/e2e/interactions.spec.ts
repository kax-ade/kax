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

// The worktree actions moved from the retired Projects pane's overflow menu to the Explorer
// context menu on the root that *is* the worktree. This is the reachability half - that the menu
// really opens on the right row; `workbench.spec.ts` covers what selecting an item dispatches.
test("the worktree root's context menu offers merge and discard", async ({ page }) => {
  await gotoScenario(page, "worktree-actions");
  await expect(page.getByRole("menuitem", { name: "Merge worktree" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Discard worktree" })).toBeVisible();
  // Scoped to the worktree, not offered on everything: the file beside it is not a worktree.
  await expect(page.getByRole("menuitem", { name: "New File..." })).toBeVisible();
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
  // The panel's own probe has landed, so the counts below start from a settled state rather
  // than racing it.
  await expect(page.getByLabel("daemon failure")).toBeVisible();
  const before = (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).length;
  const dialsBefore = await page.evaluate(() => window.__cadreConnectCalls ?? 0);

  await page.getByLabel("retry daemon connection").click();

  // Both halves, each named. "The call list got longer" is satisfied by the probe alone, and the
  // probe is the half that would keep working if `onRetry` stopped dialling - leaving a Retry
  // button that re-reads a status it already has and never tries the connection again.
  await expect
    .poll(async () => (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).slice(before))
    .toEqual(["status"]);
  await expect
    .poll(async () => await page.evaluate(() => window.__cadreConnectCalls ?? 0))
    .toBe(dialsBefore + 1);
});

test("the rail toggles a sidebar section off and persists the choice", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await expect(page.getByRole("region", { name: "chats" })).toBeVisible();

  await page.getByRole("button", { name: "toggle chats" }).click();

  await expect(page.getByRole("region", { name: "chats" })).toHaveCount(0);
  const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").sidebarSections);
  // `explorer` is still written, untouched, though nothing toggles it any more: the id is a
  // persisted settings key and dropping it from the record would rewrite every existing user's
  // stored preference on the next save.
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

// Radix restores focus as the dropdown closes, and the item it would restore to is unmounted in
// the same tick - the documented way to strand focus on <body> behind a modal. Every focus
// assertion below names the element it expects, and the path is reached by keyboard alone, so
// nothing here can pass because the test itself clicked into the right place.
test("Add project in the switcher opens a usable dialog and sends project.add", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const trigger = page.getByLabel("active project");

  await trigger.click();
  await page.getByRole("menuitem", { name: "add project" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("project machine")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByLabel("project path")).toBeFocused();
  // `fill`, not `keyboard.type`. Radix's focus scope enforces containment asynchronously, so it can
  // still bounce focus to the dialog's first focusable *after* the assertion above passes - and
  // `keyboard.type` sends one key per turn, so the run that failed here put the leading `C:/work/`
  // into the machine field and left this one holding `new-thing`. Losing a contiguous prefix of
  // exactly the right length is what that looks like. The guarantee under test is unchanged: this
  // field is the one Tab reaches, and it takes the value.
  await dialog.getByLabel("project path").fill("C:/work/new-thing");
  await expect(dialog.getByLabel("project path")).toHaveValue("C:/work/new-thing");

  // Cancelling puts the user back where they came from, not on <body>.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // ... and so does a successful submit.
  await trigger.click();
  await page.getByRole("menuitem", { name: "add project" }).click();
  await page.getByRole("dialog").getByLabel("project path").fill("C:/work/new-thing");
  await page.getByRole("dialog").getByRole("button", { name: "Add", exact: true }).click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(trigger).toBeFocused();
  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "project.add", machineId: "machine-studio", path: "C:/work/new-thing" }),
    ]),
  );
});

/**
 * Connect, in the whole app, in a relay workspace: **which transport it builds**.
 *
 * `ConnectionBar` called `controller.connect()` - the *local* dial - from every context, so this
 * press opened a socket to `daemonUrl` and let the relay pool go (local-mode UX spec §7.2). The
 * transport badge is what tells the two apart: the relay pool reports `Relay`, and the old
 * behaviour could only ever produce `Direct` - or, with nothing listening on the daemon port, a
 * connection failure.
 *
 * The claim is deliberately about the *choice of transport*, not about reaching a relay: no
 * scenario page has one to reach, the seeded roster is offline so the pool dials no machine, and
 * a test that waited on a real relay handshake would be a network test. Whether the pool can talk
 * to a relay is `@cadre/transport`'s own suite.
 */
test("Connect in a relay workspace builds the relay transport, not a local socket", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  await expect(page.getByRole("status", { name: "daemon connection" })).toHaveText("Disconnected");

  await page.getByRole("button", { name: "Connect" }).click();

  await expect(page.getByRole("status", { name: "daemon connection" })).toHaveText("Connected");
  await expect(page.getByLabel("transport", { exact: true })).toContainText("Relay");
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
