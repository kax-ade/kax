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
 * They are drawn with the tool block's geometry now: on the agent's column, monospace, and the full
 * measure. (That column was `ml-2` in from the prose until #1094 pulled the whole band onto the
 * paragraph's own edge; `tool-row-alignment.spec.ts` holds that half.) Which is an *alignment* rather than a grouping — none of these rows is a tool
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
    /*
      The column's content edge, not a bubble's — see `round-chrome.spec.ts` for why an assistant
      turn is the wrong ruler here. Read from the box's *content* width rather than padding-right
      alone: the margins are equal since #1063, and `getBoundingClientRect().right - paddingRight`
      would be the column's right edge only while the two happened to agree.
    */
    const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    const style = getComputedStyle(view);
    const box = view.getBoundingClientRect();
    /* The column is the scroll box's *content* box (#1063): both paddings are derived from the same
       centring expression, the right one adding the card's reserve, so the box between them is
       exactly `--chat-measure` (capped by `[&>*]:max-w-chat` when the panes are narrow). */
    return {
      rows: read("[data-machinery-row]"),
      runs: read("[data-tool-run]"),
      columnLeft: Math.round(box.left + Number.parseFloat(style.paddingLeft)),
      column: Math.round(box.right - (view.offsetWidth - view.clientWidth) - Number.parseFloat(style.paddingRight)),
    };
  });
}

async function openTraceRound(page: Page) {
  await gotoScenario(page, "session-log-levels-trace");
  // An unsettled round on a live session starts expanded (`roundOpen`); only click when folded so
  // we never collapse it and race the assertions below against React's collapse commit.
  const toggle = page.locator("[data-round-header] button");
  if ((await toggle.getAttribute("aria-expanded")) === "false") {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("[data-machinery-row]").nth(3)).toBeVisible();
  await expect(page.locator("[data-tool-run] [data-tool-target]").first()).toBeVisible();
}

