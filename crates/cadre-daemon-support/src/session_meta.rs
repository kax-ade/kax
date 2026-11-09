//! Per-session metadata a *person* chose: the name they typed, and whether they filed it away.
//!
//! Two fields, one mechanism, one table. `done` arrived first
//! (`docs/superpowers/specs/2026-08-22-session-done-design.md`, D9 and §3.4) in a `~/.cadre/done.json`
//! of its own, and the spec recorded `session.rename` as the neighbouring bug it was deliberately not
//! fixing: a user-chosen name was in-memory only and was silently replaced by the directory basename
//! on the next restart. Fixing rename with a *second* store would have been two mechanisms for one
//! class of data, so both now live in `session_meta` inside `cadre.db`, loaded once at daemon boot
//! into a [`SessionMetaSet`] and written through whenever either field changes.
//!
//! A `parent_session_id` column was added to the table on 2026-09-02 for a subagent link that was
//! withdrawn the next day (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §1): a
//! vendor subagent's parent is read from its transcript at discovery and never stored. The column
//! stays in the schema, unread, because an additive migration is never withdrawn.
//!
//! # Why `session_id` and not `conversation_id`
//!
//! The obvious home — columns on the `conversation` table — is keyed by `conversation_id`, and that
//! is `None` for every *mirrored* session until somebody awakens it. Those are exactly the sessions
//! that accumulate and therefore exactly the ones a user wants to name or file away, so the metadata
//! would be unreadable for its whole target population. A mirrored session's id is derived from its
//! transcript instead, and is therefore the same id after a restart — which is what makes this key
//! work at all.
//!
//! # Why it is read once, at boot
//!
//! The set has to be readable **synchronously** while a summary is built
//! (`register_deferred_mirror` runs under the daemon's state lock, where nothing may await), which a
//! database read cannot be. Loading the whole thing at boot is what keeps every `await` out of that
//! lock. The store is consulted again only to *write*, always after the guard has dropped.
//!
//! # Why "last seen" needs no column of its own
//!
//! [`SessionMetaSet::touch`] refreshes a row's place when the daemon registers the session it
//! describes, which is what makes the cap prune the rows for sessions that are gone rather than the
//! rows written longest ago (issue #369). The obvious implementation is a `last_seen_at` column and
//! a write on every registration; this one adds **no column and no write at all**, because the row
//! order already *is* the queue and the store reads rows back in the order `save` wrote them.
//!
//! What makes that sufficient rather than merely cheap is that the two events cannot separate:
//! records are added only by [`SessionMetaSet::update`], so the cap can only be exceeded by a
//! `session.rename` or a `session.setDone` — and each of those persists the whole set immediately
//! after. Eviction therefore always runs against the refreshed in-memory order and always publishes
//! the result. A boot that sees no gesture writes nothing and loses nothing: `save` never writes more
//! than `cap` rows, so the hydrating [`SessionMetaSet::from_records`] evicts nothing either, and the
//! next boot's registrations refresh the order again from scratch.
//!
//! The consequence worth stating: on disk the order is as fresh as the last gesture, not as fresh as
//! the last sweep. The one case where that can bite is a table that hydration finds **over** the
//! cap — a cap lowered between boots, a database written by an embedder with a larger one, or a
//! hand-edited file — because [`SessionMetaSet::from_records`] then trims before anything has been
//! seen. Nothing in production can produce it: [`DEFAULT_SESSION_META_CAP`] is a constant and `save`
//! never writes more rows than it. Nor is there a better answer available at that moment even in
//! principle — at hydration *nothing* has been seen yet, so the stored order is the only information
//! there is. (Raised by an independent review.)

use std::path::{Path, PathBuf};

/// How many sessions the table remembers.
///
/// A cap is not optional: session ids are minted without bound over a daemon's life (every
/// discovered transcript is one), the whole table is read at boot and rewritten in full on every
/// gesture, and nothing ever *removes* the row of a session whose transcript has been deleted.
/// Unbounded, it is a slow leak in the one place a leak is durable — and moving from a JSON file to
/// SQLite changes none of those three facts, so the bound survives the move.
///
/// 512 is chosen the way the client caps `selectionMemory`: far more than a human will name or file
/// by hand, and small enough to be a real bound.
///
/// # What the cap takes, and why that is the whole of issue #369
///
/// Eviction is **least-recently-seen-or-changed first**: [`SessionMetaSet::update`] moves a row a
/// person changed to the back, and [`SessionMetaSet::touch`] moves a row whose session the daemon
/// has just registered. So the front of the queue is the row that has gone longest without either a
/// person touching it *or* the daemon finding the session it describes.
///
/// It used to be least-recently-*written* alone, and that ordering is backwards. Nothing deletes a
/// row whose session is gone, so the cap is the table's only pressure — and by write age a name
/// typed months ago on a session still in use is evicted by 512 newer rows while rows for
/// long-deleted transcripts survive in front of it. Refreshing on registration inverts exactly that:
/// a session the daemon can still find keeps its place, and the rows that reach the front are the
/// ones nothing has been able to find.
///
/// **Absence still deletes nothing.** Mirror discovery adopts only transcripts modified in the last
/// 24 hours and lists at most 200, so "not seen this boot" is a weak signal — strong enough to order
/// a queue by, nowhere near strong enough to drop a name somebody typed. An unseen row loses its
/// place and nothing else, and only when a 513th row needs the slot.
///
/// The residual, said out loud: a session that **still exists but falls outside that window** is
/// ordered exactly like one whose transcript was deleted, so at the cap it can still lose. That is
/// not a gap left by accident — it is the price of refusing to guess. The daemon has no evidence
/// about a transcript it has not looked at, and the two candidate sources of stronger evidence are
/// both worse: the `artifact` table holds a row only for conversations a binding of *ours* executed
/// and keys them by the **native** id (a Codex spawn's `session_id` is a CADRE uuid that appears in
/// no artifact row, and a never-awakened mirror has no row at all), so pruning against it would
/// delete names for most of this table's population; and "the transcript file is gone" is not "the
/// session is gone" either, because vendors sweep transcripts on retention and
/// `DurabilityOps::restore_transcript` exists precisely to put one back. Losing queue position is
/// recoverable the moment the session is seen again. Losing the name is not.
pub const DEFAULT_SESSION_META_CAP: usize = 512;

