import { z } from "./zod.js";
import { MachineId, RequestId, SessionId, Timestamp, Vendor } from "./primitives.js";
import { type OpenEnum, openEnum } from "./open-enum.js";
import { EventKind } from "./event-kind.js";

/**
 * # `session.search` — searching conversations the client has never opened
 *
 * A client holds transcript events only for sessions it has **attached** to: `openSession`
 * sends `session.attach` and the reply is what fills `store.transcripts`. So a search built
 * over what the client has is a search over what the user happened to click this run, which
 * is close to nothing on a fresh window and says so nowhere.
 *
 * The daemon has the rest. Every human-started session's vendor transcript is already on
 * disk under a root the mirror walks, every CADRE-started one is locatable, and both vendors'
 * files are already normalizable by the same code the transcript view renders from. So the
 * search runs where the history is, and the client fans one of these out per reachable
 * machine and merges the replies.
 *
 * ## Shape
 *
 * The request/reply pair of `fs.ts`: `requestId` + `machineId` on the way out, both echoed
 * back, and a failure travels as a field on the reply rather than as a dropped frame. A
 * daemon that predates this command answers nothing at all — `SessionManager::handle` ends
 * in a catch-all that silently drops — so the client's per-request deadline is what says
 * "this machine cannot search", and the coverage report is what makes that visible rather
 * than letting a partial answer read as a complete one.
 */

/* ------------------------------------------------------------------ *
 * Filters
 * ------------------------------------------------------------------ */

/**
 * Who produced the matched text, collapsed to the four classes a person filters by.
 *
 * Deliberately **not** {@link EventKind}: there are fifteen kinds and a user asking "what
 * did I say about the deploy" is choosing between *me* and *the machine*, not between
 * `assistant_text` and `agent_thought_chunk`. The mapping is fixed daemon-side so every
 * machine agrees on it — `user_message` is `user`, `tool_call`/`tool_result` are `tool`,
 * the model's own output (`assistant_text`, `agent_thought_chunk`, `plan`) is `agent`, and
 * everything else is `system`. `kinds` remains available for anyone who wants the raw axis.
 */
export const SEARCH_AUTHORS = ["user", "agent", "tool", "system"] as const;
export const SearchAuthor = openEnum(SEARCH_AUTHORS);
export type SearchAuthor = OpenEnum<(typeof SEARCH_AUTHORS)[number]>;

/**
 * What the matched message *contains*, for the `has:` filter.
 *
 * Classified daemon-side from the normalized event, not guessed by the client from an
 * excerpt: the excerpt is a window around the match, and a code fence three lines above it
 * would be invisible there. Open, because the useful list grows — an added member must
 * leave an older peer parsing.
 */
export const SEARCH_HAS = ["code", "file", "link", "tool", "error"] as const;
export const SearchHas = openEnum(SEARCH_HAS);
export type SearchHas = OpenEnum<(typeof SEARCH_HAS)[number]>;

/* ------------------------------------------------------------------ *
 * Command
 * ------------------------------------------------------------------ */

/** The largest `limit` a daemon will honour, and the default when the client names none. */
export const SEARCH_LIMIT_MAX = 200;
export const SEARCH_LIMIT_DEFAULT = 50;

/**
 * The most terms one query may carry, and the longest any one of them may be.
 *
 * Bounds on the **cost of matching**, not on what a person could plausibly type. The matcher
 * (`cadre-adapter/src/search.rs`, `find_all`) is a naive O(n·m) scan over char slices, chosen
 * deliberately for a human-typed word against one message — and its worst case is a needle that
 * *never matches*, because a miss walks the whole haystack. The haystack is capped at
 * `MATCH_MAX_CHARS` (65,536), so one term is bounded; the product of terms was not, and the
 * deadline is only consulted between transcript lines. So a query of many long non-matching terms
 * could spend an unbounded amount of one core on a single line — and in the live-ring path that
 * work runs under the daemon's state mutex.
 *
 * Declared here rather than only in Rust because a refusal belongs at the edge: an over-long query
 * is rejected by schema validation with the field named, instead of being silently truncated three
 * layers in by a matcher that cannot explain itself.
 *
 * The numbers are generous against real use — the query bar sends one entry per bare word and one
 * per quoted phrase, so 32 terms is a sentence nobody types and 512 chars is longer than any phrase
 * that fits the bar. They exist to make the cost finite, not to referee taste.
 */
export const SEARCH_TERMS_MAX = 32;
export const SEARCH_TERM_CHARS_MAX = 512;

