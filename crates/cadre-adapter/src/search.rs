//! `session.search` — the scan itself.
//!
//! ## Why this crate
//!
//! The engine has to read a Claude transcript and a Codex rollout and decide what each *line
//! means* — who spoke, what kind of event it was, what text a person would recognise. That
//! knowledge already exists exactly once, in this crate's two normalizers, and it is the same code
//! the transcript view renders from. So a hit's `author` and `kind` mean the same thing here that
//! they mean on screen, and there is no second reading of either vendor's file format to drift.
//!
//! It does **not** live in `cadre-daemon`, which the plan for this feature originally said, because
//! `cadre-daemon` has no `cadre-adapter` edge (its dependencies are `cadre-protocol`,
//! `cadre-daemon-support`, `cadre-archive`, and a handful of leaf crates) and giving it one to
//! reach two functions would invert the intended direction — the adapter is what knows about
//! vendors, the daemon is what knows about sessions. Target *enumeration* stays in `cadred`, where
//! the roster and the authorization live; only the scan is here.
//!
//! ## Why it is synchronous
//!
//! Every expensive thing this does is a blocking file read, and the work is CPU-bound after that
//! (JSON parse, normalize, substring scan). An `async fn` over `tokio::fs` would interleave those
//! reads with the daemon's own event pumps and buy nothing but a slower scan and a starved
//! runtime. The caller wraps [`search_transcripts`] in `tokio::task::spawn_blocking`; that also
//! makes every test in this file a plain `#[test]` over a `tempfile` fixture, with no daemon and no
//! runtime.
//!
//! ## The budget is the design, not a safety net
//!
//! A machine with two years of history has gigabytes of transcripts, and a search that reads all
//! of them answers after the user has given up. So the scan is bounded on three axes (sessions,
//! bytes, wall clock), targets are ordered newest-first so a truncated scan covered the history
//! most likely to matter, and stopping sets `truncated: true` **and** a resume cursor. The
//! honesty is the point: `scannedSessions`/`scannedBytes` report what the answer actually cost,
//! and the client says "showing what we could read" rather than presenting a prefix as the whole.

use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use cadre_protocol::generated::{
    EventKind, MachineId, RequestId, SearchAuthor, SearchHas, SearchRange, SessionSearchCmd,
    SessionSearchHit, SessionSearchResult, Timestamp, Vendor,
};
use serde_json::Value;

use crate::claude_tail::normalize_claude_transcript_record;
use crate::codex_tail::normalize::normalize_codex_rollout_record;
use crate::mirror::transcript::TranscriptNormalizeOptions;
use crate::timestamps::{iso_of, VendorTimestamp};
use crate::types::NormalizedEvent;

/// Mirrors `SEARCH_LIMIT_MAX` / `SEARCH_LIMIT_DEFAULT` in `packages/protocol/src/search.ts`.
///
/// Restated rather than generated because they are TypeScript `const`s, not schema members — the
/// emitted artifact carries `maximum: 200` on the field, which the generator turns into a plain
/// `i64`. If the TypeScript changes, change these; the pair is small enough that a comment is a
/// cheaper fence than teaching the generator about constants.
pub const SEARCH_LIMIT_MAX: usize = 200;
/// See [`SEARCH_LIMIT_MAX`].
pub const SEARCH_LIMIT_DEFAULT: usize = 50;

/// Mirrors `SEARCH_TERMS_MAX` / `SEARCH_TERM_CHARS_MAX`, restated for [`SEARCH_LIMIT_MAX`]'s reason.
///
/// Together these bound the matcher's cost. [`MATCH_MAX_CHARS`] already bounded the haystack; the
/// *product* of term count and term length was open, and [`find_all`]'s worst case is a term that
/// never matches, because a miss walks the whole haystack rather than stopping early.
pub const SEARCH_TERMS_MAX: usize = 32;
/// See [`SEARCH_TERMS_MAX`].
pub const SEARCH_TERM_CHARS_MAX: usize = 512;

/// Chars of one event's text the matcher will look at.
///
/// A tool result can be a whole file. Scanning all of it for every event of every session is the
/// difference between a search that answers in a second and one that does not, so the tail of a
/// very long payload is not searched — and that is a real limitation rather than a rounding error,
/// which is why it is named here instead of buried in a slice expression.
const MATCH_MAX_CHARS: usize = 64 * 1024;

/// The excerpt window, in chars: how much text ships per hit and how much of it precedes the match.
const EXCERPT_MAX_CHARS: usize = 300;
const EXCERPT_LEAD_CHARS: usize = 48;

/// Occurrences of one term that get a highlight range. Beyond this the excerpt is a wall of yellow
/// and the extra ranges cost bytes for nothing.
const MAX_RANGES_PER_TERM: usize = 32;

/* ------------------------------------------------------------------ *
 * Inputs
 * ------------------------------------------------------------------ */

/// One session's transcript, already located and already authorized.
///
/// Authorization is deliberately *not* a field: a session the caller may not read is absent from
/// this list, so there is no per-target permission for the scan to get wrong. See
/// `cadred/src/search.rs`.
#[derive(Clone, Debug)]
pub struct SearchTarget {
    pub session_id: String,
    pub machine_id: String,
    pub vendor: Vendor,
    pub path: PathBuf,
    pub session_name: Option<String>,
    pub cwd: Option<String>,
    /// Last-modified, epoch ms. Drives target ordering and is the fallback timestamp for a line
    /// that carries none.
    pub modified_ms: i64,
}

impl SearchTarget {
    /// The identity to stamp on every hit from this target.
    #[must_use]
    pub fn origin(&self) -> HitOrigin<'_> {
        HitOrigin {
            session_id: &self.session_id,
            machine_id: &self.machine_id,
            vendor: self.vendor,
            session_name: self.session_name.as_deref(),
            cwd: self.cwd.as_deref(),
        }
    }
}

/// The three ceilings, all enforced.
#[derive(Clone, Copy, Debug)]
pub struct SearchBudget {
    pub max_sessions: usize,
    pub max_bytes: u64,
    pub deadline: Duration,
}

impl Default for SearchBudget {
    /// 500 sessions / 64 MiB / 3 s.
    ///
    /// Chosen so a scan that hits a ceiling still covered a plausible "everything I have worked on
    /// recently", and so the client's per-request deadline (which must be longer) stays under the
    /// few seconds a person will wait with a spinner up.
    fn default() -> Self {
        Self {
            max_sessions: 500,
            max_bytes: 64 * 1024 * 1024,
            deadline: Duration::from_secs(3),
        }
    }
}

/* ------------------------------------------------------------------ *
 * The compiled query
 * ------------------------------------------------------------------ */

/// A [`SessionSearchCmd`] with its terms lowercased once instead of once per event.
///
/// Public because the host also matches **live replay-ring events**, which never touch a file: a
/// message sent seconds ago has not been flushed to the vendor transcript yet, and a search that
/// cannot find it is a search the user does not trust. One compiled query, two drivers.
#[derive(Clone, Debug)]
pub struct SearchQuery {
    /// Lowercased, char-decomposed. Empty means "filters alone are the query".
    terms: Vec<Vec<char>>,
    /// Lowercased ASCII byte form of `terms` when every term is pure ASCII, enabling a zero-alloc
    /// byte pre-check on ASCII haystacks before allocating `Vec<char>`.
    ascii_terms: Option<Vec<Vec<u8>>>,
    /// Subset of `ascii_terms` containing no ASCII whitespace: collapsing whitespace cannot create
    /// or destroy a match of such a term, so it can pre-filter even before `collapse_whitespace`.
    ascii_ws_free_terms: Vec<Vec<u8>>,
    authors: Option<Vec<SearchAuthor>>,
    kinds: Option<Vec<EventKind>>,
    has: Option<Vec<SearchHas>>,
    after: Option<i64>,
    before: Option<i64>,
    limit: usize,
    now_ms: i64,
}

impl SearchQuery {
    /// `now_ms` is injected rather than read from the clock so scoring is reproducible in a test.
    #[must_use]
    pub fn compile(cmd: &SessionSearchCmd, now_ms: i64) -> Self {
        let terms: Vec<Vec<char>> = cmd
            .terms
            .iter()
            .take(SEARCH_TERMS_MAX)
            .map(|t| lower_chars(&t.chars().take(SEARCH_TERM_CHARS_MAX).collect::<String>()))
            .filter(|t| !t.is_empty())
            .collect();
        let all_ascii = !terms.is_empty() && terms.iter().all(|t| t.iter().all(char::is_ascii));
        let ascii_terms = all_ascii.then(|| {
            terms
                .iter()
                .map(|t| t.iter().map(|c| *c as u8).collect::<Vec<u8>>())
                .collect::<Vec<Vec<u8>>>()
        });
        let ascii_ws_free_terms: Vec<Vec<u8>> = terms
            .iter()
            .filter(|t| t.iter().all(|c| c.is_ascii() && !c.is_ascii_whitespace()))
            .map(|t| t.iter().map(|c| *c as u8).collect())
            .collect();
        Self {
            // **Bounded here as well as at the schema**, and not as belt-and-braces: the schema
            // refuses an over-long *client* command, while this crate is a library a Rust peer can
            // hand a `SessionSearchCmd` it built itself. The matcher's worst case is a term that
            // never matches — a miss walks the whole haystack — so the cost is the product of term
            // count and term length, and only the haystack was capped before.
            //
            // Truncated rather than refused, because `compile` has no way to report: it returns a
            // query, not a `Result`, and the honest reading of "too many terms" is that the extra
            // ones cannot make the answer *broader* (terms are AND-ed, so more terms can only
            // narrow it). Dropping them can therefore only return a superset, which a reader can
            // see, rather than an empty answer they cannot explain.
            terms,
            ascii_terms,
            ascii_ws_free_terms,
            authors: cmd.authors.clone().filter(|a| !a.is_empty()),
            kinds: cmd.kinds.clone().filter(|k| !k.is_empty()),
            has: cmd.has.clone().filter(|h| !h.is_empty()),
            after: cmd.after,
            before: cmd.before,
            limit: cmd
                .limit
                .and_then(|l| usize::try_from(l).ok())
                .unwrap_or(SEARCH_LIMIT_DEFAULT)
                .clamp(1, SEARCH_LIMIT_MAX),
            now_ms,
        }
    }

    /// Hits this query will return before it declares itself full.
    #[must_use]
    pub fn limit(&self) -> usize {
        self.limit
    }

    /// `after` is inclusive, `before` exclusive — the half-open convention, so `during:` for two
    /// adjacent days cannot double-count the midnight boundary.
    #[must_use]
    pub fn in_window(&self, ts_ms: i64) -> bool {
        self.after.is_none_or(|a| ts_ms >= a) && self.before.is_none_or(|b| ts_ms < b)
    }

    /// Could a session last modified at `modified_ms` hold anything in the window?
    ///
    /// Only the upper bound is decidable from the mtime: a file modified before `after` cannot
    /// contain a later event, but a file modified *after* `before` may still contain earlier ones,
    /// because a transcript is appended to for as long as the session lives. Skipping on the lower
    /// bound would hide every long-running session from a `before:` search.
    #[must_use]
    pub fn may_contain(&self, modified_ms: i64) -> bool {
        self.after.is_none_or(|a| modified_ms >= a)
    }

    /// Match one normalized event, having already established its instant.
    ///
    /// `None` means "no hit" for every reason — filtered out, no text, terms absent — because the
    /// caller does nothing different with those cases and a reason enum would only invite it to.
    #[must_use]
    /// [`Self::match_event_reporting`] for a caller with nowhere to put the truncation flag.
    ///
    /// Kept because the ring driver is one: a replay-ring event is a live payload the daemon built,
    /// not a file it read, and none of the caps that set the flag can trip on one. See there.
    pub fn match_event(&self, event: &NormalizedEvent, ts_ms: i64) -> Option<EventMatch> {
        let mut unsearched = false;
        self.match_event_reporting(event, ts_ms, &mut unsearched)
    }

    /// As [`Self::match_event`], and sets `unsearched` when part of the event's text was **never
    /// looked at** — [`MATCH_MAX_CHARS`], or [`collect_strings`]' depth and size caps.
    ///
    /// An out-parameter rather than a richer return type because the flag has to survive the `None`
    /// case, and `None` is where it matters most: a term may be sitting in the very tail that was
    /// dropped, so "no match" and "no match, but I did not read all of it" are different answers and
    /// only one of them is safe to render as an empty result.
    pub fn match_event_reporting(
        &self,
        event: &NormalizedEvent,
        ts_ms: i64,
        unsearched: &mut bool,
    ) -> Option<EventMatch> {
        if !self.in_window(ts_ms) {
            return None;
        }
        if let Some(kinds) = &self.kinds {
            if !kinds.contains(&event.kind) {
                return None;
            }
        }
        let author = author_of(event.kind);
        if let Some(authors) = &self.authors {
            if !authors.contains(&author) {
                return None;
            }
        }

        let (raw_text, text_complete) = searchable_text(event);
        if !text_complete {
            *unsearched = true;
        }
        // Fast ASCII pre-filter BEFORE `collapse_whitespace`: when the raw text is pure ASCII and
        // cannot exceed `MATCH_MAX_CHARS` (so the truncation flag below cannot trigger), any
        // whitespace-free ASCII term absent from the raw bytes is guaranteed absent after
        // whitespace collapse too.
        if raw_text.is_ascii()
            && raw_text.len() <= MATCH_MAX_CHARS
            && !self.ascii_ws_free_terms.is_empty()
            && self
                .ascii_ws_free_terms
                .iter()
                .any(|term| !contains_ascii_ci(raw_text.as_bytes(), term))
        {
            return None;
        }
        let text = collapse_whitespace(&raw_text);
        if text.is_empty() {
            return None;
        }
        let mut classified_has: Option<Vec<SearchHas>> = None;
        if let Some(wanted) = &self.has {
            let has = classify_has(event, &text);
            if !wanted.iter().all(|w| has.contains(w)) {
                return None;
            }
            classified_has = Some(has);
        }

        // Fast ASCII pre-filter BEFORE allocating `Vec<char>` (up to 512 KiB per event): when both
        // haystack and every term are pure ASCII, update `*unsearched` in O(1) and reject misses
        // with zero heap allocations.
        if text.is_ascii() {
            if let Some(ascii_terms) = &self.ascii_terms {
                let bytes = text.as_bytes();
                let limit = bytes.len().min(MATCH_MAX_CHARS);
                if bytes.len() > MATCH_MAX_CHARS {
                    *unsearched = true;
                }
                if ascii_terms
                    .iter()
                    .any(|term| !contains_ascii_ci(&bytes[..limit], term))
                {
                    return None;
                }
            }
        }

        let chars: Vec<char> = text.chars().take(MATCH_MAX_CHARS).collect();
        // The tail past `MATCH_MAX_CHARS` is not searched, and the caller is told. Counted here on
        // the *collapsed* text, which is what is actually scanned — measuring the raw text would
        // over-report for any message with runs of whitespace.
        if chars.len() == MATCH_MAX_CHARS && text.chars().nth(MATCH_MAX_CHARS).is_some() {
            *unsearched = true;
        }
        let lower: Vec<char> = chars.iter().map(|c| lower_char(*c)).collect();

        // Every term must appear. `spans` stays in text-char coordinates until the excerpt window
        // is chosen, because the window is chosen *from* the first span.
        let mut spans: Vec<(usize, usize)> = Vec::new();
        for term in &self.terms {
            let found = find_all(&lower, term, MAX_RANGES_PER_TERM);
            if found.is_empty() {
                return None;
            }
            spans.extend(found.into_iter().map(|start| (start, term.len())));
        }
        spans.sort_unstable();

        let has = classified_has.unwrap_or_else(|| classify_has(event, &text));
        let anchor = spans.first().map_or(0, |(start, _)| *start);
        let (excerpt, ranges) = excerpt_around(&chars, anchor, &spans);
        let score = self.score(&author, spans.len(), ts_ms);
        Some(EventMatch {
            kind: event.kind,
            author,
            has,
            excerpt,
            ranges,
            score,
        })
    }

    /// Term frequency × author weight, gently decayed by age.
    ///
    /// The weighting is the one claim here worth defending: a person searching their own history is
    /// usually looking for something *they* said or something the agent replied, and a tool result
    /// that happens to quote the term is the least interesting of the three. The decay is capped at
    /// halving so "most relevant" never collapses into "most recent" — the two sort orders are
    /// offered separately precisely because they are different questions.
    fn score(&self, author: &SearchAuthor, occurrences: usize, ts_ms: i64) -> f64 {
        let weight = match author {
            SearchAuthor::User => 3.0,
            SearchAuthor::Agent => 2.0,
            SearchAuthor::Tool => 1.0,
            SearchAuthor::System => 0.75,
            // An author class this build does not know: neither promoted nor buried.
            SearchAuthor::Unknown(_) => 1.0,
        };
        let base = weight * (1.0 + (occurrences as f64).ln_1p());
        let age_days =
            f64::from(u32::try_from((self.now_ms - ts_ms).max(0) / 86_400_000).unwrap_or(u32::MAX));
        let recency = 1.0 / (1.0 + age_days / 30.0);
        base * (0.5 + 0.5 * recency)
    }
}

