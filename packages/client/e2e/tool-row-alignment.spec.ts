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
 * assertions below compare **the first ink in each**: the paragraph's text via a `Range`, and the
 * row's icon by its own box — which is what a reader's eye actually lines up.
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

/**
 * Stop an in-flight row's spinner before measuring it. The loader rotates, and a rotated square's
 * bounding box is wider than the square — up to three pixels left of where the icon is laid out, which
 * is more than this spec's tolerance and would make a running row pass or fail by animation phase.
 */
const FREEZE_SPINNERS = "[data-tool-spinner] { animation: none !important; transform: none !important; }";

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
      await page.addStyleTag({ content: FREEZE_SPINNERS });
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
        /* A row's ink: its icon's own box — the first thing the eye lines up with the prose. */
        const ink = (el: Element) =>
          Math.round(((el.querySelector(":scope > svg, :scope > [data-tool-activity-row] > svg") ?? el).getBoundingClientRect().left - column) * 10) / 10;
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
          calls: [...round.querySelectorAll("[data-tool-call] > div > button[data-tool-toggle]")].map(ink),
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
      await page.addStyleTag({ content: FREEZE_SPINNERS });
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
          Math.round(((el.querySelector(":scope > svg, :scope > [data-tool-activity-row] > svg") ?? el).getBoundingClientRect().left - column) * 10) / 10;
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
          calls: [...round.querySelectorAll("[data-tool-call] > div > button[data-tool-toggle]")].map(ink),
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
      const header = run.querySelector(":scope > button") ?? run.querySelector("[data-tool-call] > div > button[data-tool-toggle]");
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
    // Finished mirror work now folds; expand it before measuring the machinery rows.
    const work = page.locator('[data-round-header] button[aria-expanded="false"]');
    if (await work.count() > 0) await work.first().click();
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
        machinery: [...document.querySelectorAll("[data-machinery-row]")].map((row) =>
          Math.round((row.querySelector("[data-log-icon]")!.getBoundingClientRect().left - column) * 10) / 10),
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
   * The "waiting for N background agents" row (#1084) borrowed the tool rows' measure to share their
   * column, so it moves with them; otherwise it would be the one row left 4px right of the band.
   */
  test("puts the waiting-for-agents row on the prose's edge", async ({ page }) => {
    await gotoScenario(page, "buddy-waiting-agents");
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
      const prose = document.querySelector('[data-turn="assistant"] p');
      const waiting = document.querySelector("[data-testid='waiting-agents']");
      return { prose: prose === null ? null : glyph(prose), waiting: waiting === null ? null : glyph(waiting) };
    });
    expect(measured.prose).not.toBeNull();
    expect(measured.waiting).not.toBeNull();
    expect(Math.abs(measured.waiting! - measured.prose!)).toBeLessThanOrEqual(2);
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
   * The complaint was one component's inset, and a fix aimed at one row can take its neighbours with
   * it. So each neighbour is pinned by a relationship that holds regardless of the tool row, and that
   * an eight-pixel shift of the neighbour would break: the reader's own turn ends on the column's
   * right edge, the round header (and the rail drawn in it) spans the column exactly, and the Summary
   * card sits its own 12px from the pane's right edge, outside the column.
   */
  test("leaves the Summary card, the human turn and the round header where they were", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    const geometry = await page.evaluate(() => {
      const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
      const style = getComputedStyle(view);
      const box = view.getBoundingClientRect();
      const box_ = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() ?? null;
      return {
        columnLeft: box.left + Number.parseFloat(style.paddingLeft),
        columnRight: box.right - (view.offsetWidth - view.clientWidth) - Number.parseFloat(style.paddingRight),
        paneRight: box.right,
        card: box_("[data-testid='summary-card']"),
        bubble: box_('[data-turn="user"]'),
        header: box_("[data-round-header]"),
      };
    });
    expect(geometry.card).not.toBeNull();
    expect(geometry.bubble).not.toBeNull();
    expect(geometry.header).not.toBeNull();
    // The reader's own turn hugs the column's right edge.
    expect(Math.abs(geometry.bubble!.right - geometry.columnRight)).toBeLessThanOrEqual(1);
    // The round header spans the column, edge to edge.
    expect(Math.abs(geometry.header!.left - geometry.columnLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.header!.right - geometry.columnRight)).toBeLessThanOrEqual(1);
    // The card is outside the column, its own margin in from the pane's edge.
    expect(geometry.card!.left).toBeGreaterThan(geometry.columnRight);
    expect(Math.abs(geometry.paneRight - geometry.card!.right - 12)).toBeLessThanOrEqual(1);
  });

  /**
   * **A long summary beside a thought still fits the line** (#1094).
   *
   * A group header with a thought shows the thought as its label and the summary after it. The
   * summary used to be "Ran 2 commands" and was drawn `shrink-0`; now that it can be "Ran 3 commands,
   * edited 2 files, and 2 more", an unshrinkable one pushed the chevron off a narrow pane. The
   * thought truncates first, the summary after it, and the chevron stays on screen.
   */
  test("keeps a labelled mixed group's chevron inside a narrow pane", async ({ page }) => {
    // Narrow enough that the old `shrink-0` overflowed: measured, at 260px it put the chevron 29px past
    // its button and a horizontal scrollbar under the transcript. At 320px and up it already fit.
    await page.setViewportSize({ width: 260, height: 900 });
    await gotoScenario(page, "tool-rows-summary");
    const geometry = await page.evaluate(() => {
      const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
      const columnRight = view.getBoundingClientRect().right - (view.offsetWidth - view.clientWidth) - Number.parseFloat(getComputedStyle(view).paddingRight);
      const label = [...document.querySelectorAll("[data-tool-run-label]")].find((el) => el.classList.contains("italic"));
      const button = label?.closest("button");
      const svgs = button === null || button === undefined ? [] : [...button.querySelectorAll(":scope > svg")];
      return {
        found: button !== null && button !== undefined,
        buttonRight: button?.getBoundingClientRect().right ?? 0,
        chevronRight: svgs.at(-1)?.getBoundingClientRect().right ?? Number.POSITIVE_INFINITY,
        columnRight,
        scrolls: view.scrollWidth > view.clientWidth,
      };
    });
    expect(geometry.found, "the scenario has a group header labelled with a thought").toBe(true);
    expect(geometry.chevronRight).toBeLessThanOrEqual(geometry.buttonRight + 1);
    expect(geometry.buttonRight).toBeLessThanOrEqual(geometry.columnRight + 1);
    expect(geometry.scrolls).toBe(false);
  });

  /**
   * **…and the thought gives way first, which containment alone does not show** (raised by an
   * independent review). At 348px (320px plus the 28px history rail) the thought has to be cut
   * but the summary still fits, so the
   * summary must be drawn whole — measured in fractional pixels against its own natural width,
   * because `scrollWidth` and `clientWidth` are rounded integers and would call a 0.02px shrink a cut.
   */
  test("cuts a labelled group's thought before its summary", async ({ page }) => {
    await page.setViewportSize({ width: 348, height: 900 });
    await gotoScenario(page, "tool-rows-summary");
    const widths = await page.evaluate(() => {
      const label = [...document.querySelectorAll("[data-tool-run-label]")].find((el) => el.classList.contains("italic"))!;
      const summary = label.nextElementSibling as HTMLElement;
      const probe = summary.cloneNode(true) as HTMLElement;
      probe.style.cssText = "position: absolute; visibility: hidden; white-space: nowrap; flex: none;";
      document.body.append(probe);
      const natural = probe.getBoundingClientRect().width;
      probe.remove();
      return {
        labelCut: label.scrollWidth > label.clientWidth,
        summaryLost: natural - summary.getBoundingClientRect().width,
      };
    });
    expect(widths.labelCut, "the thought is truncated at this width").toBe(true);
    expect(widths.summaryLost, "the summary is drawn whole").toBeLessThan(0.5);
  });
});