export const SessionSearchCmd = z.object({
  type: z.literal("session.search"),
  machineId: MachineId,
  requestId: RequestId,
  /**
   * Terms that must **all** appear, case-insensitively, in one message.
   *
   * The client's query bar parses `machine:`/`in:`/`from:`/`before:` tokens itself and sends
   * what is left here, one entry per bare word and one per quoted phrase. A phrase is just a
   * term containing spaces, so the daemon needs no quoting rules of its own — which is the
   * point, since a quoting rule the two sides spell differently is a search that silently
   * returns the wrong thing.
   *
   * May be empty when a filter alone is the query ("everything from this session yesterday"),
   * which is why there is no `min(1)`: a filter-only browse is a legitimate request, and
   * refusing it would only push the client into inventing a term.
   */
  terms: z.array(z.string().min(1).max(SEARCH_TERM_CHARS_MAX)).max(SEARCH_TERMS_MAX),
  /** Restrict to these sessions. Absent means every session this caller may read. */
  sessionIds: z.array(SessionId).optional(),
  /**
   * Leave out sessions the daemon marks `automated` — `claude -p`, Agent SDK jobs, `codex exec`
   * (#977) — as the client's list does by default. Applied by the daemon **before** `limit`, so a
   * machine running agent reviews all day does not fill every page with runs the reader hid and
   * leave their own conversations past the cut. Absent searches everything, as before.
   */
  excludeAutomated: z.boolean().optional(),
  /** Restrict to these author classes. Absent means all four. */
  authors: z.array(SearchAuthor).optional(),
  /** Restrict to these raw event kinds. Independent of `authors`; both apply. */
  kinds: z.array(EventKind).optional(),
  /** Restrict to messages containing all of these. */
  has: z.array(SearchHas).optional(),
  /**
   * Inclusive lower / exclusive upper bound, **epoch milliseconds**.
   *
   * Milliseconds rather than the ISO {@link Timestamp} a hit carries, because these two are
   * different kinds of thing. A hit's `ts` is a value the vendor *recorded* and the UI
   * re-formats; a bound is an instant the client *computed* — from `after:7d`, from a date
   * picker, from `during:yesterday` — and an ISO string would invite each side to disagree
   * about what "yesterday" means in whose offset. A number cannot be ambiguous, and the
   * daemon converts each transcript timestamp once on the way in.
   */
  after: z.number().int().optional(),
  before: z.number().int().optional(),
  /** Hits to return. Clamped to {@link SEARCH_LIMIT_MAX}. */
  limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).optional(),
  /**
   * Resume from where a truncated reply stopped — {@link SessionSearchResultMsg.nextCursor},
   * verbatim and otherwise opaque. Its contents are one daemon's private business; a client
   * that parses one has coupled itself to a scan order that is free to change.
   */
  cursor: z.string().optional(),
});
export type SessionSearchCmdMsg = z.infer<typeof SessionSearchCmd>;

/* ------------------------------------------------------------------ *
 * Reply
 * ------------------------------------------------------------------ */

/** A matched span within {@link SessionSearchHit}'s excerpt, in UTF-16 code units. */
export const SearchRange = z.object({
  start: z.number().int().nonnegative(),
  len: z.number().int().positive(),
});
export type SearchRangeMsg = z.infer<typeof SearchRange>;

export const SessionSearchHit = z.object({
  sessionId: SessionId,
  machineId: MachineId,
  vendor: Vendor,
  /**
   * Position in the session's ordered stream, when the daemon knows it — which is when the
   * hit came from a live session's replay ring rather than from a file on disk.
   *
   * Absent for an archived transcript, and that absence is load-bearing rather than a gap to
   * paper over: a transcript file's line number is not a `seq`, the two are not
   * interchangeable, and inventing one would send the client jumping to the wrong message
   * with total confidence. A client that cannot anchor on `seq` opens the session and
   * anchors on `ts` instead.
   */
  seq: z.number().int().optional(),
  ts: Timestamp,
  author: SearchAuthor,
  kind: EventKind,
  /** What the message contains — the same classification `has` filters on. */
  has: z.array(SearchHas),
  /**
   * A window of the matched text, already trimmed to something renderable, with `ranges`
   * indexed into **this** string rather than into the full message.
   *
   * Trimmed daemon-side because the alternative is shipping whole tool results — the reason
   * a single reply could otherwise be megabytes — and because the daemon is the only party
   * that can compute an offset against text it does not send.
   */
  excerpt: z.string(),
  ranges: z.array(SearchRange),
  /** Relevance, higher is better. Comparable only within one reply from one machine. */
  score: z.number(),
  /** Denormalized for rendering, so a result card needs no second round trip. */
  sessionName: z.string().optional(),
  cwd: z.string().optional(),
});
export type SessionSearchHitMsg = z.infer<typeof SessionSearchHit>;

export const SessionSearchResult = z.object({
  type: z.literal("session.search.result"),
  requestId: RequestId,
  machineId: MachineId,
  hits: z.array(SessionSearchHit),
  /** Sessions actually opened, and bytes actually read — the honest cost of this answer. */
  scannedSessions: z.number().int().nonnegative(),
  scannedBytes: z.number().int().nonnegative(),
  /**
   * The scan stopped on a budget — a deadline, a byte ceiling, or `limit` — rather than at
   * the end of the history.
   *
   * Separate from `nextCursor` being set, because they answer different questions: this one
   * says *the answer is incomplete* and belongs in front of the user, and a UI that infers it
   * from a cursor it silently ignores has told the user nothing.
   */
  truncated: z.boolean(),
  /** Feed back as {@link SessionSearchCmdMsg}'s `cursor` to continue. Opaque. */
  nextCursor: z.string().optional(),
  /** Flattened failure summary, in the manner of the `fs.*` replies. */
  error: z.string().optional(),
});
export type SessionSearchResultMsg = z.infer<typeof SessionSearchResult>;
