import type { HumanInput } from "./human-input.js";
import type { NormalizedEvent } from "../types.js";

/**
 * Shared vocabulary for the two read-only transcript normalizers
 * (`claude-tail/normalize.ts`, `codex-tail/normalize.ts`).
 *
 * Both used to end with "emit the raw JSONL line as `transcript_line`" for any
 * record they could not classify, and the client renders that verbatim — so a
 * record type the vendor added after we last looked became a wall of JSON in a
 * human's conversation. The rule here is the opposite: an unclassified record is
 * dropped, its type is reported once, and the raw text is reachable only behind a
 * debug flag.
 */
export interface TranscriptNormalizeOptions {
  /**
   * Debug escape hatch: emit the raw JSONL text as a `transcript_line` for whole
   * records the normalizer cannot classify, as the mirror did unconditionally
   * before. Off by default — raw JSON in a transcript is the bug, not the feature.
   * It does not apply to an unknown *block* inside a record that was classified;
   * those are only reported.
   */
  rawUnknownLines?: boolean;
  /**
   * Called for every dropped record or block, with its type. The default
   * implementation warns once per type for the life of the process; a caller's
   * own hook is invoked on each occurrence (which is what makes it useful for
   * counting), and must not throw — it runs inside the tail adapter's pump.
   */
  onUnknown?: (type: string) => void;
}

/**
 * A mirrored transcript names no principal for the human who typed: the vendor
 * files record no identity for them.
 *
 * So a mirrored `user_message` carries **no `userId` and no `name` at all**. This
 * used to stamp a `{ userId: "human", name: "human" }` placeholder, and that
 * fabricated id was worse than the gap it filled: a client decides which side of
 * the transcript a turn belongs on by comparing the author against the reader's
 * own id, an invented id matches nobody, and so the reader's *own* words - typed
 * into their *own* terminal, moments earlier - came back drawn as a stranger's,
 * labelled "human".
 *
 * The absence is the truth, and it is a fact a client can act on: an unattributed
 * turn in a conversation CADRE is not executing, on the machine the GUI runs on, was typed by
 * the person reading it, and one mirrored from another machine was not. Neither
 * conclusion is available once an identity has been made up.
 *
 * `UserMessageData` types `userId`/`name` as required, which is why this is
 * spelled out rather than merely omitted in passing: `NormalizedEvent.data` is
 * `unknown`, nothing on the wire validates the shape, and a client reads a
 * missing author as "unattributed" (`convert.ts` coerces it to `""`).
 */

/**
 * Turns one user-turn payload into the event it should actually be.
 *
 * Both vendors record the *whole* content of a user turn — everything the model received — and
 * both inject material into it that the human never wrote. Three outcomes:
 *
 *  - **all human** → the `user_message` this always emitted, unchanged on the wire;
 *  - **human text plus injections** → the same `user_message`, but `text` is what the person
 *    typed, with `fullText` carrying the payload verbatim and `injected` naming what was removed.
 *    Nothing is dropped; the client renders `text` as the bubble and `fullText` behind a toggle;
 *  - **no human text at all** → a `status` aside phased by the injection that filled it
 *    (`task_notification`, `interrupted`, …), with the payload in `detail`. It was never speech,
 *    and a completion notice drawn as a right-aligned human bubble is the bug this fixes.
 *
 * A payload that is blank to begin with yields nothing at all — there is no event to attribute.
 * Anything else always produces an event, so no path here can drop what the model was sent.
 */
export function humanTurn(full: string, extract: (full: string) => HumanInput): NormalizedEvent[] {
  if (full.trim().length === 0) return [];

  const { text, injected } = extract(full);
  if (text.length === 0) {
    // `injected_input` is unreachable today — an emptied payload always matched a rule — but the
    // fallback is the difference between an unforeseen vendor form becoming an unnamed aside and
    // it vanishing off the wire entirely.
    return [{ kind: "status", data: { phase: injected[0]?.kind ?? "injected_input", detail: full } }];
  }
  // `text === full` rather than an empty `injected`: a slash command is *rewritten* to the line the
  // human typed without any of it being injected context, and the markup it replaced still has to
  // reach the wire.
  if (text === full) return [{ kind: "user_message", data: { text } }];
  return [{ kind: "user_message", data: { text, fullText: full, injected } }];
}

const warned = new Set<string>();

/**
 * Report an unrecognized record type once per process, not once per record: a
 * transcript holds thousands of lines of any given type, and dropping silently
 * would make a *new* vendor record type invisible.
 */
function warnOnce(scope: string, type: string): void {
  const id = `${scope} ${type}`;
  if (warned.has(id)) return;
  warned.add(id);
  console.warn(`[cadre/adapter] ${scope}: unrecognized transcript record type ${JSON.stringify(type)} (dropped)`);
}

/**
 * Report something the normalizer had to drop. Used for whole records and for
 * unknown *blocks* inside a record it did classify — a vendor adding, say, a new
 * assistant content block should not disappear from mirrors in silence.
 */
export function reportUnknown(scope: string, type: string, opts: TranscriptNormalizeOptions): void {
  (opts.onUnknown ?? ((t: string) => warnOnce(scope, t)))(type);
}

/** Drop an unclassifiable record (reporting its type), or keep it raw under `rawUnknownLines`. */
export function unclassifiedRecord(
  scope: string,
  line: string,
  type: string,
  opts: TranscriptNormalizeOptions,
  parsed?: unknown,
): NormalizedEvent[] {
  reportUnknown(scope, type, opts);
  if (opts.rawUnknownLines !== true) return [];
  return [{ kind: "transcript_line", data: parsed === undefined ? { raw: line } : { raw: line, parsed } }];
}
