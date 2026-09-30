import { afterEach, describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { changeLocale } from "../../i18n/index.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";
import { calendarDaysBetween } from "./parts.js";

/**
 * The words a time separator puts on the screen, and the locale it puts them in.
 *
 * A file of its own for two reasons. `changeLocale` mutates the i18next singleton, and `pool:
 * "forks"` gives each test file its own process — so switching the locale here cannot leak into the
 * assertions on literal English elsewhere in the suite. And where the separators *go* is settled in
 * `convert.test.ts` against the converter directly; this file only ever asks what one reads like.
 *
 * Every timestamp here is built from the **local** calendar relative to the real clock, never from a
 * fixed UTC instant. "Today" is a question about the reader's timezone and the reader's day, and a
 * hardcoded instant would make these pass in one timezone and fail in another — which is precisely
 * the property the feature is supposed to have.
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

/**
 * Two human turns, `daysAgo` apart, with the agent answering each.
 *
 * Two turns and not two messages, because a divider sits above a **prompt** and nowhere else
 * (#1062) — an agent message between them is what a reader would otherwise expect to carry one, so
 * it is in the fixture rather than left out of it.
 */
function acrossDays(firstDaysAgo: number, secondDaysAgo: number) {
  return render(
    <TranscriptRuntimeProvider
      events={[
        evt(0, "user_message", { text: "earlier" }, noonDaysAgo(firstDaysAgo)),
        evt(1, "assistant_text", { text: "an answer" }, noonDaysAgo(firstDaysAgo)),
        evt(2, "user_message", { text: "later" }, noonDaysAgo(secondDaysAgo)),
        evt(3, "assistant_text", { text: "another answer" }, noonDaysAgo(secondDaysAgo)),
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

/** Every divider on screen, in order. */
function dividerTexts(): string[] {
  return [...document.querySelectorAll("[data-cadre-time-divider]")].map((n) => n.textContent ?? "");
}

/**
 * **The day arithmetic, checked directly, because the failing input cannot be produced any other
 * way.** The bug this guards against only appears in a timezone that observes DST, on the two days a
 * year it shifts: two local midnights are then 23 or 25 hours apart rather than 24, and code that
 * asks whether the span *equals* a day answers "no" for a date that plainly was yesterday. No test
 * running through `new Date()` in a fixed timezone can reproduce that — this machine's zone has no
 * DST at all — so the spans are handed to the function as numbers instead.
 */
describe("counting calendar days across a DST shift", () => {
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;

  it("calls a 23-hour span one day, because a spring-forward day is 23 hours long", () => {
    expect(calendarDaysBetween(0, 23 * HOUR)).toBe(1);
  });

  it("calls a 25-hour span one day, because an autumn one is 25", () => {
    expect(calendarDaysBetween(0, 25 * HOUR)).toBe(1);
  });

  it("keeps a week a week when the week contains a shift", () => {
    expect(calendarDaysBetween(0, 7 * DAY - HOUR)).toBe(7);
    expect(calendarDaysBetween(0, 7 * DAY + HOUR)).toBe(7);
    // And the day before it is still inside the weekday band, from either side of the shift.
    expect(calendarDaysBetween(0, 6 * DAY + HOUR)).toBe(6);
  });

  it("is zero for two instants on the same local day, and exact with no shift at all", () => {
    expect(calendarDaysBetween(0, 0)).toBe(0);
    expect(calendarDaysBetween(0, 3 * DAY)).toBe(3);
  });
});

describe("a time separator", () => {
  it("says only the clock time for a prompt on the same day as the last one", () => {
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const later = new Date(noon.getTime() + 3 * 60 * 60_000);
    render(
      <TranscriptRuntimeProvider
        events={[
          evt(0, "user_message", { text: "earlier" }, noon.toISOString()),
          evt(1, "assistant_text", { text: "an answer" }, noon.toISOString()),
          evt(2, "user_message", { text: "later" }, later.toISOString()),
        ]}
        sessionId="s-1"
      >
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    const expected = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(later);
    expect(dividerText()).toBe(expected);
    // No day word: the reader already knows what day it is, and repeating "Today" above every pause
    // is the noise #442 was about.
    expect(dividerText()).not.toContain("Today");
  });

  /**
   * #1062's first half: **the agent's own messages carry no time.**
   *
   * A clock on that side reads as the agent's time, and the round header directly above already says
   * when the turn ended — so the only divider in this transcript is the one above the second prompt,
   * and the agent's two answers have none between them however far apart they are.
   */
  it("never appears above an agent message, however long the gap", () => {
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const evening = new Date(noon.getTime() + 8 * 60 * 60_000);
    render(
      <TranscriptRuntimeProvider
        events={[
          evt(0, "user_message", { text: "go" }, noon.toISOString()),
          evt(1, "assistant_text", { text: "first" }, noon.toISOString()),
          evt(2, "assistant_text", { text: "much later" }, evening.toISOString()),
        ]}
        sessionId="s-1"
      >
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    expect(dividerTexts()).toEqual([]);
  });

  it("names the day and gives the time when the prompt is on a different day", () => {
    acrossDays(1, 0);
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(noon);
    // Today needs no day word at all — see the same-day case above.
    expect(dividerText()).not.toContain("Today");
    expect(dividerText()).toBe(time);
  });

  it("says Yesterday rather than a bare clock for a turn read the day after it", () => {
    acrossDays(2, 1);
    const at = new Date();
    at.setHours(12, 0, 0, 0);
    at.setDate(at.getDate() - 1);
    const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(at);
    expect(dividerText()).toContain("Yesterday");
    expect(dividerText()).toContain(time);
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
    const month = new Intl.DateTimeFormat("en", { month: "short" }).format(at);
    expect(dividerText()).toContain(weekday);
    // The claim is that the weekday *replaced* the date, not that it was added to one.
    expect(dividerText()).not.toContain(month);
  });

  /** Past the week the weekday stops locating anything, so a date takes over. No year: the
   * overwhelming majority of transcripts are read within days of being written, and an archive read
   * years later can be dated from the session list instead. */
  it("falls back to a plain date once the weekday would no longer locate it", () => {
    acrossDays(400, 399);
    const at = new Date();
    at.setHours(12, 0, 0, 0);
    at.setDate(at.getDate() - 399);
    const expected = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(at);
    const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(at);
    expect(dividerText()).toBe(`${expected} ${time}`);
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
    // The turn is *today*, so no day word at all — and zh-CN is a 24-hour locale, so noon is `12:00`
    // with no meridiem attached to it.
    expect(dividerText()).not.toContain("PM");
    expect(dividerText()).toMatch(/^\d{1,2}:\d{2}$/);
  });

  it("translates Yesterday too", async () => {
    await changeLocale("zh-CN");
    acrossDays(2, 1);
    expect(dividerText()).toContain("昨天");
  });

  it("formats an older date in the locale's own convention", async () => {
    await changeLocale("zh-CN");
    acrossDays(400, 399);
    const at = new Date();
    at.setHours(12, 0, 0, 0);
    at.setDate(at.getDate() - 399);
    const expected = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric" }).format(at);
    expect(dividerText()).toBe(`${expected} ${new Intl.DateTimeFormat("zh-CN", { hour: "numeric", minute: "2-digit" }).format(at)}`);
    // Chinese writes 9月27日, not "Sep 27" — the whole point of handing `Intl` the locale.
    expect(dividerText()).toContain("月");
  });
});
