/**
 * The query language of the global search box, as a pure function.
 *
 * # Why a language and not a row of dropdowns
 *
 * The four axes the feature exists for — which machine, which conversation, who said it, when —
 * are four dropdowns in most apps and a *sentence* in Discord, and the sentence wins for a reason
 * worth stating: it is one thing to type, one thing to read back, one thing to hand to somebody
 * else, and one thing to keep in a list of recent searches. `machine:studio from:me deploy` is the
 * whole of a query; the same thing expressed as widget state is four controls whose combined
 * meaning appears nowhere on screen.
 *
 * So the box takes free text with inline `key:value` tokens, and this module is the only thing that
 * knows the grammar. It is deliberately free of React, of the store, and of any transport:
 * {@link parseQuery} is syntax and nothing else, and {@link planSearch} is the one place that turns
 * syntax into a {@link SessionSearchCmdMsg} — against an injected clock and an injected roster, so
 * every date word and every name lookup is testable without a machine or a calendar.
 *
 * # The rules, and why each is what it is
 *
 * - **Unknown tokens degrade to free text.** `todo:fix` is a thing a person types *about* their
 *   code, not a filter, and erroring on it would refuse a search the user meant. The recognized set
 *   is closed and small; everything else is a term.
 * - **An empty value is not a filter.** `machine:` mid-typing must not narrow the search to a
 *   machine named "", so it parses as a token — the bar's autocomplete needs to see it — and
 *   contributes nothing to the command.
 * - **Different keys AND; repeats OR, except `has:`.** `machine:a from:me` is both conditions.
 *   `machine:a machine:b` is either machine, and so are repeated `in:`, `from:` and `kind:` — the
 *   daemon tests those arrays with `contains`, so the mapping is direct.
 *
 *   `has:` is the exception and it is the daemon's, not this module's: `SearchFilter::matches` in
 *   `crates/kax-adapter/src/search.rs` tests it with `!wanted.iter().all(...)`, and
 *   `packages/protocol/src/search.ts` documents the field as "messages containing all of these".
 *   So `has:code has:error` is a message that has *both*, not either. That is the useful reading —
 *   the content flags are orthogonal properties of one message rather than alternatives, and "a
 *   message with code in it or an error in it" is what you get by not writing the second token at
 *   all. Two tokens narrowing rather than widening is also the behaviour every other filter in this
 *   box has, so the surprise would be the OR. This module only collects the values into a set; do
 *   not "fix" the asymmetry here, because the meaning is decided on the machine.
 * - **Date bounds narrow, they do not overwrite.** Two `after:` tokens take the later, two
 *   `before:` the earlier. A query naming two lower bounds is asking for the overlap, and last-wins
 *   would silently *widen* the search the user just tried to narrow.
 * - **A name that resolves to nothing is dropped and reported.** Never passed through as an id
 *   nobody has: that returns zero hits and looks exactly like "there is nothing there", which is
 *   the one answer a search must not give when the truth is "that filter names nothing".
 */

import {
  SEARCH_AUTHORS,
  SEARCH_HAS,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
} from "../../../protocol/src/searchVocabulary.js";
import type { SessionSearchCmdMsg } from "@kax/protocol";

/** The token keys this box understands. Closed: anything else is free text. */
export const TOKEN_KEYS = [
  "machine",
  "in",
  "session",
  "from",
  "before",
  "after",
  "during",
  "has",
  "kind",
] as const;
export type TokenKey = (typeof TOKEN_KEYS)[number];

const TOKEN_KEY_SET: ReadonlySet<string> = new Set(TOKEN_KEYS);

/**
 * One `key:value` slice of the input.
 *
 * `start`/`end` are offsets into the *original string* rather than an index into `tokens`, because
 * the chip UI removes a token by cutting it out of text the user is still editing — and an index
 * would only make whoever holds the caret recompute the same slice.
 */
export interface QueryToken {
  readonly key: TokenKey;
  /** The value with quotes stripped. Empty while the user is still typing it. */
  readonly value: string;
  /** The slice exactly as typed, quotes and all. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface ParsedQuery {
  /** Free-text terms. A quoted phrase is one term containing spaces — see `search.ts`'s `terms`. */
  readonly terms: readonly string[];
  readonly tokens: readonly QueryToken[];
}

