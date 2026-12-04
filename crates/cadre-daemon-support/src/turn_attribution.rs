//! Who composed a turn, kept where a rebuild from the vendor's transcript can find it again (#1133).
//!
//! # The gap this closes
//!
//! A turn this daemon delivers carries its attribution on **CADRE's** `user_message`: the author
//! (`userId`, `name`), and — when a plugin or an automation sent it rather than a person — the class
//! (`origin`) and the plugin's identity (`pluginOrigin`). Those events live in the session's replay
//! ring, which is memory. The vendor's transcript records the words and nothing about who called
//! CADRE's API, so every reader that rebuilds a conversation **from the transcript** used to lose
//! the attribution:
//!
//! - a **cold rediscovery** — the daemon restarted and the session came back as a mirror, its events
//!   re-derived from the file by the tail;
//! - a **history page** past the replay ring, with the daemon still running — scrolling back far
//!   enough reads the same file;
//! - a **resumed tail** (a terminal binding re-reading an existing transcript).
//!
//! A plugin's turn then came back drawn as the person's own, which is exactly the misreading the
//! plugin-attribution field exists to prevent.
//!
//! # The shape of the fix: the part of CADRE's event the file cannot carry, in `cadre.db`
//!
//! Persisting every CADRE event (the durable-sessions family, #169) is the general answer and is not
//! this. This persists only what a rebuild **cannot** re-derive — the attribution of each turn the
//! daemon delivered — in `cadre.db`, the daemon's own per-account store that already holds the other
//! facts a restart must inherit (`session_meta`, `mirror_title`, `mirror_entry`). The words stay the
//! vendor's: the row carries **hashes** of the text, never the text, so the store holds no prompt
//! content and a rebuild still renders exactly what the transcript says.
//!
//! # How a rebuilt turn is matched back to its row
//!
//! The vendor's record carries no CADRE id, so the join is the same one `Session::attributed`
//! already makes for a terminal's typed turn: **the session and the exact text**. Scoped by vendor
//! and native session id, then by either of two hashes — the words as typed (what the normalizer's
//! `text` is once it has stripped CADRE's own injections back out) and the full string the agent was
//! handed (what `fullText`, or an unstripped `text`, is). Two rows can share a text — a plugin and
//! the person sending the same words — so a rebuilt turn with a timestamp takes the row sent nearest
//! before it, and only within [`MATCH_WINDOW_MS`] after the send (or [`SKEW_BEFORE_MS`] before it);
//! one without a timestamp is attributed only when every candidate says the same thing. A row
//! attributes at most one turn per rebuild, and a tie between rows that disagree attributes none. Anything else is left as the transcript has it: an unattributed
//! turn is the honest fallback, an invented attribution is not.
//!
//! **What this cannot see.** A row is spent per *rebuild* — one tail pass, one history page — because
//! the vendor's record carries nothing CADRE can recognise it by. So the same words typed straight
//! into the vendor's own tool within [`MATCH_WINDOW_MS`] of a delivery, and read on a different
//! history page from that delivery, can borrow its row. Telling those apart needs CADRE's own events
//! persisted (#169), which this is not.
//!
//! **Only an unattributed turn is filled in.** A rebuilt event that already names an author or an
//! origin is never rewritten — the fill is a field supplied on the way past, as `attributed` does,
//! not a rewrite of the log.

use std::collections::{HashMap, VecDeque};

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// How many delivered turns' attributions are remembered.
///
/// A cap is not optional, for [`crate::mirror_title::DEFAULT_MIRROR_TITLE_CAP`]'s reason: a row is
/// written on every delivered turn and nothing else removes one. Eviction is oldest-sent first, so
/// what a full table costs is that the **oldest** turns of a very long history fall back to what the
/// transcript says — the behaviour that predates this table — rather than any newer turn losing its
/// attribution. A row is a few hundred bytes, so the cap bounds the set at a few megabytes.
pub const DEFAULT_TURN_ATTRIBUTION_CAP: usize = 16_384;

/// How far apart a rebuilt turn's own timestamp and the row's send time may be and still match.
///
/// The vendor writes the user record when it accepts the turn, which is moments after the daemon's
/// send returns, so a real match is seconds apart. The window is generous against a slow machine and
/// tight against the case it exists to refuse: the same words typed into the vendor's own CLI an hour
/// later, outside CADRE, which must not inherit a plugin's label.
pub const MATCH_WINDOW_MS: i64 = 10 * 60 * 1000;