/// The key [`fold_legacy_done_file`] records against, so the one-time read happens exactly once.
pub const LEGACY_DONE_MIGRATION: &str = "done.json";

/// The whole of what can go wrong reading or writing the metadata.
///
/// **There is no `Malformed` variant, unlike [`crate::projects::store::StoreError`]**, and that is a
/// deliberate divergence rather than an omission. A corrupt `state.json` is refused there because
/// answering "you have no projects" would silently un-register every project the user added and then
/// overwrite the file. Here the equivalent cost is that some sessions lose a name or stop being
/// marked done — list-tidying conveniences — and the alternative is a daemon that will not boot
/// until somebody hand-edits a file they have never heard of. So a malformed store costs the
/// metadata, loudly, and the daemon starts.
#[derive(Debug, thiserror::Error)]
pub enum SessionMetaStoreError {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// Only ever produced reading the *legacy* `done.json`, never the table.
    #[error("{0}")]
    Serialize(#[from] serde_json::Error),
    /// Whatever the database said, flattened. The daemon reports it into a session's own event
    /// stream and carries on, so the only thing it does with the value is print it.
    #[error("{0}")]
    Store(String),
}

impl From<crate::conversation::store::ConversationError> for SessionMetaStoreError {
    fn from(err: crate::conversation::store::ConversationError) -> Self {
        Self::Store(err.to_string())
    }
}

/// One session's remembered metadata.
///
/// `updated_at` records when either field last changed and is **not** what orders the set: the store
/// reads rows back in the order `save` wrote them (see `SessionMetaStore::load`), because a wall clock
/// that goes backwards would otherwise re-order the eviction queue across a restart. It is also not
/// touched by [`SessionMetaSet::touch`] — the daemon noticing that a session still exists moves the
/// row's *place*, and saying a person changed something they did not would be a lie a UI could show.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionMetaRecord {
    pub session_id: String,
    /// The name a person typed. `None` means nobody has renamed this session, which is **not** the
    /// same as the empty string: absent leaves `basename(cwd)` (or the spawn's own name) standing.
    pub name: Option<String>,
    pub done: bool,
    /// **A person took this conversation over** (#977), so it is theirs whatever program began it.
    ///
    /// Here rather than inferred from `tracked` because `tracked` does not survive a restart for a
    /// conversation that is not running: rediscovered, a taken-over `claude -p` run reads as the
    /// `sdk-cli` transcript it began as, and would be hidden as an agent's again. Never cleared — a
    /// take-over is not something a later gesture undoes.
    pub kept: bool,
    /// **This session was branched from another** (#1027): the `SessionBranchOrigin` it was
    /// started with, as JSON. Stored as text rather than columns because it is display-only
    /// provenance the daemon writes once and never queries, and the protocol type is its schema.
    pub branched_from: Option<String>,
    /// Deferred handover context and launch metadata, as JSON, until the adapter accepts input.
    pub pending_branch_seed: Option<String>,
    /// Provider-switch suspension, encoded with the protocol summary schema.
    pub suspension: Option<String>,
    /// Bounded rewind operation ledger. Separate from suspension so explicit source resume never
    /// discards recovery or makes a lost-reply apply retry mutate the source twice.
    pub rewind_ledger: Option<String>,
    pub updated_at: String,
}

impl SessionMetaRecord {
    /// A row that says nothing. It is deleted rather than stored, so un-doing a session that was
    /// never renamed costs a row instead of leaving a `done = 0` tombstone to be read back for ever.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.name.is_none()
            && !self.done
            && !self.kept
            && self.branched_from.is_none()
            && self.pending_branch_seed.is_none()
            && self.suspension.is_none()
            && self.rewind_ledger.is_none()
    }
}