/** A token this build cannot use, and enough for a UI to say so in front of a person. */
export interface UnresolvedToken {
  readonly token: QueryToken;
  /** `unknown-*` are lookups that found nothing; the rest are values outside the vocabulary. */
  readonly reason:
    | "unknown-machine"
    | "unknown-session"
    | "bad-date"
    | "bad-author"
    | "bad-has"
    | "bad-kind";
}

/* ------------------------------------------------------------------ *
 * Parsing
 * ------------------------------------------------------------------ */

interface Slice {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /**
   * True when the slice *opens* with a quote, so a `:` inside it is text rather than a separator.
   *
   * Opens, not merely contains: `in:"deploy the relay"` is a token whose value happens to be a
   * phrase, and treating any quote as phrase-making would make quoting a value silently disable
   * the filter it belongs to.
   */
  readonly quoted: boolean;
}

/**
 * Split on whitespace, keeping quoted phrases whole.
 *
 * An unterminated quote runs to the end of the input rather than being discarded: the user is
 * mid-typing, and a phrase that only becomes a phrase once you close the quote is a search that
 * changes its mind while you look at it.
 */
export function slices(input: string): Slice[] {
  const out: Slice[] = [];
  let index = 0;
  while (index < input.length) {
    if (/\s/.test(input[index]!)) {
      index += 1;
      continue;
    }
    const start = index;
    let text = "";
    let quoted = false;
    while (index < input.length && !/\s/.test(input[index]!)) {
      if (input[index] === '"') {
        if (text.length === 0) quoted = true;
        index += 1;
        while (index < input.length && input[index] !== '"') {
          text += input[index]!;
          index += 1;
        }
        // Step over the closing quote when there is one; an unterminated phrase just ends here.
        if (index < input.length) index += 1;
        continue;
      }
      text += input[index]!;
      index += 1;
    }
    out.push({ text, start, end: index, quoted });
  }
  return out;
}

/**
 * Syntax only: no clock, no roster, no checking of values.
 *
 * Values are not validated here on purpose. "Is `from:banana` an author" is a question about the
 * protocol's vocabulary and about what this build knows, and answering it in the parser would leave
 * the chip UI unable to render a token it wants to show as wrong.
 */
