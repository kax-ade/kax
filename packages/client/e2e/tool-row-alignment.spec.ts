import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A tool row hangs on the paragraph's own left edge (#1094).**
 *
 * The owner's words: "the tool use should be horizontally aligned with normal UI paragraphs, now they
 * are a bit right of normal UI." Measured on a 1440px pane before the change, that "bit" was exactly
 * eight pixels, and it came from one declaration: the `ToolRun` wrapper carried `ml-2`, so a paragraph
 * started at column + 4 (its wrapper's `px-1`) and a tool run's icon at column + 12. Every log row and
 * thinking header borrowed the same wrapper and inherited the same indent.
 *
 * So the fix is not a negative margin on the icon: the indent itself is gone, and each band row now
 * carries the paragraph's own `px-1` inside the full measure. The run is a **direct child** of the
 * message column in both cases, which is what makes the two left edges comparable at all.
 *
 * **What "aligned" has to mean, stated because a box is the wrong thing to measure alone.** The
 * paragraph's *box* is its wrapper and the wrapper's `px-1` is inside it; the tool row's box is the
 * run and the button's `px-1` is inside that. Comparing boxes would compare two paddings, so the
 * assertions below compare **the first glyph in each**: the paragraph's text via a `Range`, and the
 * group header's icon — its first child, laid out at the button's content edge — which is the ink a
 * reader's eye actually lines up.
 *
 * In an e2e spec rather than a unit test for the reason `log-row-alignment.spec.ts` gives: jsdom
 * reports every box as 0×0, so the most a unit test could check is that a class name is absent —
 * which is exactly what the indent hid behind. Its own small file, because CI shards by file.
 *
 * The helpers below are repeated inside each `evaluate` rather than shared, because
 * `page.evaluate` serialises its callback: a closure over a module-level function reaches the browser
 * as a name that is not defined there. That is what makes these specs wordy, and it is the same
 * reason `log-row-alignment.spec.ts` inlines its own `walk`.
 */

test.describe("the tool row's left edge", () => {
  /**
   * The default (buddy) layout, at a wide and a narrow width.
   *
   * A word on the widths: this scenario is one group and a couple of calls, so it fits with room to
   * spare at either — which is the point of measuring both. A narrow pane is where a percentage margin
   * and a shrink-to-fit row would diverge if either regressed.
   */
  for (const width of [1600, 900] as const) {
    test(`lines the group header and its calls up with the prose in the buddy layout at ${width}px`, async ({ page }) => {
      await gotoScenario(page, "buddy-subagents-strip");
      await page.setViewportSize({ width, height: 900 });
      const measured = await page.evaluate(() => {
        const view = document.querySelector("[data-transcript-viewport]")!;
        const column = view.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(view).paddingLeft);
        /*
          The first non-blank glyph inside a box, relative to the column. The paragraph's *box* is its
          wrapper, whose `px-1` is inside it — so measuring boxes would compare two paddings and report
          an eight-pixel defect as an alignment.
        */
        const glyph = (root: Element) => {
          const iterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT);
          for (let node = iterator.nextNode(); node !== null; node = iterator.nextNode()) {
            if ((node.textContent ?? "").trim().length > 0) {
              const range = document.createRange();
              range.selectNodeContents(node);
              return Math.round((range.getBoundingClientRect().left - column) * 10) / 10;
            }
          }
          return null;
        };
        /* A row's ink: its box plus its own padding, which is where its first child — the icon — sits. */
        const ink = (el: Element) =>
          Math.round((el.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(el).paddingLeft) - column) * 10) / 10;
        const round = [...document.querySelectorAll("[data-round]")].find(
          (r) => r.querySelector('[data-turn="assistant"] p') !== null && r.querySelector("[data-tool-run]") !== null,
        );
        if (round === null || round === undefined) return null;
        return {
          prose: glyph(round.querySelector('[data-turn="assistant"] p')!),
          headers: [...round.querySelectorAll("[data-tool-run] > button")].map(ink),
          /*
            The call's own header only. A plain `[data-tool-call] button` also picks up the
            extension slot's `HeaderActions` buttons (#1039), which sit at the *far end* of the row —
            an empty label button 722px to the right of it, which read as a tool row out of line.
          */
          calls: [...round.querySelectorAll("[data-tool-call] > div > button[aria-expanded]")].map(ink),
        };
      });

      expect(measured, "a round with both prose and a tool run is on screen").not.toBeNull();
      expect(measured!.prose, "the round has prose whose glyph we can find").not.toBeNull();
      expect(measured!.headers.length, "a group header is here").toBeGreaterThan(0);
      expect(measured!.calls.length, "at least one call row is here").toBeGreaterThan(0);
      // One left edge for all of them, and it is the paragraph's. Two pixels of tolerance because a
      // fractional layout can round a subpixel either way — the defect this replaces was eight.
      for (const left of [...measured!.headers, ...measured!.calls]) {
        expect(Math.abs(left - measured!.prose!), "a tool row's ink against the prose's").toBeLessThanOrEqual(2);
      }
    });
  }

  /** The workbench layout, the same two widths. */
  for (const width of [1440, 820] as const) {
    test(`lines the group header and its calls up with the prose in the workbench layout at ${width}px`, async ({ page }) => {
      await gotoScenario(page, "session-agent-working");
      await page.setViewportSize({ width, height: 900 });
      const measured = await page.evaluate(() => {
        const view = document.querySelector("[data-transcript-viewport]")!;
        const column = view.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(view).paddingLeft);
        const glyph = (root: Element) => {
          const iterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT);
          for (let node = iterator.nextNode(); node !== null; node = iterator.nextNode()) {
            if ((node.textContent ?? "").trim().length > 0) {
              const range = document.createRange();
              range.selectNodeContents(node);
              return Math.round((range.getBoundingClientRect().left - column) * 10) / 10;
            }
          }
          return null;
        };
        const ink = (el: Element) =>
          Math.round((el.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(el).paddingLeft) - column) * 10) / 10;
        const round = [...document.querySelectorAll("[data-round]")].find(
          (r) => r.querySelector('[data-turn="assistant"] p') !== null && r.querySelector("[data-tool-run]") !== null,
        );
        if (round === null || round === undefined) return null;
        return {
          prose: glyph(round.querySelector('[data-turn="assistant"] p')!),
          headers: [...round.querySelectorAll("[data-tool-run] > button")].map(ink),
          /*
            The call's own header only. A plain `[data-tool-call] button` also picks up the
            extension slot's `HeaderActions` buttons (#1039), which sit at the *far end* of the row —
            an empty label button 722px to the right of it, which read as a tool row out of line.
          */
          calls: [...round.querySelectorAll("[data-tool-call] > div > button[aria-expanded]")].map(ink),
        };
      });

      expect(measured, "a round with both prose and a tool run is on screen").not.toBeNull();
      expect(measured!.prose, "the round has prose whose glyph we can find").not.toBeNull();
      expect(measured!.headers.length, "a group header is here").toBeGreaterThan(0);
      expect(measured!.calls.length, "at least one call row is here").toBeGreaterThan(0);
      for (const left of [...measured!.headers, ...measured!.calls]) {
        expect(Math.abs(left - measured!.prose!), "a tool row's ink against the prose's").toBeLessThanOrEqual(2);
      }
    });
  }

  /**
   * **The run is the paragraph's sibling, and that is what makes the comparison meaningful.**
   *
   * Both are direct children of the message column, so neither is measured through a wrapper the other
   * lacks. Asserted rather than assumed: if a future layout nested a run inside its own box, the two
   * edges could still coincide while the nesting made the coincidence accidental.
   */
  test("draws the run and the prose as siblings in the message column", async ({ page }) => {
    await gotoScenario(page, "session-agent-working");
    const shapes = await page.evaluate(() => {
      const round = [...document.querySelectorAll("[data-round]")].find(
        (r) => r.querySelector('[data-turn="assistant"] p') !== null && r.querySelector("[data-tool-run]") !== null,
      )!;
      const prose = round.querySelector('[data-turn="assistant"]')!;
      const run = round.querySelector("[data-tool-run]")!;
      return { sameParent: prose.parentElement === run.parentElement, parent: run.parentElement?.className ?? "" };
    });
    expect(shapes.sameParent).toBe(true);
    // And that parent is the message column rather than something narrower.
    expect(shapes.parent).toContain("items-start");
  });

  /**
   * **A nested call keeps its own inset** — it is a child of the run, not a peer of the prose.
   *
   * The temptation in a fix like this one is to align *everything* to the paragraph, which would pull
   * an expanded card's contents out to the message edge and flatten the hierarchy the run's header
   * establishes. So the card is asserted to stay inside the row.
   */
  test("keeps an expanded card's contents inside the row rather than on the paragraph's edge", async ({ page }) => {
    await gotoScenario(page, "tool-rows");
    const geometry = await page.evaluate(() => {
      const view = document.querySelector("[data-transcript-viewport]")!;
      const column = view.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(view).paddingLeft);
      const rel = (el: Element) => Math.round((el.getBoundingClientRect().left - column) * 10) / 10;
      const ink = (el: Element) => rel(el) + Number.parseFloat(getComputedStyle(el).paddingLeft);
      const card = document.querySelector("[data-tool-card]")!;
      const run = card.closest("[data-tool-run]")!;
      /*
        The row's own ink, from whichever header it has: a grouped run draws a group `button` as a
        direct child, a lone call draws none (the run exists only to keep the call's parent stable) and
        its header is the call's own. See `ToolRun`'s "a run of one has no group header".
      */
      const header = run.querySelector(":scope > button") ?? run.querySelector("[data-tool-call] > div > button[aria-expanded]");
      return {
        run: rel(run),
        card: rel(card),
        // The card's own label is inset past the row's ink, which is the hierarchy this must not flatten.
        cardLabel: rel(card.querySelector("span")!),
        runInk: header === null ? null : ink(header),
      };
    });
    expect(geometry.runInk, "the run draws a header to measure against").not.toBeNull();
    // The card is the row's own child, so it starts where the run does.
    expect(Math.abs(geometry.card - geometry.run)).toBeLessThanOrEqual(1);
    expect(geometry.cardLabel).toBeGreaterThan(geometry.runInk!);
  });

  /**
   * **The log rows move with it.**
   *
   * `MachineryRow` borrowed the tool block's geometry verbatim, so the same `ml-2` was on it and the
   * same fix takes it off. Asserted separately from the tool rows because it is a separate component
   * with its own `className`: an edit that re-indents one and not the other is exactly the ragged left
   * edge `log-row-alignment.spec.ts` was written against, and it would pass any assertion made about
   * tool rows alone.
   */
  test("puts the machinery rows on the prose's edge too", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-trace");
    const measured = await page.evaluate(() => {
      const view = document.querySelector("[data-transcript-viewport]")!;
      const column = view.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(view).paddingLeft);
      const glyph = (root: Element) => {
        const iterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT);
        for (let node = iterator.nextNode(); node !== null; node = iterator.nextNode()) {
          if ((node.textContent ?? "").trim().length > 0) {
            const range = document.createRange();
            range.selectNodeContents(node);
            return Math.round((range.getBoundingClientRect().left - column) * 10) / 10;
          }
        }
        return null;
      };
      const round = [...document.querySelectorAll("[data-round]")].find(
        (r) => r.querySelector('[data-turn="assistant"] p') !== null,
      );
      if (round === undefined) return null;
      return {
        prose: glyph(round.querySelector('[data-turn="assistant"] p')!),
        machinery: [...document.querySelectorAll("[data-machinery-row]")].map((row) => glyph(row)),
      };
    });
    expect(measured).not.toBeNull();
    expect(measured!.machinery.length).toBeGreaterThan(3);
    for (const left of measured!.machinery) {
      expect(left).not.toBeNull();
      expect(Math.abs(left! - measured!.prose!)).toBeLessThanOrEqual(2);
    }
  });

  /**
   * A thought's `✻` sits on the prose's edge, in the scenario that draws a thought.
   *
   * `ThinkingPart` borrowed the same geometry, and it is the one band row whose first child is a
   * glyph rather than an icon — so it is the closest thing here to the paragraph's own text.
   */
  test("puts the thinking header's mark on the prose's edge", async ({ page }) => {
    await gotoScenario(page, "tool-rows-thinking-claude");
    const measured = await page.evaluate(() => {
      const view = document.querySelector("[data-transcript-viewport]")!;
      const column = view.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(view).paddingLeft);
      const glyph = (root: Element) => {
        const iterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT);
        for (let node = iterator.nextNode(); node !== null; node = iterator.nextNode()) {
          if ((node.textContent ?? "").trim().length > 0) {
            const range = document.createRange();
            range.selectNodeContents(node);
            return Math.round((range.getBoundingClientRect().left - column) * 10) / 10;
          }
        }
        return null;
      };
      const round = [...document.querySelectorAll("[data-round]")].find(
        (r) => r.querySelector('[data-turn="assistant"] p') !== null,
      );
      if (round === undefined) return null;
      const header = [...document.querySelectorAll("button[aria-controls]")].find(
        (button) => button.textContent?.includes("Thinking") === true,
      );
      return {
        prose: glyph(round.querySelector('[data-turn="assistant"] p')!),
        thinking: header === undefined ? null : glyph(header),
      };
    });
    expect(measured).not.toBeNull();
    expect(measured!.prose).not.toBeNull();
    expect(measured!.thinking).not.toBeNull();
    expect(Math.abs(measured!.thinking! - measured!.prose!)).toBeLessThanOrEqual(2);
  });

  /**
   * **Nothing else in the column moved.**
   *
   * The complaint was one component's inset, and a fix aimed at one row can take the whole band's
   * geometry with it. The Summary card's gutter and a human turn are the two neighbours a careless
   * `ml-2` removal would drag along, so both are pinned: the card is still outside the text column by
   * its own margin, and the human bubble still starts at the column.
   */
  test("leaves the Summary card's gutter and the human turn where they were", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    const geometry = await page.evaluate(() => {
      const view = document.querySelector("[data-transcript-viewport]")!;
      const column = view.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(view).paddingLeft);
      const rel = (el: Element) => Math.round((el.getBoundingClientRect().left - column) * 10) / 10;
      const card = document.querySelector("[data-testid='summary-card']");
      const bubble = document.querySelector('[data-turn="user"]');
      return { card: card === null ? null : rel(card), bubble: bubble === null ? null : rel(bubble) };
    });
    // The card sits outside the text column, so its gutter is large and positive. The point is that a
    // gutter is still there, not that it has one particular value.
    expect(geometry.card).not.toBeNull();
    expect(geometry.card!).toBeGreaterThan(100);
    // A human turn hugs its own content, so its left edge is the column's plus its own inset.
    expect(geometry.bubble).not.toBeNull();
    expect(geometry.bubble!).toBeGreaterThanOrEqual(0);
  });
});
