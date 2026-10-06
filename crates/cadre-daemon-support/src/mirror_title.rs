//! The title a *transcript* said it had, kept across restarts. Issue #436, continued.
//!
//! [`crate::mirror::MirrorDiscovery::derive_titles`] reads a conversation's transcript and works out
//! what it is about — Claude's own `ai-title` for about 70% of them, the first thing the human typed
//! for the rest. That answer is memoised in memory (`Tracked.titled_size`) and, until this module,
//! nowhere else. So every daemon restart threw all of it away and re-derived from zero.
//!
//! # Why persist it at all, given the memo already exists
//!
//! Not for the CPU. A cold derive of every transcript on the machine this was written on is **695 ms**
//! for 481 sessions, once per boot; that is worth something but it is not worth a table.
//!
//! It is for the **roster being right the first time it is shown**. `discovered_summary` names a
//! conversation `basename(cwd)` and leaves `title: None`, because deriving one costs a transcript
//! read and #435's boot split exists precisely so the roster does not wait on those. A title
//! therefore arrives a sweep *later*, as a lifecycle broadcast. Every client connecting in that
//! window sees a list where every row of a project reads the same word — the folder — which is the
//! whole of #436 wearing a stopwatch. A stored title collapses that window to nothing: it is applied
//! at registration, through the seam every registration already goes through
//! ([`crate::session_meta`]'s neighbour, `State::apply_session_meta`), so the *first* `session.list`
//! carries real names.
//!
//! # Which conversations get a row: all of them
//!
//! Issue #485 once gated the write on the publish scope, so that only a conversation inside a
//! registered folder was remembered. The reasoning was that a derived title is often the first thing
//! the human typed, verbatim, and a row for a folder nobody shared is a durable copy of a private
//! prompt bought for no benefit — the table existing, on that reading, to make the first *published*
//! roster right.
//!
//! That gate is gone. What it missed is who the first roster is for: on the machine this was
//! reported from only 294 of ~575 conversations sat inside a registered folder, so the other half
//! re-derived on every boot and showed their folder name until they did. The person looking at that
//! list is the owner of the machine — the author of the very prompts the gate was protecting — and
//! #436 was reported by them, about their own screen.
//!
//! **The gate that keeps a title off a relay is a different one and is untouched.** A conversation
//! is published only when it carries a `binding_id`, decided in `MirrorDiscovery::list` from
//! `MirrorDiscoveryOptions::publish_scope`; `list_session_summaries_for` filters on it. Writing a
//! row into a local SQLite file — the same file that already holds this daemon's conversations, and
//! which sits beside the transcript vault the titles were read out of — is a different act from
//! sending one to a relay, and only the second ever needed a scope.
//!
//! # Why a title may still be re-derived
//!
//! Because it can change, and only one of the two tiers is stable:
//!
//! - **Claude rewrites `ai-title` as a conversation grows**, and a transcript holds every version it
//!   ever had — which is why `claude_vendor_title` takes the *last* one. A title derived an hour ago
//!   from a session that has since run on is stale.
//! - The **first human turn** never changes once it exists, but it can go from absent to present.
//!
//! So [`MirrorTitleRecord::size`] is stored beside the title and the rule is the memo's, unchanged:
//! re-derive when the file has **grown**. Persisting the size is what lets a restart inherit the
//! memo instead of rebuilding it, and it is the same trigger either way — this module changes where
//! the answer lives, never when it is recomputed.
//!
//! # Why `session_id`, and why not `session_meta`
//!
//! `session_id` for [`crate::session_meta`]'s reason: a mirrored session's id is derived from its
//! transcript and is therefore stable across restarts, which is what makes any of this readable at
//! boot. Keying by path would lose the row when a vendor moves a file.
//!
//! A **separate table**, though, and that part is not cosmetic. `session_meta.name` means "a person
//! chose this", and `SessionManager::mark_title` reads its presence to decide whether it may write
//! `summary.name` at all. A derived title stored there would be indistinguishable from a rename: it
//! would suppress every future re-derivation of the very row it describes, and a conversation would
//! be frozen under whatever it happened to be about the first time it was read. Two kinds of fact,
//! two tables.