export function parseQuery(input: string): ParsedQuery {
  const terms: string[] = [];
  const tokens: QueryToken[] = [];
  for (const slice of slices(input)) {
    const colon = slice.quoted ? -1 : slice.text.indexOf(":");
    const key = colon > 0 ? slice.text.slice(0, colon).toLowerCase() : undefined;
    if (key !== undefined && TOKEN_KEY_SET.has(key)) {
      tokens.push({
        key: key as TokenKey,
        value: unquote(slice.text.slice(colon + 1)),
        text: input.slice(slice.start, slice.end),
        start: slice.start,
        end: slice.end,
      });
      continue;
    }
    if (slice.text.length > 0) terms.push(slice.text);
  }
  return { terms, tokens };
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return value.replace(/"/g, "");
}

/**
 * The input with one token cut out of it, and the gap it left closed up.
 *
 * Offset-based rather than by value: two identical tokens are two chips, and removing "the one that
 * says `machine:studio`" has to remove the chip that was clicked.
 *
 * Only the *seam* is tidied. A pass of `/\s{2,}/ -> " "` over the whole string is the obvious way to
 * write this and it is wrong, because a quoted phrase is one term whose interior spaces are part of
 * what the user is searching for: `"deploy  the  relay"` would come back as `"deploy the relay"`,
 * a different search, made by clicking the × on an unrelated chip.
 */
export function removeToken(input: string, token: QueryToken): string {
  const head = input.slice(0, token.start).replace(/\s+$/, "");
  const tail = input.slice(token.end).replace(/^\s+/, "");
  // One space only when there is something on both sides to keep apart.
  const gap = head.length > 0 && tail.length > 0 ? " " : "";
  return `${head}${gap}${tail}`;
}

/** A rewritten query, and where the caret belongs in it. */
export interface EditedQuery {
  readonly text: string;
  /** Offset into {@link text}, immediately after what was written. */
  readonly caret: number;
}

/**
 * Replace `[start, end)` with `text`, leaving exactly one space after it to keep typing into.
 *
 * Everything before `start` is passed through **untouched**, for the reason {@link removeToken}
 * gives: normalising the whole string would rewrite a quoted phrase the user typed earlier in the
 * query, and - because the head would then be shorter than the caller measured - land the caret in
 * the middle of a word as well. The caret is returned rather than left to the caller to recompute
 * for the same reason: this function is the only thing that knows what it did to the whitespace.
 */
export function replaceRange(
  input: string,
  start: number,
  end: number,
  text: string,
): EditedQuery {
  const head = input.slice(0, start);
  const tail = input.slice(end).replace(/^\s+/, "");
  return { text: `${head}${text} ${tail}`, caret: head.length + text.length };
}

/**
 * The token the caret sits inside, for autocomplete.
 *
 * Reported even when the value is empty, which is the case that matters: `machine:|` is exactly
 * when the list of machines should appear.
 */
export function tokenAtCaret(input: string, caret: number): QueryToken | undefined {
  return parseQuery(input).tokens.find((token) => caret >= token.start && caret <= token.end);
}

/** A free-text word in the query, and where it sits, so a caller can replace it in place. */
export interface QueryWord {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * The word the caret sits in, for the search-options list.
 *
 * The companion to {@link tokenAtCaret}, and used when that one finds nothing: the caret is in
 * ordinary text, so what is on offer is the list of *filters* rather than the values of one. The
 * word is what filters that list - `fr|` offers `from:` - and the offsets are what lets an accepted
 * option replace the half-typed name rather than being glued onto the end of it.
 *
 * Always returns something. A caret in whitespace, or at the end of an empty box, is an empty word
 * at that offset, which is exactly the span a caller wants to write into.
 *
 * Whitespace-delimited, so a caret inside `machine:stu` reports the whole slice rather than a
 * fragment of it. That case belongs to {@link tokenAtCaret}; ask that first.
 */
export function wordAtCaret(input: string, caret: number): QueryWord {
  for (const slice of slices(input)) {
    if (caret >= slice.start && caret <= slice.end) {
      return { text: slice.text, start: slice.start, end: slice.end };
    }
  }
  return { text: "", start: caret, end: caret };
}

/* ------------------------------------------------------------------ *
 * Dates
 * ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;

/**
 * Midnight **local**, `days` calendar days from the day `nowMs` falls in.
 *
 * Local rather than UTC because "yesterday" is a thing a person says about their own day. The wire
 * carries epoch milliseconds either way (`search.ts` explains why a number and not an ISO string),
 * so the ambiguity ends here instead of travelling to the daemon.
 *
 * `days` is a *calendar* step and not `+ 86_400_000`, because a local day is not always 24 hours
 * long. On a spring-forward day it is 23, so a day span built by adding a fixed number of
 * milliseconds runs an hour into the next day - `during:<that day>` would quietly return the first
 * hour of the day after it, and `yesterday` would start an hour before yesterday began.
 */
function localMidnight(nowMs: number, days = 0): number {
  const date = new Date(nowMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

/** A resolved date word: the half-open interval `[from, to)` it names. */
export interface DateSpan {
  readonly from: number;
  readonly to: number;
}

/**
 * `2026-08-20`, `today`, `yesterday`, `7d`, `24h`, `30m`, `2w` — as a span in the user's own zone.
 *
 * A relative word is deliberately *not* rounded to a day boundary: `after:7d` means "the last seven
 * days from now", and rounding it to midnight would quietly include or exclude up to a day of
 * history without saying so.
 */
export function resolveDateWord(word: string, nowMs: number): DateSpan | undefined {
  const text = word.trim().toLowerCase();
  if (text === "") return undefined;
  if (text === "today") {
    return { from: localMidnight(nowMs), to: localMidnight(nowMs, 1) };
  }
  if (text === "yesterday") {
    return { from: localMidnight(nowMs, -1), to: localMidnight(nowMs) };
  }
  const relative = /^(\d+)\s*([mhdw])$/.exec(text);
  if (relative) {
    const count = Number(relative[1]);
    const unit = relative[2];
    const scale =
      unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : unit === "d" ? DAY_MS : 7 * DAY_MS;
    return { from: nowMs - count * scale, to: nowMs };
  }
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
    // Built with a setter rather than `new Date(year, ...)`, which reads a two-digit year as
    // nineteen-hundred-and-that: the constructor would turn `0099-01-01` into 1999 and the
    // round-trip below would agree with it, because the month and the day really do match.
    const at = new Date(2000, 0, 1);
    at.setFullYear(year, month - 1, day);
    const from = at.getTime();
    // A rolled-over date (`2026-02-31`) is a typo, not February the 31st. `Date` accepts it in
    // silence, so the check is explicit or the search runs against a day nobody asked about.
    if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day) {
      return undefined;
    }
    return { from, to: localMidnight(from, 1) };
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * Planning
 * ------------------------------------------------------------------ */

/** What the planner may look names up in. Structural, so a test supplies two array literals. */
export interface SearchRoster {
  readonly machines: readonly { readonly id: string; readonly name?: string }[];
  readonly sessions: readonly {
    readonly id: string;
    readonly name?: string;
    readonly machineId?: string;
  }[];
}

export interface PlanContext extends SearchRoster {
  readonly nowMs: number;
  /** Hits per machine. Clamped to the protocol's ceiling. */
  readonly limit?: number;
  /** Event kinds this build accepts for `kind:`. Omitted means accept any non-empty value. */
  readonly kinds?: readonly string[];
}

/**
 * What one search actually asks for.
 *
 * `machineIds` is the fan-out's business and deliberately not part of `command`: the protocol's
 * `machineId` names *which daemon this copy of the request is addressed to*, so a query naming two
 * machines is two requests rather than one request carrying a list.
 */
export interface SearchPlan {
  /** `undefined` means every reachable machine — the default, and what an unfiltered query wants. */
  readonly machineIds?: readonly string[];
  readonly command: Omit<SessionSearchCmdMsg, "type" | "machineId" | "requestId">;
  readonly unresolved: readonly UnresolvedToken[];
  /** True when there is nothing to search for: no terms and no filter. */
  readonly empty: boolean;
}

/** Turn parsed syntax into the request, resolving names and date words against `ctx`. */
export function planSearch(parsed: ParsedQuery, ctx: PlanContext): SearchPlan {
  const unresolved: UnresolvedToken[] = [];
  const machineIds = new Set<string>();
  const sessionIds = new Set<string>();
  const authors = new Set<string>();
  const has = new Set<string>();
  const kinds = new Set<string>();
  let after: number | undefined;
  let before: number | undefined;

  const narrowAfter = (value: number) => {
    after = after === undefined ? value : Math.max(after, value);
  };
  const narrowBefore = (value: number) => {
    before = before === undefined ? value : Math.min(before, value);
  };

  for (const token of parsed.tokens) {
    if (token.value === "") continue; // mid-typing; see the module header
    switch (token.key) {
      case "machine": {
        const found = matchMachines(token.value, ctx.machines);
        if (found.length === 0) unresolved.push({ token, reason: "unknown-machine" });
        for (const id of found) machineIds.add(id);
        break;
      }
      case "in":
      case "session": {
        const found = matchSessions(token.value, ctx.sessions);
        if (found.length === 0) unresolved.push({ token, reason: "unknown-session" });
        for (const id of found) sessionIds.add(id);
        break;
      }
      case "from": {
        const author = authorOf(token.value);
        if (author === undefined) unresolved.push({ token, reason: "bad-author" });
        else authors.add(author);
        break;
      }
      case "has": {
        const value = token.value.toLowerCase();
        if (!(SEARCH_HAS as readonly string[]).includes(value)) {
          unresolved.push({ token, reason: "bad-has" });
        } else has.add(value);
        break;
      }
      case "kind": {
        const value = token.value.toLowerCase();
        if (ctx.kinds !== undefined && !ctx.kinds.includes(value)) {
          unresolved.push({ token, reason: "bad-kind" });
        } else kinds.add(value);
        break;
      }
      case "after":
      case "before":
      case "during": {
        const span = resolveDateWord(token.value, ctx.nowMs);
        if (!span) {
          unresolved.push({ token, reason: "bad-date" });
          break;
        }
        // `after:<day>` includes the day named and `before:<day>` excludes it, which is how every
        // log search behaves — so the two read opposite ends of the span rather than both `from`.
        if (token.key === "after") narrowAfter(span.from);
        else if (token.key === "before") narrowBefore(span.from);
        else {
          narrowAfter(span.from);
          narrowBefore(span.to);
        }
        break;
      }
    }
  }

  const limit = Math.min(
    Math.max(1, Math.trunc(ctx.limit ?? SEARCH_LIMIT_DEFAULT)),
    SEARCH_LIMIT_MAX,
  );
  const command: Omit<SessionSearchCmdMsg, "type" | "machineId" | "requestId"> = {
    terms: [...parsed.terms],
    limit,
    ...(sessionIds.size > 0 ? { sessionIds: [...sessionIds] } : {}),
    ...(authors.size > 0 ? { authors: [...authors] as SessionSearchCmdMsg["authors"] } : {}),
    ...(has.size > 0 ? { has: [...has] as SessionSearchCmdMsg["has"] } : {}),
    ...(kinds.size > 0 ? { kinds: [...kinds] as SessionSearchCmdMsg["kinds"] } : {}),
    ...(after === undefined ? {} : { after }),
    ...(before === undefined ? {} : { before }),
  };

  return {
    ...(machineIds.size > 0 ? { machineIds: [...machineIds] } : {}),
    command,
    unresolved,
    // A filter with no terms is a legitimate browse ("everything I said yesterday"), so emptiness
    // is a property of the whole request rather than of the text — see `search.ts` on `terms`.
    empty:
      parsed.terms.length === 0 &&
      machineIds.size === 0 &&
      sessionIds.size === 0 &&
      authors.size === 0 &&
      has.size === 0 &&
      kinds.size === 0 &&
      after === undefined &&
      before === undefined,
  };
}

/** `from:me` is `from:user`: this client has one author, and it is the person typing. */
function authorOf(value: string): string | undefined {
  const text = value.toLowerCase();
  const word =
    text === "me" ? "user" : text === "assistant" || text === "bot" ? "agent" : text;
  return (SEARCH_AUTHORS as readonly string[]).includes(word) ? word : undefined;
}

/**
 * Match a machine by id or name, case-insensitively, id first.
 *
 * An exact id wins alone even when some other machine's *name* is the same string: an id is a thing
 * the user copied from somewhere specific, and treating it as an ambiguous name would search a
 * machine they did not name.
 */
function matchMachines(value: string, machines: SearchRoster["machines"]): string[] {
  const needle = value.toLowerCase();
  const byId = machines.find((machine) => machine.id.toLowerCase() === needle);
  if (byId) return [byId.id];
  const byName = machines.filter((machine) => (machine.name ?? "").toLowerCase() === needle);
  if (byName.length > 0) return byName.map((machine) => machine.id);
  // Last resort, and only for names: a prefix is what makes `machine:stu` useful while typing.
  return machines
    .filter((machine) => (machine.name ?? "").toLowerCase().startsWith(needle))
    .map((machine) => machine.id);
}

/** As {@link matchMachines}, but a session's name is a sentence, so the loose match is substring. */
function matchSessions(value: string, sessions: SearchRoster["sessions"]): string[] {
  const needle = value.toLowerCase();
  const byId = sessions.find((session) => session.id.toLowerCase() === needle);
  if (byId) return [byId.id];
  const byName = sessions.filter((session) => (session.name ?? "").toLowerCase() === needle);
  if (byName.length > 0) return byName.map((session) => session.id);
  return sessions
    .filter((session) => (session.name ?? "").toLowerCase().includes(needle))
    .map((session) => session.id);
}
