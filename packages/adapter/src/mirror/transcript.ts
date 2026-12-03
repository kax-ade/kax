import type { HumanInput } from "./human-input.js";
import { taskNotificationFields } from "./task-notification.js";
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
 *  - **no human text or attachments** → a `status` aside phased by the injection that filled it
 *    (`task_notification`, `interrupted`, …), with the payload in `detail`. It was never speech,
 *    and a completion notice drawn as a right-aligned human bubble is the bug this fixes.
 *
 * A payload that is blank to begin with yields nothing at all — there is no event to attribute.
 * Anything else always produces an event, so no path here can drop what the model was sent.
 */
export function humanTurn(full: string, extract: (full: string) => HumanInput, extra?: Record<string, unknown>): NormalizedEvent[] {
  if (full.trim().length === 0) return extra === undefined ? [] : [{ kind: "user_message", data: { text: "", ...extra } }];

  const { text, injected } = extract(full);
  if (text.length === 0 && extra === undefined) {
    // `injected_input` is unreachable today — an emptied payload always matched a rule — but the
    // fallback is the difference between an unforeseen vendor form becoming an unnamed aside and
    // it vanishing off the wire entirely.
    const phase = injected[0]?.kind ?? "injected_input";
    // A task notification is the end of a background shell's or an async subagent's life, and the
    // one record naming the call it closes. Parsed here, once, so no client re-reads the XML.
    const task = phase === "task_notification" ? taskNotificationFields(full) : undefined;
    return [{ kind: "status", data: task === undefined ? { phase, detail: full } : { phase, detail: full, task } }];
  }
  // `text === full` rather than an empty `injected`: a slash command is *rewritten* to the line the
  // human typed without any of it being injected context, and the markup it replaced still has to
  // reach the wire.
  const data = extra === undefined ? { text } : { text, ...extra };
  if (text === full) return [{ kind: "user_message", data }];
  return [{ kind: "user_message", data: { ...data, fullText: full, injected } }];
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
 * When the vendor says one transcript record happened, as an RFC 3339 UTC instant — or `undefined`
 * when the record carries nothing this build can read as one.
 *
 * **Both vendors write it under the same key.** A Claude record's `timestamp` sits at the top level
 * beside `type`; a Codex rollout line is `{ timestamp, type, payload }`. Measured over 40 real
 * transcripts per vendor: 3,083/3,083 Claude `user` records, 5,697/5,697 Claude `assistant` records
 * and 1,271/1,271 Codex records carried one, all in the 24-character `…Z` form. Claude's seven
 * metadata types (`mode`, `last-prompt`, `ai-title`, …) carry none, and all seven are dropped here
 * anyway.
 *
 * **Parsed rather than copied**, which is the whole point of the function: `SessionEventMsg.ts` is a
 * validated RFC 3339 instant, so a record whose `timestamp` is `"last tuesday"`, a number, or an
 * empty string has to be recognised as unusable *here* — where the answer is simply "no stamp" —
 * rather than reaching a renderer as a `NaN` date. `new Date(raw)` alone is deliberately not the
 * check: it accepts `"2026"` and a pile of implementation-defined forms, so this insists on the
 * shape both vendors write and *then* confirms it names a real instant.
 *
 * **Canonicalized to UTC millis**, so nothing downstream has to cope with two spellings of one
 * instant. An offset form names a real instant and is kept as that instant; the reader's own zone is
 * applied in the UI, by the UI (#447).
 *
 * The twin of `vendor_timestamp` in `crates/cadre-adapter/src/mirror/transcript.rs`. Two copies
 * because there is no Rust in a plain browser tab, which is the same reason this whole package
 * exists; they are pinned to each other by the shapes named above, and both suites name the same
 * cases so a drift shows up as a failure rather than as a conversation that reads differently in
 * the live mirror and in the archive.
 */
export function vendorTimestamp(rec: unknown): string | undefined {
  if (rec === null || typeof rec !== "object") return undefined;
  const raw = (rec as { timestamp?: unknown }).timestamp;
  if (typeof raw !== "string") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) return undefined;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/**
 * Say that every event a record produced happened at that record's instant.
 *
 * One record, one instant, however many events came out of it: an assistant record holding text
 * beside a tool call is one thing the vendor timed once, and letting its blocks disagree would
 * invent an ordering the file does not record.
 *
 * A no-op when there is no stamp — and specifically it does not write `occurredAt: undefined`, so an
 * unstamped event stays exactly the object it was.
 */
export function stamped(events: NormalizedEvent[], occurredAt: string | undefined): NormalizedEvent[] {
  if (occurredAt === undefined) return events;
  return events.map((event) => ({ ...event, occurredAt }));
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