/// What a match knows that is independent of *where* the event came from.
///
/// Split from [`SessionSearchHit`] so the ring driver and the file driver can each supply the
/// session identity and the position they know — a ring event has a `seq` and a file line does
/// not, and pretending otherwise is the bug `SessionSearchHit.seq`'s doc comment describes.
#[derive(Clone, Debug)]
pub struct EventMatch {
    pub kind: EventKind,
    pub author: SearchAuthor,
    pub has: Vec<SearchHas>,
    pub excerpt: String,
    pub ranges: Vec<SearchRange>,
    pub score: f64,
}

impl EventMatch {
    /// Attach the session identity and the instant, producing the wire hit.
    #[must_use]
    pub fn into_hit(
        self,
        origin: HitOrigin<'_>,
        ts: Timestamp,
        seq: Option<i64>,
    ) -> SessionSearchHit {
        SessionSearchHit {
            author: self.author,
            cwd: origin.cwd.map(str::to_owned),
            excerpt: self.excerpt,
            has: self.has,
            kind: self.kind,
            machine_id: origin.machine_id.to_owned(),
            ranges: self.ranges,
            score: self.score,
            seq,
            session_id: origin.session_id.to_owned(),
            session_name: origin.session_name.map(str::to_owned),
            ts,
            vendor: origin.vendor,
        }
    }
}

/// Which session a match came from — everything a hit needs that the match itself cannot know.
///
/// A struct rather than five positional arguments because two of them are `Option<&str>` next to
/// each other, and a caller that transposes `session_name` and `cwd` gets a hit that renders a
/// working directory as a title with no compiler complaint.
#[derive(Clone, Copy, Debug)]
pub struct HitOrigin<'a> {
    pub session_id: &'a str,
    pub machine_id: &'a str,
    pub vendor: Vendor,
    pub session_name: Option<&'a str>,
    pub cwd: Option<&'a str>,
}

/* ------------------------------------------------------------------ *
 * The scan
 * ------------------------------------------------------------------ */

/// What one scan produced, before it becomes a reply.
#[derive(Clone, Debug, Default)]
pub struct SearchOutcome {
    pub hits: Vec<SessionSearchHit>,
    pub scanned_sessions: i64,
    pub scanned_bytes: i64,
    /// **"This answer is incomplete"** — which covers two situations the protocol has one bool for,
    /// and the distinction is carried by `next_cursor` rather than by a second flag.
    ///
    /// - `truncated` **with** a cursor: a ceiling stopped the scan part-way, and paging will reach
    ///   the rest. This is the ordinary case.
    /// - `truncated` **without** a cursor: content was dropped that no page can recover — a Gemini
    ///   transcript this crate has no reader for, a line over [`MAX_LINE_BYTES`], the tail of a
    ///   message past [`MATCH_MAX_CHARS`], a tool input past [`collect_strings`]' caps, a transcript
    ///   that would not open, a target list that moved under a paging read, or a hit ranked out of a
    ///   full page. Every one of these was silent before #461, which meant a term sitting in the
    ///   dropped part came back as "complete, no results" — the one answer a search must not give
    ///   wrongly, because a user reads it as *"it is not there"* rather than *"I did not look"*.
    ///
    /// So it is deliberately **not** "there are more pages". A client showing "showing what we could
    /// read" on this flag is saying the right thing in both cases; one that offers a *Load more*
    /// button should key that on `next_cursor`.
    pub truncated: bool,
    pub next_cursor: Option<String>,
}

impl SearchOutcome {
    /// Sort newest-and-most-relevant first, then cap at `limit`.
    ///
    /// The order is score-descending with `ts` as the tie-break, and the cap applies **after** the
    /// sort so a scan that overshot returns its best rather than its first. The client re-sorts for
    /// its Newest/Oldest toggles; it cannot re-rank, because it does not have the text the score
    /// was computed from.
    fn finish(mut self, limit: usize) -> Self {
        /*
          **The `ts` tie-break compares instants, not strings.**

          `SessionSearchHit.ts` is the vendor's own string, echoed verbatim on purpose (see
          `timestamp_of`), which means it is *not* in one normal form: `2026-08-29T12:00:00+03:00` is
          two hours before `2026-08-29T12:00:00Z` and sorts after it lexicographically, and
          `...T12:00:00Z` sorts before `...T12:00:00.500Z` only by luck of the character set. A
          tie-break is a small thing to get wrong, but it is wrong in the direction of looking right.

          Decorated rather than parsed inside the comparator: a sort calls it O(n log n) times, and
          `parse_from_rfc3339` on every comparison of every page is real work for a field that only
          breaks ties. An unparseable stamp gets `i64::MIN` so it sorts last among equal scores rather
          than jumping to the front on a value nothing could read.
        */
        let mut keyed: Vec<(i64, SessionSearchHit)> = std::mem::take(&mut self.hits)
            .into_iter()
            .map(|hit| {
                let ms = VendorTimestamp::parse(&hit.ts).map_or(i64::MIN, |dt| dt.epoch_millis());
                (ms, hit)
            })
            .collect();
        keyed.sort_by(|(a_ms, a), (b_ms, b)| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b_ms.cmp(a_ms))
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        self.hits = keyed.into_iter().map(|(_, hit)| hit).collect();
        if self.hits.len() > limit {
            // Dropping a hit *is* a truncation, and saying so here rather than only where a budget
            // trips is what covers the one path that has no other way to report it: hits handed in
            // as a seed, which no scan cursor can page through.
            self.truncated = true;
            self.hits.truncate(limit);
        }
        self
    }

    #[must_use]
    pub fn into_result(self, request_id: RequestId, machine_id: MachineId) -> SessionSearchResult {
        SessionSearchResult {
            error: None,
            hits: self.hits,
            machine_id,
            next_cursor: self.next_cursor,
            request_id,
            scanned_bytes: self.scanned_bytes,
            scanned_sessions: self.scanned_sessions,
            truncated: self.truncated,
            r#type: SessionSearchResult::TYPE.to_owned(),
        }
    }
}

/// Where a scan stopped, so the next call can pick it up.
///
/// `"<targetIndex>:<lineIndex>:<eventIndex>:<byteOffset>:<headMtime>:<sessionId>"`, and opaque to
/// the client by contract. Three positions, a seek hint, a watermark and an identity, each earning
/// its place:
///
/// - **`eventIndex`** exists because one transcript line can normalize to *several* events — a
///   Claude assistant record is one line with many content blocks. A cursor that could only name a
///   line would, on filling its quota half way through one, have to resume either at that line
///   (repeating the hits already returned) or after it (losing the rest). Neither is acceptable, so
///   the position is a triple.
/// - **`sessionId`** exists because `targetIndex` alone is a promise the target list cannot keep.
///   The list is rebuilt per call and ordered by mtime, so a session that receives one message
///   between two pages moves to the front and shifts every index behind it — which would silently
///   re-scan one session and skip another. The id is what the resume actually keys on; the index is
///   the hint that makes the common case a single comparison instead of a search. When the named
///   session is gone from the list entirely, the index is the fallback, and that is the one case
///   where a page boundary can still repeat or skip a session: a corpus mutating under a paging
///   read has no exact answer, and this is the honest bound rather than a claim of determinism.
/// - **`byteOffset`** exists because `lineIndex` alone made a large transcript un-pageable, not
///   merely slow. `scan_target` charged every re-read line to the byte ceiling *before* skipping it,
///   and a resume re-read from byte 0, so once the resume point sat past `max_bytes` the whole
///   ceiling was spent getting back to it and the scan delivered **one line of forward progress per
///   round trip**. The anti-livelock guard kept it moving, which is why it was a slow page rather
///   than a hang. With an offset there is no re-read to charge: the reader seeks and the problem
///   stops existing. `lineIndex` is still carried, because it is what the event-skip arithmetic is
///   expressed in and it is the fallback when the offset cannot be trusted.
/// - **`headMtime`** — the newest `modified_ms` in the target list when the cursor was issued, and
///   it buys **honesty rather than correctness**. Ordering is mtime-descending, so a session that
///   was *older* than the cursor's session and then receives a message jumps ahead of the resume
///   point and is scanned by no page at all. That cannot be fixed by a cursor: distinguishing "moved
///   ahead" from "was always ahead and already scanned" needs the set of what was scanned, not a
///   number. What the watermark can do is *notice* — a target newer than the whole list was at issue
///   time is new activity — and set `truncated`, so a client is told the paging was not exhaustive
///   instead of being handed a hole. A corpus nobody has written to since the cursor was issued trips
///   nothing, which is what keeps the signal worth reading; the field itself is an ordinary
///   timestamp, and only `0` (an empty list, or a cursor from before this field existed) means
///   "unknown".
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Cursor {
    target: usize,
    line: usize,
    event: usize,
    /// Byte offset of the start of line `line + 1` in the target's file, or 0 for "unknown".
    ///
    /// A hint, never a promise: see [`Skip::offset`] for what validates it before a seek.
    offset: u64,
    /// The newest `modified_ms` in the list when this cursor was issued, or 0 for "unknown".
    head_mtime: i64,
    /// The session `target` was pointing at when the cursor was issued. Empty when unknown.
    session: String,
}

impl Cursor {
    /// A cursor this build cannot read resumes from the beginning rather than failing.
    ///
    /// The alternative is an error reply for a string the client was told not to interpret, which
    /// would turn a daemon-side format change into a broken client. Every field *after* the first
    /// degrades on its own, so a two-field cursor issued by an older daemon still resumes at the
    /// right line. An unparseable **target** is the exception and discards the rest deliberately:
    /// the other three are positions *within* a target, and applying them to a target that could
    /// not be named would resume at an offset into whichever session happens to sit at index zero.
    fn parse(raw: Option<&str>) -> Self {
        let Some(raw) = raw else {
            return Self::default();
        };
        // `splitn(6, ..)` rather than `split`, so a session id containing a colon lands in the
        // final field whole instead of being cut in half.
        let mut parts = raw.splitn(6, ':');
        let target = parts.next().unwrap_or_default();
        let Ok(target) = target.parse::<usize>() else {
            return Self::default();
        };
        let line = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
        let event = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
        // **The four-field cursor an older daemon issued**, whose fourth field is the session id
        // rather than an offset. Detected by the field not being a number, which is unambiguous: a
        // session id is a uuid or a `<vendor>-<hash>`, and neither parses as `u64`.
        //
        // Worth the four lines. Without them an in-flight cursor survives an upgrade with its
        // session id silently dropped, which downgrades the resume to index-only — and index-only
        // resume across a reordered list is precisely the skip-or-repeat this field was added to
        // stop. A degradation that is invisible and only bites a moving corpus is the worst kind.
        let fourth = parts.next().unwrap_or_default();
        match fourth.parse::<u64>() {
            Ok(offset) => Self {
                target,
                line,
                event,
                offset,
                head_mtime: parts.next().and_then(|p| p.parse().ok()).unwrap_or(0),
                session: parts.next().unwrap_or_default().to_owned(),
            },
            Err(_) => {
                // Re-join, because `splitn(6, ..)` may have cut an id that contains colons — the
                // old format's own `splitn(4, ..)` would have kept it whole.
                let rest: Vec<&str> = std::iter::once(fourth).chain(parts).collect();
                Self {
                    target,
                    line,
                    event,
                    offset: 0,
                    head_mtime: 0,
                    session: rest.join(":"),
                }
            }
        }
    }

    fn encode(&self) -> String {
        format!(
            "{}:{}:{}:{}:{}:{}",
            self.target, self.line, self.event, self.offset, self.head_mtime, self.session
        )
    }

    /// Where this cursor actually resumes — target, line and event — given the list as it stands
    /// *now*.
    ///
    /// The id wins over the index whenever the two disagree, because the id is what the previous
    /// call meant and the index is only where that session used to sit. Finding it elsewhere keeps
    /// the line and event offsets: they are positions in that session's own file, and the file did
    /// not move when the list reordered.
    ///
    /// Not finding it at all is the case worth being careful about. The index is still the best
    /// remaining guess at where to carry on, but the offsets are **not** — they count lines in a
    /// file that is no longer there, and spending them on whatever session now occupies that index
    /// would skip that session's first `line` lines without a word. So the offsets are dropped and
    /// the target is read from the top: a hit already returned may come back, and a repeat the user
    /// can see beats a silent hole in the results.
    fn resume(&self, targets: &[SearchTarget]) -> (usize, Skip) {
        let within = Skip {
            lines: self.line,
            events: self.event,
            offset: self.offset,
        };
        if self.session.is_empty() {
            return (self.target, within);
        }
        if targets
            .get(self.target)
            .is_some_and(|t| t.session_id == self.session)
        {
            return (self.target, within);
        }
        match targets.iter().position(|t| t.session_id == self.session) {
            Some(moved) => (moved, within),
            // Offsets included: `offset` is a position in the same file `line` counts lines in, so
            // it is exactly as stale as the rest and must go the same way.
            None => (self.target, Skip::default()),
        }
    }

    /// Whether the list has visibly moved since this cursor was issued — see `head_mtime`.
    ///
    /// `>` and not `>=`: the target the watermark was *taken from* still matches it, and reporting a
    /// truncation on every second page of an unchanged corpus would make the flag mean nothing.
    /// `head_mtime == 0` is "unknown" (a first page, or a cursor from before this field), and an
    /// unknown watermark accuses nobody.
    ///
    /// `wanted` is the query's own `session_ids` filter, and it has to be applied here too. A search
    /// restricted to session `A` cannot acquire a hole because unrelated session `B` was written to:
    /// `B` is skipped by the scan regardless of where it sorts. Without this the flag would fire on
    /// ordinary activity anywhere on the machine, which is a false claim of incompleteness and, worse,
    /// a common one. (Raised by an independent review.)
    fn corpus_moved(&self, targets: &[SearchTarget], wanted: Option<&[&str]>) -> bool {
        self.head_mtime != 0
            && targets
                .iter()
                .filter(|t| wanted.is_none_or(|ids| ids.contains(&t.session_id.as_str())))
                .any(|t| t.modified_ms > self.head_mtime)
    }
}

/// The newest `modified_ms` in the list, for the cursor's watermark. 0 for an empty list.
fn head_mtime_of(targets: &[SearchTarget]) -> i64 {
    targets.iter().map(|t| t.modified_ms).max().unwrap_or(0)
}

/// Order targets the way the cursor assumes: newest first, session id breaking ties.
///
/// Exposed so the host sorts the *same* list it hands in — a cursor issued against one order and
/// resumed against another silently skips or repeats a session.
pub fn order_targets(targets: &mut [SearchTarget]) {
    targets.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
}

/// Scan `targets` in order, blocking, until the query is satisfied or a budget is spent.
///
/// `targets` must already be in [`order_targets`] order and must already be filtered to what the
/// caller may read.
#[must_use]
pub fn search_transcripts(
    targets: &[SearchTarget],
    cmd: &SessionSearchCmd,
    budget: &SearchBudget,
    now_ms: i64,
) -> SearchOutcome {
    search_transcripts_from(SearchOutcome::default(), targets, cmd, budget, now_ms)
}

/// [`search_transcripts`], but continuing an outcome that already holds hits from elsewhere.
///
/// The seed exists because ranking and the `limit` cap happen **once, at the end, over everything**
/// — [`SearchOutcome::finish`] sorts by score and then truncates. A caller with a second source of
/// hits (a live session's replay ring, say, for a session whose transcript file does not exist yet)
/// therefore cannot merge afterwards without either re-implementing the ranking or letting the file
/// hits crowd its own out of a full page. Handing them in beforehand puts both sources in the same
/// sort.
///
/// `seed.truncated` is preserved: this only ever sets it, never clears it, so a caller that already
/// knows its own source was cut short does not have that fact erased by a file scan that finished.
#[must_use]
pub fn search_transcripts_from(
    seed: SearchOutcome,
    targets: &[SearchTarget],
    cmd: &SessionSearchCmd,
    budget: &SearchBudget,
    now_ms: i64,
) -> SearchOutcome {
    let query = SearchQuery::compile(cmd, now_ms);
    let start = Instant::now();
    let resume = Cursor::parse(cmd.cursor.as_deref());
    let wanted: Option<Vec<&str>> = cmd
        .session_ids
        .as_ref()
        .map(|ids| ids.iter().map(String::as_str).collect());
    // Unknown-record reporting is off: a search is a read-only sweep over files another subsystem
    // already tails, so warning here would double every mirror warning and say nothing new.
    let opts = TranscriptNormalizeOptions::raw(false);

    let mut out = seed;
    // Where to resume — the session id and watermark are stamped on at encode time, from the list.
    let mut stopped_at: Option<(usize, Skip)> = None;
    let (resume_target, resume_within) = resume.resume(targets);
    /*
      The list moved under the paging read, so this answer has a hole in it and says so.

      Set here rather than where a hole is *observed*, because it cannot be observed: a session that
      moved from behind the resume point to ahead of it is skipped by `.skip(resume_target)` below and
      leaves no trace in this scan at all. `Cursor::head_mtime` is what makes the condition visible
      from outside, and `truncated` is the only thing the protocol has to say "there is more than
      this, and paging will not reach it". No cursor is suppressed — the remaining pages are still
      worth reading, they are just not exhaustive.
    */
    if resume.corpus_moved(targets, wanted.as_deref()) {
        out.truncated = true;
    }

    for (index, target) in targets.iter().enumerate().skip(resume_target) {
        if let Some(wanted) = &wanted {
            if !wanted.contains(&target.session_id.as_str()) {
                continue;
            }
        }
        if !query.may_contain(target.modified_ms) {
            continue;
        }
        if usize::try_from(out.scanned_sessions).unwrap_or(usize::MAX) >= budget.max_sessions {
            stopped_at = Some((index, Skip::default()));
            break;
        }

        let skip = if index == resume_target {
            resume_within
        } else {
            Skip::default()
        };
        let scan = scan_target(target, &query, &opts, budget, start, skip, &mut out);
        if let ScanStop::Stopped { next } = scan {
            stopped_at = Some((index, next));
            break;
        }
        if out.hits.len() >= query.limit {
            // The quota was filled without this target stopping part-way — so it is exhausted, and
            // the resume belongs at the next one. Reachable only through a **seed** that was already
            // at the limit before the scan began, since `scan_target` returns `Stopped` the moment
            // one of its own pushes fills the quota.
            //
            // **Unless there is no next one.** `index + 1 == targets.len()` means the list is
            // finished as well as the file, and a cursor there promised a further page that can only
            // ever come back empty — one wasted round trip, and a `truncated: true` on a scan that in
            // fact read everything it was given. The client's "showing what we could read" is a claim
            // about completeness, so a spurious one is not a cosmetic defect.
            if index + 1 < targets.len() {
                stopped_at = Some((index + 1, Skip::default()));
            }
            break;
        }
    }

    /*
      **A page that overshot must not advance the cursor past what it is about to drop.**

      `finish` ranks and *then* truncates, while the cursor records where the scan stopped. If those
      disagree — the page holds more than `limit` and some of the surplus is a hit the cursor already
      moved past — that hit is on no page and reachable by no later request. `ring_seed_cap` keeps the
      arithmetic out of reach for `limit >= 2`, but it cannot for `limit == 1`, where one seeded hit
      already fills the page. (Raised by an independent review, which was right that a documented
      exception is not a fix.)

      So the general guard is here rather than in the cap: when the page overshot, resume from where
      this scan *began* instead of where it stopped. Nothing consumed is lost; the cost is that a hit
      already shown may be shown again, which is the trade this file makes everywhere else — see
      `Cursor::resume`, "a repeat the user can see beats a silent hole in the results".

      It cannot loop. An overshoot needs a seed, and `cadred` seeds the live rings on the **first**
      page only (`cmd.cursor.is_none()`), so the retried page has no seed, cannot overshoot, and makes
      ordinary progress.
    */
    let overshot = out.hits.len() > query.limit;
    if let Some((target, next)) = stopped_at {
        out.truncated = true;
        let at = if overshot {
            (resume_target, resume_within)
        } else {
            (target, next)
        };
        out.next_cursor = Some(
            Cursor {
                target: at.0,
                line: at.1.lines,
                event: at.1.events,
                offset: at.1.offset,
                head_mtime: head_mtime_of(targets),
                session: targets
                    .get(at.0)
                    .map(|t| t.session_id.clone())
                    .unwrap_or_default(),
            }
            .encode(),
        );
    }
    out.finish(query.limit)
}

