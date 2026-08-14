/**
 * **The crash reporter is itself under test**, because a diagnostic nobody has seen fire is a
 * comment.
 *
 * Issue #66 is a renderer that dies about once in seventy CI runs and cannot be reproduced on
 * demand. The only way to be sure the instrument will work when that happens again is to kill a
 * renderer here, deliberately, and assert that the exit code and the memory reading come back —
 * which is what `Page.crash` is for. It kills the renderer the way the flake does (the process
 * simply stops existing) and leaves the browser alive, so the worker carries on to the next spec.
 *
 * If `_fixtures.ts` ever stops attaching the browser CDP session — a Playwright upgrade, a config
 * that switches browsers, a refactor that drops the auto fixture — this goes red instead of the
 * next crash arriving as bare "Page crashed" again.
 */
import { test, expect } from "./_fixtures.js";

test("a renderer that dies is reported with its exit code", async ({ page, context, browserCrashes }) => {
  await page.goto("about:blank");
  const session = await context.newCDPSession(page);
  // Matched on the target, not on "the most recent crash": another page in this worker's browser
  // could die at the same moment, and then the assertions below would be about somebody else's
  // renderer - a test that passes or fails for a reason it does not name.
  const { targetInfo } = await session.send("Target.getTargetInfo");

  // Fire and forget: the reply never comes, because the process answering it is the one being
  // killed. Awaiting it would hang until the protocol timeout.
  void session.send("Page.crash").catch(() => {});

  const mine = () => browserCrashes.find((crash) => crash.targetId === targetInfo.targetId);
  await expect.poll(mine, { timeout: 15_000 }).toBeDefined();
  const crash = mine()!;
  expect(crash.status).toBe("crashed");
  // `Page.crash` traps, and the two platforms spell that trap differently: Windows reports the
  // NTSTATUS 0x80000003 (STATUS_BREAKPOINT), POSIX reports 128 + SIGTRAP. Pinned to the running
  // platform rather than to either constant, because the value matters less than the fact that a
  // real exit code arrives at all - that is the field #66 needs and Playwright's error does not
  // carry. This spec was written while the job ran on windows-latest and went red the moment #78
  // moved it to ubuntu-latest, where the same crash arrives as 133.
  expect(crash.errorCode >>> 0).toBe(process.platform === "win32" ? 0x8000_0003 : 128 + 5);
  expect(crash.freeMemoryMb).toBeGreaterThan(0);
  expect(Date.parse(crash.at)).not.toBeNaN();
});