/// One transcript's derived title, and the size it was derived at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorTitleRecord {
    pub session_id: String,
    /// Already normalised and length-capped by the deriver; stored verbatim.
    pub title: String,
    /// The transcript's size in bytes when this title was read, recorded from *before* the read for
    /// `Tracked.titled_size`'s reason: a file appended to during the read is re-derived next time
    /// rather than memoised at a length it never had.
    pub size: u64,
    pub updated_at: String,
    /// The directory the conversation ran in, or `None` for a row written before the column existed.
    ///
    /// Kept as provenance rather than as a test. It arrived for issue #485, which asked "is this cwd
    /// inside a registered folder" at boot — before discovery has walked anything, so the row had to
    /// carry its own answer — and deleted the rows that said no. That scope gate is gone (see the
    /// module docs), and with it the only reader that ever *judged* this field.
    ///
    /// It stays because it is cheap and answers a question no other column can: which folder a
    /// remembered title belongs to, for a conversation whose transcript may since have moved or been
    /// deleted. `None` is now simply an old row, carrying one less fact than a new one, and is not
    /// grounds for dropping it — re-deriving that title would cost a transcript read to learn
    /// something the row already knows.
    pub cwd: Option<String>,
}

/// How many transcripts' titles are remembered.
///
/// A cap is not optional here, for [`crate::session_meta::DEFAULT_SESSION_META_CAP`]'s reason and
/// more acutely: a row is written with no gesture from anybody, and nothing removes the row of a
/// transcript that has been deleted. Unbounded it is a durable leak that grows on its own.
///
/// Larger than the session-meta cap because the populations differ. That one holds rows a person
/// created by hand; this one holds a row per **listed** conversation on the machine, and the corpus
/// measured while writing this was 481 live sessions against 2,389 transcript files. A cap under the
/// corpus would evict rows the next sweep immediately re-derives, which is the cost this module
/// exists to avoid, so the number is set well above it.
///
/// The headroom was already the point when #485 briefly narrowed the population to publishable
/// conversations only, and the cap was deliberately not lowered to match. Now that every conversation
/// gets a row again the number needs no revisiting: 8,192 was chosen to hold for somebody who
/// registers everything, which is the same population as everybody.
pub const DEFAULT_MIRROR_TITLE_CAP: usize = 8192;

/// Read and write derived titles.
///
/// Deliberately **not** [`crate::session_meta::SessionMetaStore`]'s whole-table replace. That shape
/// is right for a capped set that changes only when a human renames something; this one is written
/// once per derivation, and a boot that derives 481 titles would rewrite the entire table 481 times.
/// One row in, one row out.
#[async_trait::async_trait]
pub trait MirrorTitleStore: Send + Sync {
    /// Every remembered title. Order is not meaningful — unlike `session_meta`, nothing here is an
    /// eviction queue the caller has to preserve.
    ///
    /// # Errors
    ///
    /// Whatever the read failed with. A caller that cannot act on it should still boot: an empty
    /// answer costs one cold derive, which is exactly the behaviour that predates this table.
    async fn load(&self) -> Result<Vec<MirrorTitleRecord>, MirrorTitleStoreError>;

    /// Insert or replace one row, and prune the table to `cap` if it has outgrown it.
    ///
    /// # Errors
    ///
    /// Whatever the write failed with. Losing one is survivable — the title stays in memory for this
    /// daemon's life and is re-derived on the next boot — so callers log rather than fail.
    async fn put(
        &self,
        record: &MirrorTitleRecord,
        cap: usize,
    ) -> Result<(), MirrorTitleStoreError>;

    /// Forget these sessions' titles. Ids that are not in the table are not an error.
    ///
    /// A slice rather than one id at a time: it was written for the #485 boot purge, a bulk deletion
    /// of the rows the publish scope excluded, where the reported machine had 197 to drop and 197
    /// round trips would have been a boot cost for no benefit. That pass is gone (see the module
    /// docs) and nothing in this workspace deletes a title today — the shape is kept because a cache
    /// store that cannot forget a row has no answer to "this transcript is gone".
    ///
    /// # Errors
    ///
    /// Whatever the delete failed with. Survivable in the same way `put` is, and in the same
    /// direction: the rows stay, so the *next* boot tries again. Callers log rather than fail — a
    /// daemon that refuses to start because it could not tidy a cache would be the worse outcome.
    async fn delete(&self, session_ids: &[String]) -> Result<(), MirrorTitleStoreError>;
}

/// Why a title could not be read or written. Never fatal; see [`MirrorTitleStore`].
#[derive(Debug, thiserror::Error)]
pub enum MirrorTitleStoreError {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// Whatever the database said, flattened. The daemon prints it and carries on.
    #[error("{0}")]
    Store(String),
}

