/**
 * The views-mode gate.
 *
 * This phase's failures are **silent**. Forget `.monaco-workbench` on the host and
 * every part renders unstyled with no error; give a part slot no definite box and
 * it lays out at zero and stays there; deregister the file view without giving the
 * chat view a `singleViewPaneContainerTitle` and the sidebar is headed
 * "EXPLORER: PROJECTS". None of that throws, none of it fails a unit test, and a
 * screenshot only catches it if a human looks. So the contracts are asserted
 * here, as measurements.
 *
 * The second half is behaviour parity. `DockController`, `DockTab` and
 * `labels.ts` were deleted with their tests; the behaviours they owned - dirty
 * indication, close-confirm, back/forward, and "closing a tab must not end the
 * session" - are now VS Code's, and this is where they are re-asserted against
 * the real services rather than against a fake dock.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario, reloadWorkbench, reloadWorkbenchForRestore } from "./_ready";

const SAMPLE = "C:/work/cadre/packages/client/src/sample.ts";

/**
 * What the sidebar is called, which is the only handle the DOM offers.
 *
 * Worth stating, because the obvious guess is wrong: `registerCustomView` takes
 * an `id`, but the rendered `.pane` element carries no id attribute at all -
 * only a `data-keybinding-context` number. The title is the only stable handle,
 * and it is also what a user reads.
 *
 * It is read off the **container's** title bar rather than a pane header. Projects
 * is the container's only view now that the file tree is gone, and VS Code
 * merges a lone view into its container: the pane header keeps its element but
 * is given `display: none` (`paneview.css`, `.pane-header.hidden`), so it has no
 * box to measure and the title the user sees is the container's.
 */
const CHAT_PANE = "Projects";

/**
 * A session tab that **only the persisted layout** can bring back.
 *
 * Every restore assertion aimed at `session-editor` is vacuous, and measurably so:
 * `AppShell` re-opens the *active* session from its own effect on every boot, so
 * that tab is a live open rather than a restore. Replace the editor serializer's
 * `canSerialize()` with `return false` - session tabs then never persist at all -
 * and every such assertion stays green, including the `[data-cadre-session-pane]`
 * count, which the same live open satisfies.
 *
 * This id is nobody's active session and no scenario seeds it, so nothing on the
 * boot path can recreate it. After a reload it is on screen if and only if the
 * serializer wrote it and `deserializeSessionEditor` read it back. It does not
 * exist in the store either, which is deliberate: an unknown session contributes
 * no root, so it can be opened in the middle of a roots assertion without
 * changing what that assertion measures.
 */
const RESTORE_ONLY_SESSION = "session-restore-only";

/** Open {@link RESTORE_ONLY_SESSION} as an extra tab and wait for its pane. */
async function openRestoreOnlySession(page: Page): Promise<void> {
  await page.evaluate((id) => window.__cadreWorkbench!.panes.openSession(id), RESTORE_ONLY_SESSION);
  await expect(page.locator(`[data-cadre-session-pane][data-session-id='${RESTORE_ONLY_SESSION}']`)).toHaveCount(1);
}

/**
 * The assertion that a session tab came back from storage rather than from the boot.
 *
 * The tab is **selected**, not merely counted. An input the editor part cannot deserialize comes
 * back as an "unknown editor" placeholder that still carries the serialized label, so a label match
 * on its own would accept a registration that arrived too late to be used - which is the other half
 * of the failure this test exists for.
 */
async function expectRestoreOnlySession(page: Page): Promise<void> {
  const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
  expect(
    tabs.some((text) => text.includes(RESTORE_ONLY_SESSION)),
    `the restore-only session tab is missing from ${tabs} - is the editor serializer registered?`,
  ).toBe(true);
  await page.locator(".tabs-container .tab", { hasText: RESTORE_ONLY_SESSION }).click();
  await expect(page.locator(`[data-cadre-session-pane][data-session-id='${RESTORE_ONLY_SESSION}']`)).toHaveCount(1);
}

test.describe("layout contracts", () => {
  test("every mounted part has a non-zero box", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");

    for (const name of ["sidebar", "editor"]) {
      const part = page.locator(`[data-workbench-part="${name}"] .part`);
      await expect(part, `${name} part should be mounted`).toHaveCount(1);
      const box = await part.boundingBox();
      expect(box, `${name} part should have a box`).not.toBeNull();
      expect(box!.width, `${name} part width`).toBeGreaterThan(100);
      expect(box!.height, `${name} part height`).toBeGreaterThan(100);
    }
  });

  /**
   * The undocumented contract. `createPart` tags parts `part
   * monaco-workbench-part <role>` and every part stylesheet is scoped under
   * `.monaco-workbench`, which nothing in the library ever adds. Proving the
   * class is present is not enough - a stale bundle could have the class and no
   * stylesheet - so this checks that a rule which only exists *inside* that scope
   * actually resolved.
   */
  test("the .monaco-workbench scoping resolved", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");

    const host = page.locator("#workbench");
    await expect(host).toHaveClass(/monaco-workbench/);

    const resolved = await page.evaluate(() => {
      const part = document.querySelector<HTMLElement>("[data-workbench-part='sidebar'] .part");
      // The sidebar's own title bar, not a pane header: the lone Projects view is merged into
      // its container, and a merged view's header is `display: none` with a zero box.
      const title = document.querySelector<HTMLElement>(".part.sidebar > .composite.title");
      if (!part || !title) return null;
      return {
        // `.monaco-workbench .part { ... position: relative }` - unset without the scope.
        partPosition: getComputedStyle(part).position,
        // `.monaco-workbench .part > .title { height: 35px; display: flex }` (part.css). An
        // unscoped title area is a bare `<div>`: `block`, and as tall as its text.
        titleHeight: title.getBoundingClientRect().height,
        titleDisplay: getComputedStyle(title).display,
        insideWorkbench: Boolean(part.closest(".monaco-workbench")),
      };
    });

    expect(resolved).not.toBeNull();
    expect(resolved!.insideWorkbench).toBe(true);
    expect(resolved!.partPosition).not.toBe("static");
    expect(resolved!.titleDisplay).toBe("flex");
    expect(resolved!.titleHeight).toBeGreaterThan(10);
  });

  /**
   * The sidebar is one section, and the title bar says which.
   *
   * Both halves are silent failures. `views.tsx` deregisters
   * `workbench.explorer.fileView` on **every** re-registration - the explorer
   * contribution puts it back whenever the workspace folders change - so a guard
   * that only ran once would leave a file tree that reappears the first time a
   * root arrives, which no unit test can see.
   *
   * And a lone view is *merged* into its container: the container's title is what
   * the user reads, `alwaysUseContainerInfo: true` pins that to "Explorer"
   * (`explorerViewlet.js`), and `getTitle()` would render **"EXPLORER: PROJECTS"**
   * over a sidebar with no files in it. What prevents that is one field on the
   * registered descriptor, `singleViewPaneContainerTitle`, which nothing else
   * reads and nothing would report losing.
   */
  test("the sidebar is a single Projects section", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");

    const pane = page.locator(".part.sidebar .pane");
    await expect(pane, "the sidebar should hold exactly one pane").toHaveCount(1);
    const box = await pane.boundingBox();
    expect(box!.height, "the chat pane should fill the sidebar").toBeGreaterThan(100);

    // The file tree is not merely hidden - it is not registered. Same for the
    // "Open Folder" button the empty explorer view offers, which this app cannot
    // honour. (The pane *is* called Projects now, after the Codex app; the
    // retired Projects pane it would once have been confused with was a second
    // pane, which the count above already rules out.)
    await expect(page.locator(".explorer-folders-view")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /open folder|add folder/i })).toHaveCount(0);

    // Read off the h2 rather than the container, so the composite bar's own
    // labels cannot satisfy it, and matched exactly so "EXPLORER: PROJECTS" fails.
    await expect(page.locator(".part.sidebar .composite.title .title-label h2")).toHaveText(CHAT_PANE);
    // The chat list itself is on screen - a title with no body is the same dead
    // end as no sidebar at all.
    await expect(page.getByRole("region", { name: "chats" })).toBeVisible();
  });

  /**
   * The pane that is invisible until a user finds it.
   *
   * `ExplorerViewletViewsContribution` registers Open Editors into this container
   * unconditionally, `hideByDefault: true` - so it renders nothing, and every
   * assertion above passes with it sitting there. But it is
   * `canToggleVisibility: true`, which means the title bar's own menu can bring
   * it back, and a profile that ever switched it on has it on already. Then the
   * sidebar has two panes: headers return, the merged title reverts to
   * "EXPLORER", and a list duplicating the editor tabs sits under the chats.
   *
   * The menu is the surface, so the menu is where this looks. Asserting the menu
   * is open first - an assertion about entries in a menu that never opened is
   * one that cannot fail.
   */
  test("the sidebar's view menu offers no VS Code panes", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.locator(".part.sidebar .composite.title").click({ button: "right" });
    await expect(page.locator(".monaco-menu")).toBeVisible();

    await expect(
      page.getByRole("menuitemcheckbox", { name: /open editors/i }),
      "Open Editors can be switched on from the sidebar's view menu",
    ).toHaveCount(0);
    // By count as well as by name: an entry this does not know to look for is
    // still a pane the menu can add to the sidebar.
    const views = page.getByRole("menuitemcheckbox");
    await expect(views, "the view menu lists something other than Chats").toHaveCount(1);
    // And the one entry cannot be used to hide Chats - `canToggleVisibility:
    // false` reaching the menu as a disabled item is what stops a user emptying
    // a `hideIfEmpty` container and losing the menu along with it.
    await expect(views).toHaveAttribute("aria-disabled", "true");
    await expect(views).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
  });

  /**
   * The one upgrade that could arrive at a dead end.
   *
   * A user who hid Chats from the view menu on a build where it was toggleable
   * has that written into a profile memento, and it outlives the build that
   * allowed it. On this build the state is unreachable *and* unrecoverable:
   * `canToggleVisibility: false` makes `setVisible` a no-op, but the memento is
   * read back as `visibleGlobal = !isHidden` **without** consulting that flag,
   * and registration keeps an existing `visibleGlobal` rather than reapplying
   * `hideByDefault`. So the view registers hidden, the container is
   * `hideIfEmpty`, and the sidebar comes up empty - with its title bar, and
   * therefore the menu that is the only way back, gone with it.
   *
   * `views.tsx` repairs the memento in storage before registering. This is the
   * only assertion that can tell a working repair from a call that silently did
   * nothing, and it has to cross a reload: the fault is in what a *previous*
   * session left behind, so a single boot cannot express it.
   */
  test("a sidebar hidden by an older build comes back", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate(() => window.__cadreWorkbench!.hideChatsInMemento());

    // `reloadWorkbench` flushes storage first, so the write is on disk before the
    // navigation - otherwise this tests nothing and passes.
    await reloadWorkbench(page);

    await expect(page.locator(".part.sidebar .composite.title .title-label h2")).toHaveText(CHAT_PANE);
    await expect(page.getByRole("region", { name: "chats" })).toBeVisible();
    const pane = page.locator(".part.sidebar .pane");
    await expect(pane).toHaveCount(1);
    expect((await pane.boundingBox())!.height).toBeGreaterThan(100);
  });

  test("the session pane fills the editor part", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");

    const host = page.locator("[data-cadre-session-pane]");
    await expect(host).toHaveCount(1);
    const box = await host.boundingBox();
    expect(box!.width).toBeGreaterThan(200);
    expect(box!.height).toBeGreaterThan(200);
    // Real React content, rendered through the portal, not an empty div.
    await expect(page.getByPlaceholder("Type a message...")).toBeVisible();
  });

  /**
   * Where a session tab puts the caret, which nothing covered before this.
   *
   * The defect: `SessionEditorPane.focus()` used `querySelector("textarea, input, [tabindex]")`. A
   * selector list matches in **document order**, not selector order, so it returned
   * `SessionHeader`'s rename `<input>` - `SessionPanel`'s first child - and never reached the
   * composer, its last. `openSessionEditor` opens without `preserveFocus`, so this ran on every tab
   * activation: activate a tab, type, click away, and `onChange`/`onBlur` had silently committed
   * the message as the session's name.
   *
   * Asserted through the real pane API rather than by clicking a tab, so the test is about `focus()`
   * and not about which DOM node the tab bar happens to render.
   */
  test("activating a session tab focuses the composer, not the rename box", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-editor"));

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          return {
            tag: active?.tagName.toLowerCase() ?? null,
            placeholder: active?.getAttribute("placeholder"),
            label: active?.getAttribute("aria-label"),
          };
        }),
      )
      // The composer has a real accessible name now: the placeholder was it, and a placeholder is
      // gone the moment there is text in the field. `label: null` was only ever standing in for
      // "not the rename input", which `aria-label` states directly.
      .toEqual({ tag: "textarea", placeholder: "Type a message...", label: "Message" });

    // And the message really lands in the transcript rather than in the session's name.
    const before = await page.locator("input[aria-label='session name']").inputValue();
    await page.keyboard.type("what is the plan");
    await expect(page.getByPlaceholder("Type a message...")).toHaveValue("what is the plan");
    await expect(page.locator("input[aria-label='session name']")).toHaveValue(before);
  });
});