/// Why a single target's scan ended.
enum ScanStop {
    /// The file ran out (or could not be read past this point).
    Finished,
    /// A ceiling was reached — bytes, wall clock, or the hit limit — part-way through the file.
    ///
    /// `next` is where the resume picks up: the count of lines to skip, the count of events within
    /// the line *after* those, and the byte offset that lets the skip be a seek. A byte ceiling
    /// trips before its line is read at all (`events` 0); the hit limit trips between two events of
    /// one line, and that line must be re-read with those events skipped. Off by one in either
    /// count is a page boundary that silently drops or repeats a message.
    Stopped { next: Skip },
}

/// How far into one target a resumed scan has already been.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Skip {
    lines: usize,
    events: usize,
    /// Byte offset of the first line to read, or 0 for "seek unknown, count lines instead".
    ///
    /// **A hint that is validated before it is trusted.** It is only sound because both vendors
    /// *append* to a transcript and never rewrite one, so a byte position keeps its meaning as the
    /// file grows. `scan_target` still checks the file is at least that long before seeking: a file
    /// that shrank has been replaced rather than appended to, the offset would land mid-record, and
    /// mid-record is how a scan invents a hit out of half a JSON object. The fallback is the line
    /// count, which is slower and always correct.
    ///
    /// 0 is unambiguous as "unknown" rather than "the start", because the start needs no skip: a
    /// resume at offset 0 has `lines: 0` too and reads the file from the top either way.
    offset: u64,
}

fn scan_target(
    target: &SearchTarget,
    query: &SearchQuery,
    opts: &TranscriptNormalizeOptions,
    budget: &SearchBudget,
    start: Instant,
    skip: Skip,
    out: &mut SearchOutcome,
) -> ScanStop {
    let Skip {
        lines: skip_lines,
        events: skip_events,
        offset: skip_offset,
    } = skip;
    // Gemini has no transcript normalizer in this crate — there is no mirror for that vendor yet —
    // so its sessions are absent from a search rather than searched with the wrong reader. Returned
    // before the open so nothing is counted as scanned: `scannedSessions` claims to report reads.
    //
    // **And it is reported.** A machine with Gemini history used to answer "complete, no results" for
    // a term sitting in one of those files — the one failure mode a search must not have, because the
    // user reads an empty result as "it is not there" rather than "I did not look". Live rings *are*
    // searched for every vendor, so the gap is files only, and `truncated` is what says so.
    if target.vendor == Vendor::Gemini {
        out.truncated = true;
        return ScanStop::Finished;
    }
    let file = match File::open(&target.path) {
        Ok(file) => file,
        Err(err) => {
            // Two different situations behind one `Err`, and they are worth telling apart.
            //
            // `NotFound` is a transcript that vanished between enumeration and scan: the session
            // simply has nothing to search, nothing was lost, and claiming a truncation on every
            // just-ended session would make the flag meaningless. Anything else — `PermissionDenied`,
            // a Windows share-mode lock while the vendor writes — is a file that **exists and holds
            // content this search did not read**, which is exactly what `truncated` is for. It was
            // silent and uncounted before.
            if err.kind() != std::io::ErrorKind::NotFound {
                out.truncated = true;
            }
            // Not counted as scanned either way, because `scannedSessions` claims to report what was
            // actually read.
            return ScanStop::Finished;
        }
    };
    out.scanned_sessions += 1;

    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut raw: Vec<u8> = Vec::new();
    let mut index = 0usize;
    // Bytes consumed from this file so far, so a stop can hand back a seek instead of a line count.
    // Starts at the resume point when the seek below succeeded.
    let mut pos = 0u64;

    /*
      **Seek to the resume point rather than re-reading up to it**, which is the whole of the paging
      fix: it is what stops the skipped prefix being charged to the byte ceiling. See `Skip::offset`
      for why an offset is sound here and what makes it untrustworthy.

      When it succeeds, `index` is set to `skip_lines` so the line arithmetic below is unchanged —
      every `index <= skip_lines` test is then already false and the `index == skip_lines + 1`
      event-skip still lands on the first line read. When it fails or is absent, nothing happens and
      the loop counts lines from zero exactly as before.
    */
    if skip_offset > 0 {
        /*
          **The byte before the offset must be a newline**, and checking it is what makes a cursor
          safe to take from a caller.

          A length check alone is not validation, it is a bounds test: `offset = 1` passes for any
          non-empty transcript, seeks into the middle of the first JSON object, and the scan then
          reports hits from a file it started reading mid-record. The cursor is opaque *by contract*,
          not by construction — it arrives in the command — so "the daemon only ever issues aligned
          offsets" is a statement about one of the two writers. (Raised by an independent review.)

          One byte read per resumed target, and it is exact rather than heuristic: a record boundary
          in a JSONL file is precisely a position preceded by `\n`. Anything else falls back to
          counting lines, which is slower and always correct.
        */
        let long_enough = reader
            .get_ref()
            .metadata()
            .map(|meta| meta.len() >= skip_offset)
            .unwrap_or(false);
        // Reading the probe byte **moves the file position**, so both outcomes have to put it back
        // deliberately — the reposition below is not tidiness. Without it a *rejected* offset left
        // the reader sitting at `skip_offset`, and the fallback then counted lines from the middle
        // of the file: the exact silent-skip the check exists to prevent, arrived at by refusing it.
        // Caught by `an_offset_that_is_not_a_record_boundary_falls_back_to_counting_lines`.
        let aligned = long_enough && {
            let mut byte = [0u8; 1];
            std::io::Seek::seek(&mut reader, std::io::SeekFrom::Start(skip_offset - 1)).is_ok()
                && std::io::Read::read_exact(&mut reader, &mut byte).is_ok()
                && byte[0] == b'\n'
        };
        let start_at = if aligned { skip_offset } else { 0 };
        if std::io::Seek::seek(&mut reader, std::io::SeekFrom::Start(start_at)).is_err() {
            // The handle opened and will not seek. That is a file this search did not read, which is
            // what `truncated` is for; carrying on from an unknown position would be worse.
            out.truncated = true;
            return ScanStop::Finished;
        }
        // Seeking is done on the `BufReader` throughout, never on the file underneath it: its own
        // `Seek` discards the buffer, whereas moving the inner handle behind its back would leave it
        // serving bytes from wherever it had already read to.
        if aligned {
            index = skip_lines;
            pos = skip_offset;
        }
    }

    /*
      **A quota filled by the very last event of a line does not yet know whether the file is over.**

      Returning `Stopped` there — which is what this did — makes an exact-fit search report
      `truncated: true` and hand back a cursor whose only page is empty. Two lines, `limit: 2`: the
      second hit fills the quota, the scan stops without ever reaching EOF, and the reply claims it
      could not show you everything it had just shown you in full. (Raised by an independent review,
      and the case the issue described; an earlier pass here fixed only the seeded variant of it.)

      So the stop is *deferred* by one read. If the next read is EOF the file really is finished and
      the answer is `Finished`; otherwise this is a genuine truncation and the recorded position is
      returned. The lookahead line is charged to the byte budget and not searched — the resume offset
      is its own start, so it is read again on the next page, which is the same double-charge the
      byte-ceiling stop already documents and accepts.
    */
    let mut pending: Option<Skip> = None;

    loop {
        raw.clear();
        // Where this line starts, kept before it is consumed: a stop that has read a line without
        // searching it must hand back the offset *before* it, or the resume seeks past it.
        let line_start = pos;
        let (read, whole_line) = match read_line_capped(&mut reader, &mut raw) {
            Ok((0, _)) => return ScanStop::Finished,
            Ok(pair) => pair,
            // An unreadable transcript stops that file rather than the sweep: the lines before the
            // bad point were still legitimately searched — but a file that stopped part-way through
            // is content this search did not read, which is what `truncated` reports. Distinct from
            // the clean EOF above, which is a complete read.
            Err(_) => {
                out.truncated = true;
                return ScanStop::Finished;
            }
        };
        out.scanned_bytes += i64::try_from(read).unwrap_or(0);
        pos = pos.saturating_add(u64::try_from(read).unwrap_or(u64::MAX));
        // Saturating, because `skip_lines` comes off a caller-supplied cursor and `usize::MAX` is a
        // value it will happily parse: a plain `+= 1` panics in debug and wraps in release, and a
        // wrapped line counter mis-applies every skip below it.
        index = index.saturating_add(1);

        // The deferred stop above: a line was read, so the file was *not* over, and the quota-full
        // position recorded on the previous iteration is a real truncation after all.
        if let Some(next) = pending {
            return ScanStop::Stopped { next };
        }

        if index <= skip_lines {
            continue;
        }

        // A line over `MAX_LINE_BYTES` was read, charged, and **not searched**. Named in that
        // constant's own comment and, until now, in nothing the caller received: a term sitting in
        // a 20 MB tool result came back as "complete, no results".
        if !whole_line {
            out.truncated = true;
        }

        // Checked per line rather than per file: one 400 MB transcript would otherwise blow both
        // ceilings on its own while reporting neither.
        //
        // `index > skip_lines + 1` still guarantees forward progress and is still load-bearing, but
        // it is now the *fallback* guarantee rather than the only one. A ceiling is charged before
        // its line is searched; a resume that could not seek re-reads the skipped prefix from the
        // top, so a transcript larger than `max_bytes` would spend the whole ceiling getting back to
        // where it left off and deliver **one line per round trip** — moving, which is why this was
        // a slow page rather than a hang, but useless. `Skip::offset` is what removes the re-read in
        // the ordinary case; this keeps the floor under the case where the offset cannot be trusted.
        if index > skip_lines + 1
            && (u64::try_from(out.scanned_bytes).unwrap_or(u64::MAX) >= budget.max_bytes
                || start.elapsed() >= budget.deadline)
        {
            // This line was read but not searched, so the resume must not skip it. Its bytes were
            // already charged to the budget; paying for them twice is the cheaper error — and with a
            // usable offset it is not paid at all, since the seek lands on `line_start`.
            return ScanStop::Stopped {
                next: Skip {
                    lines: index - 1,
                    events: 0,
                    offset: line_start,
                },
            };
        }

        // Lossy rather than a hard stop: the vendor writes UTF-8 JSON, so a bad byte means a
        // corrupt or half-written line, and skipping that one line (the replacement char will fail
        // the JSON parse below) beats abandoning every later line in the file.
        let text = String::from_utf8_lossy(&raw);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        // The date filter runs before the normalizer, and that ordering is the cheapest win in the
        // file: an out-of-window line costs one JSON parse instead of a parse plus a normalize plus
        // a text extraction plus a scan. Both vendors put the instant at the top level.
        let (ts_ms, ts_iso) = timestamp_of(&record, target.modified_ms);
        if !query.in_window(ts_ms) {
            continue;
        }

        let events = match target.vendor {
            // Both normalizers take the already-parsed record so no in-window line is parsed twice.
            Vendor::Claude => normalize_claude_transcript_record(&record, trimmed, opts),
            Vendor::Codex => normalize_codex_rollout_record(&record, trimmed, opts),
            // Unreachable: the guard at the top of this function returned already.
            Vendor::Gemini => Vec::new(),
        };

        // One line, several events — a Claude assistant record is one line per turn and carries a
        // content block per part. The quota is therefore checked *between* events, not after the
        // line: filling it half way through and resuming at the next line would drop the rest of
        // this record's matches, and there would be nothing in the reply to say so.
        let already = if index == skip_lines + 1 {
            skip_events
        } else {
            0
        };
        for (offset, event) in events.iter().enumerate().skip(already) {
            /*
              **The deadline, checked per event and not only per line.** The ceiling above runs
              between lines, which bounds the scan only if a line is cheap — and one Claude record
              is one line carrying a content block per part, so a single line can hold hundreds of
              events and each is a full pass of the matcher over up to `MATCH_MAX_CHARS`. That made
              the *per-line* work unbounded in the number of events, which is the half of the cost
              the term caps do not cover.

              Stopped exactly as the limit is, at this line and past the events already emitted, so
              a resume re-reads the line and continues rather than dropping the rest of the record.
              `finish` reports the truncation, so a client is told the answer is partial.
            */
            if start.elapsed() >= budget.deadline {
                return ScanStop::Stopped {
                    next: Skip {
                        lines: index - 1,
                        events: offset,
                        offset: line_start,
                    },
                };
            }
            // `unsearched` is set when the matcher could not see the whole of this event's text —
            // `MATCH_MAX_CHARS`, or `collect_strings`' own caps on a deep tool input. It is reported
            // whether or not the event matched, and that is the point: the interesting case is the
            // one where it did **not**, because the term may be sitting in the part that was never
            // looked at, and the reply would otherwise say "complete, no results".
            let mut unsearched = false;
            let matched = query.match_event_reporting(event, ts_ms, &mut unsearched);
            if unsearched {
                out.truncated = true;
            }
            if let Some(matched) = matched {
                out.hits.push(matched.into_hit(
                    target.origin(),
                    ts_iso.clone(),
                    // A file line number is not a stream position. See `SessionSearchHit.seq`.
                    None,
                ));
                if out.hits.len() >= query.limit {
                    if offset + 1 < events.len() {
                        // More events in this very line, so the truncation is certain and needs no
                        // lookahead. Back to *this* line, past the events already returned:
                        // `lines: index - 1` counts lines to skip and this line must be read again —
                        // which the offset makes a seek to `line_start` rather than a re-read.
                        return ScanStop::Stopped {
                            next: Skip {
                                lines: index.saturating_sub(1),
                                events: offset + 1,
                                offset: line_start,
                            },
                        };
                    }
                    // The last event of this line. Whether that is a truncation depends on whether
                    // anything follows, which only the next read can say — see `pending` above. The
                    // resume is the *next* line, so no events need skipping.
                    pending = Some(Skip {
                        lines: index,
                        events: 0,
                        offset: pos,
                    });
                    break;
                }
            }
        }
    }
}

/// Bytes of one line this will hold in memory. A longer line is read but **not searched**.
///
/// `BufRead::read_line` is unbounded: it grows its buffer until the newline, so a transcript
/// carrying one enormous line — a tool result that captured a binary, a log dump — would allocate
/// the whole of it and blow the byte ceiling several times over while reporting a single line. The
/// ceiling has to hold against file *contents*, which no part of this code wrote.
///
/// Set well above any plausible message so the loss is theoretical for real transcripts, and the
/// loss is named rather than hidden: a line past this is charged to `scanned_bytes` in full (it was
/// read off the disk) and then skipped, because half a JSON record cannot be normalized and
/// guessing at the rest would invent a hit.
const MAX_LINE_BYTES: u64 = 16 * 1024 * 1024;

