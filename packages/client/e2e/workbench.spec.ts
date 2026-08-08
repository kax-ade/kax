/**
 * The views-mode gate.
 *
 * This phase's failures are **silent**. Forget `.monaco-workbench` on the host and
 * every part renders unstyled with no error; give a part slot no definite box and
 * it lays out at zero and stays there; register the chat view in its own view
 * container and opening it merely *switches away from* the file explorer. None of
 * that throws, none of it fails a unit test, and a screenshot only catches it if
 * a human looks. So the contracts are asserted here, as measurements.
 *
 * The second half is behaviour parity. `DockController`, `DockTab` and
 * `labels.ts` were deleted with their tests; the behaviours they owned - dirty
 * indication, close-confirm, back/forward, and "closing a tab must not end the
 * session" - are now VS Code's, and this is where they are re-asserted against
 * the real services rather than against a fake dock.
 */
import { test, expect, type Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

const SAMPLE = "C:/work/cadre/packages/client/src/sample.ts";

/**
 * Panes are identified by their header title, not by an id.
 *
 * Worth stating, because the obvious guess is wrong: `registerCustomView` takes
 * an `id`, but the rendered `.pane` element carries no id attribute at all -
 * only a `data-keybinding-context` number. The title is the only stable handle
 * the DOM offers, and it is also what a user reads.
 */
const CHAT_PANE = "Chats";
const PROJECTS_PANE = "Projects";
/** The file explorer pane is titled after the workspace folder. */
const FILE_PANE = "cadre";
const PANES = [CHAT_PANE, PROJECTS_PANE, FILE_PANE];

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
      const header = document.querySelector<HTMLElement>(".pane-header");
      if (!part || !header) return null;
      return {
        // `.monaco-workbench .part { ... position: relative }` - unset without the scope.
        partPosition: getComputedStyle(part).position,
        // Pane headers get an explicit height from paneCompositePart.css.
        headerHeight: header.getBoundingClientRect().height,
        insideWorkbench: Boolean(part.closest(".monaco-workbench")),
      };
    });

    expect(resolved).not.toBeNull();
    expect(resolved!.insideWorkbench).toBe(true);
    expect(resolved!.partPosition).not.toBe("static");
    expect(resolved!.headerHeight).toBeGreaterThan(10);
  });

  /**
   * The reason both views are registered into `workbench.view.explorer`: a
   * sidebar part shows one *container* at a time, so separate containers would
   * make opening one hide the other - and the requirement that chat and files be
   * simultaneously visible and resizable would fail with no error.
   */
  test("chat, projects and the file explorer are visible at the same time", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");

    const heights = await paneHeights(page);
    for (const title of PANES) {
      expect(heights[title], `${title} should be on screen with a real height`).toBeGreaterThan(20);
    }

    // All three in **one** composite, i.e. one view container - which is the
    // whole reason they can be on screen together.
    const composites = await page.evaluate(
      (titles) =>
        titles
          .map((title) => {
            const header = [...document.querySelectorAll(".pane-header .title")].find(
              (node) => node.textContent === title,
            );
            return header?.closest(".composite")?.parentElement?.className ?? "?";
          })
          .filter((value, index, all) => all.indexOf(value) === index),
      PANES,
    );
    expect(composites).toHaveLength(1);
    expect(composites[0]).not.toBe("?");
  });

  test("dragging the sash between two panes resizes both", async ({ page }) => {
    await gotoScenario(page, "workbench-shell");

    const heightsBefore = await paneHeights(page);
    // The topmost sash is the one between Chats and Projects; DOM order is not
    // visual order here, so pick by position rather than by index.
    const boxes = await page.locator(".monaco-sash.horizontal").evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().toJSON() as { x: number; y: number; width: number; height: number }),
    );
    expect(boxes.length, "the sidebar panes should be separated by sashes").toBeGreaterThan(0);
    const sash = boxes.reduce((top, box) => (box.y < top.y ? box : top));

    await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
    await page.mouse.down();
    await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2 + 120, { steps: 8 });
    await page.mouse.up();

    const heightsAfter = await paneHeights(page);
    expect(heightsAfter[CHAT_PANE], "the pane above the sash should have grown").toBeGreaterThan(
      heightsBefore[CHAT_PANE]!,
    );
    // Something below gave up the space - the panes share one split view, which
    // is exactly what "independently resizable, both visible" requires.
    const shrank = [PROJECTS_PANE, FILE_PANE].some((title) => heightsAfter[title]! < heightsBefore[title]!);
    expect(shrank, "a neighbouring pane should have shrunk").toBe(true);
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
});

async function paneHeights(page: Page): Promise<Record<string, number>> {
  return page.evaluate((titles) => {
    const out: Record<string, number> = {};
    for (const title of titles) {
      const header = [...document.querySelectorAll(".pane-header .title")].find(
        (node) => node.textContent === title,
      );
      out[title] = header?.closest(".pane")?.getBoundingClientRect().height ?? 0;
    }
    return out;
  }, PANES);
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

    await page.reload();
    await page.waitForSelector("html[data-scenario-ready=true]");

    const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(tabs.some((text) => text.includes("sample.ts")), `file tab missing from ${tabs}`).toBe(true);
    expect(
      tabs.some((text) => text.includes("session-editor")),
      `session tab missing from ${tabs} - is the editor serializer registered?`,
    ).toBe(true);
    // The restored session tab is a real session editor, not an "unknown editor"
    // placeholder, and its pane rendered.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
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

    await page.reload();
    await page.waitForSelector("html[data-scenario-ready=true]");

    const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
    expect(tabs.some((text) => text.includes("session-that-vanished"))).toBe(true);

    // Restored, but not active - `AppShell` re-opens the *live* session on boot.
    // Selecting the dead one is what a user would do, and the pane explains
    // itself rather than showing an empty editor or an "unknown editor" stub.
    await page.locator(".tabs-container .tab", { hasText: "session-that-vanished" }).click();
    await expect(page.getByLabel("session unavailable")).toBeVisible();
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
