import { expect, test } from "./_fixtures.js";
import type { Locator, Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

declare global {
  interface Window {
    /** Installed by `session-rounds-windowed*`. See the scenario's `installStreamHook`. */
    __cadreStreamEvent?: (event: { kind: string; data: unknown }) => void;
  }
}

/**
 * **Sending scrolls to the end, and the end is followed until the reader leaves it.**
 *
 * The three behaviours a chat owes its reader, posed on the live windowed scenario through the same
 * `applyEvent` the transport calls:
 *
 * 1. sending a message takes the reader to the end, wherever they were reading;
 * 2. a reader standing at the end stays there while the agent streams;
 * 3. a reader who scrolls up mid-stream is left where they put themselves.
 */
for (const scenario of ["session-rounds-windowed-live", "chat-follow-workbench", "chat-follow-buddy"]) test.describe(`the transcript's end, on send and while the agent streams (${scenario})`, () => {
  function viewport(page: Page): Locator {
    return page.locator("[data-transcript-viewport]").first();
  }

  async function distanceFromEnd(page: Page): Promise<number> {
    return viewport(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  }

  async function stream(page: Page, label: string, chunks: number): Promise<void> {
    for (let i = 0; i < chunks; i += 1) {
      await page.evaluate(
        ([text]) => window.__cadreStreamEvent?.({ kind: "assistant_text", data: { text } }),
        [`${label} ${i}. ${"More of the reply, long enough to wrap onto a further line of the transcript. ".repeat(3)}`] as const,
      );
      await page.waitForTimeout(60);
    }
  }

  /** Scroll the way a person does - a wheel over the transcript - not by writing `scrollTop`. */
  async function wheelUp(page: Page, pixels: number): Promise<void> {
    const box = await viewport(page).boundingBox();
    if (!box) throw new Error("no viewport");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -pixels);
    await page.waitForTimeout(250);
  }

  test("sending a message takes a reader who was reading history to the end", async ({ page }) => {
    await gotoScenario(page, scenario);
    await page.waitForTimeout(600);
    await wheelUp(page, 1500);
    expect(await distanceFromEnd(page)).toBeGreaterThan(800);

    const composer = page.getByRole("textbox", { name: "message" });
    await composer.fill("scroll me to the end please");
    await composer.press("Enter");

    await expect.poll(() => distanceFromEnd(page), { timeout: 4_000 }).toBeLessThan(2);

    // And the end is then followed, as for any reader standing on it: the reply streams in under them.
    await stream(page, "reply", 5);
    expect(await distanceFromEnd(page)).toBeLessThan(2);
  });

  test("a reader at the end is followed while the agent streams", async ({ page }) => {
    await gotoScenario(page, scenario);
    await page.waitForTimeout(600);
    await expect.poll(() => distanceFromEnd(page), { timeout: 4_000 }).toBeLessThan(2);

    for (let round = 0; round < 3; round += 1) {
      await stream(page, `follow ${round}`, 6);
      expect(await distanceFromEnd(page), `fell behind after burst ${round}`).toBeLessThan(2);
    }
    await expect(page.getByText("follow 2 5.", { exact: false }).first()).toBeInViewport();
  });

  /**
   * A whole turn, not just text: the message, the running state, thinking, tool calls with results,
   * then the reply - each of which adds rows rather than growing one. The reader at the end must be
   * at the end after every step, which is what "keeps following" means while an agent works.
   */
  test("a reader at the end is followed through a whole turn of tool calls and output", async ({ page }) => {
    await gotoScenario(page, scenario);
    // On CI, injecting the events and reading the scroll position used about 20 s of the test budget.
    test.setTimeout(60_000);
    await page.waitForTimeout(600);
    await expect.poll(() => distanceFromEnd(page), { timeout: 4_000 }).toBeLessThan(2);

    const turn: { kind: string; data: unknown }[] = [
      { kind: "user_message", data: { text: "run the checks and summarise them" } },
      { kind: "state_update", data: { state: "running" } },
      { kind: "thinking", data: { text: "Working out which checks to run first. ".repeat(6) } },
    ];
    for (let i = 0; i < 6; i += 1) {
      turn.push({ kind: "tool_call", data: { toolCallId: `t-${i}`, name: "Bash", input: { command: `pnpm test --filter step-${i}` } } });
      turn.push({ kind: "tool_result", data: { toolCallId: `t-${i}`, output: `step ${i}: ${"ok ".repeat(40)}` } });
    }
    for (let i = 0; i < 6; i += 1) {
      turn.push({ kind: "assistant_text", data: { text: `Summary part ${i}. ${"Everything passed in this part of the run. ".repeat(4)}` } });
    }
    for (const [index, event] of turn.entries()) {
      await page.evaluate((e) => window.__cadreStreamEvent?.(e), event);
      await page.waitForTimeout(80);
      expect(await distanceFromEnd(page), `fell behind at step ${index} (${event.kind})`).toBeLessThan(2);
    }
  });

  /**
   * "Stop and send" on the queue strip is a send too, made outside the composer: pressed while
   * reading history, it takes the reader to the end like Enter does.
   */
  test("sending a queued message from the strip takes the reader to the end", async ({ page }) => {
    await gotoScenario(page, scenario);
    await page.waitForTimeout(600);
    // A running turn, so the composer queues rather than sends.
    await page.evaluate(() => window.__cadreStreamEvent?.({ kind: "state_update", data: { state: "running" } }));
    const composer = page.getByRole("textbox", { name: "message" });
    await composer.fill("queued behind the running turn");
    await composer.press("Enter");
    // The daemon owns the queue and says so with `queue.state`; the mock has no daemon, so the spec
    // says it on the daemon's behalf, for the session this scenario shows.
    const sessionId = scenario === "session-rounds-windowed-live" ? "session-claude" : "session-editor";
    await page.evaluate((id) => {
      (window as unknown as { __cadreScenario?: { emit(e: unknown): void } }).__cadreScenario?.emit({
        type: "queue.state",
        sessionId: id,
        entries: [{ id: "q-1", userId: "gui-scenario", name: "Scenario User", text: "queued behind the running turn", at: new Date().toISOString() }],
      });
    }, sessionId);
    const sendNow = page.getByRole("button", { name: /^(Stop and send|Send now)$/ }).first();
    await expect(sendNow).toBeVisible({ timeout: 5_000 });

    await wheelUp(page, 1500);
    expect(await distanceFromEnd(page)).toBeGreaterThan(800);
    await sendNow.click();
    await expect.poll(() => distanceFromEnd(page), { timeout: 4_000 }).toBeLessThan(2);
  });

  /**
   * The send's scroll is an intent that chases the end while the message and reply arrive, and the
   * reader must still be able to leave straight away: scroll up right after sending, and the reply
   * streaming in must not drag them back.
   */
  test("a reader who scrolls up right after sending is left there while the reply streams", async ({ page }) => {
    await gotoScenario(page, scenario);
    await page.waitForTimeout(600);
    const composer = page.getByRole("textbox", { name: "message" });
    await composer.fill("send and then look back up");
    await composer.press("Enter");
    await expect.poll(() => distanceFromEnd(page), { timeout: 4_000 }).toBeLessThan(2);

    await wheelUp(page, 700);
    const parkedTop = await viewport(page).evaluate((el) => el.scrollTop);
    expect(await distanceFromEnd(page)).toBeGreaterThan(400);
    await stream(page, "reply after send", 8);
    await page.waitForTimeout(300);
    const nowTop = await viewport(page).evaluate((el) => el.scrollTop);
    expect(Math.abs(nowTop - parkedTop), "the reader was dragged back to the end").toBeLessThan(4);
  });

  /**
   * The same with as little pause as Playwright allows between the send and the wheel. A review
   * worried that a scroll-up landing before the send's own scroll event would be read as an
   * in-flight downward scroll and leave the intent alive; separate `press`/`wheel` calls cannot
   * force that exact interleaving, so this is a guard for the common case of a quick scroll-up, not
   * a proof of that race. It passes against the unmodified vendored hook, which is why that hook is
   * not changed.
   */
  test("a reader who scrolls up in the same instant as sending is still left there", async ({ page }) => {
    await gotoScenario(page, scenario);
    await page.waitForTimeout(600);
    await wheelUp(page, 1500);
    const box = await viewport(page).boundingBox();
    const composer = page.getByRole("textbox", { name: "message" });
    await composer.fill("send while looking back up");
    await composer.press("Enter");
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, -700);
    await page.waitForTimeout(250);
    const parkedTop = await viewport(page).evaluate((el) => el.scrollTop);
    // The reader really left the end, so "not moved" below means something.
    expect(await distanceFromEnd(page)).toBeGreaterThan(400);
    await stream(page, "reply in the same instant", 8);
    await page.waitForTimeout(300);
    const nowTop = await viewport(page).evaluate((el) => el.scrollTop);
    expect(Math.abs(nowTop - parkedTop), "the reader was dragged back to the end").toBeLessThan(4);
  });

  test("a reader who scrolls up mid-stream is left where they put themselves", async ({ page }) => {
    await gotoScenario(page, scenario);
    await page.waitForTimeout(600);
    await stream(page, "before", 4);
    expect(await distanceFromEnd(page)).toBeLessThan(2);

    await wheelUp(page, 600);
    const parkedTop = await viewport(page).evaluate((el) => el.scrollTop);
    expect(await distanceFromEnd(page)).toBeGreaterThan(400);

    await stream(page, "after", 8);
    await page.waitForTimeout(300);
    const nowTop = await viewport(page).evaluate((el) => el.scrollTop);
    expect(Math.abs(nowTop - parkedTop), "the reader was moved while reading").toBeLessThan(4);
    expect(await distanceFromEnd(page)).toBeGreaterThan(400);
  });
});