/**
 * Where the workspace's roots come from, and the constraint that makes multi-root
 * possible at all.
 *
 * There is no file tree to look at any more - `views.tsx` deregisters it - so
 * these are measured through `window.__cadreWorkbench.roots()` / `.folders()`,
 * which read `IWorkspaceContextService` itself. That is the state the tree only
 * ever rendered, and it is still the state that decides which files the
 * `cadre://` provider will open and which the decorations land on.
 *
 * VS Code has one workspace per page and only a `WorkbenchState.WORKSPACE` one
 * accepts folders afterwards: on a single-folder workspace `addFolders` routes
 * through `createAndEnterWorkspace` -> `enterWorkspace`, which monaco-vscode-api
 * marks `unsupported` and which would re-key the storage the editor layout
 * restores from even if it worked. So the app boots multi-root from the first
 * frame, against a **constant** workspace file, and roots are added, removed and
 * renamed inside it. The tab-restore test here is the one that matters: roots
 * moving must not cost the editor layout.
 *
 * The fixture is one registered project with two worktrees plus a session in a
 * directory no project claims, which is every case the design has to answer.
 *
 * It answers them **one project at a time**. The window is scoped to a single
 * project - the switcher selects it, the chat list is filtered by it - so a tree
 * holding every registered project's checkouts was showing four projects nobody
 * asked about beside a conversation list showing one. The unregistered directory
 * did not stop being reachable; it became a switcher entry of its own, which is
 * what `workbench-loose-session` selects.
 */
test.describe("project roots in the workspace", () => {
  const CADRE_ROOT = "cadre://machine-studio/c%3A/work/cadre";
  const WORKTREE_ROOT = "cadre://machine-studio/c%3A/work/cadre-sidebar";
  const SIDECAR_ROOT = "cadre://machine-studio/c%3A/work/sidecar";

  test("the selected project's worktrees are the roots, labelled project (ref)", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");

    // The primary checkout leads, whether or not anything is running in it, and
    // the sibling worktree is beside it rather than nested: VS Code roots are
    // flat, and `~/.cadre/worktrees` is outside the project directory anyway.
    // The names are asserted, not just the URIs: two folders whose basenames differ only
    // by a suffix are indistinguishable without them, and `name` is what any surface that
    // labels a folder - quick open, the editor's breadcrumb - reads.
    expect(await page.evaluate(() => window.__cadreWorkbench!.folders())).toEqual([
      { uri: CADRE_ROOT, name: "cadre (main)" },
      { uri: WORKTREE_ROOT, name: "cadre (feat/sidebar)" },
    ]);
  });

  /**
   * The defect: a session is running in `C:/work/sidecar`, which belongs to no
   * project and is its own switcher entry - so while `cadre` is selected, the
   * workspace must not carry it.
   */
  test("a directory belonging to another entry is not a root of the selected project", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");

    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).not.toContain(SIDECAR_ROOT);
    // ...and its files are still *readable*, because a chat in it can open one. Scoping
    // fewer folders than we can read is the deliberate asymmetry; reading fewer than we
    // scope would be the bug.
    await page.evaluate(() => window.__cadreWorkbench!.openFile("C:/work/sidecar/notes.md"));
    await expect
      .poll(async () => (await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.resource)
      .toContain("notes.md");
  });

  /**
   * What opening a session does to the roots: **nothing**. The session's directory
   * is already inside a root of the selected project, and the rule is that roots
   * follow the project rather than the session - otherwise every chat opened would
   * edit the folder list.
   *
   * This used to also assert that the directory was *revealed* in the tree. There
   * is no tree, and `revealInExplorer` went with it; what is left is the half that
   * was always the design.
   */
  test("opening a session does not add a root", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    const before = await page.evaluate(() => window.__cadreWorkbench!.roots());
    expect(before).toEqual([CADRE_ROOT, WORKTREE_ROOT]);

    // Opened through the pane API rather than the chat row: driving the row would
    // test the chat list on the way here. The session runs in the project's *other*
    // worktree, which is a root already in the workspace.
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-worktree"));
    await expect(page.locator("[data-cadre-session-pane][data-session-id='session-worktree']")).toHaveCount(1);

    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual(before);
  });

  /**
   * The churn this redesign exists to stop. Sessions come and go constantly, and
   * under the old rule each arrival and departure edited the folder list.
   */
  test("sessions coming and going inside a project do not move the roots", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    const before = await page.evaluate(() => window.__cadreWorkbench!.roots());

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        sessions: [
          { sessionId: "a", cwd: "C:/work/cadre/packages/client", machineId: "machine-studio" },
          { sessionId: "b", cwd: "C:/work/cadre-sidebar", machineId: "machine-studio" },
        ],
      }),
    );
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual(before);

    await page.evaluate(() => window.__cadreWorkbench!.setWorkspace({ sessions: [] }));
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual(before);
  });

  /**
   * The decision this design had to make explicitly: a session whose cwd is under
   * no project **becomes its own root**. Dropping it would leave the workspace
   * with no root covering the checkout the user is looking at - and that is the
   * normal state of a machine whose sessions were all discovered on disk rather
   * than registered.
   */
  test("a session outside every project root becomes a root of its own", async ({ page }) => {
    // The same store as `workbench-multi-root`, with the unregistered directory
    // selected in the switcher instead of the project. The root is derived by the
    // same `explorerScope`/`explorerRoots` the app runs, from a store the scenario
    // seeded - so this is the real rule, not a hand-written list.
    await gotoScenario(page, "workbench-loose-session");
    expect(await page.evaluate(() => window.__cadreWorkbench!.folders())).toEqual([
      { uri: SIDECAR_ROOT, name: "sidecar" },
    ]);

    // And its files are actually reachable, which is the whole reason it is a root:
    // a session whose files the workbench refuses to open is the outcome this rejected.
    await page.evaluate(() => window.__cadreWorkbench!.openFile("C:/work/sidecar/notes.md"));
    await expect
      .poll(async () => (await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.resource)
      .toContain("notes.md");
  });

  /**
   * The scope moving is the *point* of the change, so it is asserted through the
   * control a user actually has: the project switcher.
   *
   * Both directions matter. Selecting the unregistered directory has to take the
   * project's worktrees away, and coming back has to bring them back - a workspace
   * that only ever accumulates would look correct on the first switch and wrong
   * from the second onwards.
   */
  test("switching project re-scopes the roots in both directions", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([CADRE_ROOT, WORKTREE_ROOT]);

    await selectProject(page, "sidecar");
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([SIDECAR_ROOT]);

    await selectProject(page, "cadre");
    await expect
      .poll(() => page.evaluate(() => window.__cadreWorkbench!.roots()))
      .toEqual([CADRE_ROOT, WORKTREE_ROOT]);
  });

  /**
   * The trade this migration was told not to make, re-checked against the one
   * thing that now edits the folder list on a user gesture.
   *
   * Roots are added and removed *inside* a workspace whose identity is a constant
   * (`WORKSPACE_CONFIG_URI`), so re-scoping cannot touch the storage the editor
   * part restores tabs from. Change that constant instead and every user's layout
   * is orphaned silently, in the shape of "the app opened with no tabs" - which is
   * exactly what this reload would catch.
   */
  test("tabs still restore after a project switch", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

    await selectProject(page, "sidecar");
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([SIDECAR_ROOT]);

    // See RESTORE_ONLY_SESSION: `session-editor` alone would prove nothing here.
    await openRestoreOnlySession(page);

    await reloadWorkbench(page);

    const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(tabs.some((text) => text.includes("sample.ts")), `file tab missing from ${tabs}`).toBe(true);
    await expectRestoreOnlySession(page);
  });

  /**
   * Removal is the half that is easy to skip and easy to get wrong: a root left
   * behind after its project is removed is a tree the user cannot explain and
   * whose files may no longer be readable.
   */
  test("a root leaves when its project does, and comes back", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [{ machineId: "machine-studio", path: "C:/work/cadre", label: "cadre (main)" }],
      }),
    );
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([CADRE_ROOT]);

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [
          { machineId: "machine-studio", path: "C:/work/cadre", label: "cadre (main)" },
          { machineId: "machine-studio", path: "C:/work/cadre-sidebar", label: "cadre (feat/sidebar)" },
        ],
      }),
    );
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([CADRE_ROOT, WORKTREE_ROOT]);
  });

  /**
   * A root that arrives late still lands in its place.
   *
   * `addFolders` has no index and always appends, so without an indexed insert a
   * worktree list arriving after another project was registered would put
   * `cadre (feat/sidebar)` at the bottom of the tree, nowhere near the
   * `cadre (main)` it is meant to read as a sibling of - and nothing recomputes
   * the order afterwards, so it would stay there.
   */
  test("a root added later is inserted at its place, not appended", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [
          { machineId: "machine-studio", path: "C:/work/cadre", label: "cadre (main)" },
          { machineId: "machine-studio", path: "C:/work/sidecar", label: "sidecar" },
        ],
      }),
    );

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [
          { machineId: "machine-studio", path: "C:/work/cadre", label: "cadre (main)" },
          { machineId: "machine-studio", path: "C:/work/cadre-sidebar", label: "cadre (feat/sidebar)" },
          { machineId: "machine-studio", path: "C:/work/sidecar", label: "sidecar" },
        ],
      }),
    );

    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([
      CADRE_ROOT,
      WORKTREE_ROOT,
      SIDECAR_ROOT,
    ]);
  });

  /**
   * The rename nobody would think to test, and the one that happens on every cold
   * start: `project.list.result` arrives first and the root is called `cadre`,
   * then `worktree.list.result` lands and it has to become `cadre (main)`.
   *
   * `WorkspaceService.doUpdateFolders` skips any folder whose URI it already
   * holds, so a plain `addFolders` here is a silent no-op and the stale label
   * would never be corrected.
   */
  test("a root is relabelled in place when its worktree list arrives", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [
          { machineId: "machine-studio", path: "C:/work/cadre", label: "cadre" },
          { machineId: "machine-studio", path: "C:/work/sidecar", label: "sidecar" },
        ],
      }),
    );
    expect(await page.evaluate(() => window.__cadreWorkbench!.folders())).toEqual([
      { uri: CADRE_ROOT, name: "cadre" },
      { uri: SIDECAR_ROOT, name: "sidecar" },
    ]);

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [
          { machineId: "machine-studio", path: "C:/work/cadre", label: "cadre (main)" },
          { machineId: "machine-studio", path: "C:/work/sidecar", label: "sidecar" },
        ],
      }),
    );
    // Renamed, and still first: the relabel is an in-place replacement, not a
    // remove-and-append that would shuffle the folder list under the user.
    expect(await page.evaluate(() => window.__cadreWorkbench!.folders())).toEqual([
      { uri: CADRE_ROOT, name: "cadre (main)" },
      { uri: SIDECAR_ROOT, name: "sidecar" },
    ]);
  });

  /**
   * The transition the real app actually makes on every cold start.
   *
   * `initialize()` runs before `bootConnect`, so the workspace is created with
   * **zero** folders and gains its first one later. A workbench that could only
   * hold roots it was born with would address no files for the whole session -
   * and would look completely fine in every fixture that seeds the store first,
   * which is all of them.
   *
   * Zero is the state worth driving through rather than merely starting from:
   * `updateFolders` removing the last folder is the call that can take a
   * multi-root workspace somewhere it cannot come back from.
   */
  test("roots survive the workspace emptying and refilling", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([CADRE_ROOT, WORKTREE_ROOT]);

    /**
     * Both transitions are also what re-arms VS Code's own views, so the sidebar
     * is checked on either side of them.
     *
     * `ExplorerViewletViewsContribution.registerViews()` runs on every
     * `onDidChangeWorkspaceFolders`, registering the placeholder when the folder
     * count reaches zero and the file tree when it rises above it - the two
     * moments a one-shot deregistration would let a pane back in. Nothing else in
     * this file drives that transition, so without these the guard could be a
     * single call at startup and every test would still be green.
     */
    const sidebar = page.locator(".part.sidebar .pane");
    await expect(sidebar, "the sidebar should start as one pane").toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.setWorkspace({ roots: [], sessions: [] }));
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([]);
    // The sidebar is untouched by the workspace being empty - which is the whole
    // point of the chat view being the container's permanent, only view.
    await expect(page.getByRole("region", { name: "chats" })).toBeVisible();
    await expect(sidebar, "the empty-explorer placeholder came back").toHaveCount(1);

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [{ machineId: "machine-studio", path: "C:/work/cadre", label: "cadre (main)" }],
      }),
    );
    expect(await page.evaluate(() => window.__cadreWorkbench!.folders())).toEqual([
      { uri: CADRE_ROOT, name: "cadre (main)" },
    ]);
    await expect(sidebar, "the file tree came back with the first root").toHaveCount(1);
    await expect(page.locator(".explorer-folders-view")).toHaveCount(0);
  });

  /**
   * The trade this migration was told not to make: roots moving must not cost the
   * tab restore. Roots are edited *inside* a workspace whose identity is a
   * constant, so the storage scope the editor layout restores from never moves -
   * this reloads after adding, removing **and relabelling** roots and expects both
   * tabs back.
   */
  test("tabs still restore after roots have been added, removed and relabelled", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

    await page.evaluate(() =>
      window.__cadreWorkbench!.setWorkspace({
        roots: [{ machineId: "machine-studio", path: "C:/work/cadre", label: "cadre" }],
        sessions: [],
      }),
    );
    expect(await page.evaluate(() => window.__cadreWorkbench!.folders())).toEqual([
      { uri: CADRE_ROOT, name: "cadre" },
    ]);

    // See RESTORE_ONLY_SESSION: `session-editor` alone would prove nothing here.
    await openRestoreOnlySession(page);

    await reloadWorkbench(page);

    const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(tabs.some((text) => text.includes("sample.ts")), `file tab missing from ${tabs}`).toBe(true);
    await expectRestoreOnlySession(page);
    // And the roots are back, rebuilt from the store rather than from a stale
    // workspace file: the config lives in an in-memory provider on purpose.
    expect(await page.evaluate(() => window.__cadreWorkbench!.roots())).toEqual([CADRE_ROOT, WORKTREE_ROOT]);
  });

});