/// One line, or [`MAX_LINE_BYTES`] of it plus however much of the tail it took to reach the newline.
///
/// Returns the bytes actually consumed from the file, which is what the budget must be charged —
/// not the bytes retained in `out`.
fn read_line_capped(
    reader: &mut impl BufRead,
    out: &mut Vec<u8>,
) -> std::io::Result<(usize, bool)> {
    read_line_capped_to(reader, out, MAX_LINE_BYTES)
}

/// [`read_line_capped`] with the ceiling named, so a test can exercise the boundary without
/// writing a sixteen-megabyte fixture to prove a comparison.
///
/// Returns the bytes consumed from the file **and whether the whole line is in `out`**. The second
/// half is not a nicety: a line past the cap is dropped from the search entirely, and the caller is
/// the only thing that can tell the user so.
fn read_line_capped_to(
    reader: &mut impl BufRead,
    out: &mut Vec<u8>,
    cap: u64,
) -> std::io::Result<(usize, bool)> {
    let held = (&mut *reader).take(cap).read_until(b'\n', out)?;
    if held == 0 || out.last() == Some(&b'\n') {
        return Ok((held, true));
    }
    // Over the cap: walk to the end of the line without retaining it, so the next iteration starts
    // on a record boundary instead of mid-JSON.
    /*
      `skipped` is **content dropped**, and the flag is `skipped == 0` rather than "we came down this
      path". Reaching the cap is not by itself a loss: a line of exactly `cap` bytes, or exactly `cap`
      bytes followed by its newline, is retained whole and `read_until` merely could not know that
      until it looked. Reporting those as truncated would raise `truncated` on a boundary-length line
      that was searched in full — and the existing test at this boundary is what caught it.
    */
    let mut skipped = 0usize;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            // The file ended at the cap. Nothing beyond it existed to lose.
            return Ok((held.saturating_add(skipped), skipped == 0));
        }
        match buf.iter().position(|byte| *byte == b'\n') {
            Some(at) => {
                reader.consume(at + 1);
                // `at` content bytes sat between the cap and the newline; the newline itself is not
                // content, so `at == 0` with nothing skipped is a complete line.
                let dropped = skipped.saturating_add(at);
                return Ok((
                    held.saturating_add(skipped)
                        .saturating_add(at)
                        .saturating_add(1),
                    dropped == 0,
                ));
            }
            None => {
                let len = buf.len();
                reader.consume(len);
                skipped = skipped.saturating_add(len);
            }
        }
    }
}

/// The record's own instant, as epoch ms **and** as the ISO string to echo back.
///
/// The string is echoed verbatim when the vendor wrote one, rather than re-formatted from the
/// parsed millis: what the transcript recorded is what the transcript view shows, and a round trip
/// through a formatter is a chance for the two to disagree about sub-second precision or offset.
fn timestamp_of(record: &Value, fallback_ms: i64) -> (i64, Timestamp) {
    if let Some(raw) = record.get("timestamp").and_then(Value::as_str) {
        if let Some(parsed) = VendorTimestamp::parse(raw) {
            return (parsed.epoch_millis(), raw.to_owned());
        }
    }
    (fallback_ms, iso_of(fallback_ms))
}

/* ------------------------------------------------------------------ *
 * Classification
 * ------------------------------------------------------------------ */

/// The fixed [`EventKind`] → [`SearchAuthor`] mapping, spelled out with no wildcard.
///
/// Exhaustive on purpose: `EventKind` is a closed enum, so a member added to the protocol should
/// break this build and make someone decide where it belongs, rather than silently landing in
/// `system` and disappearing from every `from:` filter.
#[must_use]
pub fn author_of(kind: EventKind) -> SearchAuthor {
    match kind {
        EventKind::UserMessage => SearchAuthor::User,
        EventKind::AssistantText | EventKind::AgentThoughtChunk | EventKind::Plan => {
            SearchAuthor::Agent
        }
        EventKind::ToolCall | EventKind::ToolResult => SearchAuthor::Tool,
        // **Not `system`, unlike the permission pair beside it, and the difference is the prose.**
        // A `permission_request` carries a tool name and its input — machine material, which is why
        // it is `system`. A question carries a sentence the agent *composed* for a person to read,
        // and an answer carries the words that person typed back (`other`, `notes`). Filing either
        // under `system` would put a real exchange between a human and an agent outside every
        // `from:` filter that exists to find exactly that.
        EventKind::AgentQuestion => SearchAuthor::Agent,
        EventKind::QuestionAnswered => SearchAuthor::User,
        EventKind::PermissionRequest
        | EventKind::Status
        | EventKind::Error
        | EventKind::TranscriptLine
        | EventKind::ApprovalResolved
        | EventKind::PermissionWithdrawn
        | EventKind::BindingChanged
        | EventKind::UsageUpdate
        // **`system`, even though a person chose the objective.** The event is the daemon
        // *announcing* the state, not the act of setting it — and the engine re-publishes on every
        // turn end as the counters move, so attributing a hundred announcements to whoever typed
        // the goal once would fill their `from:me` with a sentence they wrote a single time. Who
        // set it is recorded on the payload (`setBy`), where it belongs.
        | EventKind::Goal
        | EventKind::Loop
        | EventKind::McpStatus
        // A status report about an agent, re-sent on every step it takes. What a person would
        // search for — the brief and its description — is on the spawning `tool_call`.
        | EventKind::Subagent
        // **`system`, not `tool`,** though a PR is opened by a tool. The event is the vendor
        // *reporting* one after the fact, not the call that made it — and the call that made it is
        // already indexed as the `tool_call` it is. Attributing this to the tool would return the
        // same sentence twice for one search, once under each author.
        | EventKind::Pr
        | EventKind::StateUpdate => SearchAuthor::System,
    }
}