/// The persistence seam. One implementation ships (`SqliteConversationStore`, in
/// [`crate::conversation::store`]); the daemon treats the whole dependency as optional, so a manager
/// built without one keeps both fields in memory exactly as `session.rename` used to keep a name.
///
/// `save` replaces the whole set rather than upserting one row, and that is load-bearing rather than
/// lazy. The in-memory [`SessionMetaSet`] is the single authority on both the contents *and* the
/// eviction order, so publishing it whole means eviction needs no second code path and two racing
/// writers *inside one daemon* cannot leave the table holding a mixture of two answers. At a cap of
/// 512 rows the whole rewrite is one small transaction.
///
/// **The cost, said out loud: two daemons sharing one state directory are last-writer-wins.** Each
/// hydrates a snapshot and each republishes its own, so the second to write drops rows the first
/// added. That is not new — `done.json` replaced its whole file for exactly the same reason and lost
/// exactly the same way — and fixing it properly means per-row writes, which would hand the eviction
/// policy a second implementation. Recorded rather than fixed here. (Raised by an independent
/// review.)
#[async_trait::async_trait]
pub trait SessionMetaStore: Send + Sync {
    /// Every row in the order `save` wrote them, which is the eviction queue front-first. A store
    /// with no rows yet is an empty list.
    ///
    /// # Errors
    ///
    /// Whatever the read failed with. A caller that cannot act on it should still boot; see the
    /// type-level note on [`SessionMetaStoreError`].
    async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError>;

    /// Replace the whole set with `records`, in the order given.
    ///
    /// # Errors
    ///
    /// Whatever the write failed with. The caller reports it into the session's own event stream —
    /// the change is already applied in memory, so a store that will not write must not take the
    /// gesture down with it.
    async fn save(&self, records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError>;
}

/// The metadata, in memory: an insertion-ordered set of records, capped.
///
/// A `Vec` rather than a `HashMap` beside an order list, because the order **is** the eviction policy
/// and two containers would be two answers to "which is the oldest". Linear scan is right at this
/// size for the same reason the daemon's own `OrderedMap` scans linearly: the cap is a few hundred,
/// and a lookup happens once per summary built rather than once per event.
#[derive(Clone, Debug)]
pub struct SessionMetaSet {
    /// Least-recently-seen-or-changed first, so the front is what eviction takes.
    order: Vec<SessionMetaRecord>,
    cap: usize,
}

impl Default for SessionMetaSet {
    fn default() -> Self {
        Self::with_cap(DEFAULT_SESSION_META_CAP)
    }
}

impl SessionMetaSet {
    /// A cap of 0 is raised to 1: "remember nothing" is not a configuration this has, and silently
    /// dropping the change the user just made would look like the gesture failing.
    #[must_use]
    pub fn with_cap(cap: usize) -> Self {
        Self {
            order: Vec::new(),
            cap: cap.max(1),
        }
    }

    /// Rehydrate from a store's `load`, keeping the **newest** `cap` records.
    ///
    /// Duplicates collapse to their first occurrence. The table's `session_id` primary key cannot
    /// produce one, but [`fold_legacy_done_file`] merges two lists and a hand-edited `done.json` may
    /// hold a repeat, so the guard earns its keep on the migration path.
    ///
    /// **De-duplicated before the cap is applied, not while it is.** Feeding the list straight into
    /// the insert loop deduplicates only against the records still inside the window, so a repeat
    /// that arrives after its first occurrence has already been evicted reads as new and takes a
    /// second slot: `[a, b, c, a]` at a cap of 2 gives `[c, a]` rather than `[b, c]`. Two passes cost
    /// nothing at boot and make the answer independent of the cap.
    #[must_use]
    pub fn from_records(records: impl IntoIterator<Item = SessionMetaRecord>, cap: usize) -> Self {
        let mut unique: Vec<SessionMetaRecord> = Vec::new();
        for record in records {
            // An empty row cannot be produced by this crate's own writers, but a hand-edited
            // database can hold one and carrying it would waste a cap slot to say nothing.
            if record.is_empty() {
                continue;
            }
            if !unique
                .iter()
                .any(|held| held.session_id == record.session_id)
            {
                unique.push(record);
            }
        }
        let mut set = Self::with_cap(cap);
        for record in unique {
            set.order.push(record);
            set.evict();
        }
        set
    }

    #[must_use]
    pub fn contains(&self, session_id: &str) -> bool {
        self.get(session_id).is_some()
    }

    #[must_use]
    pub fn get(&self, session_id: &str) -> Option<&SessionMetaRecord> {
        self.order
            .iter()
            .find(|record| record.session_id == session_id)
    }

    /// The value `SessionSummary::done` takes for this session.
    ///
    /// `None` rather than `Some(false)` when it is not done: the protocol omits the field for the
    /// common case (spec §3.1), so the roster does not grow a key per session to say "no".
    #[must_use]
    pub fn flag(&self, session_id: &str) -> Option<bool> {
        self.get(session_id)
            .filter(|record| record.done)
            .map(|_| true)
    }

    /// The name a person chose for this session, if any.
    #[must_use]
    pub fn name(&self, session_id: &str) -> Option<&str> {
        self.get(session_id)
            .and_then(|record| record.name.as_deref())
    }

    /// Apply `done`, and say whether anything actually changed.
    ///
    /// The answer is what makes the command idempotent *cheaply*: `session.setDone` crosses a relay
    /// and may be retried (design D5), and a retry that changes nothing must not rewrite the table.
    pub fn set_done(&mut self, session_id: &str, done: bool, now: &str) -> bool {
        self.update(session_id, now, |record| {
            if record.done == done {
                return false;
            }
            record.done = done;
            true
        })
    }

    /// Record that a person took this conversation over (#977), and say whether that is news.
    pub fn set_kept(&mut self, session_id: &str, now: &str) -> bool {
        self.update(session_id, now, |record| {
            if record.kept {
                return false;
            }
            record.kept = true;
            true
        })
    }

