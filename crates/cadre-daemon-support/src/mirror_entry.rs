//! What `locate` read out of a transcript, kept across restarts.
//!
//! [`crate::mirror_title`] persists what a conversation is *about*. This persists the cheaper and
//! far more numerous answer underneath it: which session a transcript file **is**, where it ran, and
//! whether it is a transcript worth adopting at all.
//!
//! # Why the boot was rebuilding it every time
//!
//! `MirrorDiscovery` keeps two in-memory maps — `tracked`, one entry per adopted transcript, and
//! `rejected`, one per file `locate` refused — and neither survived the process. So every start
//! re-walked `~/.claude/projects` and `~/.codex/sessions`, and for each of the ~2,507 `.jsonl` files
//! on the machine this was written for, opened it again to answer a question it had answered on the
//! previous boot. Measured there: ~180 ms warm, **~28 s cold**. `initial_adopt` bounds how much of
//! that blocks the roster; it does not reduce the work.
//!
//! The refusals are the larger half and the easier win. About 1,500 of those 2,507 are subagent
//! transcripts and non-interactive rollouts that will never be adopted, and each was re-opened and
//! re-parsed on every single boot to be refused again.
//!
//! # What makes a row usable, and what makes it stale
//!
//! `(size, modified_ms)`, the same pair [`crate::mirror::MirrorDiscovery`]'s own `rejected` memo is
//! keyed on and for the same reason: **mtime alone cannot see a completing write.** A transcript
//! whose first line is half-written parses to nothing, and if the rest of that line lands inside the
//! same millisecond the mtime does not move. Keyed on mtime alone such a file would stay invisible
//! while it sat still; with the size in the key the next sweep re-reads it.
//!
//! Anything else about the file is *derived from its head*, and a head that has not changed cannot
//! have changed its answer — a session id and a cwd are written once, near the start, and a
//! transcript only ever grows. That is what makes this cache sound where a title cache is not: a
//! title has to be re-derived when the file grows, because Claude rewrites it, and this does not.
//!
//! # Why keyed by path, where a title is keyed by session
//!
//! Because it answers "have I read this file before", which is asked **before** anything knows a
//! session id — that is the whole point of not opening the file. A vendor that moves a transcript
//! costs one re-read at the new path, and the row at the old path is retired by the same full sweep
//! that retires a deleted one. `mirror_title` cannot be keyed this way and says so: it is looked up
//! while a summary is built, when the path is no longer in hand.

/// The stored spelling of a vendor.
///
/// One function, and it lives beside the column rather than at either call site: the row is written
/// by the daemon and matched by the composition root, in two different crates, and two spellings
/// would not fail — they would simply never match, turning every lookup into a miss and the cache
/// into an expensive no-op that still looked like it was working.
#[must_use]
pub fn vendor_key(vendor: cadre_protocol::generated::Vendor) -> &'static str {
    match vendor {
        cadre_protocol::generated::Vendor::Claude => "claude",
        cadre_protocol::generated::Vendor::Codex => "codex",
        cadre_protocol::generated::Vendor::Gemini => "gemini",
    }
}