test.describe("machinery rows", () => {
  test("draws every log row in the tool column, at one indent and the column's width", async ({ page }) => {
    // `trace` so the whole ladder is on screen: a bare `[debug]` phase, a translated `[info]`
    // sentence, and two rows carrying a disclosure. All four used to sit at four different indents.
    await openTraceRound(page);
    const edges = await edgesIn(page);

    // Several rows and at least one tool run, or this asserts alignment over one kind of row.
    expect(edges.rows.length).toBeGreaterThan(3);
    expect(edges.runs.length).toBeGreaterThan(0);
    // One left edge for all of them, and it is the tool column's.
    expect(new Set(edges.rows.map((row) => row.left)).size).toBe(1);
    expect(edges.rows[0]!.left).toBe(edges.runs[0]!.left);
    /*
      And they reach the column's right edge rather than stopping at their own text. Up to
      `--chat-measure`, which is the column's own width: a row's box is `w-full` inside the content
      box, and the content box is at most one measure wide.

    */
    const measure = await page.evaluate(() => {
      const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--chat-measure")) * root;
    });
    const columnWidth = Math.min(edges.column - edges.columnLeft, Math.round(measure));
    for (const row of edges.rows) {
      expect(Math.abs(row.right - (edges.columnLeft + columnWidth))).toBeLessThanOrEqual(2);
    }
  });

  /**
   * The plan used to be machinery too — a `[plan] 2/5` row on this edge. It draws nothing in the
   * transcript now (#1063): the goals live in the Summary card only. Kept on the scenario that has a
   * plan in its events, so the claim is "a plan exists and the transcript shows no frame for it".
   */
  test("draws no plan row in the transcript, though the session has a plan", async ({ page }) => {
    await gotoScenario(page, "session-agent-working");
    await expect(page.locator('[data-machinery-row="plan"], [data-testid="plan-part"]')).toHaveCount(0);
    // No `DataFallback` for it either: the part is registered, it just renders nothing.
    await expect(page.locator('[data-machinery-row="cadre-plan"]')).toHaveCount(0);
  });

  /**
   * Icons share the tool column whether a row has an expandable payload or only a label.
   */
  test("starts the icon of every log row in the same column, payload or not", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-trace");
    const starts = await page.evaluate(() => {
      return [...document.querySelectorAll("[data-machinery-row]")].map((row) => {
        return {
          left: Math.round(row.querySelector("[data-log-icon]")!.getBoundingClientRect().left),
          expandable: row.querySelector("[data-log-header][aria-expanded]") !== null,
        };
      });
    });
    // Both shapes are on screen, or this compares expandable rows only with each other.
    expect(starts.filter((row) => row.expandable).length).toBeGreaterThan(0);
    expect(starts.filter((row) => !row.expandable).length).toBeGreaterThan(0);
    expect(new Set(starts.map((row) => row.left)).size).toBe(1);
  });

  test("uses the tool title's font and size for activity labels", async ({ page }) => {
    await openTraceRound(page);
    const type = await page.evaluate(() => {
      const of = (el: Element) => {
        const style = getComputedStyle(el);
        return { family: style.fontFamily, size: style.fontSize };
      };
      return {
        row: of(document.querySelector("[data-log-label]")!),
        run: of(document.querySelector("[data-tool-run] [data-tool-target]")!),
      };
    });
    expect(type.row.size).toBe(type.run.size);
    expect(type.row.family).toBe(type.run.family);
  });

  test("shows a session summary expanded without a tool-style panel", async ({ page }) => {
    await gotoScenario(page, "session-log-levels-default");
    const summary = page.locator("[data-session-summary]");
    await expect(summary).toContainText("The parser fix is ready for review.");
    await expect(summary).toContainText("All focused tests passed.");
    await expect(page.getByRole("button", { name: "Info: Session summary", exact: true })).toHaveCount(0);
    await expect(page.locator("[data-log-card]")).toHaveCount(0);
    await expect(page.locator("[data-transcript-viewport]")).not.toContainText("[info]");
  });

  test("keeps a warning's reason visible before its raw payload is opened in a narrow pane", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await gotoScenario(page, "session-log-levels-default");
    const warning = page.locator('[data-machinery-row="warn"]').filter({ hasText: "Update the CLI" });
    const toggle = warning.locator("[data-log-header]");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const reason = warning.locator("[data-log-label]");
    await expect(reason).toContainText("Update the CLI before continuing this conversation.");
    expect(await reason.evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace !== "nowrap")).toBe(true);
    await expect(warning.locator("[data-log-card]")).toHaveCount(0);
    await toggle.click();
    await expect(warning.locator("[data-log-card]")).toContainText("turn/completed no longer carries `usage`");
  });

  test("keeps a structured-notice explanation readable in a narrow pane", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await gotoScenario(page, "session-log-levels-default");
    const warning = page.locator('[data-machinery-row="warn"]').filter({ hasText: "The vendor stopped sending structured events" });
    const label = warning.locator("[data-log-label]");
    await expect(label).toContainText("The terminal view still contains the full conversation.");
    expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace !== "nowrap")).toBe(true);
    await warning.locator("[data-log-header]").click();
    await expect(warning.locator("[data-log-card]")).toContainText("missing control channel");
  });

  /**
   * **Aligned with the tool rows, never folded in among them.**
   *
   * The indent is the whole of what these rows borrow. A log row is not a tool call: it must not end
   * up inside a `ToolRun`, where a reader collapsing the run's calls would take the session's own
   * errors and warnings down with them.
   */
  test("keeps machinery rows out of the tool run blocks they align with", async ({ page }) => {
    await openTraceRound(page);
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
      const plain = rows.find((row) => row.querySelector("[data-log-header][aria-expanded]") === null)!;
      const expandable = rows.find((row) => row.querySelector("[data-log-header][aria-expanded]") !== null)!;
      const token = "A".repeat(400);
      plain.querySelector("[data-log-label]")!.textContent = token;
      expandable.querySelector("[data-log-label]")!.textContent = token;

      const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
      const padding = Number.parseFloat(getComputedStyle(view).paddingRight);
      const of = (el: Element) => ({
        right: Math.round(el.getBoundingClientRect().right),
        overflows: el.scrollWidth > el.clientWidth,
      });
      return {
        column: Math.round(view.getBoundingClientRect().right - (view.offsetWidth - view.clientWidth) - padding),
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
  test("leaves the time separator centred on the reading column", async ({ page }) => {
    await gotoScenario(page, "session-time-separators");
    const gaps = await page.evaluate(() => {
      /*
        Against the **column**, not the viewport (#1063). The scroll box's paddings are no longer
        symmetric - the right one carries the Summary card's reserve - so "centred in the viewport"
        would have measured the gutter rather than the text. What a rule between two days is centred
        on is the conversation it separates, which is the column.
      */
      const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
      const style = getComputedStyle(view);
      const box = view.getBoundingClientRect();
      const left = box.left + Number.parseFloat(style.paddingLeft);
      const right = box.right - (view.offsetWidth - view.clientWidth) - Number.parseFloat(style.paddingRight);
      return [...document.querySelectorAll("[data-cadre-time-divider]")].map((el) => {
        const el_ = el.getBoundingClientRect();
        return { left: Math.round(el_.left - left), right: Math.round(right - el_.right) };
      });
    });
    expect(gaps.length).toBeGreaterThan(0);
    // Equal margins either side of the column, within a pixel of rounding.
    for (const gap of gaps) expect(Math.abs(gap.left - gap.right)).toBeLessThanOrEqual(1);
  });
});
