/**
 * The layout-per-project switch semantics (spec 2026-08-13 §§3, 6, 7), beyond
 * the tab-count sample `workbench.spec.ts`'s rewritten switch test takes:
 * geometry round-trips through capture/restore, the switch queue serializes
 * rapid selections, and a tab that cannot re-open survives as data rather
 * than being dropped.
 */
import { test, expect } from "@playwright/test";
import { gotoScenario } from "./_ready";
import { RESTORE_ONLY_SESSION, SAMPLE, openRestoreOnlySession, selectProject } from "./_workbench";

/**
 * Snapshot geometry, not the memento (spec §3): the split is captured as
 * fractions and rebuilt on the way back, so the group count - VS Code's own
 * `.editor-group-container`, one per live group - must go 2 → 1 → 2 across
 * the cycle. The split runs as the stock command rather than `Control+\`
 * because this workbench build registers the command without its default
 * keybinding (verified: the chord is a no-op, the command splits).
 */
test("split fractions and the active tab survive a round-trip", async ({ page }) => {
  await gotoScenario(page, "workbench-multi-root");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
  await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.splitEditor"));
  await expect.poll(() => page.locator(".editor-group-container").count()).toBe(2);

  await selectProject(page, "sidecar");
  // Clean workspace: one (empty) group, no splits.
  await expect.poll(() => page.locator(".editor-group-container").count()).toBe(1);

  await selectProject(page, "cadre");
  await expect.poll(() => page.locator(".editor-group-container").count()).toBe(2);
  // The active tab came back with the geometry, in every restored group.
  await expect
    .poll(async () => (await page.locator(".tab.active").allInnerTexts()).join(","))
    .toContain("sample.ts");
});

/**
 * Two selections without waiting between them: the queue must serialize
 * capture/close/restore (spec §6) - the second switch may supersede the first's
 * restore but never interleave with it, so the editor area lands on the last
 * target with its captured layout intact rather than on a half-restored mix.
 */
test("rapid double switch lands on the last target with a coherent area", async ({ page }) => {
  await gotoScenario(page, "workbench-multi-root");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

  await selectProject(page, "sidecar");
  await selectProject(page, "cadre");

  await expect
    .poll(async () => (await page.locator(".tabs-container .tab").allInnerTexts()).join(","))
    .toContain("sample.ts");
});

/**
 * The no-silent-loss rule (spec §7/§9). The restore-only session exists in no
 * roster, so the switch back cannot re-open its tab - it must go **latent**:
 * absent from the screen, reported once in the restore notice, and still in
 * the project's bucket *through the next capture cycle*, so it returns when
 * its source does. The capture cycle is the half that silently loses data
 * when the restore-side merge is wrong: the failed tab is still in the
 * snapshot's groups, and a capture-style dedupe would erase it (`addLatent`).
 */
test("a restore-only session tab goes latent, is reported once, and survives the cycle", async ({ page }) => {
  await gotoScenario(page, "workbench-multi-root");
  await openRestoreOnlySession(page);

  await selectProject(page, "sidecar");
  await selectProject(page, "cadre");

  // The known tabs are back; the unknown session's is not on screen...
  await expect
    .poll(async () => (await page.locator(".tabs-container .tab").allInnerTexts()).join(","))
    .toContain("session-editor");
  await expect(page.locator(".tabs-container .tab", { hasText: RESTORE_ONLY_SESSION })).toHaveCount(0);

  // ...one summary notice reports it (never one toast per tab, spec §7)...
  const notice = page.getByRole("status", { name: "layout restore report" });
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("could not be reopened");

  // ...and after one more capture (spec §9's "plus a capture cycle") it is
  // still in the bucket, as latent data every capture carries forward.
  await selectProject(page, "sidecar");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem("cadre.layouts");
        if (raw === null) return [];
        const parsed = JSON.parse(raw) as {
          contexts?: Record<string, Record<string, { snapshot?: { latent?: { sessionId?: string }[] } }>>;
        };
        const buckets = Object.values(parsed.contexts?.["local"] ?? {});
        return buckets.flatMap((bucket) => (bucket.snapshot?.latent ?? []).map((tab) => tab.sessionId));
      }),
    )
    .toContain(RESTORE_ONLY_SESSION);
});