/// One transcript's `locate` result, and the file state it was read at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorEntryRecord {
    /// The transcript file, as discovery's walk reports it.
    pub path: String,
    /// Which vendor's root it was found under, so a hydrated row can be matched to a source without
    /// re-deriving it from the path. Stored as the protocol's own spelling (`claude`, `codex`).
    ///
    /// A row whose vendor this build cannot name is dropped on hydrate rather than guessed at, for
    /// `MirrorDiscovery::tracked_transcripts`' reason: guessing picks the wrong normalizer, and a
    /// wrongly-normalized transcript is a silently empty search rather than a visible error.
    pub vendor: String,
    /// The session this transcript is, or `None` when `locate` refused the file.
    ///
    /// The `None` is not an absence of data — it is the refusal itself, which is the majority of the
    /// corpus and the majority of the saving. See the module docs.
    pub session_id: Option<String>,
    /// What `claude --resume` / `codex resume` would be given. `None` on a refusal.
    pub resume_id: Option<String>,
    /// The directory the conversation ran in. `None` on a refusal.
    pub cwd: Option<String>,
    /// The transcript's length when it was read. Half of the freshness key.
    pub size: u64,
    /// The transcript's mtime when it was read. The other half.
    ///
    /// Note what is deliberately **not** here: the file's creation time. `Tracked::created_ms`
    /// becomes a session's `startedAt`, so a cached adoption needs it — but the sweep has already
    /// `stat`ed every candidate before it consults this cache, and that stat carries it. Persisting
    /// it would be a second copy of a fact already in hand, with a chance of disagreeing.
    pub modified_ms: i64,
    pub updated_at: String,
    /// The session this transcript is a subagent of, when `locate` said so. `None` on a refusal and
    /// for a conversation of its own. Cached because a hit reconstructs the location from this row
    /// alone, and a child that lost its parent across a restart would list as a conversation.
    pub parent_session_id: Option<String>,
    /// The parent's tool call that started this child, when the vendor records one. See
    /// `cadre_adapter::mirror::MirrorLocation::parent_tool_call_id`.
    pub parent_tool_call_id: Option<String>,
    pub subagent_path: Option<String>,
    /// What started the conversation, in the protocol's own spelling (`claude-sdk`, `codex-exec`, …),
    /// when `locate` could tell. Cached for `parent_session_id`'s reason: a hit rebuilds the location
    /// from this row alone, and a hit that forgot this would list an agent's `claude -p` run as if a
    /// person had started it, on every boot after the first. Issue #977.
    pub spawn_source: Option<String>,
    /// The raw vendor word behind `spawn_source`; display only.
    pub spawn_source_detail: Option<String>,
    /// Which [`LOCATE_RULES`] produced this verdict.
    ///
    /// The cache remembers **refusals**, keyed by size and mtime - and a refused file that never
    /// changes is never read again. So when the locators' rules change, every verdict they gave is
    /// suspect, and the only honest thing is to give it again: a row whose rules are older than the
    /// build's is stale whatever its size and mtime say. `None` is a row written before the column
    /// existed, which is older by definition.
    pub rules: Option<u32>,
}

/// The version of the locators' rules, as far as this cache is concerned.
///
/// Bump it when `locate_claude` or `locate_codex` would answer differently for a file it has already
/// seen. **2** (2026-09-03): subagent transcripts, refused since the cache existed, are adopted as
/// children of their parent - so every cached refusal has to be re-asked once. The cost is one cold
/// walk of the refused set, which is the boot a fresh install pays anyway.
///
/// **3** (2026-09-26, #977): `codex exec` / `mcp` rollouts, refused until now, are adopted and
/// classified as automated, and every located row gains a spawn source it was cached without.
///
/// **5** (2026-12-05): Antigravity (`gemini-tail`) transcripts are classified into interactive
/// (`gemini-cli`, `gemini-desktop`) vs agent-generated/headless (`gemini-headless`), so cached
/// Gemini rows with `spawn_source = NULL` must be located again once.
pub const LOCATE_RULES: u32 = 5;

impl MirrorEntryRecord {
    /// Whether this row still describes the file on disk **under the rules this build applies**.
    ///
    /// The one statement of the freshness rule, on the record rather than at the call site, so the
    /// hydrated set and any future reader cannot answer it differently.
    #[must_use]
    pub fn matches(&self, size: u64, modified_ms: i64) -> bool {
        self.size == size && self.modified_ms == modified_ms && self.rules == Some(LOCATE_RULES)
    }
}

/// How many transcripts' `locate` results are remembered.
///
/// Bounded for [`crate::mirror_title::DEFAULT_MIRROR_TITLE_CAP`]'s reason, and the bound matters more
/// here: a row is written for every `.jsonl` under either vendor root, adopted **or refused**, with no
/// gesture from anybody. Unbounded it is a durable leak that grows with the corpus.
///
/// Larger than the title cap because the population is larger by construction. A title is stored per
/// *listed conversation*; this is stored per *file*, and on the corpus measured that was 2,507 files
/// against 575 conversations — the refusals being the difference. 16,384 leaves the same kind of
/// headroom 8,192 leaves there, at roughly 150 bytes a row.
pub const DEFAULT_MIRROR_ENTRY_CAP: usize = 16_384;

/// Read and write `locate` results.
///
/// One row in, one row out, like [`crate::mirror_title::MirrorTitleStore`] and unlike
/// `session_meta`'s whole-table replace: a cold boot writes a row per newly-seen file, and rewriting
/// the whole table once per file would be quadratic in the corpus.
#[async_trait::async_trait]
pub trait MirrorEntryStore: Send + Sync {
    /// Every remembered entry. Order is not meaningful.
    ///
    /// # Errors
    ///
    /// Whatever the read failed with. A caller that cannot act on it should still boot: an empty
    /// answer costs one cold walk, which is the behaviour that predates this table.
    async fn load(&self) -> Result<Vec<MirrorEntryRecord>, MirrorEntryStoreError>;