    /// Record what this session was branched from (#1027). Written once, by the branch that
    /// started it; a second write with the same value is not news.
    pub fn set_branched_from(&mut self, session_id: &str, origin: &str, now: &str) -> bool {
        self.update(session_id, now, |record| {
            if record.branched_from.as_deref() == Some(origin) {
                return false;
            }
            record.branched_from = Some(origin.to_string());
            true
        })
    }

    pub fn set_suspension(&mut self, session_id: &str, value: Option<&str>, now: &str) -> bool {
        self.update(session_id, now, |record| {
            if record.suspension.as_deref() == value {
                return false;
            }
            record.suspension = value.map(str::to_owned);
            true
        })
    }

    pub fn set_rewind_ledger(&mut self, session_id: &str, value: Option<&str>, now: &str) -> bool {
        self.update(session_id, now, |record| {
            if record.rewind_ledger.as_deref() == value {
                return false;
            }
            record.rewind_ledger = value.map(str::to_owned);
            true
        })
    }

    pub fn set_pending_branch_seed(
        &mut self,
        session_id: &str,
        seed: Option<&str>,
        now: &str,
    ) -> bool {
        self.update(session_id, now, |record| {
            if record.pending_branch_seed.as_deref() == seed {
                return false;
            }
            record.pending_branch_seed = seed.map(str::to_owned);
            true
        })
    }

    /// Roll back metadata reserved for a newly minted session that could not be created.
    pub fn discard(&mut self, session_id: &str) {
        self.order.retain(|record| record.session_id != session_id);
    }

    /// Apply a user-chosen `name`, and say whether anything actually changed.
    ///
    /// Same contract as [`Self::set_done`], and for the same reason: `session.rename` crosses a relay
    /// too, and re-sending the name a session already has must not cost a write.
    ///
    /// **A blank name is a clear, not a name.** [`SessionMetaRecord::name`] documents `None` as "nobody
    /// has renamed this session", which is what leaves the tiers beneath it standing — the derived
    /// title, then the folder (issue #436). Storing `Some("")` for a cleared name would beat both and
    /// leave the row permanently nameless, which is the one outcome nobody asked for. A row that says
    /// nothing else is then deleted by [`Self::update`], exactly as un-doing an unnamed session is.
    pub fn set_name(&mut self, session_id: &str, name: &str, now: &str) -> bool {
        let next = (!name.trim().is_empty()).then(|| name.to_string());
        self.update(session_id, now, |record| {
            if record.name == next {
                return false;
            }
            record.name = next;
            true
        })
    }

    /// Say that this session **still exists**, and move its record to the back of the queue.
    ///
    /// This is what turns the cap from "forget whatever was written longest ago" into "forget
    /// whatever nobody has seen for longest", which is the ordering the cap should always have had:
    /// a name set months ago on a folder still in use was otherwise evicted by 512 newer rows while
    /// rows for long-deleted transcripts survived in front of it.
    ///
    /// **It never creates a record**, so seeing a session nobody has named or filed costs no slot —
    /// the cap is for what a *person* chose, and an empty row would spend a slot to say nothing.
    /// Nor does it move `updated_at`: that field records when a person last changed something, and
    /// the daemon noticing a transcript is not a person doing anything. The eviction order is the
    /// row order, which the store reads back as it was written (see [`SessionMetaStore::load`]), so
    /// the refreshed order needs no column of its own.
    ///
    /// Returns whether the set knew this session at all, which is what makes "touching an unknown
    /// id creates nothing" testable rather than merely intended.
    pub fn touch(&mut self, session_id: &str) -> bool {
        let Some(index) = self
            .order
            .iter()
            .position(|record| record.session_id == session_id)
        else {
            return false;
        };
        let record = self.order.remove(index);
        self.order.push(record);
        true
    }