/// How far *before* the row's send time a rebuilt turn may be dated and still match.
///
/// The row is stamped as the daemon starts the send, so the vendor's record of the turn is dated at
/// or after it. The allowance is only for two clocks rounding differently; anything earlier is a
/// turn somebody else wrote before this one was sent.
pub const SKEW_BEFORE_MS: i64 = 1_000;

/// The only keys a row may write into a rebuilt `user_message`. Everything else in the stored object
/// is ignored, so a row cannot smuggle a `text` or a `mentions` into an event.
const ATTRIBUTION_KEYS: [&str; 5] = [
    "userId",
    "name",
    "origin",
    "pluginOrigin",
    "replyCommandRunId",
];

/// One delivered turn's attribution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnAttributionRecord {
    /// [`crate::mirror_entry::vendor_key`] of the vendor that ran the turn.
    pub vendor: String,
    /// The vendor's own id for the conversation, which is the one key that survives a restart: a
    /// rediscovered mirror is registered under it, whatever id the session had while CADRE ran it.
    pub native_session_id: String,
    /// [`text_hash`] of the words as typed — the `text` of CADRE's own `user_message`.
    pub text_hash: String,
    /// [`text_hash`] of the full string the agent was handed, injections and all.
    pub sent_hash: String,
    /// When the daemon delivered it, RFC 3339.
    pub sent_at: String,
    /// A JSON object holding some of [`ATTRIBUTION_KEYS`]. Stored as JSON rather than as columns so
    /// a field added to the attribution later needs no migration.
    pub attribution: String,
}

impl TurnAttributionRecord {
    fn attribution_object(&self) -> Option<Map<String, Value>> {
        let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&self.attribution) else {
            return None;
        };
        let kept: Map<String, Value> = object
            .into_iter()
            .filter(|(key, value)| ATTRIBUTION_KEYS.contains(&key.as_str()) && !value.is_null())
            .collect();
        (!kept.is_empty()).then_some(kept)
    }
}

/// The attribution keys of a `user_message` payload this daemon wrote, as a JSON object, or `None`
/// when it carries none of them.
#[must_use]
pub fn attribution_of(data: &Value) -> Option<String> {
    let object = data.as_object()?;
    let kept: Map<String, Value> = ATTRIBUTION_KEYS
        .iter()
        .filter_map(|key| {
            object
                .get(*key)
                .filter(|value| !value.is_null())
                .map(|value| ((*key).to_string(), value.clone()))
        })
        .collect();
    (!kept.is_empty()).then(|| Value::Object(kept).to_string())
}

/// The stable digest a row keys text by. SHA-256, hex: stable across builds, which a std hasher is
/// not, and it keeps prompt content out of the table.
#[must_use]
pub fn text_hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn parse_ms(stamp: &str) -> Option<i64> {
    let (seconds, nanos) = crate::timestamps::parse_rfc3339(stamp)?;
    Some(seconds * 1_000 + i64::from(nanos / 1_000_000))
}

/// Read and write remembered attributions. One row in per delivered turn, every row out at boot.
#[async_trait::async_trait]
pub trait TurnAttributionStore: Send + Sync {
    /// Every remembered row, oldest first.
    ///
    /// # Errors
    ///
    /// Whatever the read failed with. Survivable: an empty set rebuilds turns exactly as they were
    /// rebuilt before this table existed.
    async fn load(&self) -> Result<Vec<TurnAttributionRecord>, TurnAttributionStoreError>;

    /// Append one row, and prune the table to `cap` oldest-first.
    ///
    /// # Errors
    ///
    /// Whatever the write failed with. Survivable: the row is in memory for this daemon's life.
    async fn put(
        &self,
        record: &TurnAttributionRecord,
        cap: usize,
    ) -> Result<(), TurnAttributionStoreError>;
}

/// Why an attribution could not be read or written. Never fatal; see [`TurnAttributionStore`].
#[derive(Debug, thiserror::Error)]
pub enum TurnAttributionStoreError {
    #[error("{0}")]
    Store(String),
}

