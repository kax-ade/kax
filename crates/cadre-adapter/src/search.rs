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
use crate::codex_tail::normalize_codex_rollout;
use crate::mirror::transcript::TranscriptNormalizeOptions;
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
        Self { max_sessions: 500, max_bytes: 64 * 1024 * 1024, deadline: Duration::from_secs(3) }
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
            terms: cmd
                .terms
                .iter()
                .take(SEARCH_TERMS_MAX)
                .map(|t| lower_chars(&t.chars().take(SEARCH_TERM_CHARS_MAX).collect::<String>()))
                .filter(|t| !t.is_empty())
                .collect(),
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
    pub fn match_event(&self, event: &NormalizedEvent, ts_ms: i64) -> Option<EventMatch> {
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

        let text = searchable_text(event);
        let text = collapse_whitespace(&text);
        if text.is_empty() {
            return None;
        }
        let has = classify_has(event, &text);
        if let Some(wanted) = &self.has {
            if !wanted.iter().all(|w| has.contains(w)) {
                return None;
            }
        }

        let chars: Vec<char> = text.chars().take(MATCH_MAX_CHARS).collect();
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

        let anchor = spans.first().map_or(0, |(start, _)| *start);
        let (excerpt, ranges) = excerpt_around(&chars, anchor, &spans);
        let score = self.score(&author, spans.len(), ts_ms);
        Some(EventMatch { kind: event.kind, author, has, excerpt, ranges, score })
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
        let age_days = f64::from(u32::try_from((self.now_ms - ts_ms).max(0) / 86_400_000).unwrap_or(u32::MAX));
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
    pub fn into_hit(self, origin: HitOrigin<'_>, ts: Timestamp, seq: Option<i64>) -> SessionSearchHit {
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
        self.hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.ts.cmp(&a.ts))
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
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
/// `"<targetIndex>:<lineIndex>:<eventIndex>:<sessionId>"`, and opaque to the client by contract.
/// Three positions and an identity, each earning its place:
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
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Cursor {
    target: usize,
    line: usize,
    event: usize,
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
        let Some(raw) = raw else { return Self::default() };
        // `splitn(4, ..)` rather than `split`, so a session id containing a colon lands in the
        // final field whole instead of being cut in half.
        let mut parts = raw.splitn(4, ':');
        let target = parts.next().unwrap_or_default();
        let Ok(target) = target.parse::<usize>() else { return Self::default() };
        Self {
            target,
            line: parts.next().and_then(|p| p.parse().ok()).unwrap_or(0),
            event: parts.next().and_then(|p| p.parse().ok()).unwrap_or(0),
            session: parts.next().unwrap_or_default().to_owned(),
        }
    }

    fn encode(&self) -> String {
        format!("{}:{}:{}:{}", self.target, self.line, self.event, self.session)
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
    fn resume(&self, targets: &[SearchTarget]) -> (usize, usize, usize) {
        if self.session.is_empty() {
            return (self.target, self.line, self.event);
        }
        if targets.get(self.target).is_some_and(|t| t.session_id == self.session) {
            return (self.target, self.line, self.event);
        }
        match targets.iter().position(|t| t.session_id == self.session) {
            Some(moved) => (moved, self.line, self.event),
            None => (self.target, 0, 0),
        }
    }
}

/// Order targets the way the cursor assumes: newest first, session id breaking ties.
///
/// Exposed so the host sorts the *same* list it hands in — a cursor issued against one order and
/// resumed against another silently skips or repeats a session.
pub fn order_targets(targets: &mut [SearchTarget]) {
    targets.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then_with(|| a.session_id.cmp(&b.session_id)));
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
    let wanted: Option<Vec<&str>> =
        cmd.session_ids.as_ref().map(|ids| ids.iter().map(String::as_str).collect());
    // Unknown-record reporting is off: a search is a read-only sweep over files another subsystem
    // already tails, so warning here would double every mirror warning and say nothing new.
    let opts = TranscriptNormalizeOptions::raw(false);

    let mut out = seed;
    // (target, line, event) — the session id is stamped on at encode time, from the list itself.
    let mut stopped_at: Option<(usize, usize, usize)> = None;
    let (resume_target, resume_line, resume_event) = resume.resume(targets);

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
            stopped_at = Some((index, 0, 0));
            break;
        }

        let skip = if index == resume_target {
            Skip { events: resume_event, lines: resume_line }
        } else {
            Skip::default()
        };
        let scan = scan_target(target, &query, &opts, budget, start, skip, &mut out);
        if let ScanStop::Stopped { next_line, next_event } = scan {
            stopped_at = Some((index, next_line, next_event));
            break;
        }
        if out.hits.len() >= query.limit {
            // The quota was filled by the last line of the file, so this target is exhausted and
            // the resume belongs at the next one.
            stopped_at = Some((index + 1, 0, 0));
            break;
        }
    }

    if let Some((target, line, event)) = stopped_at {
        out.truncated = true;
        out.next_cursor = Some(
            Cursor {
                target,
                line,
                event,
                session: targets.get(target).map(|t| t.session_id.clone()).unwrap_or_default(),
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
    /// `next_line` is the count of lines a resume must skip and `next_event` the count of events
    /// within the line *after* those, which is why this carries two numbers rather than a bool. A
    /// byte ceiling trips before its line is read at all (`next_event` 0); the hit limit trips
    /// between two events of one line, and that line must be re-read with those events skipped.
    /// Off by one in either field is a page boundary that silently drops or repeats a message.
    Stopped { next_line: usize, next_event: usize },
}

/// How far into one target a resumed scan has already been.
#[derive(Clone, Copy, Debug, Default)]
struct Skip {
    lines: usize,
    events: usize,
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
    let Skip { lines: skip_lines, events: skip_events } = skip;
    // Gemini has no transcript normalizer in this crate — there is no mirror for that vendor yet —
    // so its sessions are absent from a search rather than searched with the wrong reader. Returned
    // before the open so nothing is counted as scanned: `scannedSessions` claims to report reads.
    if target.vendor == Vendor::Gemini {
        return ScanStop::Finished;
    }
    let Ok(file) = File::open(&target.path) else {
        // A transcript that vanished between enumeration and scan is not an error the user can act
        // on — the session simply has nothing to search. It is not counted as scanned either,
        // because `scannedSessions` claims to report what was actually read.
        return ScanStop::Finished;
    };
    out.scanned_sessions += 1;

    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut raw: Vec<u8> = Vec::new();
    let mut index = 0usize;

    loop {
        raw.clear();
        let read = match read_line_capped(&mut reader, &mut raw) {
            Ok(0) => return ScanStop::Finished,
            Ok(read) => read,
            // An unreadable transcript stops that file rather than the sweep: the lines before the
            // bad point were still legitimately searched.
            Err(_) => return ScanStop::Finished,
        };
        out.scanned_bytes += i64::try_from(read).unwrap_or(0);
        index += 1;

        if index <= skip_lines {
            continue;
        }

        // Checked per line rather than per file: one 400 MB transcript would otherwise blow both
        // ceilings on its own while reporting neither.
        //
        // `index > skip_lines + 1` is what guarantees forward progress, and it is load-bearing
        // rather than defensive. A ceiling is charged before its line is searched, and a resume
        // re-reads the skipped prefix from the top (there is no seek into a line-numbered file), so
        // a transcript larger than `max_bytes` would spend the whole ceiling getting back to where
        // it left off and hand back the very cursor it was given — a client paging that reply
        // would loop forever without advancing. Searching one line unconditionally overshoots the
        // budget by a line and always moves.
        if index > skip_lines + 1
            && (u64::try_from(out.scanned_bytes).unwrap_or(u64::MAX) >= budget.max_bytes
                || start.elapsed() >= budget.deadline)
        {
            // This line was read but not searched, so the resume must not skip it. Its bytes were
            // already charged to the budget; paying for them twice is the cheaper error.
            return ScanStop::Stopped { next_line: index - 1, next_event: 0 };
        }

        // Lossy rather than a hard stop: the vendor writes UTF-8 JSON, so a bad byte means a
        // corrupt or half-written line, and skipping that one line (the replacement char will fail
        // the JSON parse below) beats abandoning every later line in the file.
        let text = String::from_utf8_lossy(&raw);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else { continue };

        // The date filter runs before the normalizer, and that ordering is the cheapest win in the
        // file: an out-of-window line costs one JSON parse instead of a parse plus a normalize plus
        // a text extraction plus a scan. Both vendors put the instant at the top level.
        let (ts_ms, ts_iso) = timestamp_of(&record, target.modified_ms);
        if !query.in_window(ts_ms) {
            continue;
        }

        let events = match target.vendor {
            // Claude's normalizer takes the parsed record, so the parse above is reused.
            Vendor::Claude => normalize_claude_transcript_record(&record, trimmed, opts),
            // Codex's takes the raw line and parses it again. One redundant parse per in-window
            // Codex line, accepted rather than fixed by widening that function's signature for one
            // caller: the date filter above has already thrown away most lines by this point.
            Vendor::Codex => normalize_codex_rollout(trimmed, opts),
            // Unreachable: the guard at the top of this function returned already.
            Vendor::Gemini => Vec::new(),
        };

        // One line, several events — a Claude assistant record is one line per turn and carries a
        // content block per part. The quota is therefore checked *between* events, not after the
        // line: filling it half way through and resuming at the next line would drop the rest of
        // this record's matches, and there would be nothing in the reply to say so.
        let already = if index == skip_lines + 1 { skip_events } else { 0 };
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
                return ScanStop::Stopped { next_line: index - 1, next_event: offset };
            }
            if let Some(matched) = query.match_event(event, ts_ms) {
                out.hits.push(matched.into_hit(
                    target.origin(),
                    ts_iso.clone(),
                    // A file line number is not a stream position. See `SessionSearchHit.seq`.
                    None,
                ));
                if out.hits.len() >= query.limit {
                    // Back to *this* line, past the events already returned. `index - 1` because
                    // `next_line` counts lines to skip and this line must be read again.
                    return ScanStop::Stopped { next_line: index - 1, next_event: offset + 1 };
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
fn read_line_capped(reader: &mut impl BufRead, out: &mut Vec<u8>) -> std::io::Result<usize> {
    read_line_capped_to(reader, out, MAX_LINE_BYTES)
}

/// [`read_line_capped`] with the ceiling named, so a test can exercise the boundary without
/// writing a sixteen-megabyte fixture to prove a comparison.
fn read_line_capped_to(
    reader: &mut impl BufRead,
    out: &mut Vec<u8>,
    cap: u64,
) -> std::io::Result<usize> {
    let held = (&mut *reader).take(cap).read_until(b'\n', out)?;
    if held == 0 || out.last() == Some(&b'\n') {
        return Ok(held);
    }
    // Over the cap: walk to the end of the line without retaining it, so the next iteration starts
    // on a record boundary instead of mid-JSON.
    let mut skipped = 0usize;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(held.saturating_add(skipped));
        }
        match buf.iter().position(|byte| *byte == b'\n') {
            Some(at) => {
                reader.consume(at + 1);
                return Ok(held.saturating_add(skipped).saturating_add(at).saturating_add(1));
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
        if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(raw) {
            return (parsed.timestamp_millis(), raw.to_owned());
        }
    }
    (fallback_ms, iso_of(fallback_ms))
}

/// Epoch ms as RFC 3339 in UTC, for a line whose own timestamp is missing or unparseable.
fn iso_of(ms: i64) -> Timestamp {
    chrono::DateTime::from_timestamp_millis(ms).map_or_else(
        || "1970-01-01T00:00:00.000Z".to_owned(),
        |dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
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
        EventKind::PermissionRequest
        | EventKind::Status
        | EventKind::Error
        | EventKind::TranscriptLine
        | EventKind::ApprovalResolved
        | EventKind::PermissionWithdrawn
        | EventKind::BindingChanged
        | EventKind::UsageUpdate
        | EventKind::StateUpdate => SearchAuthor::System,
    }
}

/// The text a person would recognise, per kind.
///
/// Targeted extraction rather than a recursive walk of `data`, because a walk would match ids,
/// hashes and base64 — a search for `abc` hitting a `toolCallId` is worse than no result. The kinds
/// that return nothing return nothing deliberately: a usage counter or a binding change carries no
/// prose, and indexing its field names would only add noise a user cannot act on.
fn searchable_text(event: &NormalizedEvent) -> String {
    let data = &event.data;
    match event.kind {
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
            collect_strings(data.get("input"), &mut text, 0);
            text
        }
        EventKind::ToolResult => str_field(data, "output").unwrap_or_default(),
        EventKind::PermissionRequest => {
            let mut text = str_field(data, "tool").unwrap_or_default();
            collect_strings(data.get("input"), &mut text, 0);
            text
        }
        // Only present under `raw_unknown_lines`, which this scan turns off — kept for the ring
        // driver, whose events come from a session that may have it on.
        EventKind::TranscriptLine => str_field(data, "raw").unwrap_or_default(),
        EventKind::ApprovalResolved
        | EventKind::PermissionWithdrawn
        | EventKind::BindingChanged
        | EventKind::UsageUpdate
        | EventKind::StateUpdate => String::new(),
    }
}

fn str_field(data: &Value, key: &str) -> Option<String> {
    data.get(key).and_then(Value::as_str).map(str::to_owned).filter(|s| !s.is_empty())
}

/// Append every string leaf of a tool input, depth- and size-bounded.
///
/// Keys are skipped, values are kept: a `Bash` call's `command` is what a person remembers, and its
/// key name is not. The bounds exist because a tool input can nest arbitrarily (an `MultiEdit` with
/// a hundred hunks) and one runaway payload should not turn a per-line cost into a per-file one.
fn collect_strings(value: Option<&Value>, out: &mut String, depth: usize) {
    const MAX_DEPTH: usize = 6;
    const MAX_CHARS: usize = 8 * 1024;
    if depth > MAX_DEPTH || out.len() >= MAX_CHARS {
        return;
    }
    match value {
        Some(Value::String(s)) => {
            out.push(' ');
            out.push_str(s);
        }
        Some(Value::Array(items)) => {
            for item in items {
                collect_strings(Some(item), out, depth + 1);
            }
        }
        Some(Value::Object(map)) => {
            for item in map.values() {
                collect_strings(Some(item), out, depth + 1);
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
    if event.kind == EventKind::Error
        || event.data.get("isError") == Some(&Value::Bool(true))
    {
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
        let token = token.trim_matches(|c: char| !c.is_alphanumeric() && c != '/' && c != '\\' && c != '.');
        let Some(last) = token.rsplit(['/', '\\']).next() else { return false };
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
    fn an_over_long_line_is_skipped_whole_and_charged_in_full() {
        // Eight bytes stands in for MAX_LINE_BYTES: the assertion is about the behaviour at the
        // boundary, and a sixteen-megabyte fixture would only make the same comparison slower.
        // Without a cap the first read would retain the whole line, which is the ceiling breach.
        let data = b"0123456789abcdef\nshort\n";
        let mut reader = BufReader::new(&data[..]);
        let mut out = Vec::new();

        let read = read_line_capped_to(&mut reader, &mut out, 8).expect("first line");
        assert_eq!(read, 17, "the bytes came off the disk, so the budget is charged for all of them");
        assert_eq!(out.len(), 8, "only the cap is held in memory");

        // And the next read starts on a record boundary rather than mid-line.
        out.clear();
        let read = read_line_capped_to(&mut reader, &mut out, 8).expect("second line");
        assert_eq!(read, 6);
        assert_eq!(out, b"short\n");

        out.clear();
        assert_eq!(read_line_capped_to(&mut reader, &mut out, 8).expect("eof"), 0);

        // A last line of exactly the cap, with no trailing newline, is *not* a casualty of the cap:
        // it is held whole, so the caller searches it like any other. Only a line that actually
        // exceeds the cap loses its tail.
        let exact = b"01234567";
        let mut reader = BufReader::new(&exact[..]);
        out.clear();
        assert_eq!(read_line_capped_to(&mut reader, &mut out, 8).expect("exact"), 8);
        assert_eq!(out, exact, "a complete line at the boundary is complete");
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
        assert_eq!(phrase.hits.len(), 1, "the phrase matches word order, not just presence");
        // The same two words as separate terms match both lines.
        assert_eq!(run(&targets, &cmd(&["red", "pipeline"])).hits.len(), 2);
    }

    #[test]
    fn matching_ignores_case_on_both_sides() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, "Deploy the PIPELINE")]);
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
                claude_tool_call(T_2026_08_20 + 2, "Bash", serde_json::json!({ "command": "deploy.sh" })),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];

        assert_eq!(run(&targets, &cmd(&["deploy"])).hits.len(), 3, "unfiltered sees all three");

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
        assert_eq!(hits.len(), 1, "`after` includes its instant and `before` excludes it");
        assert!(hits[0].excerpt.contains("twentieth"));
    }

    #[test]
    fn a_session_older_than_the_lower_bound_is_never_opened() {
        let dir = tempfile::tempdir().expect("tempdir");
        let stale = write_claude(dir.path(), "old.jsonl", &[claude_user(T_2026_08_20 - 30 * DAY, "deploy")]);
        let fresh = write_claude(dir.path(), "new.jsonl", &[claude_user(T_2026_08_20, "deploy")]);
        let mut targets =
            vec![target(stale, "old", T_2026_08_20 - 30 * DAY), target(fresh, "new", T_2026_08_20)];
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
        let fence = format!("```rust\nfn x() {{}}\n```\n{} deploy now", "filler ".repeat(80));
        let path = write_claude(
            dir.path(),
            "s1.jsonl",
            &[
                claude_assistant(T_2026_08_20, &fence),
                claude_user(T_2026_08_20 + 1, "deploy see crates/cadre-adapter/src/search.rs"),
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
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, "🚀🚀 deploy now")]);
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
        assert_eq!(String::from_utf16_lossy(&units[start..start + len]), "deploy");
    }

    #[test]
    fn overlapping_terms_merge_into_one_range() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, "deployment day")]);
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
        assert!(hits[0].ranges.is_empty(), "nothing was matched, so nothing is highlighted");
    }

    #[test]
    fn the_limit_truncates_and_the_cursor_resumes_without_repeating() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> =
            (0..10).map(|i| claude_user(T_2026_08_20 + i, &format!("deploy number {i}"))).collect();
        let path = write_claude(dir.path(), "s1.jsonl", &lines);
        let targets = vec![target(path, "s1", T_2026_08_20)];

        let mut first = cmd(&["deploy"]);
        first.limit = Some(4);
        let page = run(&targets, &first);
        assert_eq!(page.hits.len(), 4);
        assert!(page.truncated, "a scan stopped by a budget says so");
        let cursor = page.next_cursor.clone().expect("a truncated scan offers a resume point");

        let mut second = cmd(&["deploy"]);
        second.limit = Some(20);
        second.cursor = Some(cursor);
        let rest = run(&targets, &second);
        assert_eq!(rest.hits.len(), 6, "the resume picks up after the four already returned");
        assert!(!rest.truncated);
        assert!(rest.next_cursor.is_none());

        let seen: std::collections::BTreeSet<&str> =
            page.hits.iter().chain(rest.hits.iter()).map(|h| h.excerpt.as_str()).collect();
        assert_eq!(seen.len(), 10, "the two pages together cover the history exactly once");
    }

    #[test]
    fn a_full_scan_is_not_truncated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, "deploy")]);
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let outcome = run(&targets, &cmd(&["deploy"]));
        assert!(!outcome.truncated);
        assert!(outcome.next_cursor.is_none());
        assert_eq!(outcome.scanned_sessions, 1);
        assert!(outcome.scanned_bytes > 0, "the cost of the answer is reported");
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

        let budget = SearchBudget { max_sessions: 2, ..SearchBudget::default() };
        let outcome = search_transcripts(&targets, &cmd(&["deploy"]), &budget, T_2026_08_20 + DAY);
        assert_eq!(outcome.scanned_sessions, 2);
        assert_eq!(outcome.hits.len(), 2);
        assert!(outcome.truncated);
        assert_eq!(
            outcome.next_cursor.as_deref(),
            Some("2:0:0:s2"),
            "resume at the third target, named as well as numbered"
        );
    }

    #[test]
    fn the_newest_sessions_are_the_ones_a_truncated_scan_covered() {
        let dir = tempfile::tempdir().expect("tempdir");
        let old = write_claude(dir.path(), "old.jsonl", &[claude_user(T_2026_08_20 - 10 * DAY, "deploy")]);
        let new = write_claude(dir.path(), "new.jsonl", &[claude_user(T_2026_08_20, "deploy")]);
        // Handed in oldest-first on purpose: `order_targets` is what the cursor contract rests on.
        let mut targets =
            vec![target(old, "old", T_2026_08_20 - 10 * DAY), target(new, "new", T_2026_08_20)];
        order_targets(&mut targets);
        assert_eq!(targets[0].session_id, "new");

        let budget = SearchBudget { max_sessions: 1, ..SearchBudget::default() };
        let outcome = search_transcripts(&targets, &cmd(&["deploy"]), &budget, T_2026_08_20 + DAY);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].session_id, "new");
    }

    #[test]
    fn the_session_filter_narrows_to_the_named_sessions() {
        let dir = tempfile::tempdir().expect("tempdir");
        let a = write_claude(dir.path(), "a.jsonl", &[claude_user(T_2026_08_20, "deploy from a")]);
        let b = write_claude(dir.path(), "b.jsonl", &[claude_user(T_2026_08_20, "deploy from b")]);
        let mut targets = vec![target(a, "a", T_2026_08_20), target(b, "b", T_2026_08_20)];
        order_targets(&mut targets);

        let mut only_b = cmd(&["deploy"]);
        only_b.session_ids = Some(vec!["b".to_owned()]);
        let outcome = run(&targets, &only_b);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].session_id, "b");
        assert_eq!(outcome.scanned_sessions, 1, "the other session is not even opened");
    }

    #[test]
    fn the_human_turn_is_searched_and_its_injected_context_is_not() {
        let dir = tempfile::tempdir().expect("tempdir");
        let injected = "<system-reminder>the deployment secret is hunter2</system-reminder>\nwhat broke?";
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, injected)]);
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
                claude_tool_call(T_2026_08_20, "Bash", serde_json::json!({ "command": "deploy" })),
                claude_user(T_2026_08_20 + 1, "deploy"),
                claude_assistant(T_2026_08_20 + 2, "deploy"),
            ],
        );
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hits = run(&targets, &cmd(&["deploy"])).hits;
        assert_eq!(hits.len(), 3);
        let order: Vec<SearchAuthor> = hits.iter().map(|h| h.author.clone()).collect();
        assert_eq!(order, vec![SearchAuthor::User, SearchAuthor::Agent, SearchAuthor::Tool]);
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
        let path = write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, "deploy")]);
        let targets = vec![target(path, "s1", T_2026_08_20)];
        let hit = run(&targets, &cmd(&["deploy"])).hits.remove(0);
        assert_eq!(hit.session_id, "s1");
        assert_eq!(hit.machine_id, "m1");
        assert_eq!(hit.vendor, Vendor::Claude);
        assert_eq!(hit.session_name.as_deref(), Some("name-s1"));
        assert_eq!(hit.cwd.as_deref(), Some("/w"));
        assert_eq!(hit.ts, iso(T_2026_08_20), "the vendor's own timestamp, echoed verbatim");
        assert!(hit.seq.is_none(), "a file line number is not a stream position");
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
        let budget = SearchBudget { max_bytes: 1, ..SearchBudget::default() };

        let mut seen = Vec::new();
        let mut cursor: Option<String> = None;
        for step in 0..3 {
            let mut command = cmd(&["deploy"]);
            command.cursor = cursor.clone();
            let out = search_transcripts(&targets, &command, &budget, T_2026_08_20 + DAY);
            assert_eq!(out.hits.len(), 1, "step {step} searched exactly the one line it paid for");
            let next = out.next_cursor.clone().expect("a truncated scan carries a resume point");
            assert_ne!(
                Some(&next),
                cursor.as_ref(),
                "step {step} handed back the cursor it was given, so a paging client would loop"
            );
            seen.push(out.hits[0].excerpt.clone());
            cursor = Some(next);
        }
        assert_eq!(seen, vec!["deploy one", "deploy two", "deploy three"], "each page moved on");

        // And the paging terminates rather than running on: the fourth call reaches the end of the
        // file, so it reports neither a truncation nor a cursor.
        let mut last = cmd(&["deploy"]);
        last.cursor = cursor;
        let out = search_transcripts(&targets, &last, &budget, T_2026_08_20 + DAY);
        assert_eq!(out.hits.len(), 1, "the fourth line");
        assert_eq!(out.hits[0].excerpt, "deploy four");
        assert!(!out.truncated, "the scan ended at the end of the history");
        assert!(out.next_cursor.is_none(), "so there is nothing to resume from");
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
        let cursor = page_one.next_cursor.clone().expect("a resume point inside the line");
        assert_eq!(cursor, "0:0:2:s1", "same line, two of its events already returned");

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
                &[claude_user(T_2026_08_20, "deploy one"), claude_user(T_2026_08_20, "deploy two")],
            ),
            "s1",
            T_2026_08_20,
        );
        let s2 = target(
            write_claude(dir.path(), "s2.jsonl", &[claude_user(T_2026_08_20 - DAY, "deploy far")]),
            "s2",
            T_2026_08_20 - DAY,
        );

        let mut first = cmd(&["deploy"]);
        first.limit = Some(1);
        let page_one = run(&[s1.clone(), s2.clone()], &first);
        assert_eq!(page_one.hits.len(), 1);
        assert_eq!(page_one.hits[0].session_id, "s1");
        let cursor = page_one.next_cursor.clone().expect("a resume point");
        assert_eq!(cursor, "0:0:1:s1", "it stopped inside `s1`, one event in");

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
                write_claude(dir.path(), "s1.jsonl", &[claude_user(T_2026_08_20, "deploy one")]),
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
            write_claude(dir.path(), "s0.jsonl", &[claude_user(T_2026_08_20 + DAY, "deploy zero")]),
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
        let at = |target, line, event, session: &str| Cursor {
            target,
            line,
            event,
            session: session.to_owned(),
        };
        assert_eq!(Cursor::parse(None), at(0, 0, 0, ""));
        assert_eq!(Cursor::parse(Some("garbage")), at(0, 0, 0, ""));
        assert_eq!(Cursor::parse(Some("x:y")), at(0, 0, 0, ""));
        // A cursor from a build that had only two fields still resumes at the right line.
        assert_eq!(Cursor::parse(Some("3:17")), at(3, 17, 0, ""));
        assert_eq!(Cursor::parse(Some("3:17:2:s-1")), at(3, 17, 2, "s-1"));
        // A session id with a colon in it survives, because the last field is not split.
        assert_eq!(Cursor::parse(Some("1:2:3:a:b")), at(1, 2, 3, "a:b"));
        assert_eq!(at(1, 2, 3, "a:b").encode(), "1:2:3:a:b");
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
        assert!(query.may_contain(T_2026_08_20), "an mtime after `before` proves nothing");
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
        let event = NormalizedEvent::new(EventKind::AssistantText, serde_json::json!({ "text": long }));
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        assert!(matched.excerpt.chars().count() <= EXCERPT_MAX_CHARS + 2, "plus the two ellipses");
        assert!(matched.excerpt.starts_with('…') && matched.excerpt.ends_with('…'));
        let range = &matched.ranges[0];
        let units: Vec<u16> = matched.excerpt.encode_utf16().collect();
        let start = usize::try_from(range.start).expect("offset");
        let len = usize::try_from(range.len).expect("len");
        assert_eq!(String::from_utf16_lossy(&units[start..start + len]), "needle");
    }

    #[test]
    fn a_match_at_the_end_of_a_long_message_keeps_its_leading_context() {
        let query = SearchQuery::compile(&cmd(&["needle"]), T_2026_08_20);
        let long = format!("{} needle", "a".repeat(2000));
        let event = NormalizedEvent::new(EventKind::AssistantText, serde_json::json!({ "text": long }));
        let matched = query.match_event(&event, T_2026_08_20).expect("a hit");
        assert!(matched.excerpt.ends_with("needle"), "no trailing ellipsis when the window reached the end");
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
        let text = NormalizedEvent::new(EventKind::AssistantText, serde_json::json!({ "text": "deploy" }));
        assert!(query.match_event(&status, T_2026_08_20).is_some());
        assert!(query.match_event(&text, T_2026_08_20).is_none());
    }

    #[test]
    fn a_path_is_recognised_and_ordinary_prose_is_not() {
        assert!(looks_like_path("see crates/cadre-adapter/src/search.rs for the scan"));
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
        let out = search_transcripts_from(seed, &targets, &command, &SearchBudget::default(), T_2026_08_20 + DAY);
        assert_eq!(out.hits.len(), 1, "the page is one hit wide: {:?}", out.hits);
        assert_eq!(
            out.hits[0].session_id, "s-live",
            "the ring hit outranked the file hit, so it is the one that survives the cap"
        );
        assert_eq!(out.scanned_sessions, 1, "the file was still opened and counted");

        // ...and the same call with a low-scoring seed keeps the file hit instead, which is what
        // makes the assertion above about *ranking* rather than about seeds winning by construction.
        let weak = SearchOutcome {
            hits: vec![ring_hit("s-live", T_2026_08_20, 0.001)],
            ..SearchOutcome::default()
        };
        let out = search_transcripts_from(weak, &targets, &command, &SearchBudget::default(), T_2026_08_20 + DAY);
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
        let path = write_claude(dir.path(), "s.jsonl", &[claude_user(T_2026_08_20, "deploy")]);
        let targets = vec![target(path, "s", T_2026_08_20)];
        let seed = SearchOutcome { truncated: true, ..SearchOutcome::default() };

        let out = search_transcripts_from(
            seed,
            &targets,
            &cmd(&["deploy"]),
            &SearchBudget::default(),
            T_2026_08_20 + DAY,
        );
        assert_eq!(out.hits.len(), 1, "the scan itself ran to the end");
        assert!(out.next_cursor.is_none(), "and it stopped at the end of the history, not on a budget");
        assert!(out.truncated, "but the answer is still incomplete, and the reply has to say so");
    }
}