/**
 * Change the window's project through the switcher, the way a user does.
 *
 * Driven through the real control rather than `setActiveProjectKey`, because the
 * claim under test is that the *user gesture* re-scopes the roots - and the
 * switcher, the chat list and the workspace reading one selection is the whole
 * design. Radix opens its menu on `pointerdown`, which Playwright's `click`
 * dispatches.
 */
/**
 * Put the window in a project, **the only way a user now can**: focus a session that belongs to it.
 *
 * There is no project selector any more. The scope chain is machine-then-project, and the active
 * project is derived from whichever session tab has focus -- so "switch project" is not a control
 * you press, it is a consequence of opening a conversation somewhere else. Driving it through the
 * row is therefore not a workaround for a missing button; it *is* the gesture, and a test that
 * poked the store instead would no longer be testing what a reader can do.
 *
 * The group carries the project's name (`role="group"`), so this addresses the rows under one
 * heading rather than relying on DOM adjacency between an `h3` and the list after it.
 */
async function selectProject(page: Page, name: string): Promise<void> {
  await page.getByRole("group", { name, exact: true })
    .getByRole("button", { name: /^open session / }).first().click();
}

test.describe("behaviour parity with the deleted dock", () => {
  /**
   * Replaces `DockTab`'s dirty dot. The mechanism is
   * `SimpleEditorInput.setDirty()` / `onDidChangeDirty`, and the *visible*
   * consequence is VS Code's unsaved marker on the tab - which is why this
   * asserts the class rather than the getter.
   */
  test("a dirty session input marks its tab unsaved", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await expect(page.locator(".tab.dirty")).toHaveCount(0);

    await page.evaluate(() => window.__cadreWorkbench!.panes.setSessionDirty("session-editor", true));

    await expect(page.locator(".tab.dirty")).toHaveCount(1);
    expect(await page.evaluate(() => window.__cadreWorkbench!.panes.isSessionDirty("session-editor"))).toBe(true);

    await page.evaluate(() => window.__cadreWorkbench!.panes.setSessionDirty("session-editor", false));
    await expect(page.locator(".tab.dirty")).toHaveCount(0);
  });

  /**
   * An edited *file* must be dirty too. `files.autoSave` defaults to
   * `afterDelay` in monaco-vscode-api, and VS Code hides the unsaved marker on an
   * input that `isSaving()` - so with the default there is no dirty indication
   * and no close-confirm anywhere in the app. `services.ts` sets it to `off`;
   * this is what fails if that ever regresses.
   */
  test("an edited file is dirty, because autosave is off", async ({ page }) => {
    await gotoScenario(page, "editor-dirty-tab");

    const active = await page.evaluate(() => window.__cadreWorkbench!.activeEditor());
    expect(active?.resource).toContain("sample.ts");
    expect(active?.dirty).toBe(true);
    await expect(page.locator(".tab.dirty")).toHaveCount(1);
  });

  /**
   * Replaces `DockTab`'s bare `window.confirm`. `IEditorCloseHandler.confirm()`
   * is consulted only when `showConfirm()` says so, which for a session means
   * "only when it was marked dirty" - closing a clean session tab must not
   * interrogate the user about an agent that is simply still running.
   */
  test("closing a clean session tab asks nothing and closes", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });

    await page.evaluate(() => window.__cadreWorkbench!.panes.closeSession("session-editor"));

    await expect(page.locator(".tabs-container .tab")).toHaveCount(0);
    expect(dialogs).toBe(0);
  });

  /**
   * The decision this migration had to make explicitly: **closing a session tab
   * does not end the session.** The tab goes; the session stays in the chat list,
   * still running, and reopening it is one click. Nothing on the close path
   * reaches an end/kill command.
   */
  test("closing a session tab leaves the session running and reopenable", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.panes.closeSession("session-editor"));
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(0);

    // The mock transport records every command the controller sent.
    const sent = await page.evaluate(() =>
      (window.__cadreScenario?.sent ?? []).map((message: { type?: string }) => message.type ?? ""),
    );
    expect(sent.filter((type: string) => /end|stop|kill|terminate/i.test(type))).toEqual([]);

    // Still listed, and still openable.
    await expect(page.getByRole("button", { name: /open session/i }).first()).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-editor"));
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
  });

  /**
   * Replaces `DockController.back()`/`forward()`. The semantics differ and the
   * difference is documented in `src/workbench/history.ts`: `IHistoryService` is
   * position-granular, ours was panel-granular. What has to survive is that the
   * shortcut moves between the things the user was looking at.
   */
  test("back and forward move between editors", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
    expect((await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.resource).toContain("sample.ts");

    await page.evaluate(() => window.__cadreWorkbench!.back());
    await expect
      .poll(async () => (await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.typeId)
      .toBe("cadre.sessionEditor");

    await page.evaluate(() => window.__cadreWorkbench!.forward());
    await expect
      .poll(async () => (await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.resource)
      .toContain("sample.ts");
  });
});

/**
 * Ctrl+Shift+T, which was inert on session tabs until they had a resource.
 *
 * `IHistoryService` only records a close when `EditorInput.toUntyped()` returns
 * something, and `SimpleEditorInput.toUntyped()` returns `undefined` without a
 * `resource` - so the failure was silent in both directions: nothing recorded,
 * nothing reopened, no error. The fix is an identity-only `cadre-session:` URI
 * plus an editor resolver confined to that scheme, and the thing to prove is that
 * the resolver stays confined: a reopened **file** must still come back as a file.
 */
test.describe("reopen closed editor", () => {
  test("a closed session tab comes back as a session", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await expect(page.locator("[data-cadre-session-pane][data-session-id='session-editor']")).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.panes.closeSession("session-editor"));
    await expect(page.locator(".tabs-container .tab")).toHaveCount(0);

    await page.evaluate(() => window.__cadreWorkbench!.reopenClosed());

    await expect(page.locator("[data-cadre-session-pane][data-session-id='session-editor']")).toHaveCount(1);
    const active = await page.evaluate(() => window.__cadreWorkbench!.activeEditor());
    expect(active?.typeId).toBe("cadre.sessionEditor");
    // The resource names the **session and nothing else**. It used to carry the view kind
    // (`cadre-session:/chat/session-editor`) because a session was open as several tabs at once and
    // a resource is an editor's identity; with the views collapsed into one tab, a kind in the URI
    // would re-create that duplicate one layer down.
    expect(active?.resource).toBe("cadre-session:/session-editor");
  });

  /**
   * **Chat, terminal and diff are one tab, and reopening it brings back the session.**
   *
   * Two tests lived here - "a closed diff tab comes back as a diff, not as the transcript" and the
   * same for a terminal - because tabs were keyed by `(session, kind)` and a resolver that read the
   * kind off anything but the resource would have reopened the wrong one. That hazard is gone with
   * the second tab: one session is one editor, the view is pane state, and asking for another view
   * of a session that is already open focuses the tab it is already in.
   */
  test("asking for another view of an open session focuses its tab instead of opening a second", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await expect(page.locator(".tabs-container .tab")).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-editor", "diff"));
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-editor", "terminal"));

    // Still one tab. Before this change each of those calls added one, and the user was left with
    // three tabs called the same thing for one conversation.
    await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
    const active = await page.evaluate(() => window.__cadreWorkbench!.activeEditor());
    expect(active?.resource).toBe("cadre-session:/session-editor");
  });

  /**
   * ...and **opening anything else still opens its own tab**, which is the half that must not go
   * with it. Only the duplicate tab for *one* session was collapsed.
   */
  test("a second session, and a file, each still get their own tab", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await expect(page.locator(".tabs-container .tab")).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-other"));
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(3);
  });

  /**
   * The scheme confinement. `globMatchesResource` matches the **basename** unless
   * the pattern contains a `/`; a pattern without one would have claimed every
   * resource in the app and opened `sample.ts` as a session pane.
   */
  test("a closed file tab still comes back as a file", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await expect(page.locator(".tabs-container .tab")).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.reopenClosed());

    await expect
      .poll(async () => (await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.resource)
      .toContain("sample.ts");
    expect((await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.typeId).not.toBe(
      "cadre.sessionEditor",
    );
  });
});

/**
 * The regression `storage-service-override` alone does **not** fix.
 *
 * Durable storage only preserves what the editor part can *serialize*. Without a
 * stable `typeId`, a working `matches()` and a registered editor serializer, file
 * tabs restore and session tabs quietly do not - partial success that survives a
 * casual restart test, because the half that works is the half you look at first.
 */
test.describe("restart persistence", () => {
  test("file and session tabs both come back after a reload", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
    // See RESTORE_ONLY_SESSION: `session-editor` alone would prove nothing here, and
    // neither would the `[data-cadre-session-pane]` count below - the boot's own
    // live open satisfies both.
    await openRestoreOnlySession(page);

    await reloadWorkbench(page);

    const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(tabs.some((text) => text.includes("sample.ts")), `file tab missing from ${tabs}`).toBe(true);
    await expectRestoreOnlySession(page);
  });

  /**
   * A session that no longer exists still restores, deliberately: at restore time
   * the daemon has not answered yet, so "unknown" and "gone" are
   * indistinguishable, and dropping the tab would look like data loss the user
   * cannot undo. `SessionPanel` renders its own "no longer available" state once
   * the connection proves it is gone.
   */
  test("a session that no longer exists restores as a tab that explains itself", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-that-vanished"));
    await expect(page.locator("[data-session-id='session-that-vanished']")).toHaveCount(1);

    await reloadWorkbench(page);

    const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(tabs.some((text) => text.includes("session-that-vanished"))).toBe(true);

    // Restored, but not active - `AppShell` re-opens the *live* session on boot.
    // Selecting the dead one is what a user would do, and the pane explains
    // itself rather than showing an empty editor or an "unknown editor" stub.
    await page.locator(".tabs-container .tab", { hasText: "session-that-vanished" }).click();
    await expect(page.getByLabel("session unavailable")).toBeVisible();
  });

  /**
   * A tab left **on the terminal view** comes back on it, which is where the serializer's version
   * rule bites.
   *
   * The payload gained a `kind` at `v: 2` and the version is deliberately **not** bumped again: an
   * unknown *kind* at a known version is declined by the same branch an unknown version is, so a
   * downgrade drops one tab instead of the whole layout. Bumping to `v: 3` would instead have every
   * existing `v: 2` tab silently deleted on upgrade - a defect this repo has shipped once and the
   * reason `deserializeSessionEditor` migrates rather than rejects.
   *
   * `kind` is no longer identity, but it is still persisted for exactly this: a reader who left a
   * session showing its terminal should find it showing its terminal. The tab label no longer says
   * "(terminal)" - there is only one tab per session now, so a suffix would decorate the name with
   * something that changes under the reader every time they switch view - so the assertion is on
   * the *pane*, which is where the fact lives.
   */
  test("a tab left on the terminal view restores on the terminal view", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-editor", "terminal"));
    await expect(page.locator("[data-cadre-session-pane][data-session-kind='terminal']")).toHaveCount(1);

    // `ForRestore`, not an ordinary reload: the boot re-opens its own fixture, so a dropped tab would
    // be recreated a moment later and the test would pass either way.
    await reloadWorkbenchForRestore(page);

    await expect(page.locator("[data-cadre-session-pane][data-session-kind='terminal']")).toHaveCount(1);
  });

  /**
   * A **draft** tab is the one editor deliberately not remembered.
   *
   * The greeting is a surface someone asks for, and a restored draft tab put it in the editor area
   * at boot with nothing selected -- for a draft that had since been sent, too, because the pane
   * re-mints an empty one when the tab comes back holding nothing. Nothing is lost: a draft with a
   * folder chosen is persisted in the settings document and keeps its row under its machine, so it
   * is one click away rather than unbidden.
   *
   * `canSerialize` is unit-tested in `panes.test.ts`; what only a real workbench can show is that
   * the serializer refusing is what the editor part actually obeys.
   */
  test("a draft tab does not come back after a reload", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("draft:machine-studio"));
    await expect(page.locator("[data-cadre-session-pane][data-session-id='draft:machine-studio']")).toHaveCount(1);

    /*
      Tabs rather than panes, because a group renders only the pane it is showing: the draft is the
      active editor, so the session's pane is already gone from the DOM and asserting on it would
      measure the wrong thing both before and after.
    */
    const before = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(before.some((text) => text.includes("New chat")), `draft tab missing from ${before}`).toBe(true);

    await reloadWorkbenchForRestore(page);

    const after = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(after.some((text) => text.includes("New chat")), `draft tab came back in ${after}`).toBe(false);
    // The control: a reload that dropped *everything* would satisfy the line above without the
    // serializer having decided anything.
    expect(after.some((text) => text.includes("session-editor")), `session tab missing from ${after}`).toBe(true);
  });
});

