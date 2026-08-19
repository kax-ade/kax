/**
 * Rollback, as a data-compatibility procedure rather than a Git operation
 * (design doc section 13).
 *
 * A `git revert` of the views-mode cutover does **not** revert the state it
 * wrote: VS Code's editor-part memento lives in IndexedDB and outlives any
 * change to the code that produced it. So the downgrade path has three
 * obligations, and this file tests all three from the outside, against real
 * persisted state:
 *
 * 1. the **old** build's state is still there to go back to - `dockLayout` is
 *    retained in the store and the new workbench must never write to it;
 * 2. the **new** build tolerates payloads it did not write - unknown versions,
 *    corrupt mementos, and storage that is simply absent;
 * 3. after any of those, the next run is healthy again (upgrade -> use ->
 *    downgrade -> upgrade).
 *
 * **What is not tested here, stated plainly.** A *true* downgrade - running the
 * pre-cutover dockview build against storage this build wrote - cannot be
 * simulated, because that code was deleted by the cutover it is the rollback
 * for. What stands in for it is the pair of properties that downgrade depends
 * on: the old build's own state is untouched (test 1), and this build's state
 * lives in a namespace the old one never reads (VS Code's IndexedDB, not
 * `cadre.settings`). Anything beyond that would need the old bundle checked out
 * and served, which is a release-time exercise, not a suite this repo can run.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario, reloadWorkbench } from "./_ready";

/**
 * **This file's cases run one at a time, opting out of `fullyParallel` for this file only.**
 *
 * Every case here is a *sequence* of whole-workbench boots rather than one: seed a workbench, walk
 * away to a neutral page, rewrite VS Code's editor memento in IndexedDB, boot again, and in two of
 * them boot a third time to prove the next run recovers. That is 1.8 boots per case against at most
 * 1.05 in every other spec in this directory, and it is the only file near that — so when
 * `fullyParallel` (#305) let a file's own cases run at once, this is the file where the concurrent
 * weight landed.
 *
 * **The three runs that identify the cause, rather than a guess about it.**
 *
 * | run | mode | workers | result |
 * |---|---|---|---|
 * | before #305 | file-parallel | 3 | green, 5.9m — these five ran serially in one worker |
 * | 32167594443 | `fullyParallel` | 3 | the **three** cases that rewrite the memento failed |
 * | 32229004891 | `fullyParallel` | 2 | the **two** of those three that are adjacent failed |
 *
 * The failures are positional, which is what makes them diagnosable. Under `fullyParallel` each case
 * is its own job, and the jobs were *observed* to go out in declaration order, so N workers ran N
 * adjacent cases: at three workers all three memento-rewriting cases were in flight together and all
 * three timed out, and at two workers the adjacent pair did while the third — which then ran beside
 * another file — passed. The two failures were reported 0.48s apart (08:30:28.44 and 08:30:28.92),
 * i.e. they were the same 30 seconds. Locally, `--workers=3` puts these five cases on three
 * different workers before this line and on one after it, which is the mechanism confirmed directly.
 *
 * The remedy is therefore the arrangement that was green: this file's cases serialised, while
 * `fullyParallel` keeps working for every other file. `mode: "default"` rather than `"serial"`
 * deliberately — `"serial"` would *skip* the remaining cases after a failure, which is exactly the
 * evidence a future recurrence needs.
 *
 * **What this does not claim, stated precisely.** It removes one specific cause — two cases *of this
 * file* running at once — and it does not make a case here immune to a heavy case in another file
 * landing on the other worker; nothing short of one worker could. The pre-#305 baseline shows these
 * cases surviving cross-file company at a *higher* worker count, which is why that residual risk is
 * judged acceptable, but it shows they survived the schedules that run produced rather than every
 * schedule possible. If this file times out again while its own cases are serialised, that is the
 * evidence that the load is general rather than same-file, and the next lever is the worker count.
 */
test.describe.configure({ mode: "default" });

const SAMPLE = "C:/work/cadre/packages/client/src/sample.ts";
const SESSION_TYPE_ID = "cadre.sessionEditor";
const EDITOR_MEMENTO_KEY = "memento/workbench.parts.editor";
const SETTINGS_KEY = "cadre.settings";

/**
 * A page on the same origin that boots **no workbench**.
 *
 * Editing the memento from the app's own page is self-defeating: leaving it
 * fires `pagehide`, which flushes the parts' *current* state over whatever was
 * just written. `favicon.png` shares the origin - so it shares IndexedDB - and
 * runs none of our code.
 */
const NEUTRAL_PAGE = "/favicon.png";

/** VS Code names its workspace storage `vscode-web-state-db-<workspaceId>`. */
const DB_PREFIX = "vscode-web-state-db-";

/**
 * Rewrite the editor-part memento in place, from a page that will not flush over
 * it. `mutate` sees the stored string and returns its replacement, or `null` to
 * delete the key entirely.
 */
