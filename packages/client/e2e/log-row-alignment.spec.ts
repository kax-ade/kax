import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import type { Page } from "@playwright/test";

/**
 * **A machinery row belongs in the tool column, not in a centred one of its own.**
 *
 * Every `[level]` log row, the `[plan]` block and the unregistered-part fallback went through
 * `Meta`, which draws a `max-w-[min(75ch,92%)]` box centred in the pane. Measured on a 1024px-wide
 * scenario that put the log rows between 283px and 491px from the left edge and the plan at 371px,
 * while every tool row started at 61px — so a transcript's machinery was a ragged column of text
 * floating in the middle of the pane with a quarter of the window of empty grey to its left, and
 * nothing about a row's indent said which turn it belonged to.
 *
 * They are drawn with the tool block's geometry now: `ml-2` under the agent's column, monospace, and
 * the full measure. Which is an *alignment* rather than a grouping — none of these rows is a tool
 * call, and none is folded into a `ToolRun` with them.
 *
 * In an e2e spec rather than a unit test for the reason `round-chrome.spec.ts` gives: jsdom reports
 * every box as 0×0, so the only thing a unit test could check is that a class name is in a list —
 * which is what the old centring hid behind. The row *had* a `max-w`; it was in the wrong place
 * anyway. Its own small file, because CI shards by file.
 */

/** Every machinery row's box, the tool runs' boxes, and the column both are measured against. */
async function edgesIn(page: Page) {
  return page.evaluate(() => {
    const read = (selector: string) =>
      [...document.querySelectorAll(selector)].map((el) => {
        const box = el.getBoundingClientRect();
        return { left: Math.round(box.left), right: Math.round(box.right) };
      });
    // The scroll box's content edge, not a bubble's — see `round-chrome.spec.ts` for why an
    // assistant turn is the wrong ruler here.
    const view = document.querySelector("[data-transcript-viewport]")!;
    const padding = Number.parseFloat(getComputedStyle(view).paddingRight);
    return {
      rows: read("[data-machinery-row]"),
      runs: read("[data-tool-run]"),
      column: Math.round(view.getBoundingClientRect().right - padding),
    };
  });
}