/// Every remembered title, in memory, readable **synchronously**.
///
/// Synchronous because that is the whole point: `State::apply_session_meta` runs under the daemon's
/// state lock, where nothing may await, and a title that cannot be read there is a title that cannot
/// reach the first roster. Loaded once at boot, exactly as [`crate::session_meta::SessionMetaSet`]
/// is and for the same reason.
#[derive(Debug)]
pub struct MirrorTitleSet {
    titles: std::collections::HashMap<String, MirrorTitleRecord>,
    /// Bounds the **process**, where the table's own cap bounds only the file.
    ///
    /// The two are not the same leak. `put` prunes on write, so a daemon that boots, reads 8,192
    /// rows and then discovers ten thousand more transcripts keeps every one of them in this map for
    /// its whole life: the file stays at the cap while the process grows past it. Long-lived daemons
    /// are the normal case, so the set carries the bound too. (Raised by an independent review.)
    cap: usize,
}

impl Default for MirrorTitleSet {
    fn default() -> Self {
        Self::with_cap(DEFAULT_MIRROR_TITLE_CAP)
    }
}

impl MirrorTitleSet {
    #[must_use]
    pub fn with_cap(cap: usize) -> Self {
        Self {
            titles: std::collections::HashMap::new(),
            cap,
        }
    }

    /// Hydrate from the table, trimming to `cap` if it holds more.
    ///
    /// It can: `put` prunes to whatever cap *it* was handed, so a database written by a build with a
    /// larger cap — or by an embedder with its own — is read by one with a smaller. Trimming here
    /// rather than trusting the file keeps the bound a property of this process.
    #[must_use]
    pub fn from_records(records: Vec<MirrorTitleRecord>, cap: usize) -> Self {
        let mut set = Self::with_cap(cap);
        for record in records {
            // Older builds memoised Codex control text as titles. Forget its size as well so an
            // unchanged rollout is read again under the corrected extraction rules.
            if record
                .title
                .trim_start()
                .strip_prefix("<codex_internal_context")
                .is_some_and(|tail| tail.starts_with('>') || tail.starts_with(char::is_whitespace))
            {
                continue;
            }
            set.titles.insert(record.session_id.clone(), record);
        }
        set.evict_to_cap();
        set
    }

    /// Drop the oldest-derived rows until the map is within `cap`.
    ///
    /// Oldest by `updated_at`, which is the same key the table's own prune uses, so the row a
    /// restart loses is the row this would have dropped anyway. An evicted entry costs one
    /// re-derivation on the next sweep that sees the file — never a name a person typed, which lives
    /// in `session_meta` and is bounded separately.
    fn evict_to_cap(&mut self) {
        if self.titles.len() <= self.cap {
            return;
        }
        let mut by_age: Vec<(String, String)> = self
            .titles
            .iter()
            .map(|(id, record)| (record.updated_at.clone(), id.clone()))
            .collect();
        // Ascending, so the front is the oldest and `drain` takes exactly the overflow. The id is in
        // the key so two rows written in the same millisecond still order deterministically rather
        // than by whatever the map iterated first.
        by_age.sort();
        let overflow = self.titles.len() - self.cap;
        for (_, id) in by_age.drain(..overflow) {
            self.titles.remove(&id);
        }
    }

    /// What this session was last known to be about, whatever size it was at.
    ///
    /// The size is *not* consulted here. A stale title is still a better name than the folder, and
    /// the sweep that notices the growth will replace it within one interval — refusing to answer
    /// would put the folder name back on the roster for that interval, which is the defect this
    /// module exists to remove.
    #[must_use]
    pub fn title(&self, session_id: &str) -> Option<&str> {
        self.titles
            .get(session_id)
            .map(|record| record.title.as_str())
    }

    /// The size this session's title was derived at, for seeding the mirror's own memo.
    #[must_use]
    pub fn derived_size(&self, session_id: &str) -> Option<u64> {
        self.titles.get(session_id).map(|record| record.size)
    }

    /// Remember a freshly derived title, replacing any earlier one for the same session.
    ///
    /// Bounded on the way in, so a daemon that runs for a week over a growing corpus cannot outgrow
    /// the cap its table is held to.
    pub fn insert(&mut self, record: MirrorTitleRecord) {
        self.titles.insert(record.session_id.clone(), record);
        self.evict_to_cap();
    }

