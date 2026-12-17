/**
 * How long the tail of the transcript must stop changing before it is announced.
 *
 * The unit that matters to a listener is a *chunk* - a thing the agent finished saying - and the
 * wire gives us no chunk boundary: `assistant_text` events arrive token by token and are joined into
 * one message. A quiet period is the boundary. Long enough that mid-sentence pauses in a stream do
 * not split an utterance in two, short enough that a finished reply is spoken while the reader is
 * still waiting for it.
 */
export const ANNOUNCE_QUIET_MS = 900;

type Chunk = { key: string; text: string };

export function announcementWords(tail: Chunk, spoken: Chunk): string {
  /**
   * A continuation announces only its own new words.
   *
   * A quiet period is the only chunk boundary the wire offers, and a stream that pauses for longer
   * than one and then resumes is a real case - but re-publishing the whole reply would make an
   * `aria-atomic` region read every word again, which is the flood this exists to prevent.
   *
   * Keyed on turn *identity*, not on the words: two consecutive turns that say the same thing are two
   * turns, and the second has to be announced rather than mistaken for a repeat of the first.
   */
  const continues = tail.key.length > 0 && tail.key === spoken.key && tail.text.startsWith(spoken.text);
  return continues ? tail.text.slice(spoken.text.length).trim() : tail.text;
}