    /// The records as they should be written: least-recently-seen-or-changed first.
    #[must_use]
    pub fn records(&self) -> &[SessionMetaRecord] {
        &self.order
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.order.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    /// Take the record out, let `edit` decide, and put it back at the **end** if it changed.
    ///
    /// Moving a changed record to the back is what keeps the in-memory order and the reloaded order
    /// the same: the store hands rows back in the order `save` wrote them, so a record that has just
    /// changed has to be last here or a restart would silently re-order the eviction queue. A *no-op*
    /// moves nothing, which is why re-sending a command a session already satisfies cannot buy it
    /// another lifetime at the expense of a change somebody made later.
    fn update(
        &mut self,
        session_id: &str,
        now: &str,
        edit: impl FnOnce(&mut SessionMetaRecord) -> bool,
    ) -> bool {
        let at = self
            .order
            .iter()
            .position(|record| record.session_id == session_id);
        let mut record = match at {
            Some(index) => self.order.remove(index),
            None => SessionMetaRecord {
                session_id: session_id.to_string(),
                name: None,
                done: false,
                kept: false,
                branched_from: None,
                pending_branch_seed: None,
                suspension: None,
                rewind_ledger: None,
                updated_at: now.to_string(),
            },
        };
        if !edit(&mut record) {
            if let Some(index) = at {
                self.order.insert(index, record);
            }
            return false;
        }
        record.updated_at = now.to_string();
        // A row that now says nothing is deleted rather than kept as a tombstone.
        if record.is_empty() {
            return true;
        }
        self.order.push(record);
        self.evict();
        true
    }

    fn evict(&mut self) {
        while self.order.len() > self.cap {
            let Some(index) = self.order.iter().position(|row| {
                row.pending_branch_seed.is_none()
                    && row.suspension.is_none()
                    && row.rewind_ledger.is_none()
            }) else {
                break;
            };
            self.order.remove(index);
        }
    }
}

// ------------------------------------------------------------ the legacy file

/// The shape `~/.cadre/done.json` was written in: one key, a list of session ids.
#[derive(serde::Deserialize)]
struct LegacyDoneFile {
    #[serde(default)]
    sessions: Vec<String>,
}

/// The ids in a legacy `done.json`, or an empty list if there is no readable one.
///
/// Tolerant in exactly the two ways the file's own reader was: a missing file is a first run, and a
/// malformed one costs the flags rather than the boot. Anything else — a permission problem, a
/// directory in the way — is reported, because silently reading "nothing is done" out of a file the
/// daemon *could not* read would fold nothing and then mark the migration finished.
///
/// # Errors
///
/// I/O failures other than "no such file".
pub async fn read_legacy_done_ids(path: &Path) -> Result<Vec<String>, SessionMetaStoreError> {
    let raw = match tokio::fs::read_to_string(path).await {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };
    match serde_json::from_str::<LegacyDoneFile>(&raw) {
        Ok(file) => Ok(file.sessions),
        Err(err) => {
            eprintln!(
                "[cadre] {} is invalid ({err}) -- no done flags were carried over from it",
                path.display()
            );
            Ok(Vec::new())
        }
    }
}

/// What one call to [`fold_legacy_done_file`] did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LegacyFold {
    /// The marker says a previous boot already did this. Nothing was read.
    AlreadyDone,
    /// The file was read and this many ids were new to the table.
    Folded(usize),
}

/// Carry an existing `~/.cadre/done.json` into the table, once.
///
/// `done.json` shipped only hours before the table did, so no real user can have much in it — but a
/// silent loss is still a silent loss and the read is cheap. **The file is not deleted.** It is left
/// exactly where it is, unread from here on, so anybody who wants to see what a daemon used to think
/// still can; a marker row in `daemon_meta` is what stops the fold from running twice rather than
/// the file's absence.
///
/// That marker is the whole reason this is not "fold whenever the table is empty": a user who files
/// two sessions, folds, then un-files both would otherwise have them resurrected by the next
/// restart. The rows and the marker go down in **one transaction**
/// ([`crate::conversation::store::SqliteConversationStore::commit_session_meta_migration`]) so no
/// crash can leave one without the other.
///
/// **The file's ids go in front of the table's rows, not behind them.** Eviction takes the front, so
/// at the cap the loser has to be a bare legacy flag rather than a row that may carry a name a person
/// typed. It is also the truthful order: every id in the file predates the table. (Both the ordering
/// and the atomicity above were raised by an independent review; the first draft appended the legacy
/// ids and would have evicted named rows in their favour.)
///
/// # Errors
///
/// A database that cannot be read or written, or a `done.json` that exists and cannot be read. The
/// caller reports and carries on: this is a convenience, not a precondition for booting.
pub async fn fold_legacy_done_file(
    path: &Path,
    store: &crate::conversation::store::SqliteConversationStore,
    cap: usize,
    now: &str,
) -> Result<LegacyFold, SessionMetaStoreError> {
    if store.migration_flag(LEGACY_DONE_MIGRATION).await? {
        return Ok(LegacyFold::AlreadyDone);
    }
    let ids = read_legacy_done_ids(path).await?;
    let existing = if ids.is_empty() {
        Vec::new()
    } else {
        store.load().await?
    };
    // Whatever the table already knows about wins outright: the file holds ids and nothing else,
    // while a row may carry a name. A repeat inside the file itself collapses here too, so the count
    // returned is sessions carried over rather than lines read.
    let mut carried: Vec<SessionMetaRecord> = Vec::new();
    for session_id in ids {
        if existing
            .iter()
            .any(|record| record.session_id == session_id)
            || carried.iter().any(|record| record.session_id == session_id)
        {
            continue;
        }
        carried.push(SessionMetaRecord {
            session_id,
            name: None,
            done: true,
            // `now`, because the file records no time of its own. It is later than the table's
            // timestamps and sits *earlier* in the queue, which is only consistent because the write
            // order is what the store reads back (see `SessionMetaStore::load`).
            updated_at: now.to_string(),
            kept: false,
            branched_from: None,
            pending_branch_seed: None,
            suspension: None,
            rewind_ledger: None,
        });
    }
    if carried.is_empty() {
        // Nothing to carry, and the marker still goes down: the point is that the file is never read
        // again, not that something came out of it.
        store.set_migration_flag(LEGACY_DONE_MIGRATION, now).await?;
        return Ok(LegacyFold::Folded(0));
    }
    let folded = carried.len();
    carried.extend(existing);
    let set = SessionMetaSet::from_records(carried, cap);
    store
        .commit_session_meta_migration(set.records().to_vec(), LEGACY_DONE_MIGRATION, now)
        .await?;
    Ok(LegacyFold::Folded(folded))
}

/// Where the legacy file lived: `~/.cadre/done.json`.
#[must_use]
pub fn legacy_done_path() -> PathBuf {
    crate::home::home_dir().join(".cadre").join("done.json")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation::store::{ConversationStore, SqliteConversationStore};
    use crate::testing::TempDir;

    const T: &str = "2026-08-22T00:00:00.000Z";

    fn done(session_id: &str, at: &str) -> SessionMetaRecord {
        SessionMetaRecord {
            session_id: session_id.to_string(),
            name: None,
            done: true,
            updated_at: at.to_string(),
            kept: false,
            branched_from: None,
            pending_branch_seed: None,
            suspension: None,
            rewind_ledger: None,
        }
    }

    fn ids(set: &SessionMetaSet) -> Vec<&str> {
        set.records()
            .iter()
            .map(|record| record.session_id.as_str())
            .collect()
    }

    #[test]
    fn set_done_reports_whether_anything_changed() {
        let mut set = SessionMetaSet::default();
        assert!(set.set_done("s-1", true, T));
        assert!(
            !set.set_done("s-1", true, T),
            "marking it again changes nothing"
        );
        assert!(set.set_done("s-1", false, T));
        assert!(
            !set.set_done("s-1", false, T),
            "un-marking an unmarked session changes nothing"
        );
    }

    #[test]
    fn set_name_reports_whether_anything_changed() {
        let mut set = SessionMetaSet::default();
        assert!(set.set_name("s-1", "the deploy one", T));
        assert!(
            !set.set_name("s-1", "the deploy one", T),
            "the same name again changes nothing"
        );
        assert!(set.set_name("s-1", "the other one", T));
        assert_eq!(set.name("s-1"), Some("the other one"));
    }

    #[test]
    fn flag_omits_the_field_rather_than_writing_false() {
        let mut set = SessionMetaSet::default();
        assert_eq!(set.flag("s-1"), None);
        set.set_done("s-1", true, T);
        assert_eq!(set.flag("s-1"), Some(true));
    }

    /// A name and a flag are one row: un-doing a session somebody renamed keeps the name.
    ///
    /// This is the property that makes one mechanism worth having. Two stores would have made it an
    /// interaction nobody had to think about, and therefore one nobody would have.
    #[test]
    fn un_doing_a_renamed_session_keeps_its_name() {
        let mut set = SessionMetaSet::default();
        set.set_name("s-1", "the deploy one", T);
        set.set_done("s-1", true, T);
        set.set_done("s-1", false, T);
        assert_eq!(set.name("s-1"), Some("the deploy one"));
        assert_eq!(set.flag("s-1"), None);
        assert_eq!(
            set.len(),
            1,
            "the row survives because it still says something"
        );
    }

    /// …and a row that says nothing is deleted rather than kept as a `done = 0` tombstone.
    #[test]
    fn un_doing_a_session_with_no_name_drops_the_row() {
        let mut set = SessionMetaSet::default();
        set.set_done("s-1", true, T);
        set.set_done("s-1", false, T);
        assert!(set.is_empty());
    }

    #[test]
    fn evicts_the_oldest_record_at_the_cap() {
        let mut set = SessionMetaSet::with_cap(2);
        set.set_done("s-1", true, T);
        set.set_done("s-2", true, T);
        set.set_done("s-3", true, T);
        assert_eq!(ids(&set), ["s-2", "s-3"]);
        assert!(!set.contains("s-1"));
    }

    /// Re-marking does not refresh a session's position, because it is not a change.
    #[test]
    fn re_marking_does_not_move_an_id_to_the_back() {
        let mut set = SessionMetaSet::with_cap(2);
        set.set_done("s-1", true, T);
        set.set_done("s-2", true, T);
        set.set_done("s-1", true, T);
        set.set_done("s-3", true, T);
        assert_eq!(ids(&set), ["s-2", "s-3"]);
    }

    /// A real change *does* move it, which is what keeps the in-memory order and the order the store
    /// reads back from disagreeing.
    #[test]
    fn a_real_change_moves_a_record_to_the_back() {
        let mut set = SessionMetaSet::with_cap(2);
        set.set_done("s-1", true, T);
        set.set_done("s-2", true, T);
        set.set_name("s-1", "still wanted", T);
        set.set_done("s-3", true, T);
        assert_eq!(
            ids(&set),
            ["s-1", "s-3"],
            "s-2 is now the least recently changed"
        );
    }

    /// **The ordering issue #369 is about.** The cap prunes by age of write, which says nothing
    /// about whether the session still exists — so a name set long ago on a session still in use
    /// was evicted while rows for deleted transcripts survived in front of it. Seeing a session
    /// refreshes its place, so what the cap takes is a row nobody has seen.
    #[test]
    fn a_seen_session_survives_the_cap_ahead_of_one_nobody_has_seen() {
        let mut set = SessionMetaSet::with_cap(2);
        set.set_name("s-live", "the deploy one", T);
        // Written later, so on write order alone this row outranks the name above it.
        set.set_done("s-gone", true, T);

        assert!(set.touch("s-live"), "the set knows this session");
        set.set_done("s-new", true, T);

        assert_eq!(
            ids(&set),
            ["s-live", "s-new"],
            "the row nobody has seen is what went"
        );
        assert_eq!(set.name("s-live"), Some("the deploy one"));
    }

    /// Seeing a session nobody named or filed must not spend a cap slot on an empty row.
    #[test]
    fn touching_a_session_with_no_record_creates_nothing() {
        let mut set = SessionMetaSet::default();
        assert!(!set.touch("s-unknown"));
        assert!(set.is_empty());
    }

    /// A touch is the daemon noticing a transcript, not a person changing anything: the fields and
    /// the timestamp are left exactly as the person left them.
    #[test]
    fn touching_changes_nothing_a_person_chose() {
        let mut set = SessionMetaSet::default();
        set.set_name("s-1", "the deploy one", T);
        set.set_done("s-1", true, T);
        assert!(set.touch("s-1"));
        let record = set.get("s-1").expect("record");
        assert_eq!(record.name.as_deref(), Some("the deploy one"));
        assert!(record.done);
        assert_eq!(
            record.updated_at, T,
            "seeing a session is not a person changing it"
        );
    }

    #[test]
    fn from_records_keeps_the_newest_at_the_cap_and_collapses_duplicates() {
        let set = SessionMetaSet::from_records(
            [done("a", T), done("b", T), done("b", T), done("c", T)],
            2,
        );
        assert_eq!(ids(&set), ["b", "c"]);
    }

    /// The duplicate a one-pass loop misses: its first occurrence has already been evicted by the
    /// time the repeat arrives, so it reads as new and takes a second slot.
    #[test]
    fn from_records_collapses_a_duplicate_whose_first_occurrence_was_already_evicted() {
        let set = SessionMetaSet::from_records(
            [done("a", T), done("b", T), done("c", T), done("a", T)],
            2,
        );
        assert_eq!(ids(&set), ["b", "c"]);
    }

    // --------------------------------------------------------- the legacy file

    #[tokio::test]
    async fn a_missing_legacy_file_is_no_ids_rather_than_an_error() {
        let dir = TempDir::new("cadre-meta-missing");
        assert_eq!(
            read_legacy_done_ids(&dir.join("done.json")).await.unwrap(),
            Vec::<String>::new()
        );
    }

    #[tokio::test]
    async fn a_malformed_legacy_file_is_no_ids_rather_than_an_error() {
        let dir = TempDir::new("cadre-meta-malformed");
        let path = dir.join("done.json");
        std::fs::write(&path, "{ this is not json").unwrap();
        assert_eq!(
            read_legacy_done_ids(&path).await.unwrap(),
            Vec::<String>::new()
        );
    }

    /// A file whose `sessions` key is the wrong *type* is malformed too — it must not coerce.
    #[tokio::test]
    async fn a_wrongly_typed_sessions_key_is_no_ids() {
        let dir = TempDir::new("cadre-meta-wrong-type");
        let path = dir.join("done.json");
        std::fs::write(&path, r#"{"sessions": "s-1"}"#).unwrap();
        assert_eq!(
            read_legacy_done_ids(&path).await.unwrap(),
            Vec::<String>::new()
        );
    }

    #[tokio::test]
    async fn folds_a_legacy_file_into_the_table_once_and_leaves_it_on_disk() {
        let dir = TempDir::new("cadre-meta-fold");
        let path = dir.join("done.json");
        std::fs::write(&path, r#"{"sessions":["s-1","s-2"]}"#).unwrap();
        let store = SqliteConversationStore::new(dir.join("cadre.db"));

        assert_eq!(
            fold_legacy_done_file(&path, &store, 512, T).await.unwrap(),
            LegacyFold::Folded(2)
        );
        assert_eq!(
            store
                .load()
                .await
                .unwrap()
                .iter()
                .map(|record| record.session_id.clone())
                .collect::<Vec<_>>(),
            ["s-1".to_string(), "s-2".to_string()]
        );
        assert!(path.exists(), "the file is left where it is, not deleted");

        // **The marker, not the file's absence, is what stops a second fold.** Un-file everything and
        // restart: without the marker the next boot would resurrect both.
        store.save(&[]).await.unwrap();
        assert_eq!(
            fold_legacy_done_file(&path, &store, 512, T).await.unwrap(),
            LegacyFold::AlreadyDone
        );
        assert_eq!(store.load().await.unwrap(), Vec::new());
        store.close().await.unwrap();
    }

    /// A row already in the table wins: the file knows only ids, and the row may carry a name.
    #[tokio::test]
    async fn folding_does_not_overwrite_a_row_the_table_already_has() {
        let dir = TempDir::new("cadre-meta-fold-existing");
        let path = dir.join("done.json");
        std::fs::write(&path, r#"{"sessions":["s-1"]}"#).unwrap();
        let store = SqliteConversationStore::new(dir.join("cadre.db"));
        store
            .save(&[SessionMetaRecord {
                session_id: "s-1".to_string(),
                name: Some("the deploy one".to_string()),
                done: false,
                updated_at: T.to_string(),
                kept: false,
                branched_from: None,
                pending_branch_seed: None,
                suspension: None,
                rewind_ledger: None,
            }])
            .await
            .unwrap();

        assert_eq!(
            fold_legacy_done_file(&path, &store, 512, T).await.unwrap(),
            LegacyFold::Folded(0)
        );
        let rows = store.load().await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name.as_deref(), Some("the deploy one"));
        assert!(!rows[0].done, "the table's answer stands");
        store.close().await.unwrap();
    }

    /// No file is still a fold: the marker goes down so the read never happens again.
    #[tokio::test]
    async fn a_daemon_with_no_legacy_file_records_the_migration_anyway() {
        let dir = TempDir::new("cadre-meta-fold-none");
        let store = SqliteConversationStore::new(dir.join("cadre.db"));
        assert_eq!(
            fold_legacy_done_file(&dir.join("done.json"), &store, 512, T)
                .await
                .unwrap(),
            LegacyFold::Folded(0)
        );
        assert_eq!(
            fold_legacy_done_file(&dir.join("done.json"), &store, 512, T)
                .await
                .unwrap(),
            LegacyFold::AlreadyDone
        );
        store.close().await.unwrap();
    }

    /// **At the cap the legacy flag loses, not the name.** A bare `done` id out of a retired file is
    /// worth less than a row carrying a name somebody typed, and eviction takes the front of the
    /// queue — so the file's ids have to go in front. The first draft appended them and would have
    /// evicted the named row instead. (Raised by an independent review.)
    #[tokio::test]
    async fn folding_at_the_cap_evicts_the_legacy_flag_and_keeps_the_name() {
        let dir = TempDir::new("cadre-meta-fold-cap");
        let path = dir.join("done.json");
        std::fs::write(&path, r#"{"sessions":["s-old"]}"#).unwrap();
        let store = SqliteConversationStore::new(dir.join("cadre.db"));
        store
            .save(&[SessionMetaRecord {
                session_id: "s-named".to_string(),
                name: Some("the deploy one".to_string()),
                done: false,
                updated_at: T.to_string(),
                kept: false,
                branched_from: None,
                pending_branch_seed: None,
                suspension: None,
                rewind_ledger: None,
            }])
            .await
            .unwrap();

        assert_eq!(
            fold_legacy_done_file(&path, &store, 1, T).await.unwrap(),
            LegacyFold::Folded(1)
        );
        let rows = store.load().await.unwrap();
        assert_eq!(rows.len(), 1, "the cap holds");
        assert_eq!(
            rows[0].session_id, "s-named",
            "and the named row is what survived"
        );
        store.close().await.unwrap();
    }

    /// A repeat inside the file collapses, so the count is sessions carried over rather than lines
    /// read.
    #[tokio::test]
    async fn folding_collapses_a_repeated_id_inside_the_file() {
        let dir = TempDir::new("cadre-meta-fold-dup");
        let path = dir.join("done.json");
        std::fs::write(&path, r#"{"sessions":["s-1","s-1"]}"#).unwrap();
        let store = SqliteConversationStore::new(dir.join("cadre.db"));

        assert_eq!(
            fold_legacy_done_file(&path, &store, 512, T).await.unwrap(),
            LegacyFold::Folded(1)
        );
        assert_eq!(store.load().await.unwrap().len(), 1);
        store.close().await.unwrap();
    }
}

#[cfg(test)]
mod provider_switch_tests {
    use super::*;
    #[test]
    fn suspensions_survive_capacity_pressure_and_release_only_on_resume() {
        let mut set = SessionMetaSet::with_cap(1);
        set.set_suspension("source", Some(r#"{"reason":"provider-switched"}"#), "T1");
        set.set_name("other", "another session", "T2");
        assert!(set.get("source").unwrap().suspension.is_some());
        assert!(set.get("other").is_none());
        let mut restored = SessionMetaSet::from_records(set.records().to_vec(), 1);
        assert!(restored.get("source").unwrap().suspension.is_some());
        restored.set_suspension("source", None, "T3");
        assert!(restored.get("source").is_none());
    }
}

#[cfg(test)]
mod rewind_ledger_tests {
    use super::*;

    #[test]
    fn resuming_the_source_never_clears_or_evicts_its_rewind_ledger() {
        let mut set = SessionMetaSet::with_cap(1);
        let ledger =
            r#"{"generation":1,"operations":[{"requestId":"op","recovery":{"prompt":"unsent"}}]}"#;
        set.set_rewind_ledger("source", Some(ledger), "T1");
        set.set_suspension("source", Some(r#"{"reason":"rewound"}"#), "T1");
        set.set_suspension("source", None, "T2");
        set.set_name("other", "different session", "T3");
        assert_eq!(
            set.get("source").unwrap().rewind_ledger.as_deref(),
            Some(ledger)
        );
        assert!(set.get("source").unwrap().suspension.is_none());
        assert!(set.get("other").is_none());
        let restored = SessionMetaSet::from_records(set.records().to_vec(), 1);
        assert_eq!(
            restored.get("source").unwrap().rewind_ledger.as_deref(),
            Some(ledger)
        );
    }

    #[test]
    fn a_ledger_only_row_is_not_empty_and_idempotent_writes_keep_its_place() {
        let mut set = SessionMetaSet::with_cap(2);
        assert!(set.set_rewind_ledger("source", Some("ledger"), "T1"));
        set.set_name("other", "named", "T2");
        assert!(!set.get("source").unwrap().is_empty());
        assert!(!set.set_rewind_ledger("source", Some("ledger"), "T3"));
        assert_eq!(set.records()[0].session_id, "source");
        assert_eq!(set.records()[0].updated_at, "T1");
        assert!(set.set_rewind_ledger("source", None, "T4"));
        assert!(set.get("source").is_none());
    }
}
