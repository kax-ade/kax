/**
 * Two defects of the session pane's *actions*, both measured by driving the app.
 *
 * - The take-over confirmation was announced to nobody: a `role="alertdialog"` appeared with focus
 *   still on the button behind it, and `alertdialog` has no implicit live behaviour, so a screen
 *   reader said nothing and its user's honest conclusion was that the button did not work.
 * - Double-clicking an expensive action sent it twice. Nothing on screen changed in between, because
 *   nothing changes until the daemon answers - and for a take-over that answer is on the far side of
 *   stopping an external process.
 *
 * Both are asserted against **what the page did**: where focus went, and how many commands reached
 * the transport. Neither can be satisfied by an attribute being present.
 */
import { expect, test, type Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/** Commands of one type the page put on the wire - the only place a duplicate send is visible. */
async function countSent(page: Page, type: string): Promise<number> {
  return page.evaluate(
    (wanted) => ((window.__cadreScenario?.sent ?? []) as { type?: string }[]).filter((c) => c.type === wanted).length,
    type,
  );
}

/** What has focus, named the way the assertion wants to read. */
async function focused(page: Page): Promise<{ tag: string; text: string }> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return { tag: el?.tagName.toLowerCase() ?? "none", text: (el?.textContent ?? "").trim().slice(0, 60) };
  });
}

test.describe("the take-over confirmation", () => {
  const open = async (page: Page): Promise<void> => {
    await gotoScenario(page, "multi-human-presence");
    // By keyboard, because the defect is a keyboard-and-screen-reader defect: a mouse user sees the
    // strip appear and a keyboard user was given nothing at all.
    await page.getByRole("button", { name: "Take the keyboard from Bea" }).focus();
    await page.keyboard.press("Enter");
  };

  test("moves focus to the safe answer, and says what it is asking", async ({ page }) => {
    await open(page);

    const confirmation = page.getByRole("alertdialog");
    await expect(confirmation).toBeVisible();
    // Focus is *inside* it, on the answer that interrupts nobody. This is what makes it announced at
    // all: an `alertdialog` nobody is focused into is silent.
    await expect(confirmation.getByRole("button", { name: "Leave it" })).toBeFocused();

    // Named and described by text that is really on screen - resolved through the ids the way a
    // screen reader resolves them, not asserted as the presence of an attribute.
    const spoken = await page.evaluate(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      const read = (attr: string): string | null => {
        const id = dialog?.getAttribute(attr);
        return id === null || id === undefined ? null : document.getElementById(id)?.textContent?.trim() ?? null;
      };
      return { name: read("aria-labelledby"), description: read("aria-describedby") };
    });
    expect(spoken.name).toContain("Take the keyboard from Bea");
    expect(spoken.description).toContain("interrupts them mid-message");
  });

  test("Escape declines it and hands focus back to the button that opened it", async ({ page }) => {
    await open(page);
    await page.keyboard.press("Escape");

    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Take the keyboard from Bea" })).toBeFocused();
    // Declining sends nothing: the whole point of the confirmation is that `force` travels only from
    // an answer the user actually gave.
    expect(await countSent(page, "session.takeover")).toBe(0);
  });

  test("answering it either way leaves focus somewhere, never on <body>", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Leave it" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect((await focused(page)).tag).not.toBe("body");
    await expect(page.getByRole("button", { name: "Take the keyboard from Bea" })).toBeFocused();

    // ...and the other answer, which is the one that sends the forced take-over.
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Take it" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect((await focused(page)).tag).not.toBe("body");
    const forced = await page.evaluate(
      () => ((window.__cadreScenario?.sent ?? []) as { type?: string; force?: boolean }[])
        .filter((c) => c.type === "session.takeover"),
    );
    expect(forced).toEqual([expect.objectContaining({ force: true })]);
  });

  /**
   * The confirmation is **re-openable and un-re-sendable**, which is not the same guard as the one
   * on the buttons that open things.
   *
   * Disabling the opener would have been the obvious fix and is the wrong one: the confirmation
   * restores focus to that opener, and a `disabled` control cannot take focus - so it would have
   * traded a double send for a lost keyboard. Instead the answer inside is what goes inert.
   */
  test("re-opening after confirming cannot send the forced take-over twice", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Take it" }).click();

    // Still reachable, still focusable: this is the element focus was just handed back to.
    const opener = page.getByRole("button", { name: "Take the keyboard from Bea" });
    await expect(opener).toBeEnabled();
    await opener.click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await page.getByRole("button", { name: "Sending…" }).click({ force: true });

    expect(await countSent(page, "session.takeover")).toBe(1);
  });
});

test.describe("an expensive action clicked twice", () => {
  /**
   * The take-over that stops a process outside CADRE. Measured sending **two** `session.takeover`,
   * and the second is worse than noise: `manager.ts` guards re-entrant `awaken`, but `liveness.stop()`
   * runs before that guard, so the duplicate can come back as a refusal for work that succeeded.
   */
  test("take over sends one session.takeover, and says it is working", async ({ page }) => {
    await gotoScenario(page, "occupied-session");
    const button = page.getByRole("button", { name: /^Take over/ }).last();

    await button.dblclick();

    expect(await countSent(page, "session.takeover")).toBe(1);
    // Acknowledged, not merely inert: the pane cannot change until the daemon answers, so without
    // this the click has no visible effect for seconds.
    await expect(page.getByRole("button", { name: /Stopping that process/ })).toBeDisabled();
  });

  test("both take-over buttons are guarded together, because they send the same command", async ({ page }) => {
    await gotoScenario(page, "occupied-session");
    // The view bar's "Take over" and the transcript's "Take over (stops that process)" are two
    // controls for one command and are on screen at the same time. Guarding them separately would
    // guard neither.
    await page.getByRole("button", { name: "Take over", exact: true }).click();
    await page.getByRole("button", { name: /Stopping that process/ }).click({ force: true });
    expect(await countSent(page, "session.takeover")).toBe(1);
  });

  test("take the keyboard sends one turn.acquire", async ({ page }) => {
    await gotoScenario(page, "session-transcript");
    await page.getByRole("button", { name: "Take the keyboard" }).dblclick();

    expect(await countSent(page, "turn.acquire")).toBe(1);
    await expect(page.getByRole("button", { name: "Asking…" })).toBeDisabled();
  });
});
