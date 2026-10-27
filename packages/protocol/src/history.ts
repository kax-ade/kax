import { z } from "./zod.js";
import { MachineId, RequestId, SessionId, Timestamp } from "./primitives.js";
import { EventKind } from "./event-kind.js";

/**
 * # `session.history` — reaching history older than the live window
 *
 * A client can see the *end* of a conversation and nothing else. The reachable history is
 * capped three times over: the tailer's first read takes the last 1 MiB / 500 lines
 * (`crates/cadre-adapter/src/mirror/tail.rs`), the replay ring holds 1000 events / 4 MiB and
 * evicts from the front (`crates/cadre-daemon/src/session.rs`), and `session.attach` carries
 * only `fromSeq` — no limit and no direction. So on an 11,335-line transcript a reader sees
 * roughly the last 500 lines, scrolls up, and stops. The other 95% is unreachable by any
 * client, and no field in the protocol could ask for it. This command is that field.
 *
 * ## What it is, and what it deliberately is not
 *
 * It is **a bounded byte window read from EOF and resolved forward** through the same
 * normalizer the transcript view already renders from — `FileTailer::prime` with its size and
 * position handed to the caller instead of frozen as constants.
 *
 * It is **not** a backward walk of Claude's `parentUuid` graph. That was measured and
 * rejected: `/compact` starts a fresh root with no link across the boundary, so a tip-walk
 * reaches 62.11% of records over a 40-transcript corpus and reports 18.7% of one file as the
 * whole history; and an ancestor path is not the live thread, because an assistant turn with
 * N tool calls forks into N chained records. See
 * `docs/superpowers/specs/2026-08-28-long-session-windowed-loading-design.md`.
 *
 * ## Shape
 *
 * The request/reply pair of `fs.ts` and `search.ts`: `requestId` + `machineId` out, both
 * echoed back, and a failure travels as a field on the reply rather than as a dropped frame.
 * A daemon that predates this command answers nothing at all — `SessionManager::handle` ends
 * in a catch-all that silently drops — so the client's per-request deadline is what says
 * "this machine cannot page history".
 */

/* ------------------------------------------------------------------ *
 * Bounds
 * ------------------------------------------------------------------ */

/**
 * Ceiling on one window's byte budget, and the default when the client names none.
 *
 * **Bytes first, lines second, and that order is a measurement rather than a preference.** A
 * window sized in messages does not bound bytes: on the local corpus the largest single
 * transcript line is 1.35 MB and the 20 largest lines of one 40 MB file hold 18.3% of it. A
 * "last 200 messages" window over that file is anywhere between 40 KB and 30 MB.
 */
export const HISTORY_MAX_BYTES_MAX = 8 * 1024 * 1024;
export const HISTORY_MAX_BYTES_DEFAULT = 1024 * 1024;

/**
 * Ceiling on the lines one window may resolve, and the default.
 *
 * The secondary cap, and the one that binds on a transcript of many small records: 1 MiB of a
 * chat-heavy file is thousands of lines, and the reader asked for a page rather than a book.
 * The most recent lines win, exactly as `DEFAULT_BACKFILL_LINES` chooses them in
 * `crates/cadre-adapter/src/mirror/tail.rs`.
 */
export const HISTORY_MAX_LINES_MAX = 5000;
export const HISTORY_MAX_LINES_DEFAULT = 500;

/* ------------------------------------------------------------------ *
 * Command
 * ------------------------------------------------------------------ */

export const SessionHistoryCmd = z.object({
  type: z.literal("session.history"),
  machineId: MachineId,
  requestId: RequestId,
  sessionId: SessionId,
  /**
   * Page further back: {@link SessionHistoryResultMsg.cursor} from the previous reply,
   * verbatim and otherwise **opaque**.
   *
   * A cursor and not a `seq`, which is the one design decision here worth stating twice. A
   * `seq` on the live path is a position in the replay *ring* — it counts events the daemon
   * emitted, it restarts with the session rather than with the file, and nothing in the
   * transcript records it. Asking a file to seek to one is asking a question the file cannot
   * answer. What this names underneath is a byte offset, and a client that parses one has
   * coupled itself to that choice; the string is the daemon's private business, exactly as
   * `session.search`'s `cursor` is.
   *
   * Absent means "the newest window", i.e. read back from the end of the file.
   */
  before: z.string().optional(),
  /** Bytes of transcript this window may read. Clamped to {@link HISTORY_MAX_BYTES_MAX}. */
  maxBytes: z.number().int().min(1).max(HISTORY_MAX_BYTES_MAX).optional(),
  /** Lines this window may resolve, newest kept. Clamped to {@link HISTORY_MAX_LINES_MAX}. */
  maxLines: z.number().int().min(1).max(HISTORY_MAX_LINES_MAX).optional(),
});
export type SessionHistoryCmdMsg = z.infer<typeof SessionHistoryCmd>;

/* ------------------------------------------------------------------ *
 * Reply
 * ------------------------------------------------------------------ */

