import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { changeLocale } from "../../i18n/index.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * The words a time separator puts on the screen, and the locale it puts them in.
 *
 * A file of its own for two reasons. `changeLocale` mutates the i18next singleton, and `pool:
 * "forks"` gives each test file its own process — so switching the locale here cannot leak into the
 * assertions on literal English elsewhere in the suite. And where the separators *go* is settled in
 * `convert.test.ts` against the converter directly; this file only ever asks what one reads like.
 *
 * Every timestamp here is built from the **local** calendar relative to the real clock, never from a
 * fixed UTC instant. "Yesterday" is a question about the reader's timezone and the reader's day, and
 * a hardcoded instant would make these pass in one timezone and fail in another — which is
 * precisely the property the feature is supposed to have.
 */

/** Local noon, `daysAgo` days back. Built with `setDate` so a DST boundary shifts nothing. */
function noonDaysAgo(daysAgo: number): string {
  const at = new Date();
  at.setHours(12, 0, 0, 0);
  at.setDate(at.getDate() - daysAgo);
  return at.toISOString();
}

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts: string): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts, event: { kind, data } };
}

/** Two utterances, `daysAgo` apart, so exactly one divider lands above the second. */
function acrossDays(firstDaysAgo: number, secondDaysAgo: number) {
  return render(
    <TranscriptRuntimeProvider
      events={[
        evt(0, "user_message", { text: "earlier" }, noonDaysAgo(firstDaysAgo)),
        evt(1, "user_message", { text: "later" }, noonDaysAgo(secondDaysAgo)),
      ]}
      sessionId="s-1"
    >
      <TranscriptThread />
    </TranscriptRuntimeProvider>,
  );
}

/** The divider's own row, found by the part the converter emits for it. */
function dividerText(): string {
  const node = document.querySelector("[data-cadre-time-divider]");
  if (!node) throw new Error(`no time divider in:\n${document.body.textContent}`);
  return node.textContent ?? "";
}

describe("a time separator", () => {
  it("says only the clock time for a gap inside one day, because the day has not changed", () => {
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const later = new Date(noon.getTime() + 3 * 60 * 60_000);
    render(
      <TranscriptRuntimeProvider
        events={[
          evt(0, "user_message", { text: "earlier" }, noon.toISOString()),
          evt(1, "user_message", { text: "later" }, later.toISOString()),
        ]}
        sessionId="s-1"
      >
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    const expected = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(later);
    expect(dividerText()).toBe(expected);
    // Repeating the date on a gap inside one day is the noise `binding_changed` was cut down for.
    expect(dividerText()).not.toContain("Today");
  });

  it("names the day when the day changed, and still gives the time", () => {
    acrossDays(1, 0);
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(noon);
    expect(dividerText()).toBe(`Today at ${time}`);
  });

  it("says Yesterday rather than a date one day back", () => {
    acrossDays(2, 1);
    expect(dividerText()).toContain("Yesterday");
  });

  /**
   * A weekday inside the past week, which is the band where "Tuesday" is more use than a date: it is
   * close enough that a reader still holds the week in their head.
   */
  it("names the weekday inside the past week", () => {
    acrossDays(4, 3);
    const at = new Date();
    at.setHours(12, 0, 0, 0);
    at.setDate(at.getDate() - 3);
    const weekday = new Intl.DateTimeFormat("en", { weekday: "long" }).format(at);
    const month = new Intl.DateTimeFormat("en", { month: "long" }).format(at);
    expect(dividerText()).toContain(weekday);
    // The claim is that the weekday *replaced* the date, not that it was added to one.
    expect(dividerText()).not.toContain(month);
  });

  /** Past the week the weekday stops locating anything, so the date takes over — year included,
   * because these sessions are long-lived and an archive can be opened years later. */
  it("falls back to a full date once the weekday would no longer locate it", () => {
    acrossDays(400, 399);
    const at = new Date();
    at.setHours(12, 0, 0, 0);
    at.setDate(at.getDate() - 399);
    const expected = new Intl.DateTimeFormat("en", { year: "numeric", month: "long", day: "numeric" }).format(at);
    expect(dividerText()).toContain(expected);
    expect(dividerText()).not.toContain("Today");
  });

  it("is centred and muted, like every other aside between the turns", () => {
    acrossDays(1, 0);
    const node = document.querySelector("[data-cadre-time-divider]") as HTMLElement;
    expect(node.className).toContain("text-center");
    expect(node.className).toContain("text-muted-foreground");
  });
});

/**
 * **The locale has to reach the formatter, not just the catalog.**
 *
 * Two separate things could each be English-only and the English suite would never notice: the day
 * word, which comes from the catalog, and the *number* formatting, which comes from `Intl` and needs
 * the active locale handed to it. `toLocaleTimeString(undefined, …)` reads the **host** locale, so a
 * Chinese UI on an English machine would render "上午 9:14" as "9:14 AM" — which is the defect this
 * describe block exists to catch, and it is invisible in an English run.
 */
describe("a time separator in another language", () => {
  afterEach(async () => {
    await changeLocale(DEFAULT_LOCALE);
  });

  it("translates the day word and formats the clock in the UI's locale", async () => {
    await changeLocale("zh-CN");
    acrossDays(1, 0);
    const text = dividerText();
    expect(text).toContain("今天");
    expect(text).not.toContain("Today");
    // zh-CN is a 24-hour locale, so noon is `12:00` with no meridiem attached to it.
    expect(text).not.toContain("PM");
    expect(text).toMatch(/\d{1,2}:\d{2}/);
  });

  it("translates Yesterday too", async () => {
    await changeLocale("zh-CN");
    acrossDays(2, 1);
    expect(dividerText()).toContain("昨天");
  });
});
