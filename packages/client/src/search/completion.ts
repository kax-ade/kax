import { SEARCH_HAS } from "../../../protocol/src/searchVocabulary.js";
import type { QueryToken, SearchRoster } from "./query.js";

/** One completion offer. `insert` is what replaces the token's value; `label` is what the row reads. */
export interface Suggestion {
  readonly insert: string;
  readonly label: string;
  readonly hint?: string;
}

/**
 * The filters the options popup offers, in the order the box is usually spoken in: who and where
 * before when.
 *
 * `session` is deliberately absent although the grammar accepts it. It is an alias of `in`, and two
 * rows doing the same thing is a list that asks the reader to choose between them.
 */
export const FILTER_KEYS = ["from", "machine", "in", "has", "before", "after", "during", "kind"] as const;

const AUTHORS = ["me", "agent", "tool", "system"];
const DATES = ["today", "yesterday", "7d", "24h", "30d"];

/**
 * What to offer for the token under the caret.
 *
 * Filtered by what is already typed, so the list narrows as you go rather than staying a wall.
 * Capped at eight rows: this is a completion list, not a browser, and a machine roster can be long.
 */
export function suggestionsFor(token: QueryToken, roster: SearchRoster): Suggestion[] {
  const needle = token.value.toLowerCase();
  const match = (text: string) => text.toLowerCase().includes(needle);
  /*
   * An offer identical to what is already typed is not a completion, and dropping it is what keeps
   * the list from reopening over its own result the moment one is accepted. Only the *exact* value
   * goes: `machine:Studio` must still offer `Studio Two` when there is one.
   */
  const isTyped = (text: string) => text.toLowerCase() === needle;
  let all: Suggestion[];
  switch (token.key) {
    case "machine":
      all = roster.machines
        .map((machine) => ({
          insert: machine.name ?? machine.id,
          label: machine.name ?? machine.id,
          hint: machine.id,
        }))
        .filter((entry) => match(entry.label) || match(entry.hint));
      break;
    case "in":
    case "session":
      all = roster.sessions
        .map((session) => ({
          insert: session.name ?? session.id,
          label: session.name ?? session.id,
          hint: session.id,
        }))
        .filter((entry) => match(entry.label) || match(entry.hint));
      break;
    case "from":
      all = AUTHORS.filter(match).map((value) => ({ insert: value, label: value }));
      break;
    case "has":
      all = SEARCH_HAS.filter(match).map((value) => ({ insert: value, label: value }));
      break;
    case "after":
    case "before":
    case "during":
      all = DATES.filter(match).map((value) => ({ insert: value, label: value }));
      break;
    default:
      all = [];
  }
  return all.filter((entry) => !isTyped(entry.insert)).slice(0, 8);
}

/** A value with a space in it has to be quoted, or the next parse would split it into two terms. */
export function insertion(key: string, value: string): string {
  return /\s/.test(value) ? `${key}:"${value}"` : `${key}:${value}`;
}

/**
 * What a chip *reads*, which is not always what the token says.
 *
 * A facet click writes an **id** rather than a name (see `SearchFacets`), because a name has to be
 * resolved against the live roster and that is precisely what fails for a conversation the roster no
 * longer carries. An id is unreadable, though, so a chip that showed one would turn "narrow to this
 * conversation" into a row of hex. The roster is consulted here for a display name and the raw value
 * is the fallback.
 *
 * Display only: the string in the box is still the id, it is the id that is searched, and editing
 * the text by hand still edits the id - there is no second model here, for the reason the header
 * gives.
 */
export function chipLabel(chip: QueryToken, roster: SearchRoster): string {
  if (chip.key === "machine") {
    return roster.machines.find((machine) => machine.id === chip.value)?.name ?? chip.value;
  }
  if (chip.key === "in" || chip.key === "session") {
    return roster.sessions.find((session) => session.id === chip.value)?.name ?? chip.value;
  }
  return chip.value;
}
