/**
 * Turning "I picked these people" into the spans the wire carries.
 *
 * ## Why spans are located rather than recorded
 *
 * The composer is `ComposerPrimitive.Input`, a textarea whose value assistant-ui owns. Nothing here
 * gets a caret position or an insertion event, so a span recorded at pick time would be wrong the
 * moment the writer edited anything before it — and silently, because the offsets would still be
 * *valid*, just pointing at different words.
 *
 * So the picker records the **identity** and this module finds where the name ended up at send time.
 * That is not the `@name`-parsing the design rejects (D3): the set of people is exactly who was
 * chosen from the picker, and a name nobody picked is never a mention no matter how it is written.
 * What is derived is only *where*, which is the part the textarea alone knows.
 *
 * The consequence, and it is the right one: delete the `@Bob` you inserted and the mention goes with
 * it. The message then names nobody and goes to the agent, which is what the writer's edit said.
 */

import type { MentionRef } from "@cadre/protocol";

/** Somebody chosen from the picker, before their span is known. */
export interface PickedUser {
  readonly userId: string;
  readonly name: string;
  /** The relay that minted `userId`; absent for a daemon-local identity. */
  readonly relayUrl?: string;
}

/** The token the picker inserts, and the only spelling this module looks for. */
export function mentionToken(name: string): string {
  return `@${name}`;
}

/**
 * Where each picked person's token sits in `text`, as {@link MentionRef}s in span order.
 *
 * Offsets are in **Unicode scalar values**, matching the protocol. `String.prototype.indexOf`
 * returns a UTF-16 index, so the result is converted once against a scalar array rather than used
 * directly — an emoji anywhere earlier in the draft would otherwise shift every span.
 *
 * A person picked twice yields **one** mention, at their first occurrence: the badge counts people
 * owed an answer, not tokens, and two spans for one person would count them twice.
 *
 * Occurrences already claimed by another span are skipped, so `@Bob` and `@Bobby` cannot overlap —
 * the shorter name would otherwise match inside the longer one.
 */
export function resolveDraftMentions(text: string, picked: readonly PickedUser[]): MentionRef[] {
  const scalars = Array.from(text);
  // One entry per UTF-16 index -> its scalar index, so a found position converts in O(1).
  const scalarAt = new Map<number, number>();
  let utf16 = 0;
  for (const [index, char] of scalars.entries()) {
    scalarAt.set(utf16, index);
    utf16 += char.length;
  }

  const taken: { start: number; end: number }[] = [];
  const found: MentionRef[] = [];
  const seen = new Set<string>();

  /*
    **Longest name first**, and this ordering is load-bearing rather than tidy.

    One name can be a prefix of another: `@Bob` occurs inside `@Bobby` at the same offset. Matching
    in pick order lets whichever was picked first claim that offset, so picking Bob before Bobby left
    Bobby with no span at all -- he was mentioned and silently was not. Claiming the longest token
    first means a shorter name can only ever match somewhere the longer one is not.
  */
  const byLongestName = [...picked].sort((a, b) => b.name.length - a.name.length);
  for (const user of byLongestName) {
    if (seen.has(user.userId)) continue;
    const token = mentionToken(user.name);
    let from = 0;
    for (;;) {
      const at = text.indexOf(token, from);
      if (at === -1) break;
      const start = scalarAt.get(at);
      // A hit inside a surrogate pair has no scalar index of its own and cannot be a token start.
      if (start === undefined) {
        from = at + 1;
        continue;
      }
      const len = Array.from(token).length;
      const end = start + len;
      if (taken.some((span) => start < span.end && span.start < end)) {
        from = at + 1;
        continue;
      }
      taken.push({ start, end });
      seen.add(user.userId);
      found.push({
        userId: user.userId,
        name: user.name,
        ...(user.relayUrl === undefined ? {} : { relayUrl: user.relayUrl }),
        start,
        len,
      });
      break;
    }
  }

  return found.sort((a, b) => a.start - b.start);
}

/**
 * `text` with a mention token appended, ready to keep typing after.
 *
 * Appends rather than inserting at the caret, for the reason at the top of this file: there is no
 * caret to insert at. A trailing space so the next word is a word and not part of the name — and one
 * before the token unless the draft is empty or already ends in whitespace, so picking two people in
 * a row does not produce `@Bob@Cara`.
 */
export function appendMention(text: string, name: string): string {
  const needsGap = text !== "" && !/\s$/u.test(text);
  return `${text}${needsGap ? " " : ""}${mentionToken(name)} `;
}