    /// Drop these sessions from the set. Ids that are absent are ignored.
    ///
    /// The in-memory half of any deletion: the set is what `State::apply_session_meta` reads, so a row
    /// left on disk still stops naming a roster once this has run.
    pub fn forget(&mut self, session_ids: &[String]) {
        for id in session_ids {
            self.titles.remove(id);
        }
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.titles.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.titles.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, at: &str) -> MirrorTitleRecord {
        MirrorTitleRecord {
            session_id: id.into(),
            title: format!("title for {id}"),
            size: 10,
            updated_at: at.into(),
            cwd: Some("C:/work/registered".into()),
        }
    }

    /// The **process** is bounded, not merely the file.
    ///
    /// `put` prunes the table on write, so a daemon that boots at the cap and then discovers
    /// thousands more transcripts keeps the file at the cap while this map grows past it for the
    /// life of the process — and daemons are long-lived. Insert is where that has to stop.
    /// (Raised by an independent review.)
    #[test]
    fn insert_evicts_the_oldest_once_the_cap_is_reached() {
        let mut set = MirrorTitleSet::with_cap(2);
        set.insert(record("s-old", "2026-08-27T00:00:00.000Z"));
        set.insert(record("s-mid", "2026-08-27T00:00:01.000Z"));
        set.insert(record("s-new", "2026-08-27T00:00:02.000Z"));

        assert_eq!(set.len(), 2);
        assert_eq!(
            set.title("s-old"),
            None,
            "the oldest derivation was the one dropped"
        );
        assert!(set.title("s-mid").is_some());
        assert!(set.title("s-new").is_some());
    }

    /// Re-deriving a session already in the set **replaces** it rather than pushing another in, so a
    /// long-running conversation cannot evict its neighbours by being re-read on every sweep.
    #[test]
    fn re_inserting_the_same_session_does_not_grow_the_set() {
        let mut set = MirrorTitleSet::with_cap(2);
        set.insert(record("s-1", "2026-08-27T00:00:00.000Z"));
        set.insert(record("s-2", "2026-08-27T00:00:01.000Z"));
        for i in 0..10 {
            set.insert(MirrorTitleRecord {
                session_id: "s-1".into(),
                title: format!("grew {i}"),
                size: 100 + i,
                updated_at: format!("2026-08-27T00:00:1{i}.000Z"),
                cwd: Some("C:/work/registered".into()),
            });
        }

        assert_eq!(set.len(), 2);
        assert_eq!(set.title("s-1"), Some("grew 9"));
        assert!(
            set.title("s-2").is_some(),
            "the neighbour survived ten re-derivations"
        );
    }

    /// `forget` ignores an id it has never seen, so a failed table delete retried next boot — over a
    /// set that has already dropped the row — is not an error.
    #[test]
    fn forgetting_an_absent_session_is_not_an_error() {
        let mut set = MirrorTitleSet::with_cap(8);
        set.insert(record("s-1", "a"));
        set.forget(&[
            "s-nope".to_string(),
            "s-1".to_string(),
            "s-nope".to_string(),
        ]);
        assert!(set.is_empty());
    }

    /// A table written under a larger cap is trimmed by the process that reads it, rather than
    /// trusted — which is what keeps the bound a property of this daemon.
    #[test]
    fn hydration_trims_a_table_bigger_than_the_cap() {
        let records =
            (0..5).map(|i| record(&format!("s-{i}"), &format!("2026-08-27T00:00:0{i}.000Z")));
        let set = MirrorTitleSet::from_records(records.collect(), 3);

        assert_eq!(set.len(), 3);
        assert_eq!(set.title("s-0"), None);
        assert_eq!(set.title("s-1"), None);
        assert!(set.title("s-4").is_some(), "the newest survived");
    }

    #[test]
    fn hydration_rederives_internal_context_titles_even_without_transcript_growth() {
        let mut poisoned = record("s-control", "2026-10-06T00:00:00Z");
        poisoned.title = "<codex_internal_context source=\"goal\"> Continue working toward the active thread goal...".into();
        let normal = record("s-human", "2026-10-06T00:00:00Z");
        let set = MirrorTitleSet::from_records(vec![poisoned, normal], 8);
        assert_eq!(set.title("s-control"), None);
        assert_eq!(
            set.derived_size("s-control"),
            None,
            "a missing memo forces a fresh derivation"
        );
        assert_eq!(set.title("s-human"), Some("title for s-human"));
    }
}
