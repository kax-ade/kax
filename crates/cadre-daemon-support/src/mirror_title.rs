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
//! It is for the **roster being right the first time it is published**. `discovered_summary` names a
//! conversation `basename(cwd)` and leaves `title: None`, because deriving one costs a transcript
//! read and #435's boot split exists precisely so the roster does not wait on those. A title
//! therefore arrives a sweep *later*, as a lifecycle broadcast. Every client connecting in that
//! window sees a list where every row of a project reads the same word — the folder — which is the
//! whole of #436 wearing a stopwatch. A stored title collapses that window to nothing: it is applied
//! at registration, through the seam every registration already goes through
//! ([`crate::session_meta`]'s neighbour, `State::apply_session_meta`), so the *first* `session.list`
//! carries real names.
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
    /// # Why a title needs to remember where it came from
    ///
    /// Issue #485. This table is written for *every* conversation discovery adopts, and discovery
    /// scans the whole vendor root on purpose — but #484 stopped **publishing** the ones outside every
    /// registered folder, so those rows now describe conversations that never leave the machine.
    /// About a quarter of Claude transcripts and *all* Codex ones derive their title from the first
    /// thing the human typed, which makes a row for an unregistered folder a verbatim line of
    /// somebody's prompt, stored for a conversation they never shared. 197 of 483 on the machine this
    /// was reported from, across 57 directories including unrelated game and Perforce trees.
    ///
    /// The scope question is "is this cwd inside a registered folder", and it is asked at boot,
    /// **before** discovery has walked anything — so the row has to carry its own answer. Hence a
    /// column rather than a lookup.
    ///
    /// # Why `None` means "delete this row"
    ///
    /// A row written before the column existed cannot answer the question, and there is no way to
    /// recover the answer: the id alone does not say where the conversation ran. Keeping such rows
    /// would keep precisely the ones #485 is about, so [`MirrorTitleSet::out_of_scope`] treats an
    /// absent cwd as out of scope and the boot purge drops it. The cost is one cold derive of that
    /// conversation — 695 ms for 481 of them, measured, off the boot path — which is what every boot
    /// paid before this table existed. It is also **self-limiting**: every row written from now on
    /// carries a cwd, so after one boot there are none left to consider and the pass finds nothing.
    /// That is why it needs no `daemon_meta` marker to stop it running twice.
    pub cwd: Option<String>,
}

impl MirrorTitleRecord {
    /// Whether this row should no longer be kept — **the one statement of the #485 rule**.
    ///
    /// Out of scope when `publishable` rejects the directory it records, or when it records none; see
    /// [`Self::cwd`] for why an unanswerable row counts as a rejected one.
    ///
    /// A method on the record rather than a loop body, because two callers apply it to two different
    /// collections and must not drift: `SessionManager::purge_unpublishable_mirror_titles` runs it
    /// over the rows it re-reads from the table, and [`MirrorTitleSet::out_of_scope`] runs it over the
    /// hydrated set. Those lists are deliberately not the same — the set is capped and the table is
    /// not — so the *rule* is the thing that has to be shared, and duplicating it is how one of them
    /// ends up keeping a row the other deleted.
    #[must_use]
    pub fn out_of_scope(&self, publishable: &dyn Fn(&str) -> bool) -> bool {
        !self.cwd.as_deref().is_some_and(publishable)
    }
}