    /// Insert or replace one row, and prune the table to `cap` if it has outgrown it.
    ///
    /// # Errors
    ///
    /// Whatever the write failed with. Losing one costs a re-read of that file on the next boot, so
    /// callers log rather than fail.
    async fn put(
        &self,
        record: &MirrorEntryRecord,
        cap: usize,
    ) -> Result<(), MirrorEntryStoreError>;

    /// Forget these paths. Paths that are not in the table are not an error.
    ///
    /// A slice because the caller is a sweep that has just established which transcripts are gone,
    /// and may have found many at once — a machine where a project directory was deleted retires
    /// every row under it in one pass.
    ///
    /// # Errors
    ///
    /// Whatever the delete failed with. Survivable: the rows stay, are found stale or absent on the
    /// next boot, and are retired again.
    async fn delete(&self, paths: &[String]) -> Result<(), MirrorEntryStoreError>;
}

/// Why an entry could not be read or written. Never fatal; see [`MirrorEntryStore`].
#[derive(Debug, thiserror::Error)]
pub enum MirrorEntryStoreError {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// Whatever the database said, flattened. The daemon prints it and carries on.
    #[error("{0}")]
    Store(String),
}

/// Every remembered entry, in memory, readable **synchronously**.
///
/// Synchronous for [`crate::mirror_title::MirrorTitleSet`]'s reason: it is consulted inside
/// `MirrorDiscovery::sweep`, where the decision "does this path cost a read" has to be made while
/// choosing what to spend the boot budget on, and an `await` there would put the lookup back on the
/// I/O path this exists to leave.
#[derive(Debug)]
pub struct MirrorEntrySet {
    entries: std::collections::HashMap<String, MirrorEntryRecord>,
    /// Bounds the **process**, where the table's own cap bounds only the file — see
    /// [`crate::mirror_title::MirrorTitleSet`], where the same split is documented at length.
    cap: usize,
}

impl Default for MirrorEntrySet {
    fn default() -> Self {
        Self::with_cap(DEFAULT_MIRROR_ENTRY_CAP)
    }
}

impl MirrorEntrySet {
    #[must_use]
    pub fn with_cap(cap: usize) -> Self {
        Self {
            entries: std::collections::HashMap::new(),
            cap,
        }
    }

    /// Hydrate from the table, trimming to `cap` if it holds more.
    #[must_use]
    pub fn from_records(records: Vec<MirrorEntryRecord>, cap: usize) -> Self {
        let mut set = Self::with_cap(cap);
        for record in records {
            set.entries.insert(record.path.clone(), record);
        }
        set.evict_to_cap();
        set
    }

    /// Drop the oldest-written rows until the map is within `cap`.
    ///
    /// Oldest by `updated_at` with the path as the tiebreak, so two rows written in the same
    /// millisecond order deterministically rather than by whatever the map iterated first — and so a
    /// restart loses the row this would have dropped anyway. An evicted entry costs one re-read.
    fn evict_to_cap(&mut self) {
        if self.entries.len() <= self.cap {
            return;
        }
        let mut by_age: Vec<(String, String)> = self
            .entries
            .values()
            .map(|record| (record.updated_at.clone(), record.path.clone()))
            .collect();
        by_age.sort();
        let overflow = self.entries.len() - self.cap;
        for (_, path) in by_age.drain(..overflow) {
            self.entries.remove(&path);
        }
    }

    /// The remembered answer for `path`, **only if it still describes the file on disk**.
    ///
    /// The freshness check is here rather than at the call site so that no caller can read a stale
    /// row by forgetting to ask. Contrast [`crate::mirror_title::MirrorTitleSet::title`], which
    /// deliberately answers whatever it has: a stale title is still a better name than the folder,
    /// whereas a stale session id is simply wrong.
    ///
    /// `vendor` is part of the question, not a field the caller reads back off the answer. The roots
    /// are disjoint and fixed, so a path cannot change hands today — but a row written under one
    /// vendor and replayed under another would hand a transcript's identity to the wrong normalizer,
    /// and refusing the row costs one head read where trusting it costs a silently mis-parsed
    /// session. (Raised by an independent review, which reached the same conclusion from the
    /// opposite direction: the column was stored and never checked.)
    #[must_use]
    pub fn fresh(
        &self,
        path: &str,
        vendor: &str,
        size: u64,
        modified_ms: i64,
    ) -> Option<&MirrorEntryRecord> {
        self.entries
            .get(path)
            .filter(|record| record.vendor == vendor && record.matches(size, modified_ms))
    }