async function editStoredMemento(
  page: Page,
  mutate: (raw: string) => string | null,
): Promise<string> {
  await page.goto(NEUTRAL_PAGE);
  const result = await page.evaluate(
    async ({ prefix, key, source }) => {
      const rewrite = new Function(`return (${source})`)() as (raw: string) => string | null;
      const databases = await indexedDB.databases();
      for (const info of databases) {
        if (!info.name?.startsWith(prefix)) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(info.name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        if (!db.objectStoreNames.contains("ItemTable")) {
          db.close();
          continue;
        }
        const read = db.transaction("ItemTable", "readonly").objectStore("ItemTable");
        const existing = await new Promise<unknown>((resolve, reject) => {
          const request = read.get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        if (typeof existing !== "string") {
          db.close();
          continue;
        }
        const next = rewrite(existing);
        const transaction = db.transaction("ItemTable", "readwrite");
        const write = transaction.objectStore("ItemTable");
        if (next === null) write.delete(key);
        else write.put(next, key);
        // `oncomplete`, not the request's `onsuccess`: a successful request is
        // not a committed transaction, and returning on the latter would let the
        // navigation below race the write. That failure is invisible - the app
        // simply boots against the *original* memento and the test passes for
        // the wrong reason.
        await new Promise<void>((resolve, reject) => {
          transaction.oncomplete = () => resolve();
          transaction.onabort = transaction.onerror = () => reject(transaction.error);
        });
        db.close();
        return `${info.name}: ${next === null ? "deleted" : "rewritten"}`;
      }
      return "not found";
    },
    { prefix: DB_PREFIX, key: EDITOR_MEMENTO_KEY, source: mutate.toString() },
  );
  expect(result, "the editor memento should exist in workspace storage").not.toBe("not found");
  return result;
}

/**
 * Open a file and a session tab, then flush so both are in storage.
 *
 * The flush is awaited rather than left to `pagehide`: the listeners fire and
 * forget, so a navigation can outrun the IndexedDB write, and "the memento is
 * not there yet" is indistinguishable from "it was never written".
 */
async function seedTwoTabs(page: Page): Promise<void> {
  await gotoScenario(page, "workbench-shell");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
  await page.evaluate(() => window.__cadreWorkbench!.flush());
}

/**
 * The wiring every other persistence test now takes for granted.
 *
 * `reloadWorkbench` awaits an explicit flush so those tests are not a race - but
 * that means they would still pass with the `pagehide` listener deleted, and
 * "nothing restores because nobody asked the parts to save" is precisely the
 * failure `services.ts` documents finding the hard way. So this asserts the
 * listener alone: dispatch the event, call nothing else, and watch the memento
 * appear.
 */
test("pagehide alone makes the editor part write its memento", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

  // Nothing has asked the parts to save yet, so there is nothing to read: the
  // memento is written in response to `onWillSaveState`, not as tabs change.
  expect(await page.evaluate(() => window.__cadreWorkbench!.editorMemento())).toBeUndefined();

  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));

  await expect
    .poll(async () => page.evaluate(() => window.__cadreWorkbench!.editorMemento()))
    .toContain("sample.ts");
});

/**
 * The half of rollback that is about the *old* build.
 *
 * `dockLayout` is retained in the store for exactly one reason: a downgraded
 * build reads it to rebuild its panels. Nothing in views mode writes it, and
 * this is what fails if something starts to - the value a user last had under
 * dockview must still be there, byte for byte, after a session under the new
 * workbench.
 *
 * Against the **real entry** (`/index.html`), not a scenario:
 * `createScenarioContext` calls `setDockLayout(undefined)` to keep scenarios from
 * leaking into one another, which would make a scenario page prove the opposite
 * of what is claimed here.
 */
test("the retained dockLayout survives a session in the new workbench", async ({ page }) => {
  const layout = { grid: { root: { type: "branch", size: 800 } }, panels: { "panel-1": { id: "panel-1" } } };
  await page.addInitScript(
    ({ key, value }) => {
      localStorage.setItem(key, JSON.stringify({ dockLayout: value, name: "rollback-fixture" }));
    },
    { key: SETTINGS_KEY, value: layout },
  );

  await page.goto("/index.html");
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });
  // The entry writes settings back on boot (theme bootstrap alone triggers a
  // save), so by now the round trip has happened at least once.
  await expect
    .poll(async () => page.evaluate((key) => localStorage.getItem(key), SETTINGS_KEY))
    .toContain("dockLayout");

  await page.reload();
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  const persisted = await page.evaluate((key) => localStorage.getItem(key), SETTINGS_KEY);
  const parsed = JSON.parse(persisted!) as { dockLayout?: unknown };
  expect(parsed.dockLayout).toEqual(layout);
});

/**
 * Downgrade -> upgrade, in the shape this build can actually be handed: a
 * payload written by a version it does not know.
 *
 * The editor part must drop *that editor* and restore the rest. A deserializer
 * that threw would take the whole layout with it; one that guessed would reopen
 * a tab whose meaning had changed.
 */