/**
 * One resolved event of a history window.
 *
 * The same `{ seq, ts, event: { kind, data } }` a `session.event` carries, minus the fields
 * that describe a *delivery* rather than the conversation — there is no `sessionId` per event
 * because the reply names one session, and no `requestId` because a history event answers no
 * command of its own.
 */
export const SessionHistoryEvent = z.object({
  /**
   * Position in the **transcript byte-offset space**: the offset at which this event's record
   * begins, plus its index among the events that record produced.
   *
   * Three properties, each load-bearing:
   *
   * - **Monotonic**, because a record's offset is, and because a record long enough to emit
   *   *k* events is longer than *k* bytes by a wide margin (the cheapest Claude content block
   *   is ~25 bytes of JSON).
   * - **Stable**, because it is a property of the file rather than of the window: the same
   *   record carries the same `seq` in every window that contains it. That is what forbids
   *   renumbering on prepend — the client derives a message id from `seq`
   *   (`packages/client/src/components/transcript/convert.ts`), so a renumber would churn
   *   every id, force a full remount, and discard the scroll anchoring that already works.
   * - **Defined for any window**, without knowing the file's total length.
   *
   * ## It is a different space from the ring's `seq`, and they are told apart by provenance
   *
   * A live event's `seq` counts from 0 upwards through the replay ring; this one counts bytes.
   * The two are **not** comparable as numbers and must not be merged by sorting on `seq`: a
   * client keeps history events ahead of the ring events it already holds, because that is
   * what "history" means, and uses `seq` only for identity and for ordering *within* the
   * history it has. The numeric ranges do overlap in a file's first kilobyte — where the ring
   * already holds the whole conversation and a history page adds nothing.
   *
   * Non-negative, unlike {@link OUT_OF_BAND_SEQ}: a history event is part of the ordered
   * stream, it merely belongs to a stretch of it the ring has forgotten.
   */
  seq: z.number().int().nonnegative(),
  /**
   * When the **vendor** recorded this, read from the record's own timestamp — never the clock
   * at the moment the daemon read the file.
   *
   * This is issue #455's rule applied to a paged read: a three-week-old conversation resolved
   * today would otherwise date every message today, which is false about all of them and
   * leaves the transcript's day separators with no day change to find.
   */
  ts: Timestamp,
  event: z.object({
    kind: EventKind,
    data: z.unknown().optional(),
  }),
});
export type SessionHistoryEventMsg = z.infer<typeof SessionHistoryEvent>;

export const SessionHistoryResult = z.object({
  type: z.literal("session.history.result"),
  requestId: RequestId,
  machineId: MachineId,
  sessionId: SessionId,
  /** Oldest first, as the file has them. Empty is a legitimate answer, not a failure. */
  events: z.array(SessionHistoryEvent),
  /**
   * Feed back as {@link SessionHistoryCmdMsg}'s `before` to page further back. Opaque.
   *
   * Absent when this window reached the start of the conversation, which is the same condition
   * `hasMore: false` reports — see there for why both exist.
   */
  cursor: z.string().optional(),
  /**
   * There is transcript below this window that a further call would reach.
   *
   * Separate from `cursor` being present for the reason `session.search` keeps `truncated`
   * separate from `nextCursor`: they answer different questions, and a client that infers
   * "there is more" from a cursor it otherwise ignores has to parse the cursor to say so.
   *
   * ## This is the seam flag too, because there is exactly one fact here
   *
   * A window with transcript below it opens **mid-conversation**, so what precedes it is not
   * loaded and the client renders a marker saying so. A separate `seam` boolean shipped beside
   * this one in #479 and was removed the day after: the daemon computed both from the same
   * expression (`start > floor` in `crates/cadre-adapter/src/history.rs`), so the pair
   * advertised a `!hasMore && seam` state the system could never deliver, and the seam bar
   * could never appear on a fully-paged session. Two candidate divergences were checked and
   * neither exists — Codex's always-read line 0 is *contiguous* with the tail once the floor is
   * reached, because the floor **is** the byte after line 0; and a forked session's transcript
   * is written whole by `crates/cadre-archive/src/fork.rs` before the fork spawns, so its first
   * byte is the conversation's first message.
   *
   * The marker this drives is honest about a real defect rather than only about missing
   * scrollback: Claude's thread reconstruction prunes a rewind's abandoned branch exactly when
   * the winning sibling is *inside* the window. A fork whose winner lies above the seam yields
   * the loser (`crates/cadre-adapter/src/claude_tail/mod.rs`). Corpus exposure is small —
   * abandoned drafts are ~1.3% of records — and the objection it answers is not "some history
   * is missing" but "the UI cannot tell a truncation from a short session".
   */
  hasMore: z.boolean(),
  /** Flattened failure summary, in the manner of the `fs.*` and `session.search` replies. */
  error: z.string().optional(),
});
export type SessionHistoryResultMsg = z.infer<typeof SessionHistoryResult>;