test.describe("pane lifecycle", () => {
  /**
   * `createEditor` runs once but panes are reused: the workbench hands a live
   * pane a different input rather than building a new one. Without the `setInput`
   * retarget the pane keeps showing the previous session - which looks like a
   * stale render, not a bug, and survives casual testing because the *first*
   * session is always right.
   */
  test("a reused pane follows its new input", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await expect(page.locator("[data-cadre-session-pane][data-session-id='session-editor']")).toHaveCount(1);

    // A second session in the same group reuses the same pane instance.
    await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-other"));

    await expect(page.locator("[data-cadre-session-pane][data-session-id='session-other']")).toHaveCount(1);
    const mounted = await page.evaluate(() => window.__cadreWorkbench!.mounted());
    // One pane, one entry: the registry is keyed by pane identity, so a reused
    // pane replaces its entry instead of accumulating one per session.
    expect(mounted).toEqual(["session-other"]);
  });

  test("closing every tab unregisters the pane", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");
    await page.evaluate(() => window.__cadreWorkbench!.panes.closeSession("session-editor"));

    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.mounted())).toEqual([]);
    // Nothing left behind in the DOM either - a portal into a detached host
    // would leave the node here with its React content still inside it.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(0);
  });
});

/**
 * The `.md` editor tab.
 *
 * The property that needs a real workbench is **routing**: opening a markdown file has to resolve
 * to our own pane rather than to Monaco, and the toggle has to *replace* that tab rather than open
 * a second one with the same name. Neither is observable from jsdom, and both fail silently -
 * a resolver that declines simply gives you the text editor, which looks like nothing happened.
 */
test.describe("markdown editor", () => {
  test("opening a .md file resolves to the rendered view", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");

    const pane = page.locator("[data-cadre-markdown-pane] [data-markdown-pane]");
    await expect(pane).toHaveCount(1);
    await expect(pane.locator("h1", { hasText: "Bundle budgets" })).toBeVisible();
    await expect(pane.locator("table tbody tr")).toHaveCount(2);
    // `.first()`: the fixture has two fences now, and a bare locator is a strict-mode violation.
    await expect(pane.locator("pre code").first()).toContainText("largestChunkMiB");
    // Rendered, so no text editor for this file and no markdown source on screen.
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
    await expect(pane.getByText("# Bundle budgets")).toHaveCount(0);
    // The tab is still the file's, named and closable like any other.
    await expect(page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" })).toHaveCount(1);
  });

  test("raw HTML in a file is shown, not rendered", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    const pane = page.locator("[data-cadre-markdown-pane] [data-markdown-pane]");
    await expect(pane.locator("aside")).toHaveCount(0);
    await expect(pane.getByText("<aside>", { exact: false })).toBeVisible();
  });

  test("Source replaces the tab in place, and the title action brings it back", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");

    await page.locator("[data-markdown-show-source]").click();

    // The text editor, on the same file, in the same one tab - not a second tab with one name.
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
    await expect(page.locator("[data-cadre-markdown-pane] [data-markdown-pane]")).toHaveCount(0);
    await expect(page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" })).toHaveCount(1);

    // Back again through the editor-title action - **clicked**, not executed as a command. It is
    // the only route that exists once the pane and its own switch are off screen, so a test that
    // drove the command instead would keep passing with no button on screen to press.
    await page.locator('[aria-label="Editor actions"]').getByLabel("Open Preview", { exact: true }).click();
    await expect(page.locator("[data-cadre-markdown-pane] [data-markdown-pane]")).toHaveCount(1);
    await expect(page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" })).toHaveCount(1);
  });

  test("the title-bar view-mode actions are offered for a markdown tab and not for a TypeScript one", async ({
    page,
  }) => {
    await gotoScenario(page, "editor-markdown");
    // The editor group's own toolbar, by its aria-label: `.title-actions` also matches the
    // Explorer's, which is earlier in the document and would make this pass for the wrong reason.
    const title = page.locator('[aria-label="Editor actions"]');
    // Rendered, so the way *out* is offered, next to the way to two columns.
    await expect(title.getByLabel("Open Source", { exact: true })).toHaveCount(1);
    await expect(title.getByLabel(/preview to the side/i)).toHaveCount(1);
    await expect(title.getByLabel("Open Preview", { exact: true })).toHaveCount(0);

    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("Sample module");
    await expect(title.getByLabel(/open (source|preview)/i)).toHaveCount(0);
  });

  test("a .ts file still opens as text", async ({ page }) => {
    await gotoScenario(page, "editor-file");
    await expect(page.locator(".monaco-editor")).toHaveCount(1);
    await expect(page.locator("[data-cadre-markdown-pane]")).toHaveCount(0);
  });

  /**
   * The restore path, on a boot that **opens nothing** - see
   * `reloadWorkbenchForRestore`. Reloading the ordinary way proves nothing here:
   * the scenario re-opens `BUDGETS.md` on its way up, so a tab the editor part
   * dropped is recreated a moment later and the assertion passes against a
   * layout that never restored. The serializer, and the registration that has to
   * be in place before the restore runs, are only observable this way.
   */
  test("a restored layout brings the rendered view back, not a text editor", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(page.locator("[data-cadre-markdown-pane] [data-markdown-pane]")).toHaveCount(1);

    await reloadWorkbenchForRestore(page);

    const tab = page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" });
    await expect(tab).toHaveCount(1);
    // Activated rather than reopened: `AppShell` puts the active session's tab in
    // front on every boot, and with nothing reopening the file this tab comes back
    // in the background. Clicking it can only work if the input restored.
    await tab.click();
    await expect(page.locator("[data-cadre-markdown-pane] [data-markdown-pane]")).toHaveCount(1);
    // The rendered document, not merely the pane's host: a restored input whose
    // pane cannot resolve its model would satisfy the line above and show nothing.
    await expect(page.locator("[data-markdown-pane] h1", { hasText: "Bundle budgets" })).toBeVisible();
  });

  /**
   * The tab that is not the active one, which is the only one that can prove the
   * registration order.
   *
   * `AppShell` re-opens the active session's tab from its own effect, so a
   * dropped *active* tab comes back regardless. An inactive markdown tab has
   * nothing to recreate it: if `registerMarkdownEditor` has not registered its
   * serializer by the time the editor part restores, this tab is silently gone
   * and no other assertion in this file notices.
   */
  test("an inactive markdown tab survives a restore that reopens nothing", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(page.locator("[data-cadre-markdown-pane] [data-markdown-pane]")).toHaveCount(1);
    // A second tab, opened after the markdown one, so the markdown tab is not the
    // active editor when the layout is written.
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("Sample module");

    await reloadWorkbenchForRestore(page);

    const tabs = page.locator(".tabs-container .tab");
    await expect(tabs.filter({ hasText: "BUDGETS.md" })).toHaveCount(1);
    await expect(tabs.filter({ hasText: "sample.ts" })).toHaveCount(1);
  });
});

/**
 * View modes and scroll sync - the half of markdown parity that only exists in a real workbench.
 *
 * Every assertion here is about something jsdom cannot show: that side by side is **two editor
 * groups holding the real text editor** rather than a second implementation inside our pane, that
 * the two halves move together through Monaco's own scroll events, that they then stop moving, and
 * that a reload adopts whatever came back instead of reopening a half the user closed.
 */