/// How many transcripts' titles are remembered.
///
/// A cap is not optional here, for [`crate::session_meta::DEFAULT_SESSION_META_CAP`]'s reason and
/// more acutely: a row is written with no gesture from anybody, and nothing removes the row of a
/// transcript that has been deleted. Unbounded it is a durable leak that grows on its own.
///
/// Larger than the session-meta cap because the populations differ. That one holds rows a person
/// created by hand; this one holds a row per **publishable** conversation on the machine, and the
/// corpus measured while writing this was 481 live sessions against 2,389 transcript files. A cap
/// under the corpus would evict rows the next sweep immediately re-derives, which is the cost this
/// module exists to avoid, so the number is set well above it.
///
/// "Publishable" narrowed this population and the cap was deliberately **not** lowered to match.
/// Before #485 a row was written for every transcript discovery ever adopted; now it is only those
/// inside a registered folder, which on the reported machine was 286 of 483 rather than all of them.
/// The headroom is the point — the number has to hold for somebody who registers everything — and a
/// cap tuned to one machine's ratio of shared to unshared folders would be a worse constant than a
/// generous one. (Raised by an independent review, which noticed this comment still claimed "every
/// transcript".)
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
    async fn put(&self, record: &MirrorTitleRecord, cap: usize) -> Result<(), MirrorTitleStoreError>;

    /// Forget these sessions' titles. Ids that are not in the table are not an error.
    ///
    /// Written for the #485 boot purge, which is a *bulk* deletion of rows the publish scope
    /// excludes — hence a slice rather than one id at a time: the reported machine had 197 to drop,
    /// and 197 round trips to delete 197 rows is a boot cost for no benefit.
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
        Self { titles: std::collections::HashMap::new(), cap }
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
        self.titles.get(session_id).map(|record| record.title.as_str())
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

    /// The sessions **in this set** whose stored title should no longer be kept — issue #485, by
    /// [`MirrorTitleRecord::out_of_scope`]'s rule.
    ///
    /// Note what this is *not* enough for on its own: the set is capped and the table is not, so a row
    /// past the cap is absent here and would go undeleted for ever if the purge decided from this.
    /// `SessionManager::purge_unpublishable_mirror_titles` therefore re-reads the table and applies
    /// the rule to that; this exists for callers holding only the set, and for the unit tests of the
    /// rule below.
    ///
    /// Sorted, so a caller that logs the count or a test that asserts the list gets a stable order out
    /// of a `HashMap` iteration that has none.
    #[must_use]
    pub fn out_of_scope(&self, publishable: &dyn Fn(&str) -> bool) -> Vec<String> {
        let mut ids: Vec<String> = self
            .titles
            .values()
            .filter(|record| record.out_of_scope(publishable))
            .map(|record| record.session_id.clone())
            .collect();
        ids.sort_unstable();
        ids
    }

    /// Drop these sessions from the set. Ids that are absent are ignored.
    ///
    /// The in-memory half of the purge above. It matters that this runs even when the table write
    /// fails: the set is what `State::apply_session_meta` reads, so a row left on disk still stops
    /// naming a roster once this has run, and the next boot retries the disk half.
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
        assert_eq!(set.title("s-old"), None, "the oldest derivation was the one dropped");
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
        assert!(set.title("s-2").is_some(), "the neighbour survived ten re-derivations");
    }

    /// A row is out of scope when the predicate rejects the directory it recorded — issue #485.
    #[test]
    fn out_of_scope_names_the_rows_the_publish_scope_rejects() {
        let mut set = MirrorTitleSet::with_cap(8);
        set.insert(MirrorTitleRecord { cwd: Some("C:/work/shared".into()), ..record("s-in", "a") });
        set.insert(MirrorTitleRecord { cwd: Some("D:/games/mod".into()), ..record("s-out", "b") });
        set.insert(MirrorTitleRecord { cwd: Some("C:/work/shared/sub".into()), ..record("s-deep", "c") });

        let publishable = |cwd: &str| cwd.starts_with("C:/work/shared");
        assert_eq!(set.out_of_scope(&publishable), vec!["s-out".to_string()]);
    }

    /// **A row with no cwd is out of scope**, which is what clears the pre-#485 table.
    ///
    /// Those rows are the whole of the reported defect — 197 of 483 on the machine it came from — and
    /// the id alone cannot say where the conversation ran, so there is nothing to test them against.
    /// Keeping them would keep exactly the data the issue is about. See [`MirrorTitleRecord::cwd`].
    #[test]
    fn a_row_that_predates_the_cwd_column_is_out_of_scope() {
        let mut set = MirrorTitleSet::with_cap(8);
        set.insert(MirrorTitleRecord { cwd: None, ..record("s-legacy", "a") });
        set.insert(MirrorTitleRecord { cwd: Some("C:/work/shared".into()), ..record("s-known", "b") });

        // Even a predicate that says yes to everything cannot rescue it: there is no directory to ask
        // about, so this is not the scope refusing the row, it is the row having no answer.
        assert_eq!(set.out_of_scope(&|_: &str| true), vec!["s-legacy".to_string()]);
    }

    /// The purge is **self-limiting**, which is why it needs no `daemon_meta` marker to run once.
    ///
    /// Every row written after #485 carries a cwd, so once the legacy rows are gone a second pass over
    /// the same registered folder finds nothing. A purge that re-fired on rows it had already blessed
    /// would re-derive the whole corpus on every boot forever — the opposite of what the table is for.
    #[test]
    fn a_second_pass_over_the_same_scope_finds_nothing_left() {
        let mut set = MirrorTitleSet::with_cap(8);
        set.insert(MirrorTitleRecord { cwd: None, ..record("s-legacy", "a") });
        set.insert(MirrorTitleRecord { cwd: Some("C:/work/shared".into()), ..record("s-known", "b") });
        let publishable = |cwd: &str| cwd.starts_with("C:/work/shared");

        let first = set.out_of_scope(&publishable);
        set.forget(&first);
        assert_eq!(set.len(), 1);
        assert_eq!(set.title("s-known"), Some("title for s-known"), "the in-scope row survived");
        assert!(set.out_of_scope(&publishable).is_empty(), "nothing left to purge");
    }

    /// Un-registering a folder puts its stored titles out of scope, and this is what notices.
    ///
    /// The reason the pass runs on **every** boot rather than once behind a marker: it is not only a
    /// migration for the legacy rows, it is the standing answer to "this folder is no longer shared".
    #[test]
    fn a_folder_that_stops_being_registered_takes_its_titles_with_it() {
        let mut set = MirrorTitleSet::with_cap(8);
        set.insert(MirrorTitleRecord { cwd: Some("C:/work/shared".into()), ..record("s-a", "a") });
        set.insert(MirrorTitleRecord { cwd: Some("C:/work/retired".into()), ..record("s-b", "b") });

        assert!(set.out_of_scope(&|cwd: &str| cwd.starts_with("C:/work/")).is_empty());
        // The same set, a narrower registry.
        assert_eq!(
            set.out_of_scope(&|cwd: &str| cwd == "C:/work/shared"),
            vec!["s-b".to_string()],
        );
    }

    /// `forget` ignores an id it has never seen, so a failed table delete retried next boot — over a
    /// set that has already dropped the row — is not an error.
    #[test]
    fn forgetting_an_absent_session_is_not_an_error() {
        let mut set = MirrorTitleSet::with_cap(8);
        set.insert(record("s-1", "a"));
        set.forget(&["s-nope".to_string(), "s-1".to_string(), "s-nope".to_string()]);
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
}
