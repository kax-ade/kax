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
}

/// How many transcripts' titles are remembered.
///
/// A cap is not optional here, for [`crate::session_meta::DEFAULT_SESSION_META_CAP`]'s reason and
/// more acutely: a row is written for *every transcript discovery ever adopts*, with no gesture from
/// anybody, and nothing removes the row of a transcript that has been deleted. Unbounded it is a
/// durable leak that grows on its own.
///
/// Larger than the session-meta cap because the populations differ. That one holds rows a person
/// created by hand; this one holds a row per conversation on the machine, and the corpus measured
/// while writing this was 481 live sessions against 2,389 transcript files. A cap under the corpus
/// would evict rows the next sweep immediately re-derives, which is the cost this module exists to
/// avoid, so the number is set well above it.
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
#[derive(Debug, Default)]
pub struct MirrorTitleSet {
    titles: std::collections::HashMap<String, MirrorTitleRecord>,
}

impl MirrorTitleSet {
    #[must_use]
    pub fn from_records(records: Vec<MirrorTitleRecord>) -> Self {
        Self {
            titles: records.into_iter().map(|record| (record.session_id.clone(), record)).collect(),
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
    pub fn insert(&mut self, record: MirrorTitleRecord) {
        self.titles.insert(record.session_id.clone(), record);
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