test("a session payload from an unknown version is dropped, and the rest restores", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  // A session `AppShell` will **not** reopen on boot, so its absence after the
  // reload is evidence about the deserializer rather than about the shell.
  await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-that-vanished"));
  await expect(page.locator(".tabs-container .tab")).toHaveCount(3);
  await page.evaluate(() => window.__cadreWorkbench!.flush());

  await editStoredMemento(page, (raw) => {
    const patch = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(patch);
        return;
      }
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (record.id === "cadre.sessionEditor" && typeof record.value === "string") {
        record.value = JSON.stringify({ ...JSON.parse(record.value as string), v: 99 });
      }
      Object.values(record).forEach(patch);
    };
    const memento = JSON.parse(raw) as unknown;
    patch(memento);
    return JSON.stringify(memento);
  });

  await gotoScenario(page, "workbench-shell");

  // `allInnerTexts()` is a **one-shot** read: it does not auto-wait, so a snapshot taken the moment
  // the scenario reports ready can catch the strip before the editor part has restored into it and
  // come back `[]`. That is how this failed on a CI runner - `file tab missing from ` with nothing
  // after the "from". Waiting for the tab that must be there fixes the read without softening the
  // check: an empty strip still fails, and `toBeVisible` additionally requires the tab to be shown
  // rather than merely present in the DOM.
  const tabStrip = page.locator(".tabs-container .tab");
  // The file tab is the proof that the restore ran at all rather than being
  // abandoned - "no tabs" would pass a weaker assertion for the wrong reason.
  await expect(tabStrip.filter({ hasText: "sample.ts" })).toBeVisible();
  const tabs = await tabStrip.allInnerTexts();
  // And the unreadable session is gone rather than resurrected as an unknown
  // editor. `session-editor` is back only because `AppShell` opens the active
  // session on boot, which is a live open and not a restore.
  expect(tabs.some((text) => text.includes("session-that-vanished")), `unknown-version tab in ${tabs}`).toBe(false);

  // Upgrade again: this run rewrote the memento with payloads it understands, so
  // the next one restores cleanly.
  await reloadWorkbench(page);
  // This is the read that actually came back empty on CI; both tabs are now waited for directly,
  // which says the same thing the two `some(...)` assertions did and survives a slow restore.
  await expect(tabStrip.filter({ hasText: "sample.ts" })).toBeVisible();
  await expect(tabStrip.filter({ hasText: "session-editor" })).toBeVisible();
  const active = await page.evaluate(() => window.__cadreWorkbench!.activeEditor());
  expect(active?.typeId === SESSION_TYPE_ID || active?.resource?.includes("sample.ts")).toBe(true);
});

/**
 * A memento that is not JSON at all - the shape a half-written or
 * differently-versioned storage record takes. The window must still open.
 */
test("a corrupt editor memento does not stop the workbench booting", async ({ page }) => {
  await seedTwoTabs(page);
  await editStoredMemento(page, () => "{ this is not json");

  await gotoScenario(page, "workbench-shell");

  // The parts are up and the shell is usable, which is the whole requirement.
  await expect(page.locator("[data-workbench-part='editor'] .part")).toHaveCount(1);
  await expect(page.locator("[data-workbench-part='sidebar'] .part")).toHaveCount(1);
  await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
  // And the corruption actually took effect. Without this the test would pass
  // just as happily against the *original* memento - "it booted" is true either
  // way - so assert the thing that can only be true if the restore was skipped:
  // the file tab did not come back.
  const booted = await page.locator(".tabs-container .tab").allInnerTexts();
  expect(booted.filter((text) => text.includes("sample.ts")), `restored from a corrupt memento`).toEqual([]);

  // And it recovers: the next run persists and restores normally.
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
  await reloadWorkbench(page);
  const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
  expect(tabs.some((text) => text.includes("sample.ts")), `file tab missing from ${tabs}`).toBe(true);
});

/**
 * Storage that is simply gone - the state after a downgrade that cleared it, or
 * after a first install. This is the baseline the other two degrade *to*, so it
 * has to be a clean start rather than an error.
 */
test("absent workspace storage is a cold start, not a failure", async ({ page }) => {
  await seedTwoTabs(page);
  await editStoredMemento(page, () => null);

  await gotoScenario(page, "workbench-shell");

  await expect(page.locator("[data-workbench-part='editor'] .part")).toHaveCount(1);
  const tabs = await page.locator(".tabs-container .tab").allInnerTexts();
  // Exactly the tab `AppShell` opens for the active session: nothing restored,
  // nothing left over.
  expect(tabs.filter((text) => text.includes("sample.ts"))).toEqual([]);
  await expect(page.locator("[data-cadre-session-pane][data-session-id='session-editor']")).toHaveCount(1);
});