    /// Remember one `locate` result, replacing any earlier one for the same path.
    pub fn insert(&mut self, record: MirrorEntryRecord) {
        self.entries.insert(record.path.clone(), record);
        self.evict_to_cap();
    }

    /// Drop these paths from the set. Paths that are absent are ignored.
    pub fn forget(&mut self, paths: &[String]) {
        for path in paths {
            self.entries.remove(path);
        }
    }

    /// Every remembered path, for a sweep deciding which rows describe files that are gone.
    ///
    /// Sorted, so a caller that logs the count or a test that asserts the list gets a stable order
    /// out of a `HashMap` iteration that has none.
    #[must_use]
    pub fn paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = self.entries.keys().cloned().collect();
        paths.sort_unstable();
        paths
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(path: &str, at: &str) -> MirrorEntryRecord {
        MirrorEntryRecord {
            path: path.into(),
            vendor: "claude".into(),
            session_id: Some(format!("s-for-{path}")),
            resume_id: Some("r-1".into()),
            cwd: Some("C:/work/cadre".into()),
            size: 100,
            modified_ms: 1_700_000_000_000,
            updated_at: at.into(),
            parent_session_id: None,
            parent_tool_call_id: None,
            subagent_path: None,
            rules: Some(LOCATE_RULES),
            spawn_source: None,
            spawn_source_detail: None,
        }
    }

    /// A verdict from older rules - or from before the column - is not reusable whatever the file
    /// says: the rules are what changed. Every cached refusal of a subagent transcript is this row.
    #[test]
    fn a_row_from_older_rules_is_stale_at_the_same_size_and_mtime() {
        let mut set = MirrorEntrySet::default();
        let mut old = record("a.jsonl", "T1");
        old.rules = None;
        set.insert(old);
        assert!(
            set.fresh("a.jsonl", "claude", 100, 1_700_000_000_000)
                .is_none(),
            "before the column"
        );
        let mut older = record("a.jsonl", "T1");
        older.rules = Some(LOCATE_RULES - 1);
        set.insert(older);
        assert!(
            set.fresh("a.jsonl", "claude", 100, 1_700_000_000_000)
                .is_none(),
            "an older version"
        );
        set.insert(record("a.jsonl", "T1"));
        assert!(
            set.fresh("a.jsonl", "claude", 100, 1_700_000_000_000)
                .is_some(),
            "this build's own"
        );
    }

    /// A row is reusable only while **both** halves of the key still match.
    ///
    /// The size half is the one worth pinning: a transcript whose first line is half-written parses
    /// to nothing, and if the rest lands inside the same millisecond the mtime never moves. Keyed on
    /// mtime alone that file would stay refused while it sat still — the bug `MirrorDiscovery`'s own
    /// `rejected` memo already documents, and this cache would reintroduce it across restarts.
    #[test]
    fn an_entry_is_fresh_only_for_the_exact_size_and_mtime_it_was_read_at() {
        let mut set = MirrorEntrySet::with_cap(8);
        set.insert(record("/t/a.jsonl", "2026-08-30T00:00:00.000Z"));

        assert!(set
            .fresh("/t/a.jsonl", "claude", 100, 1_700_000_000_000)
            .is_some());
        assert!(
            set.fresh("/t/a.jsonl", "claude", 101, 1_700_000_000_000)
                .is_none(),
            "it grew, so the row no longer describes it"
        );
        assert!(
            set.fresh("/t/a.jsonl", "claude", 100, 1_700_000_000_001)
                .is_none(),
            "it was rewritten at the same length"
        );
        assert!(set
            .fresh("/t/other.jsonl", "claude", 100, 1_700_000_000_000)
            .is_none());
    }

