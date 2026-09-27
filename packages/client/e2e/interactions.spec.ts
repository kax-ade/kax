import { expect, test } from "./_fixtures.js";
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

/**
 * Dropping a file, in a browser that has a real drag-and-drop implementation.
 *
 * jsdom has neither `DataTransfer` nor `DragEvent`, so the unit tests dispatch a hand-built event
 * with the one field the library reads defined onto it - which proves the wiring and cannot prove
 * that a real drag reaches it. This does: the transfer is built in the page, kept as a handle
 * across two evaluations so the same object carries both events, and dispatched as the events
 * Chromium itself would send.
 *
 * Tauri's native drag-drop is off (`dragDropEnabled: false`, set in 277a4986 because it suppressed
 * in-webview HTML5 DnD and broke the dockview tab drag), so this HTML5 path is the only one there
 * is in the desktop app as well as in browser mode.
 */
test("dropping a file onto the composer stages it as an attachment", async ({ page }) => {
  await gotoScenario(page, "session-transcript");

  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["a log line\n"], "cadred.log", { type: "text/plain" }));
    return data;
  });

  const fire = (kind: string) =>
    page.evaluate(
      ({ kind, data }) => {
        const field = document.querySelector("textarea[aria-label='Message']");
        if (field === null) throw new Error("the composer has no message field");
        field.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: data }));
      },
      { kind, data: transfer },
    );

  // Held over the composer: the zone says so, which is the only feedback there is that letting go
  // will do anything at all.
  await fire("dragenter");
  await expect(page.locator("[data-dragging='true']")).toBeVisible();

  await fire("drop");
  await expect(page.getByText("cadred.log")).toBeVisible();
  await expect(page.locator("[data-dragging='true']")).toHaveCount(0);
});