/// Every remembered attribution, in memory, readable **synchronously** — the tail's events are
/// attributed under the daemon's state lock, where nothing may await. Loaded once at boot.
#[derive(Debug)]
pub struct TurnAttributionSet {
    by_session: HashMap<(String, String), VecDeque<TurnAttributionRecord>>,
    /// Insertion order across every session, so the cap evicts the oldest row globally. A session's
    /// own deque is in the same order, so the evicted row is always at its front.
    order: VecDeque<(String, String)>,
    cap: usize,
}

impl Default for TurnAttributionSet {
    fn default() -> Self {
        Self::with_cap(DEFAULT_TURN_ATTRIBUTION_CAP)
    }
}

impl TurnAttributionSet {
    #[must_use]
    pub fn with_cap(cap: usize) -> Self {
        Self {
            by_session: HashMap::new(),
            order: VecDeque::new(),
            cap,
        }
    }

    /// Hydrate from the table (oldest first), trimming to `cap` if it holds more.
    #[must_use]
    pub fn from_records(records: Vec<TurnAttributionRecord>, cap: usize) -> Self {
        let mut set = Self::with_cap(cap);
        for record in records {
            set.insert(record);
        }
        set
    }

    /// Remember one delivered turn, evicting the oldest row if the set is full.
    pub fn insert(&mut self, record: TurnAttributionRecord) {
        let key = (record.vendor.clone(), record.native_session_id.clone());
        self.by_session
            .entry(key.clone())
            .or_default()
            .push_back(record);
        self.order.push_back(key);
        while self.order.len() > self.cap {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(rows) = self.by_session.get_mut(&oldest) {
                rows.pop_front();
                if rows.is_empty() {
                    self.by_session.remove(&oldest);
                }
            }
        }
    }

    /// The rows for one conversation, cloned, for a reader that has to leave the lock (a history
    /// page is read on a blocking thread).
    #[must_use]
    pub fn for_session(&self, vendor: &str, native_session_id: &str) -> SessionAttributions {
        SessionAttributions {
            rows: self
                .by_session
                .get(&(vendor.to_string(), native_session_id.to_string()))
                .map(|rows| rows.iter().cloned().collect())
                .unwrap_or_default(),
        }
    }