    /// **A refusal is a remembered answer, not a missing one.**
    ///
    /// This is most of what the table buys: ~1,500 of the 2,507 files on the corpus measured are
    /// subagent transcripts and non-interactive rollouts, and without a stored `None` every one of
    /// them is re-opened and re-parsed on every boot to be refused again.
    #[test]
    fn a_refusal_is_remembered_and_reads_back_as_a_refusal() {
        let mut set = MirrorEntrySet::with_cap(8);
        set.insert(MirrorEntryRecord {
            session_id: None,
            resume_id: None,
            cwd: None,
            ..record("/t/subagent.jsonl", "2026-08-30T00:00:00.000Z")
        });

        let found = set
            .fresh("/t/subagent.jsonl", "claude", 100, 1_700_000_000_000)
            .expect("a row");
        assert_eq!(
            found.session_id, None,
            "the refusal itself is what was stored"
        );
    }

    #[test]
    fn insert_evicts_the_oldest_once_the_cap_is_reached() {
        let mut set = MirrorEntrySet::with_cap(2);
        set.insert(record("/t/old.jsonl", "2026-08-30T00:00:00.000Z"));
        set.insert(record("/t/mid.jsonl", "2026-08-30T00:00:01.000Z"));
        set.insert(record("/t/new.jsonl", "2026-08-30T00:00:02.000Z"));

        assert_eq!(set.len(), 2);
        assert!(set
            .fresh("/t/old.jsonl", "claude", 100, 1_700_000_000_000)
            .is_none());
        assert!(set
            .fresh("/t/new.jsonl", "claude", 100, 1_700_000_000_000)
            .is_some());
    }

    /// Re-reading the same path **replaces** its row rather than pushing another in, so a file being
    /// written to cannot evict its neighbours by being re-read on every sweep.
    #[test]
    fn re_inserting_the_same_path_does_not_grow_the_set() {
        let mut set = MirrorEntrySet::with_cap(2);
        set.insert(record("/t/a.jsonl", "2026-08-30T00:00:00.000Z"));
        set.insert(record("/t/b.jsonl", "2026-08-30T00:00:01.000Z"));
        for i in 0..10 {
            set.insert(MirrorEntryRecord {
                size: 200 + i,
                updated_at: format!("2026-08-30T00:00:1{i}.000Z"),
                ..record("/t/a.jsonl", "unused")
            });
        }

        assert_eq!(set.len(), 2);
        assert!(
            set.fresh("/t/b.jsonl", "claude", 100, 1_700_000_000_000)
                .is_some(),
            "the neighbour survived"
        );
        assert!(
            set.fresh("/t/a.jsonl", "claude", 209, 1_700_000_000_000)
                .is_some(),
            "at its latest length"
        );
    }

    #[test]
    fn hydration_trims_a_table_bigger_than_the_cap() {
        let records = (0..5)
            .map(|i| {
                record(
                    &format!("/t/{i}.jsonl"),
                    &format!("2026-08-30T00:00:0{i}.000Z"),
                )
            })
            .collect();
        let set = MirrorEntrySet::from_records(records, 3);

        assert_eq!(set.len(), 3);
        assert!(set
            .fresh("/t/0.jsonl", "claude", 100, 1_700_000_000_000)
            .is_none());
        assert!(
            set.fresh("/t/4.jsonl", "claude", 100, 1_700_000_000_000)
                .is_some(),
            "the newest survived"
        );
    }

    #[test]
    fn forgetting_an_absent_path_is_not_an_error() {
        let mut set = MirrorEntrySet::with_cap(8);
        set.insert(record("/t/a.jsonl", "2026-08-30T00:00:00.000Z"));
        set.forget(&["/t/nope.jsonl".to_string(), "/t/a.jsonl".to_string()]);
        assert!(set.is_empty());
    }
    /// **A row written under one vendor is not replayed under another.**
    ///
    /// Not reachable while the vendor roots are disjoint and fixed, which they are — so this is a
    /// fence rather than a fix. What it fences is the shape of the mistake: the column was stored
    /// from the first draft and nothing compared it, so a future build that re-roots a source, or
    /// adds a third vendor over a shared tree, would hand one vendor's transcript identity to
    /// another's normalizer and produce a silently mis-parsed session rather than an error.
    /// (Raised by an independent review.)
    #[test]
    fn a_row_is_not_reused_for_a_different_vendor() {
        let mut set = MirrorEntrySet::with_cap(8);
        set.insert(record("/t/a.jsonl", "2026-08-30T00:00:00.000Z"));

        assert!(set
            .fresh("/t/a.jsonl", "claude", 100, 1_700_000_000_000)
            .is_some());
        assert!(
            set.fresh("/t/a.jsonl", "codex", 100, 1_700_000_000_000)
                .is_none(),
            "the same file, asked about as a different vendor, is a miss and costs a read"
        );
    }
}