test("opens settings from the rail and changes theme mode", async ({ page }) => {
  await gotoScenario(page, "connected-empty");

  await page.getByRole("button", { name: "open settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  // Connection is the section the dialog opens on; Appearance is a click away.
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

// The rail's `+` is the only relay entry point now that the footer "Sign in" is gone, so the
// dismissible-modal-over-a-live-shell behaviour that button owned is this one's to keep.
test("the rail's add button opens a dismissible workspace dialog without hiding the shell", async ({ page }) => {
  await gotoScenario(page, "local-boot");
  await expect(page.getByRole("dialog", { name: "Add a workspace" })).toHaveCount(0);

  await page.getByRole("button", { name: "add workspace" }).click();

  const dialog = page.getByRole("dialog", { name: "Add a workspace" });
  await expect(dialog).toBeVisible();
  // On no server, so the one thing on offer is joining one -- the dialog leads somewhere rather
  // than presenting an empty pair of panes.
  await expect(dialog.getByRole("button", { name: /join a server/i })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Add a workspace" })).toHaveCount(0);
  // The shell is still behind the dismissed dialog, not blanked.
  await expect(page.getByLabel("chats", { exact: true })).toBeVisible();
});

/*
  Merge and discard were briefly reachable a second way, from the Explorer context menu on the root
  that *is* the worktree. The file tree is deleted (`workbench/views.tsx`) and that menu with it, so
  what this test drove no longer exists. Neither action was lost: `SessionHeader` has offered both
  on a session with a worktree all along, under the same guards.
*/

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

/**
 * The scenario starts the daemon itself before this runs, which is still the honest setup even though
 * the right no longer depends on it: a panel that started the daemon is the ordinary case.
 */
test("Stop reaches the engine for a daemon this app started", async ({ page }) => {
  await gotoScenario(page, "daemon-app-started");
  await page.getByLabel("stop daemon").click();
  await expect
    .poll(async () => (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).includes("stop"))
    .toBe(true);
  await expect(page.getByLabel("daemon state")).toContainText("stopped");
});

/**
 * **The dead end this replaced.** A daemon that outlives the app is adopted by the next one, and the
 * app used to offer no Stop for it at all - so the daemon the app itself left running could never be
 * stopped from the app again, and the panel said "stop it there" about a terminal that had long since
 * closed.
 *
 * D3's adopt-never-kill rule is withdrawn: `cadre daemon stop` has always stopped any daemon whose
 * token it can read, and the app reads the same token as the same user. `foreground` is the strongest
 * case for the old rule - a terminal really is watching that one - so it is the case asserted here:
 * if Stop is offered for this, it is offered for every adopted daemon.
 */
test("an adopted daemon can be stopped, and says where it came from", async ({ page }) => {
  await gotoScenario(page, "daemon-adopted-foreground");

  // The origin is still named - the note is information now, not an instruction to go elsewhere.
  await expect(page.getByLabel("daemon origin")).toContainText("cadre up");
  await expect(page.getByLabel("daemon origin")).not.toContainText("stop it there");

  await page.getByLabel("stop daemon").click();
  await expect
    .poll(async () => (await page.evaluate(() => window.__cadreDaemonCalls ?? [])).includes("stop"))
    .toBe(true);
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

/*
  The rail no longer toggles a section - every icon in it is a workspace - and there is no second
  section left to toggle to, so what this test used to drive is gone twice over. What replaced the
  claim is `workbench.spec.ts`'s "the sidebar is a single Chats section", which asserts the state
  the toggle used to move between ever having only one destination.
*/

/**
 * The selector at the top of the sidebar, doing the one thing it is for.
 *
 * This was `choosing a project re-scopes the chat list`, and the subject has **swapped axes** rather
 * than gone away (design 2026-09-12): the box selects a machine now, a project is a group heading
 * below it, and `selectionMemory` gained a per-workspace `machines` record beside the `projects` one
 * it is modelled on. Every claim the original made still has something to say - the list re-scopes,
 * the trigger names what it moved to, the choice survives a reload - so all three are kept and
 * re-pointed at the axis that now carries them.
 *
 * `^open session ` anchors on the row itself: every row also carries a "more actions for ..." menu
 * trigger whose name contains the same title, so a bare title regex matches twice per row.
 */
test("choosing a machine re-scopes the chat list and persists the selection", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const chats = page.getByRole("region", { name: "chats" });
  const studioRow = /^open session .*Fix the transport race/;
  const laptopRow = /^open session .*Port the CLI smoke test/;
  await expect(chats.getByRole("button", { name: studioRow })).toBeVisible();
  await expect(chats.getByRole("button", { name: laptopRow })).toHaveCount(0);

  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitemradio", { name: "show Travel Laptop" }).click();

  // The switcher is one line and it is the machine it moved to. The workspace shares that line's own
  // tooltip, which is the only place it is shown.
  const trigger = page.getByLabel("Switch machine");
  await expect(trigger).toContainText("Travel Laptop");
  await expect(chats.getByRole("button", { name: laptopRow })).toBeVisible();
  await expect(chats.getByRole("button", { name: studioRow })).toHaveCount(0);
  // Persisted against the scope it was chosen in - `"local\n"` here, a context id and a workspace
  // id joined - rather than as one ungrouped key that could not say which workspace it belonged to.
  const persisted = await page.evaluate(
    () => JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").selectionMemory?.machines,
  );
  expect(persisted).toEqual({ "local\n": "machine-laptop" });
});

// Radix restores focus as the dropdown closes, and the item it would restore to is unmounted in
// the same tick - the documented way to strand focus on <body> behind a modal. Every focus
// assertion below names the element it expects, and the path is reached by keyboard alone, so
// nothing here can pass because the test itself clicked into the right place.
test("Add project in the switcher opens a usable dialog and sends project.add", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  // The machine switcher: a project is added *to a machine*, so this is the control that names one.
  const trigger = page.getByLabel("Switch machine");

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
 * The retired `ConnectionBar` called `controller.connect()` - the *local* dial - from every context,
 * so this press opened a socket to `daemonUrl` and let the relay pool go (local-mode UX spec §7.2). The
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
  // The pair lives in the Connection section of the workspace settings page now, reached the way a
  // user reaches it: through the sidebar dropdown at the top of the list - which names the machine
  // since 2026-09-12 and carries the workspace rows that had nowhere else to go. No section nav to
  // press on the way - the page stacks all of its sections at once.
  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitem", { name: "workspace settings" }).click();
  await expect(page.getByRole("status", { name: "connection state" })).toHaveText("Disconnected");

  /*
   * Scoped to the Connection section. The page stacks Machines below it, and a machine row offers a
   * Connect of its own - two buttons with the same name, which the section nav used to keep apart by
   * showing only one of them at a time. The transport claim below is about the workspace-level one.
   */
  await page
    .locator("[data-workspace-section='connection']")
    .getByRole("button", { name: "Connect", exact: true })
    .click();

  await expect(page.getByRole("status", { name: "connection state" })).toHaveText("Connected");
  await expect(page.getByLabel("transport", { exact: true })).toContainText("Relay");
});

test("renaming a session from its row's menu sends session.rename", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  await page.getByRole("button", { name: "more actions for Fix the transport race" }).click();
  await page.getByRole("menuitem", { name: "rename session Fix the transport race" }).click();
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

/**
 * The other way in, in a real browser: a double-click on the title opens the same editor.
 *
 * Worth an e2e rather than only the jsdom case, because the gesture competes with the row's own
 * click - the first of the two opens the session, and this asserts the second still lands on the
 * title rather than on whatever the open re-rendered underneath it.
 */
test("double-clicking a session title renames it in place", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  await page.getByText("Fix the transport race", { exact: true }).dblclick();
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