test.describe("machinery rows", () => {
  test("draws every log row in the tool column, at one indent and the column's width", async ({ page }) => {
    // `trace` so the whole ladder is on screen: a bare `[debug]` phase, a translated `[info]`
    // sentence, and two rows carrying a disclosure. All four used to sit at four different indents.
    await gotoScenario(page, "session-log-levels-trace");
    const edges = await edgesIn(page);

    // Several rows and at least one tool run, or this asserts alignment over one kind of row.
    expect(edges.rows.length).toBeGreaterThan(3);
    expect(edges.runs.length).toBeGreaterThan(0);
    // One left edge for all of them, and it is the tool column's.
    expect(new Set(edges.rows.map((row) => row.left)).size).toBe(1);
    expect(edges.rows[0]!.left).toBe(edges.runs[0]!.left);
    // And they reach the column's right edge rather than stopping at their own text.
    for (const row of edges.rows) {
      expect(Math.abs(row.right - edges.column)).toBeLessThanOrEqual(2);
    }
  });

  /**
   * The plan is machinery too, and it was the worst offender: a five-line checklist whose own marks
   * align beautifully down a left edge that was itself 310px adrift of the tool rows either side of
   * it. Its own case because it is the row `session-log-levels-trace` does not contain.
   */
  test("puts the plan block on the same edge as the tool rows around it", async ({ page }) => {
    await gotoScenario(page, "session-agent-working");
    const edges = await edgesIn(page);

    const plan = await page.locator('[data-machinery-row="plan"]').count();
    expect(plan).toBe(1);
    expect(edges.runs.length).toBeGreaterThan(0);
    expect(new Set(edges.rows.map((row) => row.left)).size).toBe(1);
    expect(edges.rows[0]!.left).toBe(edges.runs[0]!.left);
  });

  /**
   * **The `[` of every row in the same place**, which the boxes above do not by themselves promise.
   *
   * A row carrying a payload is a `<details>`, and the browser draws that element's marker *before*
   * the text — so with the boxes flush at one indent the words inside them still began 12px apart,
   * expandable against not. The glyph moved to the far end of the row, where `TranscriptToolCall`
   * has always put it. Measured on the text itself with a `Range`, because the box is exactly what
   * was already right while this was wrong.
   */
  test("starts the text of every log row in the same column, payload or not", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-trace");
    const starts = await page.evaluate(() => {
      const walk = (root: Node): Text | null => {
        const iterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT);
        for (let node = iterator.nextNode(); node !== null; node = iterator.nextNode()) {
          if ((node.textContent ?? "").trim().length > 0) return node as Text;
        }
        return null;
      };
      return [...document.querySelectorAll("[data-machinery-row]")].map((row) => {
        const text = walk(row);
        if (text === null) return { left: Number.NaN, expandable: false };
        const range = document.createRange();
        range.selectNodeContents(text);
        return {
          left: Math.round(range.getBoundingClientRect().left),
          expandable: row.querySelector("details") !== null,
        };
      });
    });
    // Both shapes are on screen, or this compares expandable rows only with each other.
    expect(starts.filter((row) => row.expandable).length).toBeGreaterThan(0);
    expect(starts.filter((row) => !row.expandable).length).toBeGreaterThan(0);
    expect(new Set(starts.map((row) => row.left)).size).toBe(1);
  });

  /**
   * The same typography as a tool row, which is the other half of "the same format".
   *
   * Monospace was conditional before — a row whose phase this build has no sentence for got it, and
   * every translated row did not — so the column mixed two faces at two sizes down a single edge.
   */
  test("sets a log row in the same face and size as a tool row", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-trace");
    const type = await page.evaluate(() => {
      const of = (el: Element) => {
        const style = getComputedStyle(el);
        return { family: style.fontFamily, size: style.fontSize };
      };
      return {
        row: of(document.querySelector("[data-machinery-row]")!),
        // The monospace half of a tool row is its target — the command, the path. The verb beside it is
        // prose, in the page's face, as Codex draws it (#1029).
        run: of(document.querySelector("[data-tool-run] [data-tool-target]")!),
      };
    });
    expect(type.row.family).toBe(type.run.family);
    expect(type.row.size).toBe(type.run.size);
    // Monospace, rather than "whatever the tool row happens to use" — which would pass if both
    // regressed to the page's face together.
    expect(type.row.family).toMatch(/mono/i);
  });

  /**
   * **Aligned with the tool rows, never folded in among them.**
   *
   * The indent is the whole of what these rows borrow. A log row is not a tool call: it must not end
   * up inside a `ToolRun`, where a reader collapsing the run's calls would take the session's own
   * errors and warnings down with them.
   */
  test("keeps machinery rows out of the tool run blocks they align with", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-trace");
    const rows = page.locator("[data-machinery-row]");
    expect(await rows.count()).toBeGreaterThan(3);
    const nested = await page.evaluate(
      () =>
        [...document.querySelectorAll("[data-machinery-row]")].filter(
          (el) => el.closest("[data-tool-run]") !== null,
        ).length,
    );
    expect(nested).toBe(0);
  });

  /**
   * **A payload with nothing to wrap at still stays inside the column.**
   *
   * `Meta` carried a `min-w-0` and `MachineryRow` does not, which an outside review read as a
   * dropped guard: a URL, a base64 blob or a single-token stack frame forcing the row wider than
   * the pane and putting a horizontal scrollbar under the whole transcript. The reasoning against
   * it is sound — the automatic minimum size applies to a flex item's *main* axis, and the parent
   * is a column — and is one `flex-direction` away from being wrong, which is why it is measured
   * here instead of argued in a comment.
   *
   * The token is injected rather than fixtured. What is under test is the CSS the row resolves to,
   * not the converter's handling of a long string, and no scenario carries a 400-character word;
   * seeding one through the store would test three more layers to reach the same declaration.
   */
  test("keeps a machinery row inside the column when its text cannot be wrapped", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-trace");
    const measured = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-machinery-row]")];
      const plain = rows.find((row) => row.querySelector("details") === null)!;
      const expandable = rows.find((row) => row.querySelector("details") !== null)!;
      const token = "A".repeat(400);
      plain.textContent = `[warn] ${token}`;
      expandable.querySelector("summary span")!.textContent = `[trace] ${token}`;

      const view = document.querySelector("[data-transcript-viewport]")!;
      const padding = Number.parseFloat(getComputedStyle(view).paddingRight);
      const of = (el: Element) => ({
        right: Math.round(el.getBoundingClientRect().right),
        overflows: el.scrollWidth > el.clientWidth,
      });
      return {
        column: Math.round(view.getBoundingClientRect().right - padding),
        plain: of(plain),
        expandable: of(expandable),
        // The whole pane, which is where the symptom would actually be felt.
        paneOverflows: view.scrollWidth > view.clientWidth,
      };
    });

    expect(measured.paneOverflows).toBe(false);
    for (const row of [measured.plain, measured.expandable]) {
      expect(row.overflows).toBe(false);
      expect(Math.abs(row.right - measured.column)).toBeLessThanOrEqual(2);
    }
  });

  /**
   * The time separator stays centred, and that is not an oversight.
   *
   * A rule between two days is the one aside here that genuinely *is* a rule across the middle of
   * the page, so it keeps `Meta`. Asserted because "align the asides with the tool rows" read
   * literally would take this one with them, and nothing else would have noticed.
   */
  test("leaves the time separator centred", async ({ page }) => {
    await gotoScenario(page, "session-time-separators");
    const gaps = await page.evaluate(() =>
      [...document.querySelectorAll("[data-cadre-time-divider]")].map((el) => {
        const box = el.getBoundingClientRect();
        const view = document.querySelector("[data-transcript-viewport]")!.getBoundingClientRect();
        return { left: Math.round(box.left - view.left), right: Math.round(view.right - box.right) };
      }),
    );
    expect(gaps.length).toBeGreaterThan(0);
    // Equal margins either side, within a pixel of rounding.
    for (const gap of gaps) expect(Math.abs(gap.left - gap.right)).toBeLessThanOrEqual(1);
  });
});