test.describe("markdown view modes", () => {
  test.use({ viewport: { width: 1920, height: 800 } }); // side by side; see BUDDY_STACK_BELOW_PX
  const PREVIEW_TYPE = "cadre.markdownPreview";
  const pane = (page: Page) => page.locator("[data-cadre-markdown-pane] [data-markdown-pane]");
  const previewScrollTop = (page: Page) =>
    page.evaluate(() => document.querySelector("[data-markdown-scroll]")!.scrollTop);
  const editorScrollTop = (page: Page) =>
    page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll());
  const scrollPreview = (page: Page, top: number) =>
    page.evaluate((value) => {
      const scroller = document.querySelector("[data-markdown-scroll]")!;
      scroller.scrollTop = value;
      // jsdom aside, a real browser fires this asynchronously; dispatching it makes the test
      // deterministic without changing which listener runs.
      scroller.dispatchEvent(new Event("scroll"));
    }, top);

  /**
   * Put the caret in the source half.
   *
   * Clicked **near the top-left of the text**, not at Playwright's default centre point. Side by
   * side halves the editor's width, and at that width the centre of `.view-lines` sits under the
   * group sash or the vertical scrollbar - both of which take the pointer event, so the click
   * retries until the test times out. Layout-dependent rather than flaky: it reproduced on every
   * Linux run of this suite and on none of the wider Windows ones. The offset is inside the first
   * line's text, so the caret still lands in the document.
   */
  const focusSource = (page: Page) =>
    page.locator(".monaco-editor .view-lines").click({ position: { x: 6, y: 6 } });

  async function goSideBySide(page: Page): Promise<void> {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    await page.locator('[data-markdown-mode-button="sideBySide"]').click();
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
    await expect(pane(page)).toHaveCount(1);
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");
  }

  /**
   * The composition, asserted at the editor-part level rather than by counting DOM nodes: two
   * groups, the text editor in the first and the preview in the second. One group holding both
   * would satisfy "there is an editor and there is a preview" and be the wrong thing entirely.
   */
  test("side by side is two groups, source left and preview right", async ({ page }) => {
    await goSideBySide(page);
    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    const previewGroup = layout.findIndex((group) => group.typeIds.includes(PREVIEW_TYPE));
    const sourceGroup = layout.findIndex((group) =>
      group.typeIds.some((id) => id !== PREVIEW_TYPE && id.toLowerCase().includes("file")),
    );
    expect(sourceGroup).toBeGreaterThanOrEqual(0);
    expect(previewGroup).toBeGreaterThan(sourceGroup);
  });

  /**
   * Leaving side by side has to leave the workbench the way it found it.
   *
   * Entering the mode *creates an editor group* for the second half. Coming back to a single mode
   * has to release it, and the direction that gets this wrong is invisible from the pane: the mode
   * attribute reads `preview` either way, because the mode is derived from which halves are open
   * and says nothing about how many columns the user is now looking at. Measured at the editor part
   * instead - a workbench that was one group before Side by side must be one group after Preview.
   *
   * Asserted with a second tab open in the first group on purpose. Without one that group empties
   * and VS Code removes it, which hides the leak; the app always has a session tab, so the
   * hiding case is the one that never happens in practice.
   */
  test("leaving side by side gives the split back", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    const before = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(before).toHaveLength(1);

    await page.locator('[data-markdown-mode-button="sideBySide"]').click();
    // Settled, not merely derived: `data-markdown-mode` flips as soon as both halves exist, which
    // is before the swap that puts the real editor on screen has finished moving tabs about.
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);

    await page.locator('[data-markdown-mode-button="preview"]').click();
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "preview");
    // One group again, and the preview is back in the group it started in - beside the tab that
    // was already there, not stranded in the column Side by side opened. Membership rather than
    // tab order: which slot `replaceEditors` lands the tab in is VS Code's business, and pinning
    // it here would make this test fail for something it is not about.
    await expect
      .poll(() =>
        page.evaluate(() => window.__cadreWorkbench!.editorLayout().then((l) => l.map((g) => g.typeIds.sort()))),
      )
      .toEqual([[PREVIEW_TYPE, "cadre.sessionEditor"].sort()]);
  });

  /**
   * The same, from the other side: a second Side by side must not add a *third* column.
   *
   * This is what the leak above actually looks like to a user. Once the preview has been stranded
   * in the group Side by side opened, the next Side by side splits *that* group, and the document
   * the reader is trying to read gets one column narrower on every round trip.
   */
  test("a second side by side does not add a third editor group", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    for (const mode of ["sideBySide", "preview", "sideBySide"]) {
      await page.locator(`[data-markdown-mode-button="${mode}"]`).click();
      await expect(pane(page)).toHaveAttribute("data-markdown-mode", mode);
    }
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);
  });

  /**
   * And what the same three modes look like when the layout is not the pane's to arrange.
   *
   * Buddy mode allows **at most two editor groups** and moves every non-session editor into the
   * right-hand one, so a preview opened into `SIDE_GROUP` is dragged straight back out of the column
   * it asked for and the surplus group is removed. What a reader saw was a third column flash into
   * existence and vanish - the reported glitch - after which the pair sat as two stacked tabs while
   * the pane still called itself `sideBySide`.
   *
   * The fix is to stop offering the control rather than to loosen the invariant, so this asserts the
   * *absence* of both affordances plus the two groups buddy mode promises. It is deliberately not a
   * screenshot: "the button is gone" is a claim about the DOM, and a shot of a pane that happens to
   * look right would pass with the action still one click away in the title bar.
   */
  test("side by side is not offered while buddy mode owns the layout", async ({ page }) => {
    await gotoScenario(page, "buddy-markdown-no-side-by-side");
    await expect(pane(page)).toHaveCount(1);

    // The switch inside the pane keeps the two modes a single group can hold, and drops the third.
    await expect(page.locator('[data-markdown-mode-button="source"]')).toHaveCount(1);
    await expect(page.locator('[data-markdown-mode-button="preview"]')).toHaveCount(1);
    await expect(page.locator('[data-markdown-mode-button="sideBySide"]')).toHaveCount(0);

    // …and so does the title bar, which is the affordance the pane's own switch cannot speak for:
    // it is offered in Source mode too, where there is no pane at all.
    const title = page.locator('[aria-label="Editor actions"]');
    await expect(title.getByLabel("Open Source", { exact: true })).toHaveCount(1);
    await expect(title.getByLabel(/preview to the side/i)).toHaveCount(0);

    // Two groups, and the markdown tab alone in the right one: no stranded preview, and nothing
    // flashed. Polled, because buddy mode arranges reactively.
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout().then((l) => l.map((g) => g.typeIds)))).toEqual(
      [["cadre.sessionEditor"], [PREVIEW_TYPE]],
    );
  });

  /**
   * The palette is the one surface that cannot be gated, so it has to explain itself.
   *
   * These three entries carry **no `when`** on purpose - `resourceExtname` reads whichever
   * resource the global context service last had focus on, so gating them would hide them in
   * exactly the mode they are the escape hatch for. That makes "Open Preview to the Side" reachable in buddy mode no
   * matter what the title bar shows, and a command that silently did nothing would be the same bug
   * wearing a different hat.
   */
  test("the palette route says why side by side is unavailable instead of glitching", async ({ page }) => {
    await gotoScenario(page, "buddy-markdown-no-side-by-side");
    await expect(pane(page)).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.runCommand("cadre.markdown.showPreviewToSide"));

    await expect(page.locator("[data-workbench-problem]")).toContainText(/needs a column/i);
    // Said, not done: still two groups, still one markdown tab, still Preview.
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "preview");
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);
  });

  /**
   * Every mode is reachable from every mode, which Source is where it fails.
   *
   * The labelled switch lives *inside the preview pane*, so in Source mode it does not exist -
   * there is no pane to hold it. Whatever stands in for it has to reach **both** other modes, not
   * just Preview: a reader who has gone to Source to fix a typo and wants the rendered document
   * beside them has nothing to press otherwise, and no command to run either.
   */
  test("side by side is reachable from Source, not only from Preview", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    await page.locator('[data-markdown-mode-button="source"]').click();
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
    await expect(pane(page)).toHaveCount(0);

    const title = page.locator('[aria-label="Editor actions"]');
    await title.getByLabel(/preview to the side/i).click();

    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
  });

  /**
   * And the other VS Code affordance for the same thing: the Command Palette.
   *
   * A command registered with `CommandsRegistry.registerCommand` alone is invisible there - it has
   * to be contributed to `MenuId.CommandPalette` as well - so "the command exists" and "a user can
   * run it" are two different claims. This asserts the second one, through the palette a user
   * actually opens.
   */
  test("the view modes are in the Command Palette", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    await page.evaluate(() =>
      window.__cadreWorkbench!.runCommand("workbench.action.quickOpen", ">Markdown: "),
    );
    const rows = page.locator(".quick-input-list .monaco-list-row");
    await expect(rows.filter({ hasText: "Open Source" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Open Preview to the Side" })).toHaveCount(1);
    await expect(rows.filter({ hasText: /Open Preview$/ })).toHaveCount(1);
  });

  /**
   * Two mode changes with no pause between them, which is the shape of every "click did nothing"
   * report.
   *
   * Transitions are serialised per resource, but the half each one was *asked about* is captured
   * synchronously when the button is pressed - before the queue - so the second command holds an
   * input the first is about to replace. `applyViewMode` re-checks it with `stillOpen` after the
   * wait for exactly this reason, and the assertion here is that the re-check is enough: the second
   * request must land, not be swallowed by a half that no longer exists.
   */
  test("a second mode change issued during the first still lands", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    // Both issued from one page tick, in a known order. Two Playwright actions raced from the
    // test side would arrive in either order and the assertion would be about the harness.
    // Fired, not awaited, and returning nothing: awaiting the command inside `evaluate` hands
    // Playwright a promise that settles behind several workbench awaits, and it collects it.
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-markdown-mode-button="source"]')!.click();
      void window.__cadreWorkbench!.runCommand("cadre.markdown.showPreviewToSide");
    });
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
  });

  /**
   * "Open Preview to the Side" is on the title bar in every mode, including the one it cannot
   * change. Pressing it there has to *do* something - a control that is offered and inert is the
   * bug this file is about, in miniature.
   */
  test("preview to the side reveals the preview when it is already open", async ({ page }) => {
    await goSideBySide(page);
    await focusSource(page);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll(".editor-group-container")].findIndex((g) =>
            g.classList.contains("active"),
          ),
        ),
      )
      .toBe(0);

    await page.locator('[aria-label="Editor actions"]').getByLabel(/preview to the side/i).click();

    // The rendered half is where the reader now is, and the composition is untouched.
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll(".editor-group-container")].findIndex((g) =>
            g.classList.contains("active"),
          ),
        ),
      )
      .toBe(1);
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");
    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);
  });

  /**
   * Double-clicking a mode button must switch modes, not fall through to the pane.
   *
   * The pane host carries a delegated `dblclick` that means "reveal the source beside this", and it
   * fires for **any** target inside the pane - including the switch itself. So the second click of
   * an impatient double-click on Preview lands as a request for Side by side, and the reader who
   * pressed Preview twice ends up looking at two columns. Anchors are already excluded from that
   * gesture for the same reason; the switch is the case that was missed.
   */
  test("double-clicking a mode button does not fall through to reveal-source", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    await expect(pane(page)).toHaveCount(1);
    await page.locator('[data-markdown-mode-button="preview"]').dblclick();
    await page.waitForTimeout(700);
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "preview");
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
  });

  /**
   * Editing survives, which is the whole reason side by side uses the real editor. A parallel
   * editor inside our pane would pass every layout assertion above and lose this.
   */
  test("the source half is the real editor, with real dirty state and undo", async ({ page }) => {
    await goSideBySide(page);
    await focusSource(page);
    // At the *end* of the heading line, not the start: typing before the `#` would stop it being a
    // heading at all, and the assertion below would then be about markdown rather than about the
    // edit reaching the preview.
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("End");
    await page.keyboard.type(" edited");
    await expect(page.locator(".tab.dirty")).toHaveCount(1);
    // Repainted from the same model, so the edit is visible on both sides at once.
    await expect(pane(page).locator("h1")).toContainText("edited");
    await page.keyboard.press("ControlOrMeta+Z");
    await expect(page.locator(".tab.dirty")).toHaveCount(0);
    await expect(pane(page).locator("h1")).toHaveText("Bundle budgets");
  });

  test("scrolling the source carries the preview with it", async ({ page }) => {
    await goSideBySide(page);
    expect(await previewScrollTop(page)).toBe(0);
    await page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll(600));
    await expect.poll(() => previewScrollTop(page)).toBeGreaterThan(0);
  });

  test("scrolling the preview carries the source with it", async ({ page }) => {
    await goSideBySide(page);
    expect(await editorScrollTop(page)).toBe(0);
    await scrollPreview(page, 500);
    await expect.poll(() => editorScrollTop(page)).toBeGreaterThan(0);
  });

  /**
   * The oscillation test, and the one that has to be given time rather than a single sample.
   *
   * A loop guard released too early, or a clamped scroll read back as truth, produces motion
   * *after* the far side has settled - which any assertion taken immediately would miss. So both
   * sides are sampled a second apart, an order of magnitude longer than the 50 ms guard window, at
   * 1px tolerance.
   */
  test("neither side keeps moving after the other has settled", async ({ page }) => {
    await goSideBySide(page);
    await page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll(600));
    await expect.poll(() => previewScrollTop(page)).toBeGreaterThan(0);
    const settled = await previewScrollTop(page);
    await page.waitForTimeout(1000);
    expect(Math.abs((await previewScrollTop(page)) - settled)).toBeLessThanOrEqual(1);
    expect(Math.abs(((await editorScrollTop(page)) ?? -1) - 600)).toBeLessThanOrEqual(1);
  });

  /**
   * The end of the document, which is where the clamp lives. Asking for the last line pins the
   * preview against `scrollHeight - clientHeight`; reading that clamped value back as a line would
   * drag the editor up, whose own scroll would then drag the preview - the oscillation that only
   * ever appears at the bottom, where nobody looks.
   */
  test("does not oscillate at the bottom of the document", async ({ page }) => {
    await goSideBySide(page);
    await page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll(100_000));
    await page.waitForTimeout(300);
    const editorSettled = (await editorScrollTop(page)) ?? -1;
    const previewSettled = await previewScrollTop(page);
    // Both sides actually got there first: "nothing moved" is also true of a pair that never
    // synced at all, and that is not what this test is for.
    expect(editorSettled).toBeGreaterThan(0);
    expect(previewSettled).toBeGreaterThan(0);
    await page.waitForTimeout(1000);
    expect(Math.abs(((await editorScrollTop(page)) ?? -1) - editorSettled)).toBeLessThanOrEqual(1);
    expect(Math.abs((await previewScrollTop(page)) - previewSettled)).toBeLessThanOrEqual(1);
  });

  /**
   * A setting nobody can turn off is not a setting - and one that turns *both* directions off is
   * not two settings. Each half is therefore asserted twice: the direction it governs stops, and
   * the direction it does not governs keeps working. Both sides are reset to zero between the two
   * halves, because "the editor is scrolled" is trivially true straight after scrolling it, and an
   * assertion satisfied by the setup proves nothing.
   */
  test("each sync direction can be turned off on its own", async ({ page }) => {
    await goSideBySide(page);
    const reset = async () => {
      await page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll(0));
      await scrollPreview(page, 0);
      await page.waitForTimeout(200);
    };

    await page.evaluate(() =>
      window.__cadreWorkbench!.setSetting("markdown.preview.scrollPreviewWithEditor", false),
    );
    await reset();
    await page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll(600));
    await page.waitForTimeout(300);
    expect(await previewScrollTop(page)).toBe(0);
    // …while the direction this setting does not govern is untouched.
    await reset();
    await scrollPreview(page, 500);
    await expect.poll(() => editorScrollTop(page)).toBeGreaterThan(0);

    await page.evaluate(async () => {
      await window.__cadreWorkbench!.setSetting("markdown.preview.scrollPreviewWithEditor", true);
      await window.__cadreWorkbench!.setSetting("markdown.preview.scrollEditorWithPreview", false);
    });
    await reset();
    await scrollPreview(page, 500);
    await page.waitForTimeout(300);
    expect(await editorScrollTop(page)).toBe(0);
    await reset();
    await page.evaluate(() => window.__cadreWorkbench!.markdownEditorScroll(600));
    await expect.poll(() => previewScrollTop(page)).toBeGreaterThan(0);
  });

  /** Closing one half must dissolve the pair, not leave a preview claiming to be side by side. */
  test("closing the source half leaves the preview alone, in Preview mode", async ({ page }) => {
    await goSideBySide(page);
    await focusSource(page);
    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "preview");
  });

  test("choosing Source from side by side closes the preview half", async ({ page }) => {
    await goSideBySide(page);
    await page.locator('[data-markdown-mode-button="source"]').click();
    await expect(pane(page)).toHaveCount(0);
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
  });

  /**
   * Restore, through the boot that **opens nothing**. The scenario reopening its fixture would
   * recreate a dropped half a moment later and make this pass against a layout that never
   * restored - which is the failure `?restore` exists to expose.
   */
  test("a side-by-side pair is adopted from a restored layout", async ({ page }) => {
    await goSideBySide(page);
    await reloadWorkbenchForRestore(page);

    await expect(page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" })).toHaveCount(2);
    await expect(pane(page)).toHaveCount(1);
    // Adopted from the tabs, not replayed from a stored mode - nothing persists "side by side".
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");
  });

  /**
   * A restored pair has to stay *live*, not merely be recognised once.
   *
   * The groups a restore recreates exist before anything subscribes to them, so they fire no
   * "group added" event - a build that only wires its listeners from that event derives the mode
   * correctly on the way up and then never notices anything again. Closing a half after a reload is
   * the cheapest way to tell the two apart, and without the post-restore pass this is the only
   * assertion in the file that fails.
   */
  test("a restored pair still notices a half being closed", async ({ page }) => {
    await goSideBySide(page);
    await reloadWorkbenchForRestore(page);
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "sideBySide");

    // The source half comes back *inactive* - `AppShell` puts the active session's tab in front on
    // every boot - so it has to be activated before it can be closed. That it is inactive and the
    // mode is still `sideBySide` is itself the point: the pair is bound to an input in a group, not
    // to whichever editor happens to hold focus.
    await page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" }).first().click();
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("# Bundle budgets");
    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "preview");
  });

  /**
   * The other half of adoption, and the one a stored mode would get wrong: a half the user closed
   * on purpose must stay closed. A build that persisted "this document was side by side" would
   * reopen the source here and look like it had restored *more* faithfully.
   */
  test("a deliberately closed half stays closed across a restore", async ({ page }) => {
    await goSideBySide(page);
    await page.locator('[data-markdown-mode-button="preview"]').click();
    await expect(page.locator(".monaco-editor")).toHaveCount(0);

    await reloadWorkbenchForRestore(page);

    const tab = page.locator(".tabs-container .tab", { hasText: "BUDGETS.md" });
    await expect(tab).toHaveCount(1);
    await tab.click();
    await expect(pane(page)).toHaveAttribute("data-markdown-mode", "preview");
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
  });

  /**
   * The cost of widening the provider's read from UTF-8 text to raw bytes, measured rather than
   * argued about.
   *
   * Before the widening a binary file failed at the seam with `EILSEQ` and the tab showed that
   * error. Now the bytes reach VS Code, and what stops a PNG being edited as mojibake has to be
   * VS Code's own binary detection. If that ever stops holding, this is where it shows: a text
   * editor full of replacement characters that can be saved over the original file.
   */
  test("a binary file does not open as an editable text buffer", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    const failure = await page.evaluate(async () => {
      try {
        await window.__cadreWorkbench!.openFile("C:/work/cadre/docs/img/budget.png");
        return null;
      } catch (err) {
        return String(err);
      }
    });
    // VS Code's own detection, not the seam's `EILSEQ` any more - which is exactly the guarantee
    // this test exists to pin, since the seam no longer provides one.
    expect(failure).toMatch(/binary/i);
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
  });

  /** The document's own image, read through the provider rather than through a scenario loader. */
  test("a relative image in the file is read off disk and painted", async ({ page }) => {
    await gotoScenario(page, "editor-markdown");
    const image = pane(page).locator('img[data-markdown-image="painted"]');
    await expect(image).toHaveCount(1);
    await expect(image).toHaveAttribute("data-markdown-image-source", "local");
    // From a `data:` URL, never a `cadre://` one: the shipped CSP is `img-src 'self' data:`, so an
    // `<img>` pointed at the provider would be refused and `csp.spec.ts` would fail.
    expect(await image.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  });
});