    /// Fill in a rebuilt `user_message`'s attribution from the row that sent it. See the module docs
    /// for the matching rule. Returns whether anything was written.
    ///
    /// `consumed` is the rows this rebuild has already given to an earlier turn: a delivery is one
    /// vendor record, so one row attributes at most one rebuilt turn, and the same words typed again
    /// later — outside CADRE — find no row left to borrow.
    pub fn recover(
        &self,
        vendor: &str,
        native_session_id: &str,
        data: &mut Value,
        occurred_at: Option<&str>,
        consumed: &mut Consumed,
    ) -> bool {
        let Some(rows) = self
            .by_session
            .get(&(vendor.to_string(), native_session_id.to_string()))
        else {
            return false;
        };
        recover_from(rows.iter(), data, occurred_at, consumed)
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.order.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
}

/// The rows one rebuild has already matched. See [`TurnAttributionSet::recover`].
///
/// Counted per key rather than held as a set: two deliveries can be identical in every stored field,
/// and spending one must leave the other available.
#[derive(Clone, Debug, Default)]
pub struct Consumed(HashMap<(String, String, String), usize>);

fn row_key(row: &TurnAttributionRecord) -> (String, String, String) {
    (
        row.sent_at.clone(),
        row.text_hash.clone(),
        row.sent_hash.clone(),
    )
}

/// One conversation's rows, detached from the set. See [`TurnAttributionSet::for_session`].
#[derive(Clone, Debug, Default)]
pub struct SessionAttributions {
    rows: Vec<TurnAttributionRecord>,
}

impl SessionAttributions {
    /// [`TurnAttributionSet::recover`], over this conversation's rows.
    pub fn recover(
        &self,
        data: &mut Value,
        occurred_at: Option<&str>,
        consumed: &mut Consumed,
    ) -> bool {
        recover_from(self.rows.iter(), data, occurred_at, consumed)
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    /// How many rows were detached.
    #[must_use]
    pub fn len(&self) -> usize {
        self.rows.len()
    }

    /// What a cache built from these rows is valid for: the count and the newest row, so a row
    /// added while the cap evicts another (same count) still reads as a change.
    #[must_use]
    pub fn revision(&self) -> (usize, Option<(String, String, String)>) {
        (self.rows.len(), self.rows.last().map(row_key))
    }
}

fn recover_from<'a>(
    rows: impl Iterator<Item = &'a TurnAttributionRecord>,
    data: &mut Value,
    occurred_at: Option<&str>,
    consumed: &mut Consumed,
) -> bool {
    let Some(object) = data.as_object_mut() else {
        return false;
    };
    let mut hashes: Vec<String> = Vec::with_capacity(2);
    for key in ["text", "fullText"] {
        if let Some(text) = object.get(key).and_then(Value::as_str) {
            hashes.push(text_hash(text));
        }
    }
    if hashes.is_empty() {
        return false;
    }
    // A row is still available while fewer of its identical twins have been spent than precede it.
    let mut seen: HashMap<(String, String, String), usize> = HashMap::new();
    let candidates: Vec<&TurnAttributionRecord> = rows
        .filter(|row| hashes.contains(&row.text_hash) || hashes.contains(&row.sent_hash))
        .filter(|row| {
            let key = row_key(row);
            let index = seen.entry(key.clone()).or_insert(0);
            let available = *index >= consumed.0.get(&key).copied().unwrap_or(0);
            *index += 1;
            available
        })
        .collect();
    let chosen = match occurred_at.and_then(parse_ms) {
        Some(at) => {
            // The vendor records a turn when it receives it, which is after the daemon began to send
            // it: a record from before the send is somebody else's turn with the same words.
            let mut near: Vec<(i64, &TurnAttributionRecord)> = candidates
                .iter()
                .filter_map(|row| parse_ms(&row.sent_at).map(|sent| (at - sent, *row)))
                .filter(|(after, _)| (-SKEW_BEFORE_MS..=MATCH_WINDOW_MS).contains(after))
                .map(|(after, row)| (after.abs(), row))
                .collect();
            near.sort_by_key(|(distance, _)| *distance);
            match near.first() {
                // Every row at the nearest distance has to agree: a tie between rows that disagree
                // is not evidence for any of them.
                Some((nearest, first)) => near
                    .iter()
                    .take_while(|(distance, _)| distance == nearest)
                    .all(|(_, row)| row.attribution == first.attribution)
                    .then_some(*first),
                None => None,
            }
        }
        // No time to tell candidates apart by: attribute only when they agree.
        None => match candidates.split_first() {
            Some((first, rest)) if rest.iter().all(|row| row.attribution == first.attribution) => {
                Some(*first)
            }
            _ => None,
        },
    };
    let Some(chosen) = chosen else {
        return false;
    };
    // Spent either way: a turn that already names its author (a live terminal's parked one) is
    // still the record this delivery produced, and leaving the row unspent would let the same words
    // typed again later borrow it.
    *consumed.0.entry(row_key(chosen)).or_insert(0) += 1;
    // Never a rewrite: an event that already says who wrote it, or what caused it, keeps saying so.
    if object.contains_key("userId") || object.contains_key("origin") {
        return false;
    }
    let Some(attribution) = chosen.attribution_object() else {
        return false;
    };
    for (key, value) in attribution {
        object.insert(key, value);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const T: &str = "2026-10-24T10:00:00.000Z";

    #[test]
    fn persisted_timestamps_keep_their_epoch_milliseconds() {
        for (stamp, expected) in [
            ("1969-12-31T23:59:59.999999999Z", Some(-1)),
            ("1970-01-01t00:00:00z", Some(0)),
            ("1970-01-01 00:00:00.123456789123Z", Some(123)),
            ("1970-01-01T00:00:00\u{2212}00:01", Some(60_000)),
            ("2016-12-31T23:59:60.987Z", Some(1_483_228_800_987)),
            ("1970-01-01x00:00:00Z", None),
            ("1970-01-01T00:00:00+00:60", None),
        ] {
            assert_eq!(parse_ms(stamp), expected, "{stamp}");
        }
    }

    fn row(text: &str, sent: &str, sent_at: &str, attribution: &Value) -> TurnAttributionRecord {
        TurnAttributionRecord {
            vendor: "claude".into(),
            native_session_id: "s-1".into(),
            text_hash: text_hash(text),
            sent_hash: text_hash(sent),
            sent_at: sent_at.into(),
            attribution: attribution.to_string(),
        }
    }

    fn plugin() -> Value {
        json!({
            "userId": "u-1", "name": "Ann", "origin": "plugin",
            "pluginOrigin": { "pluginId": "cadre.example", "name": "Example" },
        })
    }

    fn person() -> Value {
        json!({ "userId": "u-1", "name": "Ann" })
    }

    #[test]
    fn a_rebuilt_turn_gets_the_attribution_of_the_row_that_sent_it() {
        let set = TurnAttributionSet::from_records(
            vec![row("run the tests", "run the tests", T, &plugin())],
            8,
        );
        let mut data = json!({ "text": "run the tests" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
        assert_eq!(data["origin"], json!("plugin"));
        assert_eq!(data["pluginOrigin"]["pluginId"], json!("cadre.example"));
        assert_eq!(data["userId"], json!("u-1"));
        assert_eq!(
            data["text"],
            json!("run the tests"),
            "the words stay the vendor's"
        );
    }

    #[test]
    fn the_full_string_the_agent_was_handed_matches_too() {
        let set = TurnAttributionSet::from_records(
            vec![row("hi", "hi\n\n(reply in French)", T, &plugin())],
            8,
        );
        let mut data = json!({ "text": "something the stripper got wrong", "fullText": "hi\n\n(reply in French)" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
        assert_eq!(data["origin"], json!("plugin"));
    }

    #[test]
    fn another_conversation_or_vendor_is_never_consulted() {
        let set = TurnAttributionSet::from_records(
            vec![row("run the tests", "run the tests", T, &plugin())],
            8,
        );
        let mut data = json!({ "text": "run the tests" });
        assert!(!set.recover(
            "claude",
            "s-2",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
        assert!(!set.recover("codex", "s-1", &mut data, Some(T), &mut Consumed::default()));
        assert_eq!(data, json!({ "text": "run the tests" }));
    }

    #[test]
    fn an_already_attributed_event_is_left_alone() {
        let set = TurnAttributionSet::from_records(
            vec![row("run the tests", "run the tests", T, &plugin())],
            8,
        );
        let mut data = json!({ "text": "run the tests", "userId": "u-2", "name": "Bob" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
        assert_eq!(data["userId"], json!("u-2"));
        assert!(data.get("origin").is_none());
    }

    #[test]
    fn the_same_words_far_from_any_send_are_not_attributed() {
        // Typed into the vendor's own CLI an hour later, outside CADRE.
        let set = TurnAttributionSet::from_records(
            vec![row("run the tests", "run the tests", T, &plugin())],
            8,
        );
        let mut data = json!({ "text": "run the tests" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut data,
            Some("2026-10-24T11:00:00.000Z"),
            &mut Consumed::default()
        ));
        assert!(data.get("origin").is_none());
    }

    #[test]
    fn two_sends_of_the_same_words_are_told_apart_by_time() {
        let set = TurnAttributionSet::from_records(
            vec![
                row("go", "go", "2026-10-24T10:00:00.000Z", &plugin()),
                row("go", "go", "2026-10-24T10:05:00.000Z", &person()),
            ],
            8,
        );
        let mut first = json!({ "text": "go" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut first,
            Some("2026-10-24T10:00:01.000Z"),
            &mut Consumed::default()
        ));
        assert_eq!(first["origin"], json!("plugin"));
        let mut second = json!({ "text": "go" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut second,
            Some("2026-10-24T10:05:02.000Z"),
            &mut Consumed::default()
        ));
        assert!(
            second.get("origin").is_none(),
            "the person's own send: {second}"
        );
        assert_eq!(second["userId"], json!("u-1"));

        // Undated and ambiguous: nothing, rather than a guess.
        let mut undated = json!({ "text": "go" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut undated,
            None,
            &mut Consumed::default()
        ));
    }

    #[test]
    fn one_row_attributes_one_rebuilt_turn() {
        // The plugin sent "continue" once; the same words typed into the vendor's CLI a few minutes
        // later, outside CADRE, find the row already spent.
        let set =
            TurnAttributionSet::from_records(vec![row("continue", "continue", T, &plugin())], 8);
        let mut consumed = Consumed::default();
        let mut first = json!({ "text": "continue" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut first,
            Some("2026-10-24T10:00:01.000Z"),
            &mut consumed
        ));
        let mut later = json!({ "text": "continue" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut later,
            Some("2026-10-24T10:04:00.000Z"),
            &mut consumed
        ));
        assert_eq!(later, json!({ "text": "continue" }));
    }

    #[test]
    fn a_turn_dated_before_the_send_is_somebody_elses() {
        let set = TurnAttributionSet::from_records(
            vec![row(
                "continue",
                "continue",
                "2026-10-24T10:02:00.000Z",
                &plugin(),
            )],
            8,
        );
        let mut typed_earlier = json!({ "text": "continue" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut typed_earlier,
            Some("2026-10-24T10:00:00.000Z"),
            &mut Consumed::default()
        ));
        let mut just_after = json!({ "text": "continue" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut just_after,
            Some("2026-10-24T10:02:00.500Z"),
            &mut Consumed::default()
        ));
    }

    #[test]
    fn a_tie_between_rows_that_disagree_attributes_nothing() {
        let set = TurnAttributionSet::from_records(
            vec![row("go", "go", T, &plugin()), row("go", "go", T, &person())],
            8,
        );
        let mut data = json!({ "text": "go" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
    }

    #[test]
    fn every_row_at_the_nearest_distance_has_to_agree() {
        let set = TurnAttributionSet::from_records(
            vec![
                row("go", "go", T, &plugin()),
                row("go", "go", T, &plugin()),
                row("go", "go", T, &person()),
            ],
            8,
        );
        let mut data = json!({ "text": "go" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
    }

    #[test]
    fn two_identical_deliveries_attribute_two_turns() {
        let set = TurnAttributionSet::from_records(
            vec![row("go", "go", T, &plugin()), row("go", "go", T, &plugin())],
            8,
        );
        let mut consumed = Consumed::default();
        for n in 0..2 {
            let mut data = json!({ "text": "go" });
            assert!(
                set.recover("claude", "s-1", &mut data, Some(T), &mut consumed),
                "delivery {n}"
            );
        }
        let mut third = json!({ "text": "go" });
        assert!(!set.recover("claude", "s-1", &mut third, Some(T), &mut consumed));
    }

    #[test]
    fn a_turn_that_already_names_its_author_still_spends_its_row() {
        let set = TurnAttributionSet::from_records(vec![row("go", "go", T, &person())], 8);
        let mut consumed = Consumed::default();
        let mut parked = json!({ "text": "go", "userId": "u-1", "name": "Ann" });
        assert!(!set.recover("claude", "s-1", &mut parked, Some(T), &mut consumed));
        let mut typed_later = json!({ "text": "go" });
        assert!(!set.recover(
            "claude",
            "s-1",
            &mut typed_later,
            Some("2026-10-24T10:01:00.000Z"),
            &mut consumed
        ));
        assert_eq!(typed_later, json!({ "text": "go" }));
    }

    #[test]
    fn a_row_cannot_write_anything_but_attribution() {
        let set = TurnAttributionSet::from_records(
            vec![row(
                "x",
                "x",
                T,
                &json!({ "origin": "plugin", "text": "forged", "mentions": [1] }),
            )],
            8,
        );
        let mut data = json!({ "text": "x" });
        assert!(set.recover(
            "claude",
            "s-1",
            &mut data,
            Some(T),
            &mut Consumed::default()
        ));
        assert_eq!(data, json!({ "text": "x", "origin": "plugin" }));
    }

    #[test]
    fn the_cap_evicts_the_oldest_row() {
        let mut set = TurnAttributionSet::with_cap(2);
        set.insert(row("a", "a", T, &plugin()));
        set.insert(row("b", "b", T, &plugin()));
        set.insert(row("c", "c", T, &plugin()));
        assert_eq!(set.len(), 2);
        let mut a = json!({ "text": "a" });
        assert!(
            !set.recover("claude", "s-1", &mut a, Some(T), &mut Consumed::default()),
            "evicted"
        );
        let mut c = json!({ "text": "c" });
        assert!(set.recover("claude", "s-1", &mut c, Some(T), &mut Consumed::default()));
    }

    #[test]
    fn attribution_of_keeps_only_the_attribution_keys() {
        let data = json!({ "userId": "u-1", "name": "Ann", "text": "hi", "origin": "plugin", "pluginOrigin": null });
        let kept: Value = serde_json::from_str(&attribution_of(&data).unwrap()).unwrap();
        assert_eq!(
            kept,
            json!({ "userId": "u-1", "name": "Ann", "origin": "plugin" })
        );
        assert_eq!(attribution_of(&json!({ "text": "hi" })), None);
    }
}
