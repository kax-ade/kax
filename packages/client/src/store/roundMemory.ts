/**
 * Which rounds the reader has opened or folded by hand, remembered across a restart.
 *
 * # Why a record of *overrides* rather than of states
 *
 * A round's expansion has a default that changes underneath it: expanded while it is running,
 * collapsed once it has finished. So the thing worth persisting is not "is this round open" — that is
 * derivable — but "did the reader disagree with the default, and which way". An absent entry means
 * "no opinion", which is the state almost every round in a long conversation is in.
 *
 * That is also what keeps this document small without a policy. `undefined` **deletes**, and the
 * auto-collapse when a round ends clears the round's entry — so the residue is only ever the finished
 * rounds somebody deliberately keeps open.
 *
 * # Why it is capped anyway
 *
 * It rides in the `cadre.settings` blob beside the theme and the keybindings, which is rewritten
 * whole on every write. A key is minted per prompt, and a conversation has no bound on prompts, so an
 * uncapped map here would be the one value in that document that grows for ever — the same argument
 * `selectionMemory` records for its `cwd:` keys, and the eviction is deliberately the same code
 * shape so the two cannot drift.
 */

/**
 * How many hand-made choices to keep.
 *
 * Bounded by clicks rather than by transcript length (see above), so this is generous on purpose:
 * the failure it guards against is a document growing over months, not one session's worth of
 * toggling.
 */
export const MAX_REMEMBERED_ROUNDS = 256;

/** Slot → the reader's choice. Absent means "no opinion"; see the note above. */
export type RoundMemory = Record<string, boolean>;

/**
 * A separator that cannot occur in either half, for the reason `selectionMemory` gives: without one,
 * `("s", "ab")` and `("sa", "b")` are the same slot. A session id is a cuid and a round key is a
 * message id the converter minted; neither can contain a NUL.
 */
const SEPARATOR = "\u0000";

/** One round of one conversation. `key` is {@link Round.key} — the prompt's message id. */
export function roundSlot(sessionId: string, key: string): string {
  return `r${SEPARATOR}${sessionId}${SEPARATOR}${key}`;
}

/**
 * One run of tool calls, keyed on its **first call's id** rather than on its position.
 *
 * A part index would look equivalent and is not: the run grows as calls arrive, messages are
 * re-chunked after conversion, and the transcript's window drops messages off the front. A
 * `toolCallId` is minted once per call and held stable by `uniqueToolCallId`, so a group the reader
 * opened stays the group they opened.
 *
 * Prefixed differently from {@link roundSlot} so a run and its round cannot share a slot even if a
 * call id ever equalled a message id.
 */
export function toolRunSlot(sessionId: string, toolCallId: string): string {
  return `t${SEPARATOR}${sessionId}${SEPARATOR}${toolCallId}`;
}

export function recallRound(memory: RoundMemory, slot: string): boolean | undefined {
  return memory[slot];
}

/**
 * Record a choice, or drop it when there is no longer one to record.
 *
 * The delete before the set is what makes insertion order *recency* order — JS preserves insertion
 * order for string keys, so re-writing a key in place would leave it where it was first written and
 * {@link trim} would evict entries the reader is actively using. `selectionMemory.write` records the
 * same trap; this is the same shape deliberately.
 */
export function rememberRound(memory: RoundMemory, slot: string, choice: boolean | undefined): RoundMemory {
  /*
    Returned **by identity** when the write would change nothing, so the store above can use
    `next === current` as its no-op guard rather than a comparison it would have to keep in step with
    this function. Two ways to change nothing, and the second is the fiddly one: the choice is already
    held *and* the slot is already the most recent entry, so there is no recency to refresh either.
  */
  const slots = Object.keys(memory);
  if (choice === undefined && !Object.hasOwn(memory, slot)) return memory;
  if (choice !== undefined && memory[slot] === choice && slots[slots.length - 1] === slot) return memory;
  const next = { ...memory };
  delete next[slot];
  if (choice !== undefined) next[slot] = choice;
  return trim(next);
}

/** Least recently written first, which insertion order puts at the front of the record. */
function trim(memory: RoundMemory): RoundMemory {
  const slots = Object.keys(memory);
  if (slots.length <= MAX_REMEMBERED_ROUNDS) return memory;
  const trimmed: RoundMemory = {};
  for (const slot of slots.slice(slots.length - MAX_REMEMBERED_ROUNDS)) {
    const choice = memory[slot];
    if (choice !== undefined) trimmed[slot] = choice;
  }
  return trimmed;
}

/**
 * The stored document, with anything that is not a boolean dropped and the cap applied.
 *
 * Validated on the way in rather than trusted, for `loadCollapsedMachines`' reason: this file is
 * hand-editable, and older launches wrote versions of it that knew nothing about this field. Trimmed
 * on the way in as well as on the way out, so lowering the cap in a future build takes effect for
 * documents already on disk rather than only for the next write.
 */
export function loadRoundMemory(value: unknown): RoundMemory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const memory: RoundMemory = {};
  for (const [slot, choice] of Object.entries(value as Record<string, unknown>)) {
    if (typeof choice === "boolean") memory[slot] = choice;
  }
  return trim(memory);
}