/// The text a person would recognise, per kind.
///
/// Targeted extraction rather than a recursive walk of `data`, because a walk would match ids,
/// hashes and base64 — a search for `abc` hitting a `toolCallId` is worse than no result. The kinds
/// that return nothing return nothing deliberately: a usage counter or a binding change carries no
/// prose, and indexing its field names would only add noise a user cannot act on.
fn searchable_text(event: &NormalizedEvent) -> (String, bool) {
    let data = &event.data;
    // Set by `collect_strings` when a tool input was deeper or larger than it will walk. Every other
    // arm reads whole fields, so `true` there is not an assumption — it is the absence of a cap.
    let mut complete = true;
    let text = match event.kind {
        // `text` is what the human wrote; `fullText` is that plus everything the harness injected
        // (system reminders, file contents, task notifications). Searching `fullText` would return
        // "you said X" for text the user never typed, so it is only the fallback for a payload that
        // has no `text` at all.
        EventKind::UserMessage => str_field(data, "text")
            .or_else(|| str_field(data, "fullText"))
            .unwrap_or_default(),
        EventKind::AssistantText | EventKind::AgentThoughtChunk => {
            str_field(data, "text").unwrap_or_default()
        }
        EventKind::Plan => data
            .get("entries")
            .and_then(Value::as_array)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|e| e.get("content").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
        EventKind::Status => {
            let phase = str_field(data, "phase").unwrap_or_default();
            match str_field(data, "detail") {
                Some(detail) => format!("{phase} {detail}"),
                None => phase,
            }
        }
        EventKind::Error => str_field(data, "message").unwrap_or_default(),
        EventKind::ToolCall => {
            let mut text = str_field(data, "name").unwrap_or_default();
            collect_strings(data.get("input"), &mut text, 0, &mut complete);
            text
        }
        EventKind::ToolResult => str_field(data, "output").unwrap_or_default(),
        EventKind::PermissionRequest => {
            let mut text = str_field(data, "tool").unwrap_or_default();
            collect_strings(data.get("input"), &mut text, 0, &mut complete);
            text
        }
        // Only present under `raw_unknown_lines`, which this scan turns off — kept for the ring
        // driver, whose events come from a session that may have it on.
        EventKind::TranscriptLine => str_field(data, "raw").unwrap_or_default(),
        // **Indexed, unlike the other system kinds, because these carry prose.** The rule this
        // arm follows is `Plan`'s, not `UsageUpdate`'s: a goal's objective and a loop's prompt are
        // sentences a person wrote and would later search for — *"which session was chasing the
        // lint goal?"* — where a usage counter and a binding change carry no language at all. The
        // evaluator's `reason` rides along for the same reason: it is the only record of why a goal
        // kept going, and it is the thing someone reviewing a long run wants to find.
        //
        // These re-publish on every turn end, so one objective produces many identical hits. That
        // is not new: `plan` is a replacement too and is indexed anyway, and following the
        // established precedent beats inventing a second policy here.
        EventKind::Goal => {
            let objective = str_field(data, "objective").unwrap_or_default();
            match data
                .get("lastCheck")
                .and_then(|check| str_field(check, "reason"))
            {
                Some(reason) => format!("{objective}\n{reason}"),
                None => objective,
            }
        }
        EventKind::Loop => str_field(data, "prompt").unwrap_or_default(),
        // The prompts and the option labels, for the same reason `Goal` is indexed: this is prose,
        // and *"which session asked me about auth?"* is a question someone asks. Descriptions are
        // included because an option's description is often where the distinguishing word is —
        // "SCIM" may not be memorable, "automated deprovisioning" is.
        EventKind::AgentQuestion => data
            .get("questions")
            .and_then(Value::as_array)
            .map(|questions| {
                questions
                    .iter()
                    .flat_map(|q| {
                        let mut parts = vec![str_field(q, "prompt"), str_field(q, "header")];
                        if let Some(options) = q.get("options").and_then(Value::as_array) {
                            for option in options {
                                parts.push(str_field(option, "label"));
                                parts.push(str_field(option, "description"));
                            }
                        }
                        parts
                    })
                    .flatten()
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
        // **The person's own words only**, not the option ids they picked. An id is CADRE's
        // synthetic handle (`q0o1`) and matching it would be the `toolCallId` problem this function
        // exists to avoid; the labels behind those ids are already indexed on the question itself.
        // What is here and nowhere else is `other` and `notes` — text a human typed.
        EventKind::QuestionAnswered => {
            let mut parts: Vec<String> = data
                .get("answers")
                .and_then(Value::as_array)
                .map(|answers| {
                    answers
                        .iter()
                        .filter_map(|a| str_field(a, "other"))
                        .collect()
                })
                .unwrap_or_default();
            parts.extend(str_field(data, "notes"));
            parts.join("\n")
        }
        // Server names and failure messages — *"which session had the perforce server fail?"* is
        // a question someone asks, and the vendor's error text is the only place the answer is.
        // Statuses are not indexed: `connected` would match every session on the machine.
        EventKind::McpStatus => data
            .get("servers")
            .and_then(Value::as_array)
            .map(|servers| {
                servers
                    .iter()
                    .flat_map(|s| [str_field(s, "name"), str_field(s, "error")])
                    .flatten()
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
        EventKind::ApprovalResolved
        | EventKind::PermissionWithdrawn
        | EventKind::BindingChanged
        | EventKind::UsageUpdate
        // Indexed nowhere: every progress snapshot repeats the description, and the spawning
        // `tool_call` already carries it with the brief, so indexing this would only multiply hits.
        | EventKind::Subagent
        | EventKind::StateUpdate => String::new(),
        // **The repository and the number, not the URL.** The repository is the prose a person
        // would type and the number is how people refer to a pull request ("was that in 1053?").
        // The URL is left out as a **policy choice, not a duplicate-suppression trick**: a search
        // returns at most one hit per event (`match_event_reporting` is an `Option`), so indexing
        // the URL as well would have cost nothing structurally. It is excluded because it would put
        // a scheme and a host into the index — identical for every PR, and so distinguishing
        // nothing — and because a query for it still matches the repository and the number.
        //
        // The accepted cost, stated rather than hidden: a payload carrying **only** a URL is
        // indexed nowhere and is unsearchable. The record the vendor writes always has more than
        // that, and the alternative is indexing a host for every PR in the product.
        EventKind::Pr => {
            let mut text = str_field(data, "repository").unwrap_or_default();
            if let Some(number) = data.get("number").and_then(Value::as_u64) {
                if !text.is_empty() {
                    text.push(' ');
                }
                text.push('#');
                text.push_str(&number.to_string());
            }
            text
        }
    };
    (text, complete)
}

fn str_field(data: &Value, key: &str) -> Option<String> {
    data.get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .filter(|s| !s.is_empty())
}

/// Append every string leaf of a tool input, depth- and size-bounded.
///
/// Keys are skipped, values are kept: a `Bash` call's `command` is what a person remembers, and its
/// key name is not. The bounds exist because a tool input can nest arbitrarily (an `MultiEdit` with
/// a hundred hunks) and one runaway payload should not turn a per-line cost into a per-file one.
///
/// `complete` is cleared when either bound actually bites, so the caller can report that this event
/// was **not fully searched**. It is only ever set to `false` — a caller collecting over several
/// inputs cannot have one of them clear the record of another.
fn collect_strings(value: Option<&Value>, out: &mut String, depth: usize, complete: &mut bool) {
    const MAX_DEPTH: usize = 6;
    const MAX_CHARS: usize = 8 * 1024;
    // Refused for depth or size — but only *text* that was skipped counts as a truncation.
    //
    // `value.is_some()` was too broad: a deeply nested `null`, number or boolean carries nothing
    // searchable, so reporting it would raise `truncated` on a reply that had in fact read every word
    // of the input. `has:` filters and numeric tool arguments make those common, so the flag would
    // have been close to permanently on. A string is text; an array or object *may* contain text and
    // was not looked at, so both are counted. (Raised by an independent review.)
    if depth > MAX_DEPTH || out.len() >= MAX_CHARS {
        let skipped_text = match value {
            Some(Value::String(s)) => !s.is_empty(),
            Some(Value::Array(items)) => !items.is_empty(),
            Some(Value::Object(map)) => !map.is_empty(),
            _ => false,
        };
        if skipped_text {
            *complete = false;
        }
        return;
    }
    match value {
        Some(Value::String(s)) => {
            out.push(' ');
            out.push_str(s);
        }
        Some(Value::Array(items)) => {
            for item in items {
                collect_strings(Some(item), out, depth + 1, complete);
            }
        }
        Some(Value::Object(map)) => {
            for item in map.values() {
                collect_strings(Some(item), out, depth + 1, complete);
            }
        }
        _ => {}
    }
}

/// What the message contains, for `has:`.
///
/// Computed from the event **and** its extracted text, daemon-side, because the excerpt the client
/// receives is a window: a fence three lines above the match would be invisible there, so a client
/// classifying from the excerpt would answer `has:code` wrongly in both directions.
fn classify_has(event: &NormalizedEvent, text: &str) -> Vec<SearchHas> {
    let mut has = Vec::new();
    if text.contains("```") || text.contains("@@ ") {
        has.push(SearchHas::Code);
    }
    if looks_like_path(text) {
        has.push(SearchHas::File);
    }
    if text.contains("http://") || text.contains("https://") {
        has.push(SearchHas::Link);
    }
    if matches!(event.kind, EventKind::ToolCall | EventKind::ToolResult) {
        has.push(SearchHas::Tool);
    }
    if event.kind == EventKind::Error || event.data.get("isError") == Some(&Value::Bool(true)) {
        has.push(SearchHas::Error);
    }
    has
}

/// A whitespace-delimited token that reads as a path: a separator, and a final segment with a dot.
///
/// Hand-rolled rather than a regex, and deliberately conservative in one direction only. It will
/// miss a bare `Cargo.toml` with no directory, and it will claim `and/or.So` if someone writes
/// that. `has:file` is a narrowing convenience, not a fact anything downstream depends on, so the
/// cheap version is the right one — a regex crate call per event would cost more than the filter
/// saves.
fn looks_like_path(text: &str) -> bool {
    text.split_whitespace().any(|token| {
        let token =
            token.trim_matches(|c: char| !c.is_alphanumeric() && c != '/' && c != '\\' && c != '.');
        let Some(last) = token.rsplit(['/', '\\']).next() else {
            return false;
        };
        token.len() > last.len() && last.len() > 2 && last.contains('.') && !last.ends_with('.')
    })
}

/* ------------------------------------------------------------------ *
 * Matching and excerpting
 * ------------------------------------------------------------------ */

/// Lowercase one char **without changing how many chars there are**.
///
/// `str::to_lowercase` is correct Unicode and wrong here: it can lengthen (`İ` → two chars), which
/// would make every offset computed against the lowercased copy point somewhere else in the
/// original. A 1:1 fold is slightly less correct for a handful of code points and exactly correct
/// for the index arithmetic, and a highlight landing on the wrong characters is the more visible
/// failure.
fn lower_char(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

fn lower_chars(s: &str) -> Vec<char> {
    s.chars().map(lower_char).collect()
}

/// Whitespace runs collapsed to single spaces, ends trimmed.
///
/// Applied before matching so a phrase term spans a line break the way a reader would expect, and
/// so the excerpt is one renderable line rather than a card-breaking wall.
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for c in text.chars() {
        if c.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(c);
    }
    out
}

/// Zero-allocation ASCII case-insensitive substring check. `needle_lower` must be pre-lowercased
/// ASCII bytes.
fn contains_ascii_ci(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let n = needle_lower.len();
    if n == 0 {
        return true;
    }
    if n > haystack.len() {
        return false;
    }
    let first_lower = needle_lower[0];
    let first_upper = first_lower.to_ascii_uppercase();
    let end = haystack.len() - n;
    let mut i = 0;
    while i <= end {
        let b = haystack[i];
        if (b == first_lower || b == first_upper)
            && haystack[i + 1..i + n]
                .iter()
                .zip(&needle_lower[1..])
                .all(|(h, &t)| h.to_ascii_lowercase() == t)
        {
            return true;
        }
        i += 1;
    }
    false
}

/// Naive substring search over char slices, capped at `max` hits.
///
/// Naive rather than a proper searcher because the haystack is one message and the needle is a
/// human-typed word: the cost is dominated by the JSON parse and the normalize on either side of
/// it, and a table-building algorithm would be slower for these sizes.
fn find_all(haystack: &[char], needle: &[char], max: usize) -> Vec<usize> {
    let mut found = Vec::new();
    if needle.is_empty() || needle.len() > haystack.len() {
        return found;
    }
    let mut i = 0;
    while i + needle.len() <= haystack.len() {
        if haystack[i..i + needle.len()] == *needle {
            found.push(i);
            if found.len() >= max {
                return found;
            }
            i += needle.len();
        } else {
            i += 1;
        }
    }
    found
}

/// The window around `anchor`, plus the ranges of every span that fell inside it.
///
/// Ranges are in **UTF-16 code units** indexed into the returned excerpt, which is what the
/// protocol says and what the client can use directly: JavaScript string offsets are UTF-16, so
/// handing over char or byte offsets would put the highlight in the wrong place for any message
/// containing an emoji or a CJK character.
fn excerpt_around(
    chars: &[char],
    anchor: usize,
    spans: &[(usize, usize)],
) -> (String, Vec<SearchRange>) {
    let start = anchor.saturating_sub(EXCERPT_LEAD_CHARS);
    let mut end = (start + EXCERPT_MAX_CHARS).min(chars.len());
    // Pull the window back when it ran off the end, so a match near the end of a long message
    // still gets its full allowance of surrounding text.
    let start = if end == chars.len() {
        chars.len().saturating_sub(EXCERPT_MAX_CHARS).min(start)
    } else {
        start
    };
    end = (start + EXCERPT_MAX_CHARS).min(chars.len());

    let lead = if start > 0 { "…" } else { "" };
    let tail = if end < chars.len() { "…" } else { "" };
    let body: String = chars[start..end].iter().collect();
    let excerpt = format!("{lead}{body}{tail}");

    // Cumulative UTF-16 width of the body, so a span's offset is a lookup rather than a re-scan.
    let mut cumulative = Vec::with_capacity(end - start + 1);
    let mut width = lead.encode_utf16().count();
    cumulative.push(width);
    for c in &chars[start..end] {
        width += c.len_utf16();
        cumulative.push(width);
    }

    let mut ranges: Vec<SearchRange> = Vec::new();
    for (span_start, span_len) in spans {
        let span_end = span_start + span_len;
        if *span_start < start || span_end > end {
            continue;
        }
        let from = cumulative[span_start - start];
        let to = cumulative[span_end - start];
        let len = to - from;
        if len == 0 {
            continue;
        }
        ranges.push(SearchRange {
            start: i64::try_from(from).unwrap_or(0),
            len: i64::try_from(len).unwrap_or(0),
        });
    }
    ranges.sort_by_key(|r| (r.start, r.len));
    // Overlapping terms ("test" and "testing") would otherwise render as a double highlight.
    let mut merged: Vec<SearchRange> = Vec::with_capacity(ranges.len());
    for range in ranges {
        match merged.last_mut() {
            Some(last) if range.start <= last.start + last.len => {
                last.len = (range.start + range.len - last.start).max(last.len);
            }
            _ => merged.push(range),
        }
    }
    (excerpt, merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn vendor_search_keeps_legacy_milliseconds_and_timestamp_bytes() {
        for (raw, expected) in [
            ("1969-12-31T23:59:59.999999999Z", -1),
            ("1970-01-01 00:00:00.123456789123z", 123),
            ("1970-01-01T00:00:00\u{2212}00:01", 60_000),
            ("2016-12-31T23:59:60.987Z", 1_483_228_800_987),
        ] {
            assert_eq!(
                timestamp_of(&serde_json::json!({"timestamp": raw}), 0),
                (expected, raw.to_owned())
            );
        }
        for (ms, expected) in [
            (-1, "1969-12-31T23:59:59.999Z"),
            (253_402_300_800_000, "+10000-01-01T00:00:00.000Z"),
            (8_210_266_876_800_000, "1970-01-01T00:00:00.000Z"),
            (i64::MAX, "1970-01-01T00:00:00.000Z"),
        ] {
            assert_eq!(
                timestamp_of(
                    &serde_json::json!({"timestamp": "1970-01-01x00:00:00Z"}),
                    ms
                ),
                (ms, expected.to_owned())
            );
        }
    }

    #[test]
    fn an_over_long_line_is_skipped_whole_and_charged_in_full() {
        // Eight bytes stands in for MAX_LINE_BYTES: the assertion is about the behaviour at the
        // boundary, and a sixteen-megabyte fixture would only make the same comparison slower.
        // Without a cap the first read would retain the whole line, which is the ceiling breach.
        let data = b"0123456789abcdef\nshort\n";
        let mut reader = BufReader::new(&data[..]);
        let mut out = Vec::new();

        let (read, whole) = read_line_capped_to(&mut reader, &mut out, 8).expect("first line");
        assert_eq!(
            read, 17,
            "the bytes came off the disk, so the budget is charged for all of them"
        );
        assert_eq!(out.len(), 8, "only the cap is held in memory");
        // And it says so, which is what lets `scan_target` set `truncated`. Before #461 this loss was
        // named in `MAX_LINE_BYTES`' own comment and in nothing the caller ever received, so a term
        // sitting in a 20 MB tool result came back as "complete, no results".
        assert!(
            !whole,
            "a line over the cap was not fully searched, and the caller is told"
        );

        // And the next read starts on a record boundary rather than mid-line.
        out.clear();
        let (read, whole) = read_line_capped_to(&mut reader, &mut out, 8).expect("second line");
        assert_eq!(read, 6);
        assert!(whole);
        assert_eq!(out, b"short\n");

        out.clear();
        assert_eq!(
            read_line_capped_to(&mut reader, &mut out, 8)
                .expect("eof")
                .0,
            0
        );

        // A last line of exactly the cap, with no trailing newline, is *not* a casualty of the cap:
        // it is held whole, so the caller searches it like any other. Only a line that actually
        // exceeds the cap loses its tail.
        let exact = b"01234567";
        let mut reader = BufReader::new(&exact[..]);
        out.clear();
        let (read, whole) = read_line_capped_to(&mut reader, &mut out, 8).expect("exact");
        assert_eq!(read, 8);
        assert_eq!(out, exact, "a complete line at the boundary is complete");
        assert!(whole, "at the boundary, not over it -- nothing was dropped");
    }

    fn cmd(terms: &[&str]) -> SessionSearchCmd {
        SessionSearchCmd {
            after: None,
            authors: None,
            before: None,
            cursor: None,
            has: None,
            kinds: None,
            limit: None,
            machine_id: "m1".into(),
            request_id: "r1".into(),
            session_ids: None,
            terms: terms.iter().map(|t| (*t).to_owned()).collect(),
            r#type: SessionSearchCmd::TYPE.to_owned(),
            exclude_automated: None,
        }
    }

    /// `2026-08-20T12:00:00.000Z`
    const T_2026_08_20: i64 = 1_787_313_600_000;
    const DAY: i64 = 86_400_000;

    fn iso(ms: i64) -> String {
        iso_of(ms)
    }

    fn write_claude(dir: &std::path::Path, name: &str, lines: &[String]) -> PathBuf {
        let path = dir.join(name);
        let mut file = File::create(&path).expect("fixture");
        for line in lines {
            writeln!(file, "{line}").expect("fixture");
        }
        path
    }

    fn claude_user(ts_ms: i64, text: &str) -> String {
        serde_json::json!({
            "type": "user",
            "timestamp": iso(ts_ms),
            "message": { "role": "user", "content": text },
        })
        .to_string()
    }

    fn claude_assistant(ts_ms: i64, text: &str) -> String {
        serde_json::json!({
            "type": "assistant",
            "timestamp": iso(ts_ms),
            "message": { "role": "assistant", "content": [{ "type": "text", "text": text }] },
        })
        .to_string()
    }

    fn claude_tool_call(ts_ms: i64, name: &str, input: Value) -> String {
        serde_json::json!({
            "type": "assistant",
            "timestamp": iso(ts_ms),
            "message": { "role": "assistant", "content": [
                { "type": "tool_use", "id": "toolu_1", "name": name, "input": input },
            ] },
        })
        .to_string()
    }

    fn target(path: PathBuf, session_id: &str, modified_ms: i64) -> SearchTarget {
        SearchTarget {
            session_id: session_id.to_owned(),
            machine_id: "m1".to_owned(),
            vendor: Vendor::Claude,
            path,
            session_name: Some(format!("name-{session_id}")),
            cwd: Some("/w".to_owned()),
            modified_ms,
        }
    }

    fn run(targets: &[SearchTarget], cmd: &SessionSearchCmd) -> SearchOutcome {
        search_transcripts(targets, cmd, &SearchBudget::default(), T_2026_08_20 + DAY)
    }

    #[test]
    fn every_term_must_appear_in_the_same_message() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20, "the deploy pipeline is red again"),
                claude_user(T_2026_08_20 + 1, "the pipeline is fine"),
                claude_user(T_2026_08_20 + 2, "deploy tomorrow"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let both = run(&targets, &cmd(&["deploy", "pipeline"]));
        assert_eq!(both.hits.len(), 1, "only the first line holds both terms");
        assert!(both.hits[0].excerpt.contains("deploy pipeline"));

        let one = run(&targets, &cmd(&["pipeline"]));
        assert_eq!(one.hits.len(), 2);
    }

    #[test]
    fn a_term_with_spaces_is_a_phrase() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20, "the red pipeline broke"),
                claude_user(T_2026_08_20 + 1, "pipeline red herring"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let phrase = run(&targets, &cmd(&["red pipeline"]));
        assert_eq!(
            phrase.hits.len(),
            1,
            "the phrase matches word order, not just presence"
        );
        // The same two words as separate terms match both lines.
        assert_eq!(run(&targets, &cmd(&["red", "pipeline"])).hits.len(), 2);
    }

    #[test]
    fn matching_ignores_case_on_both_sides() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_user(T_2026_08_20, "Deploy the PIPELINE")],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        assert_eq!(run(&targets, &cmd(&["DEPLOY", "pipeline"])).hits.len(), 1);
    }

    #[test]
    fn the_author_filter_separates_the_human_from_the_agent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20, "what about the deploy"),
                claude_assistant(T_2026_08_20 + 1, "the deploy succeeded"),
                claude_tool_call(
                    T_2026_08_20 + 2,
                    "Bash",
                    serde_json::json!({ "command": "deploy.sh" }),
                ),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        assert_eq!(
            run(&targets, &cmd(&["deploy"])).hits.len(),
            3,
            "unfiltered sees all three"
        );

        let mut only_user = cmd(&["deploy"]);
        only_user.authors = Some(vec![SearchAuthor::User]);
        let hits = run(&targets, &only_user).hits;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].author, SearchAuthor::User);
        assert_eq!(hits[0].kind, EventKind::UserMessage);

        let mut only_tool = cmd(&["deploy"]);
        only_tool.authors = Some(vec![SearchAuthor::Tool]);
        let hits = run(&targets, &only_tool).hits;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].kind, EventKind::ToolCall);
        assert!(hits[0].has.contains(&SearchHas::Tool));
    }

    #[test]
    fn date_bounds_are_half_open_and_come_from_the_line_not_the_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20 - DAY, "deploy on the nineteenth"),
                claude_user(T_2026_08_20, "deploy on the twentieth"),
                claude_user(T_2026_08_20 + DAY, "deploy on the twenty-first"),
            ],
        );
        // The file's mtime is the newest line; the bound must still exclude that line.
        let targets = vec![target(path, "s1", T_2026_08_20 + DAY)];

        let mut window = cmd(&["deploy"]);
        window.after = Some(T_2026_08_20);
        window.before = Some(T_2026_08_20 + DAY);
        let hits = run(&targets, &window).hits;
        assert_eq!(
            hits.len(),
            1,
            "`after` includes its instant and `before` excludes it"
        );
        assert!(hits[0].excerpt.contains("twentieth"));
    }

    #[test]
    fn a_session_older_than_the_lower_bound_is_never_opened() {
        let dir = tempfile::tempdir().expect("tempdir");
        let stale = write_claude(
            dir.path(),
            "old.jsonl",
            &[claude_user(T_2026_08_20 - 30 * DAY, "deploy")],
        );
        let fresh = write_claude(
            dir.path(),
            "new.jsonl",
            &[claude_user(T_2026_08_20, "deploy")],
        );
        let mut targets = vec![
            target(stale, "old", T_2026_08_20 - 30 * DAY),
            target(fresh, "new", T_2026_08_20),
        ];
        order_targets(&mut targets);

        let mut recent = cmd(&["deploy"]);
        recent.after = Some(T_2026_08_20 - DAY);
        let outcome = run(&targets, &recent);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(
            outcome.scanned_sessions, 1,
            "the stale session is skipped by mtime, without a read"
        );
    }

    #[test]
    fn has_is_classified_from_the_whole_message() {
        let dir = tempfile::tempdir().expect("tempdir");
        // The fence sits ~560 chars ahead of the term, so the excerpt window cannot reach it —
        // which is exactly the case a client classifying from the excerpt would get wrong.
        let fence = format!(
            "```rust\nfn x() {{}}\n```\n{} deploy now",
            "filler ".repeat(80)
        );
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_assistant(T_2026_08_20, &fence),
                claude_user(
                    T_2026_08_20 + 1,
                    "deploy see crates/cadre-adapter/src/search.rs",
                ),
                claude_user(T_2026_08_20 + 2, "deploy per https://example.test/runbook"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let mut code = cmd(&["deploy"]);
        code.has = Some(vec![SearchHas::Code]);
        let hits = run(&targets, &code).hits;
        assert_eq!(hits.len(), 1);
        assert!(
            !hits[0].excerpt.contains("```"),
            "the fence is outside the excerpt window, which is why the client cannot classify"
        );

        let mut file = cmd(&["deploy"]);
        file.has = Some(vec![SearchHas::File]);
        assert_eq!(run(&targets, &file).hits.len(), 1);

        let mut link = cmd(&["deploy"]);
        link.has = Some(vec![SearchHas::Link]);
        assert_eq!(run(&targets, &link).hits.len(), 1);
    }

    #[test]
    fn ranges_are_utf16_offsets_into_the_excerpt() {
        let dir = tempfile::tempdir().expect("tempdir");
        // Two astral-plane emoji ahead of the term: 2 chars, 4 UTF-16 code units.
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_user(T_2026_08_20, "🚀🚀 deploy now")],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hits = run(&targets, &cmd(&["deploy"])).hits;
        assert_eq!(hits.len(), 1);
        let range = &hits[0].ranges[0];
        assert_eq!(range.start, 5, "4 units of emoji plus the space");
        assert_eq!(range.len, 6);
        // The client will slice with these offsets, so prove they land on the term.
        let units: Vec<u16> = hits[0].excerpt.encode_utf16().collect();
        let start = usize::try_from(range.start).expect("offset");
        let len = usize::try_from(range.len).expect("len");
        assert_eq!(
            String::from_utf16_lossy(&units[start..start + len]),
            "deploy"
        );
    }

    #[test]
    fn overlapping_terms_merge_into_one_range() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_user(T_2026_08_20, "deployment day")],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hits = run(&targets, &cmd(&["deploy", "deployment"])).hits;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].ranges.len(), 1, "one highlight, not two stacked");
        assert_eq!(hits[0].ranges[0].len, 10);
    }

    #[test]
    fn no_terms_means_the_filters_are_the_query() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20, "anything at all"),
                claude_assistant(T_2026_08_20 + 1, "a reply"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let mut browse = cmd(&[]);
        browse.authors = Some(vec![SearchAuthor::User]);
        let hits = run(&targets, &browse).hits;
        assert_eq!(hits.len(), 1);
        assert!(
            hits[0].ranges.is_empty(),
            "nothing was matched, so nothing is highlighted"
        );
    }

    #[test]
    fn the_limit_truncates_and_the_cursor_resumes_without_repeating() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..10)
            .map(|i| claude_user(T_2026_08_20 + i, &format!("deploy number {i}")))
            .collect();
        let path = write_claude(dir.path(), "s1.jsonl", &lines);
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let mut first = cmd(&["deploy"]);
        first.limit = Some(4);
        let page = run(&targets, &first);
        assert_eq!(page.hits.len(), 4);
        assert!(page.truncated, "a scan stopped by a budget says so");
        let cursor = page
            .next_cursor
            .clone()
            .expect("a truncated scan offers a resume point");

        let mut second = cmd(&["deploy"]);
        second.limit = Some(20);
        second.cursor = Some(cursor);
        let rest = run(&targets, &second);
        assert_eq!(
            rest.hits.len(),
            6,
            "the resume picks up after the four already returned"
        );
        assert!(!rest.truncated);
        assert!(rest.next_cursor.is_none());

        let seen: std::collections::BTreeSet<&str> = page
            .hits
            .iter()
            .chain(rest.hits.iter())
            .map(|h| h.excerpt.as_str())
            .collect();
        assert_eq!(
            seen.len(),
            10,
            "the two pages together cover the history exactly once"
        );
    }

    #[test]
    fn a_full_scan_is_not_truncated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_user(T_2026_08_20, "deploy")],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let outcome = run(&targets, &cmd(&["deploy"]));
        assert!(!outcome.truncated);
        assert!(outcome.next_cursor.is_none());
        assert_eq!(outcome.scanned_sessions, 1);
        assert!(
            outcome.scanned_bytes > 0,
            "the cost of the answer is reported"
        );
    }

    #[test]
    fn a_session_budget_stops_the_sweep_and_names_where() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut targets = Vec::new();
        for i in 0..4 {
            let path = write_claude(
                dir.path(),
                &format!("s{i}.jsonl"),
                &[claude_user(T_2026_08_20 - i * DAY, "deploy")],
            );
            targets.push(target(path, &format!("s{i}"), T_2026_08_20 - i * DAY));
        }
        order_targets(&mut targets);

        let budget = SearchBudget {
            max_sessions: 2,
            ..SearchBudget::default()
        };
        let outcome = search_transcripts(&targets, &cmd(&["deploy"]), &budget, T_2026_08_20 + DAY);
        assert_eq!(outcome.scanned_sessions, 2);
        assert_eq!(outcome.hits.len(), 2);
        assert!(outcome.truncated);
        assert_eq!(
            outcome.next_cursor.as_deref(),
            Some("2:0:0:0:1787313600000:s2"),
            "resume at the third target, named as well as numbered -- and watermarked, so the next \
             page can tell whether the list moved underneath it"
        );
    }

    #[test]
    fn the_newest_sessions_are_the_ones_a_truncated_scan_covered() {
        let dir = tempfile::tempdir().expect("tempdir");
        let old = write_claude(
            dir.path(),
            "old.jsonl",
            &[claude_user(T_2026_08_20 - 10 * DAY, "deploy")],
        );
        let new = write_claude(
            dir.path(),
            "new.jsonl",
            &[claude_user(T_2026_08_20, "deploy")],
        );
        // Handed in oldest-first on purpose: `order_targets` is what the cursor contract rests on.
        let mut targets = vec![
            target(old, "old", T_2026_08_20 - 10 * DAY),
            target(new, "new", T_2026_08_20),
        ];
        order_targets(&mut targets);
        assert_eq!(targets[0].session_id, "new");

        let budget = SearchBudget {
            max_sessions: 1,
            ..SearchBudget::default()
        };
        let outcome = search_transcripts(&targets, &cmd(&["deploy"]), &budget, T_2026_08_20 + DAY);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].session_id, "new");
    }

    #[test]
    fn the_session_filter_narrows_to_the_named_sessions() {
        let dir = tempfile::tempdir().expect("tempdir");
        let a = write_claude(
            dir.path(),
            "a.jsonl",
            &[claude_user(T_2026_08_20, "deploy from a")],
        );
        let b = write_claude(
            dir.path(),
            "b.jsonl",
            &[claude_user(T_2026_08_20, "deploy from b")],
        );
        let mut targets = vec![target(a, "a", T_2026_08_20), target(b, "b", T_2026_08_20)];
        order_targets(&mut targets);

        let mut only_b = cmd(&["deploy"]);
        only_b.session_ids = Some(vec!["b".to_owned()]);
        let outcome = run(&targets, &only_b);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].session_id, "b");
        assert_eq!(
            outcome.scanned_sessions, 1,
            "the other session is not even opened"
        );
    }

    #[test]
    fn the_human_turn_is_searched_and_its_injected_context_is_not() {
        let dir = tempfile::tempdir().expect("tempdir");
        let injected =
            "<system-reminder>the deployment secret is hunter2</system-reminder>\nwhat broke?";
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_user(T_2026_08_20, injected)],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        assert_eq!(
            run(&targets, &cmd(&["what broke"])).hits.len(),
            1,
            "the words the human actually typed are searchable"
        );
        assert!(
            run(&targets, &cmd(&["hunter2"])).hits.is_empty(),
            "injected context is not something the user said, so it is not searched"
        );
    }

    #[test]
    fn relevance_puts_the_users_own_words_above_a_tool_result() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_tool_call(
                    T_2026_08_20,
                    "Bash",
                    serde_json::json!({ "command": "deploy" }),
                ),
                claude_user(T_2026_08_20 + 1, "deploy"),
                claude_assistant(T_2026_08_20 + 2, "deploy"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hits = run(&targets, &cmd(&["deploy"])).hits;
        assert_eq!(hits.len(), 3);
        let order: Vec<SearchAuthor> = hits.iter().map(|h| h.author.clone()).collect();
        assert_eq!(
            order,
            vec![SearchAuthor::User, SearchAuthor::Agent, SearchAuthor::Tool]
        );
    }

    #[test]
    fn recency_breaks_a_tie_between_equal_relevance() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20 - 200 * DAY, "deploy long ago"),
                claude_user(T_2026_08_20, "deploy today"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hits = run(&targets, &cmd(&["deploy"])).hits;
        assert_eq!(hits.len(), 2);
        assert!(hits[0].excerpt.contains("today"));
        assert!(hits[0].score > hits[1].score);
    }

    #[test]
    fn a_hit_carries_the_denormalized_session_identity() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_user(T_2026_08_20, "deploy")],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hit = run(&targets, &cmd(&["deploy"])).hits.remove(0);
        assert_eq!(hit.session_id, "s1");
        assert_eq!(hit.machine_id, "m1");
        assert_eq!(hit.vendor, Vendor::Claude);
        assert_eq!(hit.session_name.as_deref(), Some("name-s1"));
        assert_eq!(hit.cwd.as_deref(), Some("/w"));
        assert_eq!(
            hit.ts,
            iso(T_2026_08_20),
            "the vendor's own timestamp, echoed verbatim"
        );
        assert!(
            hit.seq.is_none(),
            "a file line number is not a stream position"
        );
    }

    #[test]
    fn a_codex_rollout_is_searched_with_its_own_normalizer() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines = vec![
            // A human turn is an `event_msg`; the `response_item` twin of the user role is dropped
            // by the normalizer because it also carries Codex's AGENTS.md injection.
            serde_json::json!({
                "timestamp": iso(T_2026_08_20),
                "type": "event_msg",
                "payload": { "type": "user_message", "message": "deploy the codex change" },
            })
            .to_string(),
            serde_json::json!({
                "timestamp": iso(T_2026_08_20 + 1),
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{ "type": "output_text", "text": "deploy finished" }],
                },
            })
            .to_string(),
        ];
        let path = write_claude(dir.path(), "rollout.jsonl", &lines);
        let mut codex = target(path, "c1", T_2026_08_20);
        codex.vendor = Vendor::Codex;
        let targets = vec![codex];

        let hits = run(&targets, &cmd(&["deploy"])).hits;
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|h| h.vendor == Vendor::Codex));
        let mut only_user = cmd(&["deploy"]);
        only_user.authors = Some(vec![SearchAuthor::User]);
        assert_eq!(run(&targets, &only_user).hits.len(), 1);
    }

    #[test]
    fn a_missing_transcript_is_not_an_error_and_is_not_counted() {
        let dir = tempfile::tempdir().expect("tempdir");
        let gone = dir.path().join("never-existed.jsonl");
        let targets = vec![target(gone, "s1", T_2026_08_20)];
        let outcome = run(&targets, &cmd(&["deploy"]));
        assert!(outcome.hits.is_empty());
        assert_eq!(outcome.scanned_sessions, 0);
        assert!(!outcome.truncated);
    }

    #[test]
    fn a_corrupt_line_does_not_end_the_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                "{not json at all".to_owned(),
                String::new(),
                claude_user(T_2026_08_20, "deploy survives"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        assert_eq!(run(&targets, &cmd(&["deploy"])).hits.len(), 1);
    }

    #[test]
    fn a_line_with_no_timestamp_falls_back_to_the_files_mtime() {
        let dir = tempfile::tempdir().expect("tempdir");
        let line = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "deploy undated" },
        })
        .to_string();
        let path = write_claude(dir.path(), "s1.jsonl", &[line]);
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hits = run(&targets, &cmd(&["deploy"])).hits;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].ts, iso(T_2026_08_20));
    }

    /// A call must always search at least one line, or the cursor it hands back is the cursor it
    /// was given and a paging client never advances.
    ///
    /// Reachable two ways, both from the byte ceiling being charged before the line is searched: a
    /// ceiling smaller than a single line (what this asserts, because it is the cheap fixture), and
    /// — the case that motivated it — a transcript bigger than `max_bytes`, whose resume re-reads
    /// the skipped prefix and so spends the whole ceiling before reaching the line the cursor
    /// pointed at. Both would page forever on the same cursor.
    #[test]
    fn a_budget_already_spent_still_advances_the_cursor() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "tiny.jsonl",
            &[
                claude_user(T_2026_08_20, "deploy one"),
                claude_user(T_2026_08_20 + 1, "deploy two"),
                claude_user(T_2026_08_20 + 2, "deploy three"),
                claude_user(T_2026_08_20 + 3, "deploy four"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        // One byte: every line overshoots it, so the ceiling is spent before the first line could
        // ever be searched.
        let budget = SearchBudget {
            max_bytes: 1,
            ..SearchBudget::default()
        };

        let mut seen = Vec::new();
        let mut cursor: Option<String> = None;
        for step in 0..3 {
            let mut command = cmd(&["deploy"]);
            command.cursor = cursor.clone();
            let out = search_transcripts(&targets, &command, &budget, T_2026_08_20 + DAY);
            assert_eq!(
                out.hits.len(),
                1,
                "step {step} searched exactly the one line it paid for"
            );
            let next = out
                .next_cursor
                .clone()
                .expect("a truncated scan carries a resume point");
            assert_ne!(
                Some(&next),
                cursor.as_ref(),
                "step {step} handed back the cursor it was given, so a paging client would loop"
            );
            seen.push(out.hits[0].excerpt.clone());
            cursor = Some(next);
        }
        assert_eq!(
            seen,
            vec!["deploy one", "deploy two", "deploy three"],
            "each page moved on"
        );

        // And the paging terminates rather than running on: the fourth call reaches the end of the
        // file, so it reports neither a truncation nor a cursor.
        let mut last = cmd(&["deploy"]);
        last.cursor = cursor;
        let out = search_transcripts(&targets, &last, &budget, T_2026_08_20 + DAY);
        assert_eq!(out.hits.len(), 1, "the fourth line");
        assert_eq!(out.hits[0].excerpt, "deploy four");
        assert!(!out.truncated, "the scan ended at the end of the history");
        assert!(
            out.next_cursor.is_none(),
            "so there is nothing to resume from"
        );
    }

    /// One transcript line, several events — and a quota that runs out between two of them.
    ///
    /// A Claude assistant record is one line carrying a content block per part, so the hits from a
    /// single line can overrun `limit` on their own. A cursor that could only name a line would
    /// have to resume either at it (repeating what was already returned) or after it (losing the
    /// rest), and `finish` would have thrown the overrun away with nothing in the reply to say so.
    #[test]
    fn a_quota_that_runs_out_mid_line_resumes_inside_that_line() {
        let dir = tempfile::tempdir().expect("tempdir");
        let record = serde_json::json!({
            "type": "assistant",
            "timestamp": iso(T_2026_08_20),
            "message": { "role": "assistant", "content": [
                { "type": "text", "text": "deploy alpha" },
                { "type": "text", "text": "deploy beta" },
                { "type": "text", "text": "deploy gamma" },
            ] },
        })
        .to_string();
        let path = write_claude(dir.path(), "multi.jsonl", &[record]);
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let mut first = cmd(&["deploy"]);
        first.limit = Some(2);
        let page_one = run(&targets, &first);
        assert_eq!(page_one.hits.len(), 2, "the quota is two");
        assert!(page_one.truncated, "and the line had more");
        let cursor = page_one
            .next_cursor
            .clone()
            .expect("a resume point inside the line");
        assert_eq!(
            cursor, "0:0:2:0:1787313600000:s1",
            "same line, two of its events already returned; the offset is 0 because this *is* the \
             first line, which is the one case where a seek and a re-read cost the same"
        );

        let mut second = cmd(&["deploy"]);
        second.limit = Some(2);
        second.cursor = Some(cursor);
        let page_two = run(&targets, &second);

        let excerpts = |out: &SearchOutcome| -> Vec<String> {
            out.hits.iter().map(|h| h.excerpt.clone()).collect()
        };
        let mut all = excerpts(&page_one);
        all.extend(excerpts(&page_two));
        all.sort();
        assert_eq!(
            all,
            vec!["deploy alpha", "deploy beta", "deploy gamma"],
            "every block is returned exactly once across the two pages"
        );
    }

    /// **A cursor whose session has vanished reads its fallback target from the top.**
    ///
    /// The line and event offsets count lines in a file that is no longer on the list, so spending
    /// them on whatever session now sits at that index would skip that session's opening lines in
    /// silence. Return `(self.target, self.line, self.event)` from `resume`'s `None` arm instead of
    /// zeroing, and the second page here comes back empty — the hit on line one having been skipped
    /// as though it were already returned.
    #[test]
    fn a_resume_whose_session_is_gone_rereads_its_fallback_target_rather_than_skipping_into_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let s1 = target(
            write_claude(
                dir.path(),
                "s1.jsonl",
                &[
                    claude_user(T_2026_08_20, "deploy one"),
                    claude_user(T_2026_08_20, "deploy two"),
                ],
            ),
            "s1",
            T_2026_08_20,
        );
        let s2 = target(
            write_claude(
                dir.path(),
                "s2.jsonl",
                &[claude_user(T_2026_08_20 - DAY, "deploy far")],
            ),
            "s2",
            T_2026_08_20 - DAY,
        );

        let mut first = cmd(&["deploy"]);
        first.limit = Some(1);
        let page_one = run(&[s1.clone(), s2.clone()], &first);
        assert_eq!(page_one.hits.len(), 1);
        assert_eq!(page_one.hits[0].session_id, "s1");
        let cursor = page_one.next_cursor.clone().expect("a resume point");
        // Line one of `s1` is fully consumed, so the resume is line two — expressed as "skip one
        // line, seek to byte 104" rather than the older "re-read line one, skip its first event".
        // Same position; the seek is what stops a resume paying for the prefix again.
        assert_eq!(
            cursor, "0:1:0:104:1787313600000:s1",
            "it finished line one of `s1`"
        );

        // `s1` is deleted between the two pages — swept, archived, or its machine unshared — and
        // `s2` slides into index 0 with a cursor pointing at line one of a file it never had.
        let mut second = cmd(&["deploy"]);
        second.limit = Some(5);
        second.cursor = Some(cursor);
        let page_two = run(&[s2], &second);
        assert_eq!(
            page_two.hits.len(),
            1,
            "`s2`'s only line is line one, and it must still be read: {page_two:?}"
        );
        assert_eq!(page_two.hits[0].session_id, "s2");
    }

    /// A session that receives a message between two pages moves to the front of the order, and the
    /// resume must follow the session rather than the index it used to sit at.
    ///
    /// Ordering is mtime-descending and the target list is rebuilt per call, so this is the ordinary
    /// case rather than a contrived one: any active session reorders the list. Keyed on the index
    /// alone, page two here rescans the session page one had already finished and returns its hit a
    /// second time.
    #[test]
    fn a_resume_follows_its_session_when_the_order_has_moved_under_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut targets = vec![
            target(
                write_claude(
                    dir.path(),
                    "s1.jsonl",
                    &[claude_user(T_2026_08_20, "deploy one")],
                ),
                "s1",
                T_2026_08_20,
            ),
            target(
                write_claude(
                    dir.path(),
                    "s2.jsonl",
                    &[claude_user(T_2026_08_20 - DAY, "deploy two")],
                ),
                "s2",
                T_2026_08_20 - DAY,
            ),
        ];
        order_targets(&mut targets);

        let mut first = cmd(&["deploy"]);
        first.limit = Some(1);
        let page_one = run(&targets, &first);
        assert_eq!(page_one.hits.len(), 1);
        assert_eq!(page_one.hits[0].session_id, "s1", "newest first");
        let cursor = page_one.next_cursor.clone().expect("a resume point");

        // A brand new session appears, newer than either, and takes index 0 from `s1`.
        targets.push(target(
            write_claude(
                dir.path(),
                "s0.jsonl",
                &[claude_user(T_2026_08_20 + DAY, "deploy zero")],
            ),
            "s0",
            T_2026_08_20 + DAY,
        ));
        order_targets(&mut targets);
        assert_eq!(targets[0].session_id, "s0", "the list really did move");

        let mut second = cmd(&["deploy"]);
        second.limit = Some(1);
        second.cursor = Some(cursor);
        let page_two = run(&targets, &second);
        assert_eq!(page_two.hits.len(), 1);
        assert_eq!(
            page_two.hits[0].session_id, "s2",
            "the page after `s1` is `s2`; resuming by index would have returned `s1` again"
        );
    }

    #[test]
    fn an_unreadable_cursor_starts_over_rather_than_failing() {
        let at = |target, line, event, offset, head_mtime, session: &str| Cursor {
            target,
            line,
            event,
            offset,
            head_mtime,
            session: session.to_owned(),
        };
        assert_eq!(Cursor::parse(None), at(0, 0, 0, 0, 0, ""));
        assert_eq!(Cursor::parse(Some("garbage")), at(0, 0, 0, 0, 0, ""));
        assert_eq!(Cursor::parse(Some("x:y")), at(0, 0, 0, 0, 0, ""));
        // A cursor from a build that had only two fields still resumes at the right line.
        assert_eq!(Cursor::parse(Some("3:17")), at(3, 17, 0, 0, 0, ""));
        assert_eq!(
            Cursor::parse(Some("3:17:2:4096:99:s-1")),
            at(3, 17, 2, 4096, 99, "s-1")
        );
        // A session id with a colon in it survives, because the last field is not split.
        assert_eq!(
            Cursor::parse(Some("1:2:3:40:5:a:b")),
            at(1, 2, 3, 40, 5, "a:b")
        );
        assert_eq!(at(1, 2, 3, 40, 5, "a:b").encode(), "1:2:3:40:5:a:b");

        /*
          **The four-field cursor an older daemon issued**, whose fourth field is a session id rather
          than an offset. Without the fallback in `parse` it is read as `offset: 0` and the id is
          *dropped*, which silently downgrades the resume to index-only — exactly the skip-or-repeat
          over a reordered list that the id field was added to prevent. A degradation that is
          invisible and only bites a moving corpus is the worst kind, so it is fenced here.
        */
        assert_eq!(Cursor::parse(Some("3:17:2:s-1")), at(3, 17, 2, 0, 0, "s-1"));
        // Including one whose id contains colons, which the old format's own `splitn(4, ..)` kept
        // whole and this must too.
        assert_eq!(
            Cursor::parse(Some("1:2:3:claude:abc:def")),
            at(1, 2, 3, 0, 0, "claude:abc:def")
        );
    }

    // ── #461: paging that makes progress ──────────────────────────────────────────────────────

    /// **A page must make progress proportional to its budget, not one line per round trip.**
    ///
    /// `a_budget_already_spent_still_advances_the_cursor` proves the anti-livelock guard works, but
    /// it proves it with `max_bytes: 1`, where one line per page *is* the budget. This is the case
    /// the guard was hiding: a budget that comfortably affords several lines, spent instead on
    /// re-reading the prefix a resume had already read. `scan_target` charged every skipped line to
    /// the ceiling before skipping it, and a resume re-read from byte 0, so once the resume point sat
    /// past `max_bytes` the whole ceiling went on getting back to it — the scan advanced by exactly
    /// one line however large the budget was. Not a livelock; a search that never finishes.
    ///
    /// `Cursor::offset` removes the re-read, so the second page pays for the lines it actually
    /// searches. Asserted as "more than one", not an exact count, because the exact number depends on
    /// line lengths this test has no reason to pin.
    #[test]
    fn a_second_page_searches_as_much_as_its_budget_affords() {
        let dir = tempfile::tempdir().expect("tempdir");
        // Twenty lines of ~120 bytes. The budget below affords roughly four of them per page, so a
        // page that returns one line is re-reading rather than searching.
        let lines: Vec<String> = (0..20)
            .map(|i| claude_user(T_2026_08_20 + i, &format!("deploy number {i:03}")))
            .collect();
        let path = write_claude(dir.path(), "long.jsonl", &lines);
        let one_line = std::fs::metadata(&path).expect("meta").len() / 20;
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let budget = SearchBudget {
            max_bytes: one_line * 4,
            ..SearchBudget::default()
        };

        let page_one = search_transcripts(&targets, &cmd(&["deploy"]), &budget, T_2026_08_20 + DAY);
        assert!(
            page_one.hits.len() > 1,
            "the first page reads from the top and always worked"
        );
        let cursor = page_one
            .next_cursor
            .clone()
            .expect("a budget stop carries a resume point");

        let mut second = cmd(&["deploy"]);
        second.cursor = Some(cursor);
        let page_two = search_transcripts(&targets, &second, &budget, T_2026_08_20 + DAY);
        assert!(
            page_two.hits.len() > 1,
            "the second page searched {} line(s); before the offset it searched exactly one, because \
             the byte ceiling was spent re-reading the prefix page one had already read",
            page_two.hits.len()
        );
        // And it moved on rather than repeating: no excerpt appears on both pages.
        let first: Vec<&str> = page_one.hits.iter().map(|h| h.excerpt.as_str()).collect();
        for hit in &page_two.hits {
            assert!(
                !first.contains(&hit.excerpt.as_str()),
                "{} repeated across pages",
                hit.excerpt
            );
        }
    }

    /// The seek is a hint, and a file that **shrank** invalidates it — so it is not taken.
    ///
    /// Both vendors append and never rewrite, which is what makes a byte offset meaningful at all. A
    /// file shorter than the offset has been replaced rather than appended to, and seeking into it
    /// would land mid-record, where half a JSON object is how a scan invents a hit. Falling back to
    /// counting lines is slower and always correct.
    #[test]
    fn a_cursor_offset_past_the_end_of_a_replaced_file_is_ignored() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "short.jsonl",
            &[
                claude_user(T_2026_08_20, "deploy one"),
                claude_user(T_2026_08_20 + 1, "deploy two"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        // An offset far past the end, with line and event counts that are still valid.
        let mut command = cmd(&["deploy"]);
        command.cursor = Some(
            Cursor {
                target: 0,
                line: 1,
                event: 0,
                offset: 10_000_000,
                head_mtime: 0,
                session: "s1".into(),
            }
            .encode(),
        );
        let out = search_transcripts(
            &targets,
            &command,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );

        assert_eq!(
            out.hits.len(),
            1,
            "line one skipped by count, line two searched"
        );
        assert_eq!(
            out.hits[0].excerpt, "deploy two",
            "and it is the right line, not a half-record"
        );
    }

    /// **A misaligned offset is refused, not seeked to.** The cursor arrives from the caller.
    ///
    /// A length check is a bounds test, not validation: `offset = 1` is in range for any non-empty
    /// transcript and lands in the middle of the first JSON object. What follows is not a crash — the
    /// half-record fails to parse and is skipped — it is a scan that *silently starts a line late*,
    /// losing every hit on the record it landed inside. The cursor is opaque by contract rather than
    /// by construction, so "the daemon only issues aligned offsets" describes one of its two writers.
    ///
    /// A record boundary in JSONL is exactly a position preceded by `\n`, so the check is one byte
    /// and is exact. Anything else falls back to counting lines. (Raised by an independent review.)
    #[test]
    fn an_offset_that_is_not_a_record_boundary_falls_back_to_counting_lines() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20, "deploy one"),
                claude_user(T_2026_08_20 + 1, "deploy two"),
                claude_user(T_2026_08_20 + 2, "deploy three"),
            ],
        );
        // Five bytes into line two — in range, and squarely mid-record.
        let text = std::fs::read_to_string(&path).expect("fixture");
        let line_two_starts = u64::try_from(text.find('\n').expect("a newline")).unwrap() + 1;
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let mut command = cmd(&["deploy"]);
        command.cursor = Some(
            Cursor {
                target: 0,
                line: 1, // line one is genuinely done
                event: 0,
                offset: line_two_starts + 5,
                head_mtime: 0,
                session: "s1".into(),
            }
            .encode(),
        );
        let out = search_transcripts(
            &targets,
            &command,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );

        let found: Vec<&str> = out.hits.iter().map(|h| h.excerpt.as_str()).collect();
        assert_eq!(
            found.len(),
            2,
            "lines two and three, both searched: taking the offset would have started inside line \
             two and lost it entirely, leaving only {found:?}"
        );
        assert!(found.contains(&"deploy two"), "{found:?}");
        assert!(found.contains(&"deploy three"), "{found:?}");
    }

    /// A scan that **finishes its last target** with a full page issues no cursor.
    ///
    /// `stopped_at = Some((index + 1, ..))` was set whenever a target finished with the quota full,
    /// including when `index` was the last target — a target index one past the end. That promised a
    /// further page which could only come back empty, and stamped `truncated: true` on a scan that
    /// had read everything it was given. The client renders that as "showing what we could read",
    /// which is a claim about completeness, so a spurious one is not cosmetic.
    ///
    /// Reached through a **seed**, which is the only way in and worth stating: `scan_target` returns
    /// `Stopped` the moment one of its own pushes fills the quota, so `Finished` with a full page
    /// means the page was already full before the target was opened. That is exactly what the ring
    /// driver does — it hands its live-session hits in as a seed — and with `ring_cap` now equal to
    /// `limit` a seed can fill the page precisely.
    #[test]
    fn a_full_page_that_finishes_the_last_target_offers_no_further_page() {
        let dir = tempfile::tempdir().expect("tempdir");
        // No match in either file, so nothing the scan finds can fill the quota; the seed does.
        let a = write_claude(
            dir.path(),
            "a.jsonl",
            &[claude_user(T_2026_08_20, "nothing here")],
        );
        let b = write_claude(
            dir.path(),
            "b.jsonl",
            &[claude_user(T_2026_08_20, "nor here")],
        );

        let seed = || SearchOutcome {
            hits: (0..2)
                .map(|i| SessionSearchHit {
                    author: SearchAuthor::User,
                    cwd: None,
                    excerpt: format!("from the ring {i}"),
                    has: Vec::new(),
                    kind: EventKind::UserMessage,
                    machine_id: "m1".into(),
                    ranges: Vec::new(),
                    score: 1.0,
                    seq: Some(i),
                    session_id: format!("s-live-{i}"),
                    session_name: None,
                    ts: iso(T_2026_08_20),
                    vendor: Vendor::Claude,
                })
                .collect(),
            ..SearchOutcome::default()
        };
        let mut full = cmd(&["deploy"]);
        full.limit = Some(2); // exactly the size of the seed

        // One target, fully scanned: there is no next target, so there is nothing to resume at.
        let one = vec![target(a.clone(), "s1", T_2026_08_20)];
        let out = search_transcripts_from(
            seed(),
            &one,
            &full,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );
        assert_eq!(out.hits.len(), 2, "the page is the seed");
        assert!(
            out.next_cursor.is_none(),
            "there is no next target to resume at"
        );
        assert!(
            !out.truncated,
            "and nothing was left unread, so nothing was truncated"
        );

        // Two targets, and the guard must not over-correct: the second one really is unscanned, so a
        // cursor pointing at it is right. Without this half the test would pass against a build that
        // simply stopped issuing cursors here.
        let two = vec![
            target(a, "s1", T_2026_08_20),
            target(b, "s2", T_2026_08_20 - 1),
        ];
        let out = search_transcripts_from(
            seed(),
            &two,
            &full,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );
        assert!(out.truncated, "the second target was never opened");
        assert!(
            out.next_cursor
                .as_deref()
                .is_some_and(|c| c.starts_with("1:0:0:0:")),
            "and the cursor names it: {:?}",
            out.next_cursor
        );
    }

    /// **An exact-fit search reports no truncation and offers no page.** The ordinary case.
    ///
    /// Two hits, `limit: 2`: the second fills the quota on the last event of the last line of the
    /// only file, and `scan_target` used to return `Stopped` there — so the reply claimed it could
    /// not show everything it had in fact just shown in full, and handed back a cursor whose only
    /// page was empty. The stop is now deferred by one read, and EOF turns it into a clean finish.
    ///
    /// This is the shape the issue described. An earlier pass fixed only the seeded variant and left
    /// this one, which an independent review caught — so both halves are fenced here: the exact fit,
    /// and one hit fewer, where the truncation is real and must still be reported.
    #[test]
    fn a_search_that_exactly_fills_its_page_from_the_last_line_is_not_truncated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_user(T_2026_08_20, "deploy one"),
                claude_user(T_2026_08_20 + 1, "deploy two"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let mut exact = cmd(&["deploy"]);
        exact.limit = Some(2); // exactly the number of hits in the only file
        let out = run(&targets, &exact);
        assert_eq!(out.hits.len(), 2);
        assert!(
            !out.truncated,
            "the corpus was read in full, so nothing was truncated"
        );
        assert!(
            out.next_cursor.is_none(),
            "and there is no further page to offer"
        );

        // One short, where the truncation is genuine: the flag and the cursor must both appear, or
        // the deferral above would have turned a real stop into a silent loss.
        let mut short = cmd(&["deploy"]);
        short.limit = Some(1);
        let out = run(&targets, &short);
        assert_eq!(out.hits.len(), 1);
        assert!(
            out.truncated,
            "the second hit was not shown, and the reply says so"
        );
        let cursor = out.next_cursor.expect("and names where to pick it up");

        let mut rest = cmd(&["deploy"]);
        rest.cursor = Some(cursor);
        let page_two = run(&targets, &rest);
        assert_eq!(page_two.hits.len(), 1, "the page it promised is not empty");
        assert_eq!(page_two.hits[0].excerpt, "deploy two");
        assert!(!page_two.truncated, "and that page finishes the corpus");
    }

    /// A list that **moved** under a paging read says so, because the hole cannot be seen otherwise.
    ///
    /// Ordering is mtime-descending, so a session older than the cursor's that receives a message
    /// jumps ahead of the resume point and is scanned by no page at all. `Cursor::head_mtime` is what
    /// makes that visible from outside the scan; `truncated` is what reports it. See `Cursor`.
    #[test]
    fn a_target_newer_than_the_cursors_watermark_reports_a_truncation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let a = write_claude(
            dir.path(),
            "a.jsonl",
            &[claude_user(T_2026_08_20, "deploy a")],
        );
        let b = write_claude(
            dir.path(),
            "b.jsonl",
            &[claude_user(T_2026_08_20, "deploy b")],
        );
        // `s-new` has been written since the cursor was issued; `s-old` has not.
        let mut targets = vec![
            target(a, "s-old", T_2026_08_20),
            target(b, "s-new", T_2026_08_20 + DAY),
        ];
        order_targets(&mut targets);

        let watermarked = |head_mtime: i64| {
            let mut command = cmd(&["deploy"]);
            command.cursor = Some(
                Cursor {
                    target: 1,
                    line: 0,
                    event: 0,
                    offset: 0,
                    head_mtime,
                    session: "s-old".into(),
                }
                .encode(),
            );
            run(&targets, &command)
        };

        // A watermark from before `s-new` was written: the list has moved, and it is reported.
        assert!(
            watermarked(T_2026_08_20).truncated,
            "a target newer than the whole list was at issue time means a page was skipped"
        );
        // A watermark that already accounts for it: nothing moved, and the flag stays clear. Without
        // this half, the test would pass against a build that simply always set `truncated`.
        assert!(
            !watermarked(T_2026_08_20 + DAY).truncated,
            "an unchanged corpus must not raise the flag, or the flag means nothing"
        );
        // And an absent watermark accuses nobody — a first page, or a cursor from an older daemon.
        assert!(!watermarked(0).truncated);
    }

    // ── #461: truncation honesty ──────────────────────────────────────────────────────────────

    /// **A Gemini transcript is not searched, and the reply admits it.**
    ///
    /// This crate has no Gemini normalizer, so those files are skipped rather than read with the
    /// wrong reader — which is right. What was wrong is that a machine with Gemini history answered
    /// "complete, no results" for a term sitting in one of them. An empty result reads as *"it is not
    /// there"*, and that is the one thing a search must never say wrongly.
    #[test]
    fn a_vendor_this_crate_cannot_read_is_reported_rather_than_skipped_silently() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "g.jsonl",
            &[claude_user(T_2026_08_20, "deploy one")],
        );
        let mut gemini = target(path, "s-g", T_2026_08_20);
        gemini.vendor = Vendor::Gemini;

        let out = run(&[gemini], &cmd(&["deploy"]));

        assert!(
            out.hits.is_empty(),
            "still not searched with the wrong reader"
        );
        assert_eq!(out.scanned_sessions, 0, "and still not claimed as read");
        assert!(out.truncated, "but no longer silent about it");
        assert!(
            out.next_cursor.is_none(),
            "and paging cannot help, so none is offered"
        );
    }

    /// A transcript that **vanished** is not a truncation; one that will not **open** is.
    ///
    /// The distinction is the whole point. A session whose file has gone has nothing to search and
    /// nothing was lost, and raising the flag for every just-ended session would make it meaningless.
    /// A file that exists and cannot be read holds content this search did not see.
    #[test]
    fn an_unreadable_transcript_is_reported_but_a_missing_one_is_not() {
        let dir = tempfile::tempdir().expect("tempdir");

        let gone = target(
            dir.path().join("never-existed.jsonl"),
            "s-gone",
            T_2026_08_20,
        );
        let out = run(&[gone], &cmd(&["deploy"]));
        assert!(
            !out.truncated,
            "a vanished transcript is an empty session, not a hidden one"
        );
        assert_eq!(out.scanned_sessions, 0);

        // A directory in place of a file. Windows refuses the `open` outright; Unix opens it and
        // fails on the first read. Both are "this exists and I could not read it", and both routes
        // set the flag — which is why this asserts the outcome rather than the errno.
        let as_dir = target(dir.path().to_path_buf(), "s-dir", T_2026_08_20);
        let out = run(&[as_dir], &cmd(&["deploy"]));
        assert!(
            out.truncated,
            "a transcript that exists and would not read is a real gap"
        );
    }

    /// The tail of a message past `MATCH_MAX_CHARS` is not searched, and the reply says so.
    ///
    /// Asserted both ways round, because the interesting case is the one where nothing matched: a
    /// term in the dropped tail is exactly how a search returns "complete, no results" about text it
    /// never looked at.
    #[test]
    fn the_unsearched_tail_of_a_very_long_message_is_reported() {
        let dir = tempfile::tempdir().expect("tempdir");
        // A hit inside the window, and a term only present past it.
        let long = format!("deploy {} needle-in-the-tail", "x".repeat(MATCH_MAX_CHARS));
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, &long)]);
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let found = run(&targets, &cmd(&["deploy"]));
        assert_eq!(
            found.hits.len(),
            1,
            "the head of the message is searched as usual"
        );
        assert!(
            found.truncated,
            "and the part that was not searched is reported"
        );

        let missed = run(&targets, &cmd(&["needle-in-the-tail"]));
        assert!(missed.hits.is_empty(), "the term really is out of reach");
        assert!(
            missed.truncated,
            "so the empty answer must not present itself as a complete one -- this is the case that \
             matters, and the one that was silent"
        );
    }

    /// A tool input deeper than `collect_strings` will walk is reported too.
    #[test]
    fn an_unsearched_tool_input_is_reported() {
        let dir = tempfile::tempdir().expect("tempdir");
        // Nine levels of nesting against a depth cap of six, with the term at the bottom.
        let mut deep = serde_json::json!("needle-at-the-bottom");
        for _ in 0..9 {
            deep = serde_json::json!({ "wrapped": deep });
        }
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[claude_tool_call(T_2026_08_20, "Bash", deep)],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let out = run(&targets, &cmd(&["needle-at-the-bottom"]));
        assert!(out.hits.is_empty(), "the depth cap really does hide it");
        assert!(
            out.truncated,
            "so the reply does not claim to have read the whole input"
        );

        // And a shallow input is *not* reported, or the flag would be permanently on for every tool
        // call in the corpus.
        let shallow = write_claude(
            dir.path(),
            "s2.jsonl",
            &[claude_tool_call(
                T_2026_08_20,
                "Bash",
                serde_json::json!({ "command": "deploy" }),
            )],
        );
        let out = run(&[target(shallow, "s2", T_2026_08_20)], &cmd(&["deploy"]));
        assert_eq!(out.hits.len(), 1);
        assert!(
            !out.truncated,
            "an input that fits was fully searched, and says nothing"
        );
    }

    /// **A hit the cursor consumed is never dropped from the page.** The #461 invariant.
    ///
    /// `finish` ranks and then truncates, while the cursor records where the scan stopped — so if the
    /// page overshoots `limit` and the dropped hit is one the cursor advanced past, that hit is
    /// unreachable by any later request. It is not an error path: `truncated` is set and the reply
    /// looks perfectly well-formed.
    ///
    /// The condition is arithmetic, and `cadred`'s `ring_cap` is what maintains it: with a seed of at
    /// most `limit - 1`, the scan pushes exactly `limit - seed` hits and `finish` truncates nothing.
    /// This is the property stated as a test, at the boundary, with a seed that would *lose* to the
    /// file hit on score — because a seed that wins is the case where dropping the file hit looks
    /// defensible, and the case where it is not is the one worth fencing.
    #[test]
    fn a_seed_one_short_of_the_limit_never_costs_the_file_hit_it_consumed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s-file.jsonl",
            &[
                claude_user(T_2026_08_20, "deploy deploy deploy on friday"),
                claude_user(T_2026_08_20 + 1, "deploy again on saturday"),
            ],
        );
        let targets = vec![target(path, "s-file", T_2026_08_20)];

        let mut command = cmd(&["deploy"]);
        command.limit = Some(3);
        // Two seeded hits — `limit - 1`, which is what `ring_cap` now permits — both scoring *below*
        // anything the file can produce, so score alone would evict them.
        let seed = SearchOutcome {
            hits: vec![
                ring_hit("s-live-a", T_2026_08_20, 0.001),
                ring_hit("s-live-b", T_2026_08_20, 0.002),
            ],
            ..SearchOutcome::default()
        };
        let out = search_transcripts_from(
            seed,
            &targets,
            &command,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );

        assert_eq!(
            out.hits.len(),
            3,
            "the page is exactly full, so nothing was truncated away"
        );
        // The consumed file hit is the highest-scoring line, and it is present. Under the old
        // `limit * 8` cap the seed alone could exceed `limit`, the scan would stop after this hit, and
        // `finish` would then have dropped it while the cursor had already moved past it.
        assert!(
            out.hits.iter().any(|h| h.session_id == "s-file"),
            "the file hit the cursor advanced past is on the page: {:?}",
            out.hits
                .iter()
                .map(|h| h.session_id.as_str())
                .collect::<Vec<_>>()
        );
        // And both seeded hits survived too, which is what "truncated nothing" means.
        assert_eq!(
            out.hits
                .iter()
                .filter(|h| h.session_id.starts_with("s-live"))
                .count(),
            2
        );
    }

    /// The `ts` tie-break compares **instants**, not the vendor's strings.
    ///
    /// `SessionSearchHit.ts` is echoed verbatim, so it is not in one normal form: an offset of
    /// `+03:00` is two hours *before* the same wall-clock time in `Z` and sorts *after* it
    /// lexicographically. Only reachable on equal scores, which is why it is exercised through
    /// `finish` directly rather than through a fixture contrived to tie.
    #[test]
    fn the_timestamp_tie_break_orders_by_instant_and_not_by_string() {
        let hit = |session: &str, ts: &str| SessionSearchHit {
            author: SearchAuthor::User,
            cwd: None,
            excerpt: session.to_owned(),
            has: Vec::new(),
            kind: EventKind::UserMessage,
            machine_id: "m1".into(),
            ranges: Vec::new(),
            score: 1.0,
            seq: None,
            session_id: session.to_owned(),
            session_name: None,
            ts: ts.to_owned(),
            vendor: Vendor::Claude,
        };
        // The same instant expressed two ways, plus one that is genuinely later. Newest first, so
        // 15:00Z must lead and `+03:00` (= 09:00Z) must trail.
        let out = SearchOutcome {
            hits: vec![
                hit("s-offset", "2026-08-20T12:00:00+03:00"),
                hit("s-late", "2026-08-20T15:00:00Z"),
                hit("s-millis", "2026-08-20T09:00:00.000Z"),
            ],
            ..SearchOutcome::default()
        }
        .finish(10);

        let order: Vec<&str> = out.hits.iter().map(|h| h.session_id.as_str()).collect();
        assert_eq!(
            order,
            ["s-late", "s-millis", "s-offset"],
            "sorted lexicographically, `+03:00` would have led and `15:00Z` would have trailed"
        );
    }

    #[test]
    fn the_limit_is_clamped_to_what_the_protocol_permits() {
        let mut over = cmd(&["deploy"]);
        over.limit = Some(9_999);
        assert_eq!(SearchQuery::compile(&over, 0).limit(), SEARCH_LIMIT_MAX);
        let mut none = cmd(&["deploy"]);
        none.limit = None;
        assert_eq!(SearchQuery::compile(&none, 0).limit(), SEARCH_LIMIT_DEFAULT);
    }

    #[test]
    fn a_long_running_session_is_still_found_by_an_upper_bound() {
        // Modified today, but holding a line from a month ago: `before:` must not skip it on mtime.
        let query = SearchQuery::compile(
            &{
                let mut c = cmd(&["deploy"]);
                c.before = Some(T_2026_08_20 - 20 * DAY);
                c
            },
            T_2026_08_20,
        );
        assert!(
            query.may_contain(T_2026_08_20),
            "an mtime after `before` proves nothing"
        );
    }

    #[test]
    fn the_ring_driver_can_match_an_event_it_already_holds() {
        // The live path: an event that never touched a file, with the `seq` a file cannot supply.
        let query = SearchQuery::compile(&cmd(&["deploy"]), T_2026_08_20);
        let event = NormalizedEvent::new(
            EventKind::UserMessage,
            serde_json::json!({ "text": "deploy right now" }),
        );
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        let origin = HitOrigin {
            session_id: "s1",
            machine_id: "m1",
            vendor: Vendor::Claude,
            session_name: None,
            cwd: None,
        };
        let hit = matched.into_hit(origin, iso(T_2026_08_20), Some(42));
        assert_eq!(hit.seq, Some(42));
        assert_eq!(hit.author, SearchAuthor::User);
        assert_eq!(hit.excerpt, "deploy right now");
    }

    #[test]
    fn events_with_no_prose_are_never_hits() {
        let query = SearchQuery::compile(&cmd(&[]), T_2026_08_20);
        for kind in [
            EventKind::UsageUpdate,
            EventKind::StateUpdate,
            EventKind::BindingChanged,
            EventKind::ApprovalResolved,
            EventKind::PermissionWithdrawn,
        ] {
            let event = NormalizedEvent::new(kind, serde_json::json!({ "anything": "deploy" }));
            assert!(
                query.match_event(&event, T_2026_08_20).is_none(),
                "{kind:?} carries nothing a person searches for"
            );
        }
    }

    #[test]
    fn a_tool_error_result_is_classified_as_an_error() {
        let query = SearchQuery::compile(&cmd(&["deploy"]), T_2026_08_20);
        let event = NormalizedEvent::new(
            EventKind::ToolResult,
            serde_json::json!({ "toolCallId": "t1", "output": "deploy failed", "isError": true }),
        );
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        assert!(matched.has.contains(&SearchHas::Error));
        assert!(matched.has.contains(&SearchHas::Tool));
    }

    #[test]
    fn an_excerpt_is_a_window_with_the_match_inside_it() {
        let query = SearchQuery::compile(&cmd(&["needle"]), T_2026_08_20);
        let long = format!("{} needle {}", "a".repeat(2000), "b".repeat(2000));
        let event = NormalizedEvent::new(
            EventKind::AssistantText,
            serde_json::json!({ "text": long }),
        );
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        assert!(
            matched.excerpt.chars().count() <= EXCERPT_MAX_CHARS + 2,
            "plus the two ellipses"
        );
        assert!(matched.excerpt.starts_with('…') && matched.excerpt.ends_with('…'));
        let range = &matched.ranges[0];
        let units: Vec<u16> = matched.excerpt.encode_utf16().collect();
        let start = usize::try_from(range.start).expect("offset");
        let len = usize::try_from(range.len).expect("len");
        assert_eq!(
            String::from_utf16_lossy(&units[start..start + len]),
            "needle"
        );
    }

    #[test]
    fn a_match_at_the_end_of_a_long_message_keeps_its_leading_context() {
        let query = SearchQuery::compile(&cmd(&["needle"]), T_2026_08_20);
        let long = format!("{} needle", "a".repeat(2000));
        let event = NormalizedEvent::new(
            EventKind::AssistantText,
            serde_json::json!({ "text": long }),
        );
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        assert!(
            matched.excerpt.ends_with("needle"),
            "no trailing ellipsis when the window reached the end"
        );
        assert!(matched.excerpt.starts_with('…'));
        assert!(matched.excerpt.chars().count() > EXCERPT_LEAD_CHARS);
    }

    #[test]
    fn whitespace_is_collapsed_so_a_phrase_can_cross_a_line_break() {
        let query = SearchQuery::compile(&cmd(&["red pipeline"]), T_2026_08_20);
        let event = NormalizedEvent::new(
            EventKind::AssistantText,
            serde_json::json!({ "text": "the\n   red\n\tpipeline broke" }),
        );
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        assert_eq!(matched.excerpt, "the red pipeline broke");
    }

    #[test]
    fn the_kind_filter_is_independent_of_the_author_filter() {
        let query = SearchQuery::compile(
            &{
                let mut c = cmd(&["deploy"]);
                c.kinds = Some(vec![EventKind::Status]);
                c
            },
            T_2026_08_20,
        );
        let status = NormalizedEvent::new(
            EventKind::Status,
            serde_json::json!({ "phase": "thinking", "detail": "deploy next" }),
        );
        let text = NormalizedEvent::new(
            EventKind::AssistantText,
            serde_json::json!({ "text": "deploy" }),
        );
        assert!(query.match_event(&status, T_2026_08_20).is_some());
        assert!(query.match_event(&text, T_2026_08_20).is_none());
    }

    #[test]
    fn a_path_is_recognised_and_ordinary_prose_is_not() {
        assert!(looks_like_path(
            "see crates/cadre-adapter/src/search.rs for the scan"
        ));
        assert!(looks_like_path(r"open D:\cadre\DESIGN.md"));
        assert!(!looks_like_path("the deploy went fine, e.g. today"));
        assert!(!looks_like_path("no paths here at all"));
    }

    /* -------------------------------------------------------------- *
     * The seeded scan
     * -------------------------------------------------------------- */

    /// A hit from somewhere other than a file — a live session's replay ring, in production.
    fn ring_hit(session_id: &str, ts_ms: i64, score: f64) -> SessionSearchHit {
        SessionSearchHit {
            author: SearchAuthor::User,
            cwd: Some("/w".to_owned()),
            excerpt: "the deploy is wedged".to_owned(),
            has: Vec::new(),
            kind: EventKind::UserMessage,
            machine_id: "m1".to_owned(),
            ranges: vec![SearchRange { len: 6, start: 4 }],
            score,
            seq: Some(7),
            session_id: session_id.to_owned(),
            session_name: Some("live".to_owned()),
            ts: iso(ts_ms),
            vendor: Vendor::Claude,
        }
    }

    /// **The seed shares the one ranking pass, and the one `limit`.**
    ///
    /// This is the whole reason `search_transcripts_from` exists rather than a merge at the call
    /// site: `finish` sorts by score and *then* truncates, so a page filled by the file scan and
    /// concatenated with the ring afterwards would drop a message sent seconds ago in favour of a
    /// worse-scoring line from a transcript. With `limit: 1` the better-scoring seed must be the one
    /// hit that survives — even though the file scan found a match of its own.
    #[test]
    fn a_seeded_hit_is_ranked_against_the_file_hits_rather_than_appended_after_them() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s-file.jsonl",
            &[claude_user(T_2026_08_20, "we should deploy on friday")],
        );
        let targets = vec![target(path, "s-file", T_2026_08_20)];

        let mut command = cmd(&["deploy"]);
        command.limit = Some(1);

        // A seed that scores above anything one occurrence in a file can earn.
        let seed = SearchOutcome {
            hits: vec![ring_hit("s-live", T_2026_08_20, 1_000.0)],
            ..SearchOutcome::default()
        };
        let out = search_transcripts_from(
            seed,
            &targets,
            &command,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );
        assert_eq!(
            out.hits.len(),
            1,
            "the page is one hit wide: {:?}",
            out.hits
        );
        assert_eq!(
            out.hits[0].session_id, "s-live",
            "the ring hit outranked the file hit, so it is the one that survives the cap"
        );
        assert_eq!(
            out.scanned_sessions, 1,
            "the file was still opened and counted"
        );

        // ...and the same call with a low-scoring seed keeps the file hit instead, which is what
        // makes the assertion above about *ranking* rather than about seeds winning by construction.
        let weak = SearchOutcome {
            hits: vec![ring_hit("s-live", T_2026_08_20, 0.001)],
            ..SearchOutcome::default()
        };
        let out = search_transcripts_from(
            weak,
            &targets,
            &command,
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );
        assert_eq!(out.hits.len(), 1);
        assert_eq!(out.hits[0].session_id, "s-file");
    }

    /// A seed that already knows it was cut short does not have that erased by a scan that finished.
    ///
    /// The host sets `truncated` when its own target enumeration gave up — the `LocateTranscript`
    /// cap — and the reply's `truncated` is what the client puts in front of the user. Clearing it
    /// here would turn a partial answer into one that reads as complete.
    #[test]
    fn the_seeds_truncation_survives_a_scan_that_completes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(
            dir.path(),
            "s.jsonl",
            &[claude_user(T_2026_08_20, "deploy")],
        );
        let targets = vec![target(path, "s", T_2026_08_20)];
        let seed = SearchOutcome {
            truncated: true,
            ..SearchOutcome::default()
        };

        let out = search_transcripts_from(
            seed,
            &targets,
            &cmd(&["deploy"]),
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );
        assert_eq!(out.hits.len(), 1, "the scan itself ran to the end");
        assert!(
            out.next_cursor.is_none(),
            "and it stopped at the end of the history, not on a budget"
        );
        assert!(
            out.truncated,
            "but the answer is still incomplete, and the reply has to say so"
        );
    }

    /// A `pr` event is indexed by **repository and number**, and filed under `system`.
    ///
    /// Both halves are decisions rather than consequences, so both are pinned here. The kind is
    /// new, `author_of` and `searchable_text` are exhaustive matches with no wildcard, and this is
    /// the layer that decides what `from:` and a free-text query do with it — the two places a new
    /// event kind silently disappears if nobody looks.
    #[test]
    fn a_pr_is_indexed_by_its_repository_and_number() {
        assert_eq!(author_of(EventKind::Pr), SearchAuthor::System);

        let event = NormalizedEvent::new(
            EventKind::Pr,
            serde_json::json!({
                "number": 1053,
                "repository": "AlayaGear/gear-cadre",
                "url": "https://github.com/AlayaGear/gear-cadre/pull/1053",
            }),
        );
        let (text, complete) = searchable_text(&event);
        assert_eq!(text, "AlayaGear/gear-cadre #1053");
        assert!(
            complete,
            "nothing here is capped, so the text is the whole of it"
        );

        // **The URL is deliberately not in the index.** It contains the repository, so indexing
        // both would return one PR twice for a single query — and it would put a scheme and a host
        // into every hit, which distinguish nothing.
        assert!(
            !text.contains("https://"),
            "the URL must not be indexed; the repository already is: {text}"
        );

        // A thin record is still indexed, and a payload with no fields at all yields no text
        // rather than a panic or a stray `#`.
        let only_number = NormalizedEvent::new(EventKind::Pr, serde_json::json!({ "number": 7 }));
        assert_eq!(searchable_text(&only_number).0, "#7");
        let empty = NormalizedEvent::new(EventKind::Pr, serde_json::json!({}));
        assert_eq!(searchable_text(&empty).0, "");
    }
}
