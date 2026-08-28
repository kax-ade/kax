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
import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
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

  test("both take-over buttons are guarded together for a viewer who may take over", async ({ page }) => {
    await gotoScenario(page, "occupied-session");
    /*
      The view bar's "Take over" and the transcript's "Take over (stops that process)" are two
      controls for one command and are on screen at the same time. Guarding them separately would
      guard neither.

      **"For a viewer who may take over" is load-bearing, and it used to be an accident** (issue
      #251). This asserted the pairing unconditionally, and the issue reasonably read that as the
      test having *decided* an observer gets both controls. It had not: `git blame` puts the whole
      block in `f764b71`, an accessibility commit about focus and double-clicks that mentions no
      role at all, and `occupied-session` seeds no presence - so the pane's `collaborator` default
      applied and the observer case was never on screen here. Nobody decided it; the scenario
      decided it by omission.

      An observer is now offered neither control, because the daemon refuses their
      `session.takeover` (`crates/cadre-daemon/src/ops.rs`, `refuse_observer` at the top of
      `takeover`). That is exactly the shape this test cannot notice on its own: "one command was
      sent" is satisfied by a pane that sends none, and the first `click()` would fail with a
      timeout naming a missing button rather than a role. So the premise is asserted instead of
      assumed - it lives in another file and can change without this one being touched.
    */
    await expect(page.getByRole("note", { name: "takeover unavailable" })).toHaveCount(0);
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

/**
 * The hovered primary button, measured on the real element rather than derived from the palette.
 *
 * `hover:bg-primary/90` was an *alpha fade*: it made the fill translucent, so it composited the
 * brand colour towards whatever sat behind it, and on a light page hovering **lightened** the
 * button. The white label measured 3.84 against the 4.5 body-text floor — in the single state where
 * the reader is certainly looking at it.
 *
 * This hovers the button and reads what the browser actually paints, so it fails both ways the fix
 * could rot: a palette drifting, and someone reinstating an opacity hover. A test computing the
 * ratio from the palette alone would stay green through the second, which is the likelier one.
 */
test.describe("primary button contrast", () => {
  test("the label stays above the body-text floor while the button is hovered", async ({ page }) => {
    await gotoScenario(page, "session-transcript");
    const send = page.getByRole("button", { name: "Send message" });
    /*
      The composer by its own attribute, not by role.

      `data-cadre-composer` is what every other part of the app already uses to mean "the composer",
      from the workbench's tab-focus handler to the mention menu itself
      (`transcript/Transcript.tsx`). It is the same element in a draft pane, and it does not go
      through a translated label - which matters here because this case is measuring the *Send
      button's* contrast and only needs something in the field so the button is enabled.

      It used to be written this way for a worse reason: `InlineMentionMenu` put `role="combobox"` on
      the session composer permanently (#472), so `getByRole("textbox", { name: "Message" })` stopped
      matching. That role is gone - a `<textarea>` may not carry it - and the composer is a `textbox`
      again, which the case below asserts on purpose. This locator stays regardless, on its own
      merits.
    */
    await page.locator("textarea[data-cadre-composer]").fill("a message, so Send is enabled");
    await send.hover();

    const ratio = await send.evaluate((el) => {
      const channels = (input: string): number[] => {
        const n = (input.match(/[\d.]+/g) ?? []).map(Number);
        // `color(srgb 0.26 …)` is 0..1; `rgb(76, 103, 251)` is 0..255. Normalise to 0..1.
        const rgb = input.startsWith("color(") ? n.slice(0, 3) : n.slice(0, 3).map((c) => c / 255);
        const alpha = n.length > 3 ? (n[3] ?? 1) : 1;
        return [...rgb, alpha];
      };
      /**
       * **Composite, do not read the declared value.** An alpha hover reports
       * `rgba(r, g, b, 0.9)` here, and taking those three channels measures the colour the button
       * would be if it were opaque - which is the at-rest colour, and passes. What the user sees is
       * that fill blended into whatever is behind it, which on a light page is *lighter*. Reading
       * the declaration instead of the composite is precisely how this defect stayed invisible.
       */
      const opaqueBehind = (start: Element | null): number[] => {
        for (let e = start; e; e = e.parentElement) {
          const c = channels(getComputedStyle(e).backgroundColor);
          if ((c[3] ?? 0) === 1) return c;
        }
        return [1, 1, 1, 1];
      };
      const luminance = (c: number[]): number => {
        const [r, g, b] = c.slice(0, 3).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
        return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
      };
      const style = getComputedStyle(el);
      const behind = opaqueBehind(el.parentElement);
      /**
       * **Element `opacity` counts, and it is the form this defect actually took.** The composer's
       * Send used `hover:opacity-90`, which fades the whole element - label and fill together - into
       * the page. It appears in no colour property at all, so a test reading only
       * `backgroundColor` measures an opaque button and passes while the real one is washed out.
       * Folded in for every ancestor, because opacity multiplies down the tree.
       */
      let opacity = 1;
      for (let e: Element | null = el; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
      const over = (c: number[], a: number): number[] =>
        [0, 1, 2].map((i) => (c[i] ?? 0) * a + (behind[i] ?? 0) * (1 - a));

      const fill = channels(style.backgroundColor);
      const paintedFill = over(fill, (fill[3] ?? 1) * opacity);
      // The label is opaque over the fill, then the pair is composited at the element's opacity.
      const paintedLabel = over(channels(style.color), opacity);
      const [hi, lo] = [luminance(paintedLabel), luminance(paintedFill)].sort((a, b) => b - a);
      return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
    });

    expect(ratio, `hovered Send label measured ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });
});
