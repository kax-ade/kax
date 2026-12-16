/**
 * Finding the `@…` somebody is in the middle of typing, and replacing it once they choose.
 *
 * The composer is `ComposerPrimitive.Input`, a textarea whose *value* assistant-ui owns — but its
 * **caret is the DOM's**, and `selectionStart` is always current. That distinction is what makes an
 * inline picker possible at all, and it is one an earlier version of this feature got wrong: it
 * concluded from "the library owns the value" that there was no caret to work with, and shipped a
 * button instead.
 *
 * # Two coordinate systems, deliberately not mixed
 *
 * Everything here is in **UTF-16 code units**, because that is what `selectionStart`,
 * `setSelectionRange` and `String.prototype.slice` all speak. The *wire* spans a mention travels
 * under are Unicode scalar values (`MentionOffset`), and they are re-derived from the finished text
 * at send time by `mentionDraft.resolveDraftMentions`. So the two never meet: this module edits a
 * textarea, that one describes a message. Converting between them here would be a third
 * representation and a place for them to disagree.
 */

/** The `@…` run the caret is inside, if any. */
export interface MentionQuery {
  /** Index of the `@`, in UTF-16 code units. */
  readonly start: number;
  /** What has been typed after the `@`, which may be empty and may contain spaces. */
  readonly query: string;
}

/**
 * The mention being typed at `caret`, or `undefined`.
 *
 * A run qualifies when its `@` sits at the start of the text or **after whitespace** — so an email
 * address (`ops@example.com`) and a decorator (`@override`) mid-word never open the menu, which is
 * the same rule the daemon's "only picker-chosen mentions count" decision rests on.
 *
 * The query may contain spaces, because display names do: "Bob Chen" is unreachable if the first
 * space ends the search. What stops it running away is the caller — a query matching nobody closes
 * the menu (see {@link matchPeople}), so `@Bob can you look` stops being a query at "can".
 *
 * A newline always ends it: a mention cannot span lines, and treating the rest of a multi-line draft
 * as one query would match nobody anyway, just more slowly.
 */
export function findMentionQuery(text: string, caret: number): MentionQuery | undefined {
  if (caret < 0 || caret > text.length) return undefined;
  for (let index = caret - 1; index >= 0; index -= 1) {
    const char = text[index];
    if (char === undefined) return undefined;
    if (char === "\n" || char === "\r") return undefined;
    if (char !== "@") continue;
    const before = index === 0 ? undefined : text[index - 1];
    if (before !== undefined && !/\s/u.test(before)) return undefined;
    return { start: index, query: text.slice(index + 1, caret) };
  }
  return undefined;
}

/** Somebody the menu can offer. */
export interface MentionCandidate {
  readonly userId: string;
  readonly name: string;
  readonly online: boolean;
  /**
   * The reader themselves.
   *
   * Carried rather than compared against the store at render time so the row that says `(You)` and
   * the sort that puts it first read the same fact. What picking it *means* is not a display
   * detail — see `mentionCandidates.ts`.
   */
  readonly self?: boolean;
}

/**
 * The candidates worth offering for `query`, best first.
 *
 * Prefix matches before substring ones, because typing `@bo` to reach "Bob" should not be outranked
 * by "Robot"; each group keeps the caller's order, which puts online people first.
 *
 * **An empty result is the signal to close the menu.** That is what keeps a space-tolerant query
 * from swallowing a sentence: `@Bob ` still matches "Bob Chen", and `@Bob can` matches nobody, so
 * the menu closes and ordinary typing resumes.
 *
 * # Whitespace is compared, not trimmed
 *
 * The query is matched **as typed**. Trimming it first was a bug people actually hit: `@r1b ` -- the
 * space typed by hand, no selection made -- still matched `r1b`, so the menu sat open over a mention
 * the reader had plainly finished writing, and no keystroke short of deleting the space would shut
 * it.
 *
 * Comparing the space means a trailing one only continues a query when a candidate's name *actually*
 * continues that way. `@Cara ` names nobody and closes; `@Bob ` is still on its way to "Bob Chen"
 * and stays open. That single rule covers both, where a special case for "the name is complete"
 * would have had to decide what "complete" means when one name is a prefix of another.
 *
 * An all-whitespace query is the one exception, treated as no query: `@` followed by a space should
 * offer everybody rather than everybody whose name happens to contain a space.
 */
export function matchPeople(
  query: string,
  people: readonly MentionCandidate[],
): MentionCandidate[] {
  const needle = query.toLowerCase();
  if (needle.trim() === "") return [...people];
  const prefix: MentionCandidate[] = [];
  const contains: MentionCandidate[] = [];
  for (const person of people) {
    const name = person.name.toLowerCase();
    if (name.startsWith(needle)) prefix.push(person);
    else if (name.includes(needle)) contains.push(person);
  }
  return [...prefix, ...contains];
}

/**
 * Whether a space just typed finishes a name outright.
 *
 * **Exact and unique, or nothing.** `@Bob ` is exactly "Bob" *and* the start of "Bob Chen", so
 * completing it would take the choice away mid-word — the one case where a trailing space is
 * genuinely ambiguous. Requiring that nobody's name continues past the space is what tells the two
 * apart.
 */
export function completeOnSpace(
  query: string,
  people: readonly MentionCandidate[],
): MentionCandidate | undefined {
  const trimmed = query.trimEnd();
  if (trimmed === "" || trimmed === query) return undefined;
  const needle = trimmed.toLowerCase();
  const exact = people.filter((person) => person.name.toLowerCase() === needle);
  if (exact.length !== 1) return undefined;
  const continues = people.some((person) =>
    person.name.toLowerCase().startsWith(query.toLowerCase()));
  return continues ? undefined : exact[0];
}

/** A textarea edit: the whole new value, and where the caret should land in it. */
export interface MentionReplacement {
  readonly text: string;
  readonly caret: number;
}

/**
 * Characters a trailing space must not be inserted before.
 *
 * Without this the natural thing to type — `@Ca` then choosing Cara, mid-sentence — produced
 * `hey @Cara , look`: a space wedged in front of the comma. Whitespace is here for the same reason,
 * so picking somebody before an existing space does not double it.
 */
const NO_SPACE_BEFORE = /^[\s,.;:!?)\]}'"]/u;

/**
 * Swap the run being typed for the chosen name, and leave the caret ready to keep writing.
 *
 * A trailing space is added unless the text already continues with something that should sit flush
 * against the name ({@link NO_SPACE_BEFORE}). Two people picked in a row therefore read as
 * `@Bob @Cara ` rather than `@Bob@Cara` — the latter being unfindable at send time, since
 * `resolveDraftMentions` looks for `@` followed by the exact name.
 */
export function replaceMentionQuery(
  text: string,
  found: MentionQuery,
  caret: number,
  name: string,
): MentionReplacement {
  const token = `@${name}`;
  const after = text.slice(caret);
  const needsSpace = after === "" || !NO_SPACE_BEFORE.test(after);
  const inserted = needsSpace ? `${token} ` : token;
  return {
    text: `${text.slice(0, found.start)}${inserted}${after}`,
    // After the space, so the next keystroke starts a word rather than extending the name.
    caret: found.start + inserted.length,
  };
}