/**
 * Buddy mode, against the real editor part.
 *
 * The rules and the loop have their own unit tests (`src/workbench/buddyLayout.test.ts`),
 * with a fake workbench that fires an event per mutation. What cannot be faked is
 * whether the *adapter* addresses VS Code correctly - whether the group it splits is
 * the one on the left, whether a moved editor lands where the planner meant, whether
 * the events it listens to are the ones an open actually fires. That is what these
 * measure, and every one of them settles the arrangement first: enforcement reacts to
 * an open, so "the file is open" is a turn earlier than "the file is where it belongs".
 */
test.describe("buddy mode", () => {
  test.use({ viewport: { width: 1920, height: 800 } }); // side by side; see BUDDY_STACK_BELOW_PX
  /**
   * The reported bug, at the control the user actually pressed.
   *
   * Split Editor Right is VS Code's own title-bar button, registered by
   * `@codingame/monaco-vscode-view-common-service-override` with a `when` we do not own - so
   * unlike Open Preview to the Side it cannot be hidden, and the command is what we take over
   * instead (`src/workbench/splitGuard.ts`). Left alone it called `addGroup` + `copyEditor`,
   * enforcement moved the copy back and removed the surplus group, and sampling
   * `.editor-group-container` every animation frame through the click traced `2 -> 3 -> 2`.
   *
   * So the assertion is on mutations, not on before-and-after: the whole bug lived *between* two
   * observations, and a test that only compared the ends would have passed against the broken
   * build. It is deliberately not frame sampling either, which was how the bug was first traced -
   * `requestAnimationFrame` only looks near a paint, so an add and a remove that both landed
   * inside one frame would read as a steady 2. A `MutationObserver` keeps a record per mutation,
   * so a group that existed for a microtask is still a record it cannot have missed.
   *
   * What the press *means* has changed twice since - it refused, and now it opens the previewer -
   * but the third column is still the defect, and this is still the only test that can see one.
   * Here the previewer is already open in the sense that matters (a file is in the right group),
   * so the press focuses it: no new column, and the file tab survives.
   */
  test("Split Editor never flashes a third column", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const before = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(before).toHaveLength(2);

    const split = page.locator('[aria-label="Editor actions"]').getByLabel(/Split Editor Right/);
    await expect(split).toHaveCount(1);

    // Start observing first, then click: the records have to cover the click itself.
    const peak = page.evaluate(async () => {
      const SELECTOR = ".editor-group-container";
      /**
       * Counted **out of the records**, never by re-querying the DOM.
       *
       * The callback is a microtask, so by the time it runs an add and the removal that undid it
       * have both landed and a live `querySelectorAll` reads the count they started from. The
       * records still hold both, in order, so replaying them is what makes a group that existed
       * for a microtask visible at all.
       */
      const groupsIn = (nodes: NodeList): number => {
        let found = 0;
        for (const node of Array.from(nodes)) {
          if (!(node instanceof Element)) continue;
          // The container itself, or an ancestor that arrived with it already inside.
          found += (node.matches(SELECTOR) ? 1 : 0) + node.querySelectorAll(SELECTOR).length;
        }
        return found;
      };

      let live = document.querySelectorAll(SELECTOR).length;
      let highest = live;
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          live += groupsIn(record.addedNodes);
          highest = Math.max(highest, live);
          live -= groupsIn(record.removedNodes);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      observer.disconnect();
      return highest;
    });
    await split.click();
    expect(await peak).toBe(2);

    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toEqual(before);
    // A press with a file open focuses the column rather than closing it - one press must never
    // destroy a file tab - so the file is both still open and now the active editor.
    expect((await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.typeId).not.toBe(
      "cadre.sessionEditor",
    );
    // An answered press is not a problem to report.
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
  });

  /**
   * The feature the button now has: a previewer that opens with nothing in it.
   *
   * Two presses, because the second one is the decision that needed making. An empty previewer
   * toggles closed, which is the only way to get the width back when there is no tab to close -
   * and the column going away is the enforcement loop removing a group I2 no longer allows, not a
   * second writer taking the layout into its own hands.
   */
  test("Split Editor opens a file previewer, and a second press closes it", async ({ page }) => {
    await gotoScenario(page, "buddy-session-only");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toEqual([
      { typeIds: ["cadre.sessionEditor"] },
    ]);

    const split = page.locator('[aria-label="Editor actions"]').getByLabel(/Split Editor Right/);
    await expect(split).toHaveCount(1);
    await split.click();
    await expect
      .poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
      .toEqual([{ typeIds: ["cadre.sessionEditor"] }, { typeIds: ["cadre.previewPlaceholder"] }]);
    // The React body, not just the tab: the placeholder is the one editor here whose whole purpose
    // is what it renders, and a pane that registered but never mounted would still pass above.
    await expect(page.locator("[data-cadre-preview-empty]")).toContainText("No file open");

    await split.first().click();
    await expect
      .poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
      .toEqual([{ typeIds: ["cadre.sessionEditor"] }]);
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
  });

  /**
   * …and the keyboard, which a hidden button would never have covered.
   *
   * `Ctrl+\` and the palette reach `workbench.action.splitEditor` directly, and the Alt variant on
   * the same button reaches `workbench.action.splitEditorDown`. Taking the command rather than the
   * control is what makes all four answer the same way, so all four are asserted.
   */
  test("every route to Split Editor reaches the previewer, and none adds a column", async ({ page }) => {
    for (const command of [
      "workbench.action.splitEditor",
      "workbench.action.splitEditorDown",
      "workbench.action.splitEditorRight",
      "workbench.action.splitEditorOrthogonal",
    ]) {
      // A fresh chat-only page per route, deliberately. Run against a scenario that already has a
      // file open and every route answers `focus`, which a handler that did nothing at all would
      // pass just as well - so each route is asked the one question only the previewer can answer:
      // make a column that is not there.
      await gotoScenario(page, "buddy-session-only");
      await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
      // The editor part restores what the previous route left open - the placeholder's serializer
      // is doing its job - so the previewer is put away first. Asserted rather than assumed,
      // because "the previewer opened" means nothing from a page that already had one.
      if ((await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).length > 1) {
        await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.splitEditor"));
        await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
      }
      expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout()), command).toEqual([
        { typeIds: ["cadre.sessionEditor"] },
      ]);

      await page.evaluate((id) => window.__cadreWorkbench!.runCommand(id), command);
      await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

      expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout()), command).toEqual([
        { typeIds: ["cadre.sessionEditor"] },
        { typeIds: ["cadre.previewPlaceholder"] },
      ]);
      await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
    }
  });

  /**
   * The palette-only half, which still refuses.
   *
   * `newGroup*` and `duplicateActiveEditorGroup*` add a group too, and are the same bug by a
   * different route - but they say "another group" and "this group again", not "preview", so
   * answering them with a file previewer would be a lie about what the command does.
   */
  test("a palette command that only means another group is still refused", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    for (const command of ["workbench.action.newGroupRight", "workbench.action.duplicateActiveEditorGroupRight"]) {
      await page.evaluate((id) => window.__cadreWorkbench!.runCommand(id), command);
      await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
      expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout()), command).toHaveLength(2);
    }
    // Keyed by `what`, so two refusals of the same rule are one message.
    await expect(page.locator("[data-workbench-problem]")).toContainText(/needs a column/i);
  });

  /**
   * The other half of the contract: workbench mode still splits.
   *
   * The guard is installed and removed on the same edges as `setEditorLayoutEnforced`, so a leak
   * would break splitting for users who never asked for buddy mode - a worse bug than the one
   * being fixed, and an invisible one, since the button would still be there.
   */
  test("workbench mode still splits into a real second group", async ({ page }) => {
    await gotoScenario(page, "workbench-mode-tabs");
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(1);

    await page.locator('[aria-label="Editor actions"]').getByLabel(/Split Editor Right/).click();

    await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
  });

  /**
   * …and the half a fresh page cannot show: the guard is *given back*, not merely absent.
   *
   * The test above loads a document where buddy mode never ran, so a guard that installs correctly
   * and then never uninstalls would pass it. This one turns buddy mode off in the window it is
   * running in - through the scenario handle, since withdrawing workbench mode from the GUI took
   * the Settings control with it - and then splits. Worth the extra steps because the disposal is
   * wired to `onStopped`, which fires on **degrade** as well as on teardown - so a mistake here
   * strands the user with a button that has stopped working and no mode change to blame it on,
   * and a degrade is something buddy mode can still do to a user who cannot switch modes at all.
   */
  test("switching to workbench mode gives Split Editor back in the same window", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.splitEditorRight"));
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    // Ours answered it: two groups, not the three the vendored handler would have made.
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);

    await page.evaluate(() => window.__cadreWorkbench!.setLayoutMode("workbench"));

    // Polled: `AppShell` tears the enforcer down from an effect, and `onStopped` is what hands the
    // commands back - so the split still opens the previewer for as long as that has not run.
    await expect
      .poll(() => page.evaluate(async () => {
        await window.__cadreWorkbench!.runCommand("workbench.action.splitEditorRight");
        return (await window.__cadreWorkbench!.editorLayout()).length;
      }))
      .toBeGreaterThan(2);
  });

  test("a file opened while working splits the window, and closing it gives the width back", async ({ page }) => {
    await gotoScenario(page, "buddy-session-only");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toEqual([
      { typeIds: ["cadre.sessionEditor"] },
    ]);

    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const split = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(split).toHaveLength(2);
    // Left is the session, alone (I1); everything else is on the right (I2).
    expect(split[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
    expect(split[1]!.typeIds).not.toContain("cadre.sessionEditor");
    expect(split[1]!.typeIds).toHaveLength(1);

    // The file's tab is activated first: `closeActiveEditor` closes the active
    // *group's* editor, and after the split that group is the session's - closing
    // that would be a test of the wrong tab.
    await page.locator(".tabs-container .tab", { hasText: "sample.ts" }).click();
    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect
      .poll(() => page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
      .toEqual([{ typeIds: ["cadre.sessionEditor"] }]);
  });

  /**
   * §2.1's correction, driven through the operation a drop performs.
   *
   * The second assertion is the one that matters: the correction is itself a move,
   * and a move fires the events that triggered the correction, so a guard that did
   * not hold would show up here as a layout that never stops moving. Settling twice
   * and getting the same answer is what says it stopped.
   */
  test("a tab dragged into the session's group is moved back, and stays put", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);

    await page.evaluate(() => window.__cadreWorkbench!.dragEditor(1, 0, 0));
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const corrected = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(corrected[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
    expect(corrected[1]!.typeIds).toHaveLength(1);

    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toEqual(corrected);
  });

  /**
   * The flash, which is the one thing a final-state assertion cannot see.
   *
   * Enforcement is reactive: VS Code used to open a file in the active (left) group,
   * the loop noticed a task later and moved it right, and the user saw a tab appear
   * on the wrong side and jump. Every assertion above passes either way, because they
   * all read the settled layout. So this one watches group membership *across* the
   * open and asserts the file was **never** in the left group - which is what
   * directing the open through `IEditorService.openEditor` buys.
   *
   * The recording starts before the open and covers groups created during it, so the
   * split that makes the reference group is inside the window being watched.
   */
  test("a file opened while working never appears in the session's group", async ({ page }) => {
    await gotoScenario(page, "buddy-session-only");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.evaluate(() => window.__cadreWorkbench!.watchEditorPlacement());

    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const placements = await page.evaluate(() => window.__cadreWorkbench!.editorPlacements());
    const holds = (group: string[] | undefined): boolean =>
      (group ?? []).some((editor) => editor.endsWith("sample.ts"));
    // The recorder saw the open at all - without this the assertion below is vacuous
    // and would pass on a file that never opened.
    expect(placements.some((layout) => layout.some(holds))).toBe(true);
    expect(placements.filter((layout) => holds(layout[0]))).toEqual([]);
    // And it landed where it belongs, so "never on the left" was not bought by never
    // opening it at all.
    const settled = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(settled).toHaveLength(2);
    expect(settled[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
    expect(settled[1]!.typeIds).toHaveLength(1);
  });

  /**
   * **A group must never be a clipping context**, whatever the corners cost.
   *
   * Rounding the seam the obvious way - `border-radius` plus `overflow: hidden` on
   * `.editor-group-container` - shipped for a few hours and was measured: the first
   * clipping ancestor of `.monaco-editor .overflowingContentWidgets` became the group,
   * 453px wide in a split, so a hover, a suggest popup, parameter hints or the find
   * widget were cut off at the seam. `textEditor.js` asks for `fixedOverflowWidgets`,
   * but `view.js` only hoists those widgets when an `overflowWidgetsDomNode` is
   * supplied and the workbench supplies none - they stay in the group's DOM at
   * `position: static`, so an ancestor clip is inescapable.
   *
   * This walks the same path the measurement did. It is deliberately about the *DOM*
   * rather than about a popup's pixels: a screenshot of a suggest widget would only
   * fail when a widget happened to reach the edge, and the next person to reach for
   * `overflow: hidden` here needs to fail immediately.
   */
  test("no editor group clips the editor's overflowing widgets", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const clip = await page.evaluate(() => {
      const widgets = document.querySelector(".monaco-editor .overflowingContentWidgets");
      if (!widgets) return { found: false } as const;
      for (let node = widgets.parentElement; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        return {
          found: true,
          isGroup: node.classList.contains("editor-group-container"),
          cls: node.className.toString(),
          width: Math.round(node.getBoundingClientRect().width),
        } as const;
      }
      return { found: true, isGroup: false, cls: "<nothing clips>", width: 0 } as const;
    });

    // The container exists in every Monaco editor, so a `false` here means the probe
    // walked the wrong DOM rather than that the layout is fine.
    expect(clip.found).toBe(true);
    expect(clip).toMatchObject({ isGroup: false });
  });

  /**
   * The seam is a gap now (see `styles.css`), and the gap is painted *over* the
   * boundary rather than moved into it - precisely so the sash keeps its geometry.
   * That is a claim about the split still being draggable, so it is measured: drag
   * the sash left and the two groups' widths follow.
   */
  test("the gap between the groups is paint, not layout: the sash still drags", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const containers = page.locator(".monaco-workbench .part.editor .editor-group-container");
    await expect(containers).toHaveCount(2);
    const before = await containers.first().boundingBox();
    /**
     * The gap is **paint**: the two group boxes still meet, edge to edge, and the 6px
     * of app background between them is an overlay drawn across the boundary. This is
     * the assertion that says so - a seam built from padding, a margin or a border
     * would separate the boxes and pass every other assertion in this file while
     * desynchronising the sash from the edge the user sees.
     */
    const right = await containers.nth(1).boundingBox();
    expect(Math.round(right!.x)).toBe(Math.round(before!.x + before!.width));

    const sash = page.locator(".monaco-workbench .part.editor .monaco-sash.vertical").first();
    const grip = await sash.boundingBox();
    expect(grip).not.toBeNull();
    await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip!.x + grip!.width / 2 - 120, grip!.y + grip!.height / 2, { steps: 10 });
    await page.mouse.up();

    await expect
      .poll(async () => Math.round((await containers.first().boundingBox())!.width))
      .toBeLessThan(Math.round(before!.width) - 100);
  });

  /** I1 in the window rather than in the planner: two sessions, one session tab. */
  test("a second session takes the left group rather than adding a tab to it", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(layout[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
    // The scenario opened two sessions. Exactly one session pane is mounted, and it is
    // the one the user last activated - which is the half that says I1 kept the *right*
    // session rather than merely one of them.
    expect(await page.evaluate(() => window.__cadreWorkbench!.mounted())).toEqual(["session-second"]);
    /**
     * **Not `panes.activeSessionId()`**, which reads the *focused* editor rather than
     * the left group's.
     *
     * That assertion used to hold for a reason nobody chose: the file opened in the
     * left group, and the correction that moved it right did so with `preserveFocus`,
     * so focus stayed on the session it had just been taken from. Now the open is
     * directed into the reference group (see the flash test above) and the file takes
     * focus there - which is what opening a file into a side group does in VS Code, and
     * what a user opening a file from a diff or a link means. Which session the left group
     * kept is `mounted()`'s answer, and it is the claim this test is about; the focused
     * editor is asserted below so the change is written down rather than absorbed.
     */
    const focused = await page.evaluate(() => window.__cadreWorkbench!.activeEditor());
    expect(focused?.resource).toContain("sample.ts");
  });

  /**
   * Leaving buddy mode gives the editor part back, **including the opens**.
   *
   * Directing them means buddy mode holds a decoration on `IEditorService.openEditor`
   * for as long as it is on, so §1's "workbench mode is not modified" now depends on
   * that decoration coming off again. The unit tests cover the restore itself; this
   * covers the wiring from a mode switch to it, which is the link they cannot see.
   *
   * The mode is switched through the scenario handle, because there is no longer a way
   * a user switches it: Settings → Appearance was the only one, and withdrawing
   * workbench mode from the GUI deleted that section. What is left of the mode is what
   * this test drives, and the reason it is still worth driving. The discriminating step
   * is activating the *session's* group first: in workbench mode a
   * file opens in the active group and stays there, so a decoration still installed
   * would show up here as the file landing on the right anyway.
   */
  test("leaving buddy mode stops directing opens, not only correcting them", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toHaveLength(2);
    expect(await page.evaluate(() => window.__cadreWorkbench!.openEditorDirected())).toBe(true);

    await page.evaluate(() => window.__cadreWorkbench!.setLayoutMode("workbench"));
    // The wrapper is *gone*, not merely quiet: an inert one left on the service would
    // behave identically today and be indistinguishable from a bug tomorrow.
    await expect
      .poll(() => page.evaluate(() => window.__cadreWorkbench!.openEditorDirected()))
      .toBe(false);

    // The session's tab, so the left group is the active one when the file opens.
    await page.locator(".tabs-container .tab", { hasText: "session-second" }).click();
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), "C:/work/cadre/docs/BUDGETS.md");

    await expect
      .poll(async () => {
        const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
        return layout[0]!.typeIds.length;
      })
      .toBe(2);
    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    // `.md` resolves to our own preview pane rather than to Monaco, which is why the
    // type id is ours - the point is only that it is a *second tab in the left group*,
    // where buddy mode would never have let one land.
    expect(layout[0]!.typeIds).toEqual(["cadre.sessionEditor", "cadre.markdownPreview"]);
    expect(layout[1]!.typeIds).toHaveLength(1);
  });

  /**
   * The control, and the constraint §1 puts above the feature.
   *
   * Same fixture, same two sessions, same file, mode left alone: three tabs in **one**
   * group, arranged by nobody. Every other assertion in this file is a workbench-mode
   * assertion too - the scenarios pin the mode - so this is the one that says so out
   * loud rather than relying on the reader knowing.
   */
  test("workbench mode is untouched: two sessions and a file are three tabs in one group", async ({ page }) => {
    await gotoScenario(page, "workbench-mode-tabs");
    await expect(page.locator(".tabs-container .tab")).toHaveCount(3);
    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(layout).toHaveLength(1);
    expect(layout[0]!.typeIds.filter((id) => id === "cadre.sessionEditor")).toHaveLength(2);

    // And it stays untouched **after** the fixture, which is the half a boot-time
    // assertion cannot see: an enforcement subscription installed in workbench mode
    // by mistake would leave these three tabs alone and rearrange the next open. So
    // another file is opened here, and it must land beside them rather than split.
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), "C:/work/cadre/docs/BUDGETS.md");
    await expect(page.locator(".tabs-container .tab")).toHaveCount(4);
    const after = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(after).toHaveLength(1);
    expect(after[0]!.typeIds).toHaveLength(4);
  });

  /**
   * The two columns are told apart by **fill**, not by a ring: the conversation is a surface
   * (`--card`) sitting on the page, the files are the page (`--background`). Three things have
   * to hold at once for that to render, and each of them failed silently at least once while it
   * was being built - which is the whole reason this is a test and not a screenshot review:
   *
   *  1. The tint rule in `styles.css` has to *match*. It hangs off `.monaco-workbench
   *     [data-layout-mode="buddy"] ... :has(.cadre-session-pane)`, and a selector that matches
   *     nothing looks exactly like a selector that matches everything it should - the column
   *     just stays the colour it already was. Written the other way round (`[data-layout-mode]
   *     .monaco-workbench`) it matched nothing at all, because `host.ts` mounts React *inside*
   *     `.monaco-workbench`, not beside it.
   *  2. It has to reach the pane's **children**. `SessionPanel` paints its own `bg-background`
   *     root, so tinting only the host left an opaque white sheet over the top of it.
   *  3. Nothing may paint the ring back. `--border` is held to 3:1 by `theme/contrast.ts`, and a
   *     colour picked to be readable as a hairline reads as a black box drawn round a full-height
   *     panel.
   *
   * Resolved against the tokens rather than against literal greys: the palette is a user
   * setting, and `--card`/`--background` invert in dark mode (#16161c on #0e0e12), so an
   * assertion on `rgb(247, 247, 248)` would only ever have described the default light theme.
   *
   * What it does *not* measure is pixels. `getComputedStyle` reports what an element declares,
   * not what the user ends up seeing, so a descendant or overlay painting over the top of a
   * correct background would still read as correct here - which is precisely how failure (2)
   * hid. `portal` is checked for that reason: it is the element that did the covering. A general
   * guarantee needs the screenshots, and this is the part of it a test can hold.
   */
  const columnPaint = async (page: Page) =>
    page.evaluate(() => {
      /**
       * A token's *computed* value, so the assertions can be written in tokens: `--card` may be
       * authored in any colour syntax while `backgroundColor` always reads back as rgb.
       *
       * Mounted inside the shell root rather than on `<body>` deliberately - custom properties
       * inherit, and the theme switch sets them on an element below `<body>`. A probe parked on
       * the body would resolve the light palette while the columns underneath it were painted in
       * the dark one, and the dark run below would then be comparing two different themes.
       */
      const token = (name: string): string => {
        const probe = document.createElement("div");
        probe.style.background = `var(${name})`;
        (document.querySelector("[data-layout-mode]") ?? document.body).append(probe);
        const painted = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return painted;
      };
      // "missing" rather than a throw or a null: an element that stopped existing is a different
      // failure from one that is the wrong colour, and the diff should say which.
      const fill = (element: Element | null | undefined): string =>
        element ? getComputedStyle(element).backgroundColor : "missing";

      const groups = Array.from(document.querySelectorAll(".part.editor > .content .editor-group-container"));
      // By role, not by position - the same way the stylesheet picks it. Buddy can degrade, and
      // when it does the session is still the session wherever it ended up.
      const session = groups.find((group) => group.querySelector(".cadre-session-pane"));
      const files = groups.find((group) => !group.querySelector(".cadre-session-pane"));
      const pane = session?.querySelector(".cadre-session-pane");

      return {
        card: token("--card"),
        background: token("--background"),
        groups: groups.length,
        session: {
          title: fill(session?.querySelector(":scope > .title")),
          tab: fill(session?.querySelector(":scope > .title .tabs-container > .tab")),
          pane: fill(pane),
          // The panel React portals in, which is what actually covers the host.
          portal: fill(pane?.firstElementChild),
        },
        files: {
          title: fill(files?.querySelector(":scope > .title")),
          tab: fill(files?.querySelector(":scope > .title .tabs-container > .tab.active")),
        },
      };
    });

  // Both themes, because the whole point of asserting in tokens is that the columns are not two
  // fixed greys: `--card` is lighter than `--background` in the light palette and *darker* in the
  // dark one (#16161c on #0e0e12). A rule that hard-coded the sampled light values, or a dark-only
  // override further down the cascade, passes the light run and inverts the columns in the dark one.
  for (const scenario of ["buddy-split", "buddy-split-dark"] as const) {
    test(`buddy columns separate by fill: the chat is a surface, the files are the page (${scenario})`, async ({
      page,
    }) => {
      await gotoScenario(page, scenario);
      await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

      const paint = await columnPaint(page);
      expect(paint.groups).toBe(2);
      expect(paint.card).not.toBe(paint.background);

      // Every surface of the left column, not just the pane: the tab strip is part of the column,
      // and a title bar left on `editorGroupHeader.tabsBackground` cuts a band across the top of it.
      expect(paint.session).toEqual({
        title: paint.card,
        tab: paint.card,
        pane: paint.card,
        portal: paint.card,
      });
      expect(paint.files.tab).toBe(paint.background);
    });
  }

  test("buddy panels draw no ring, including the one VS Code paints inline", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const edges = await page.evaluate(() => {
      const widths = (element: Element | null) =>
        element
          ? (["Top", "Right", "Bottom", "Left"] as const).map(
              (side) => getComputedStyle(element)[`border${side}Width` as "borderTopWidth"],
            )
          : ["missing"];
      return {
        // The shell's own panels, found through the part they wrap rather than by their classes.
        sidebarPanel: widths(document.querySelector('div:has(> div > [data-workbench-part="sidebar"])')),
        editorPanel: widths(document.querySelector('div:has(> [data-workbench-part="editor"])')),
        // And the one that survived removing those: VS Code writes `sideBar.border` as an inline
        // `border-right` on the part itself, so the only fix that holds is leaving the colour id
        // undefined in `workbench/theme.ts`. A stylesheet could only have won this with
        // `!important`, and the mapping coming back would put the hairline straight back.
        sidebarPart: widths(document.querySelector(".part.sidebar")),
      };
    });

    expect(edges).toEqual({
      sidebarPanel: ["0px", "0px", "0px", "0px"],
      editorPanel: ["0px", "0px", "0px", "0px"],
      sidebarPart: ["0px", "0px", "0px", "0px"],
    });

    // The fourth ring, which is neither a border nor ours: VS Code spends `editorGroup.border` on
    // `--separator-border`, painted as a `::before` down the left edge of every split view after
    // the first. Between buddy's two columns that lands in exactly the place the panel rings used
    // to be. Two things now say it must be the gap colour - the seam rules in `styles.css` repaint
    // the pseudo-element `--background`, and `workbench/theme.ts` maps the colour id itself to
    // `--background` rather than to `--border` - and this asserts the result, which is what neither
    // of them does. Either one narrowing on its own would still leave the line drawn.
    const seam = await page.evaluate(() => {
      const view = document.querySelector(
        ".part.editor > .content .monaco-grid-branch-node > .monaco-split-view2.horizontal"
          + " > .monaco-scrollable-element > .split-view-container > .split-view-view:not(:first-child)",
      );
      const probe = document.createElement("div");
      probe.style.background = "var(--background)";
      (document.querySelector("[data-layout-mode]") ?? document.body).append(probe);
      const background = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { separator: view ? getComputedStyle(view, "::before").backgroundColor : "missing", background };
    });
    expect(seam.separator).toBe(seam.background);
  });

  test("workbench mode keeps its own colours: the tint is buddy's, not the session's", async ({ page }) => {
    await gotoScenario(page, "workbench-mode-tabs");
    // The fixture opens the file last, so the file is the visible editor and the session panes are
    // not in the DOM at all. Bring one to the front first - a colour assertion against an editor
    // that was never rendered passes for the wrong reason.
    await page.locator(".tabs-container > .tab").first().click();
    await expect(page.locator(".cadre-session-pane")).toHaveCount(1);

    // Same session editors, one group, no `data-layout-mode="buddy"` above them - so the rule must
    // not reach them. Transparent, not "some colour that isn't card": untinted is what the host
    // looks like when nothing has painted it, and `SessionPanel`'s own root is what fills it.
    // Pinning both is what distinguishes the rule being scoped from the rule being broken.
    const paint = await columnPaint(page);
    expect(paint.groups).toBe(1);
    expect(paint.session.pane).toBe("rgba(0, 0, 0, 0)");
    expect(paint.session.portal).toBe(paint.background);
  });

  /**
   * The chat column has no tab strip, and the file column still does.
   *
   * I1 puts exactly one editor in the session group and the planner closes any second session
   * that arrives, so the strip there was a permanent one-tab affordance sitting directly above a
   * pane header that already names the conversation. The file column is the opposite case - I2
   * puts *every* open file in it - which is why the rule is scoped to one group rather than
   * turned off at `showTabs`, a part option that would have taken both.
   *
   * Both halves are asserted in one case because each alone passes for the wrong reason: hiding
   * every tab in the window satisfies the first, and changing nothing satisfies the second.
   */
  test("the chat has no tab strip, and the file column keeps its own", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const chat = page.locator(".editor-group-container:has(.cadre-session-pane)");
    await expect(chat).toHaveCount(1);
    await expect(chat.locator(".tabs-container")).toBeHidden();
    await expect(page.locator(".tabs-container > .tab").filter({ hasText: "sample.ts" })).toBeVisible();

    /*
      The strip itself stays, and this is the assertion that says why: Split Editor lives in
      `.editor-actions` beside the tabs, and it is the route to the file previewer
      (`splitGuard.ts` takes the command over to answer it). Hiding `.title` outright would have
      left `Ctrl+\` as the only way to open a file next to the chat.
    */
    await expect(chat.locator('[aria-label="Editor actions"]')).toBeVisible();

    /*
      And the conversation's name is up there in place of the tabs, flush with the left edge rather
      than adrift in the middle of the column. That last part is a real regression and not polish:
      `MultiEditorTabsControl` puts its tabs inside a `.monaco-scrollable-element` that is the flex
      item holding the left of the strip, so hiding only the tabs left the wrapper claiming its share
      and the header started halfway across. Asserted as a coordinate because "centred" and
      "left-aligned" are the same DOM.
    */
    const name = chat.locator(".cadre-session-titlebar input");
    await expect(name).toHaveValue("session-second");
    const edges = await chat.evaluate((group) => ({
      group: group.getBoundingClientRect().left,
      name: group.querySelector<HTMLElement>(".cadre-session-titlebar input")!.getBoundingClientRect().left,
    }));
    expect(edges.name - edges.group).toBeLessThan(24);

    // One title, not two: hoisting it means the pane below no longer renders a header of its own.
    await expect(chat.locator(".cadre-session-pane input[aria-label]")).toHaveCount(0);

    /*
      And the pane still starts below the strip rather than under it. `MultiEditorTabsControl`
      reports `computeHeight()` to the group's layout while CSS paints the box, so a rule that
      collapsed the strip here would slide the conversation up by the difference and clip its
      header - the trap `chrome.ts` documents for `--editor-group-tab-height`. Asserted as
      geometry because that is the only form the mismatch takes.
    */
    const boxes = await chat.evaluate((group) => {
      const title = group.querySelector(":scope > .title");
      const pane = group.querySelector(".cadre-session-pane");
      return {
        titleBottom: title ? title.getBoundingClientRect().bottom : -1,
        paneTop: pane ? pane.getBoundingClientRect().top : -1,
      };
    });
    expect(boxes.titleBottom).toBeGreaterThan(0);
    expect(boxes.paneTop).toBeGreaterThanOrEqual(boxes.titleBottom);
  });

  /*
    The hoisted name can still be typed into, which it could not when it first moved up there.

    `EditorGroupView.doTrackFocus` focuses the group on any mousedown inside its title container, and
    a session pane focuses its composer, so clicking the name put the caret in the message box a frame
    later and the input's `onBlur` re-committed the name unchanged. It looked like a field and behaved
    like a caption. `newTitleSlot` stops the event at the header.

    Both halves are asserted because either alone passes for the wrong reason: focus can land on the
    input and be stolen on the next tick, and a value can change from a `fill()` that never went near
    the DOM's focus at all. So this clicks like a person, then types like one.

    **Past the end of the name**, which is where a person clicks to append, and not the box's centre,
    which is `click()`'s default. The input is `flex-1`, so its centre is wherever the row's other
    controls leave it: once #1053's More-actions trigger joined the row, the centre sat on the name's
    last glyph (0.18px past its end on macOS), and on the CI runners whose fallback sans-serif renders
    wider it fell before the final "d" -- typing then produced "session-secon-renamedd" on those hosts
    only, which read as a caret jumping mid-edit and was not.
    The caret is asserted before a key is pressed so a click that misses reads as a click that missed.
  */
  test("the hoisted name still takes the caret and the keystrokes", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const name = page.locator(".cadre-session-titlebar input");
    await expect(name).toHaveValue("session-second");
    const box = (await name.boundingBox())!;
    await name.click({ position: { x: box.width - 4, y: box.height / 2 } });
    const caret = () => name.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
    const end = "session-second".length;
    expect(await caret()).toEqual([end, end]);
    await page.keyboard.type("-renamed");

    await expect(name).toHaveValue("session-second-renamed");
    await expect(name).toBeFocused();

    // A regression floor for mid-string edits in the real webview: keys typed after moving the caret
    // go in there, and the caret is left after them. (A rename arriving *during* the edit is the unit
    // suite's case -- `SessionHeader.test.tsx` -- since this scenario has nothing that renames.)
    for (let i = 0; i < "-renamed".length; i += 1) await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("-v2");
    await expect(name).toHaveValue("session-second-v2-renamed");
    const mid = "session-second-v2".length;
    expect(await caret()).toEqual([mid, mid]);
  });

  /*
    The other half of the same rule, and the reason the hoist is scoped rather than unconditional.

    Workbench mode is where tabs mean something -- they are how a reader moves between editors -- so
    a header up there does not replace them, it halves them. Measured when this shipped unscoped:
    an 856px strip became 428px of tabs beside 428px of header, with the header naming the very
    session the tab beside it already named. So leaving buddy mode gives the strip back and returns
    the name to the pane, and this asserts both ends of that rather than just the absence.
  */
  test("leaving buddy mode gives the tab strip back and returns the name to the pane", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const chat = page.locator(".editor-group-container:has(.cadre-session-pane)");
    await expect(chat.locator(".cadre-session-titlebar")).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.setLayoutMode("workbench"));

    // Polled, because the slot is re-read on the relayout the mode change causes rather than from a
    // subscription -- so "not yet" and "never" look alike for a frame.
    await expect(page.locator(".cadre-session-titlebar")).toHaveCount(0);
    // Back in the pane, which is where every `SessionPanel` outside a workbench renders it. A slot
    // that had been detached without this would not fall back, it would make the name disappear.
    await expect(page.locator(".cadre-session-pane input[aria-label]").first()).toBeVisible();
    // And the tabs are visible again: the CSS that hides them is scoped to buddy mode too, so both
    // halves of the change come back together.
    await expect(page.locator(".tabs-container").first()).toBeVisible();
  });
});
