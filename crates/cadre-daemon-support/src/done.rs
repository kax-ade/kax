//! `~/.cadre/done.json` — which conversations somebody has declared finished.
//!
//! The persistence half of the Done gesture
//! (`docs/superpowers/specs/2026-08-22-session-done-design.md`, D9 and §3.4). One file, one key, a
//! list of session ids; loaded once at daemon boot into a [`DoneSet`] and written through whenever
//! the flag changes.
//!
//! # Why a file of its own rather than a column
//!
//! The obvious home — a `done` column on the `conversation` table — is keyed by `conversation_id`,
//! and that is `None` for every *mirrored* session until somebody awakens it. Those are exactly the
//! sessions that accumulate and therefore exactly the ones a user wants to file away, so the flag
//! would be unreadable for its whole target population. The store also has to be readable
//! **synchronously** while a summary is built (`register_deferred_mirror` runs under the daemon's
//! state lock, where nothing may await), which a database read cannot be. Loading the whole thing at
//! boot is what keeps every `await` out of that lock.
//!
//! # Honest context: the closest precedent persists nothing
//!
//! `session.rename` is in-memory only — a user-chosen name is silently replaced by the directory
//! basename on the next daemon restart, and it is not permission-gated either. `done` is persisted
//! anyway because it is *shared* (design D2): a restart that un-files sessions for a whole team is
//! worse than one that forgets a name. Making rename durable is deliberately out of scope (§4 of the
//! spec), so the inconsistency is recorded here rather than fixed.

use std::path::PathBuf;

/// How many session ids the file keeps.
///
/// A cap is not optional: session ids are minted without bound over a daemon's life (every
/// discovered transcript is one), the whole file is read at boot and rewritten in full on every
/// gesture, and nothing ever *removes* an id whose transcript has been deleted. Unbounded, the file
/// is a slow leak in the one place a leak is durable.
///
/// 512 is chosen the way the client caps `selectionMemory`: far more than a human will file by hand
/// (an id is ~40 bytes here, so the file stays around 20 kB and the rewrite stays trivial), and
/// small enough to be a real bound. Eviction is **oldest-written first**, because the flag a user set
/// longest ago is the one they are least likely to still be looking at.
pub const DEFAULT_DONE_CAP: usize = 512;

/// The whole of what can go wrong reading or writing the file.
///
/// **There is no `Malformed` variant, unlike [`crate::projects::store::StoreError`]**, and that is a
/// deliberate divergence rather than an omission. A corrupt `state.json` is refused there because
/// answering "you have no projects" would silently un-register every project the user added and then
/// overwrite the file. Here the equivalent cost is that some sessions stop being marked done — a
/// list-tidying convenience — and the alternative is a daemon that will not boot until somebody
/// hand-edits a JSON file they have never heard of. So a malformed file costs the flags, loudly, and
/// the daemon starts.
#[derive(Debug, thiserror::Error)]
pub enum DoneStoreError {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// Only ever produced *serialising*, never parsing. See the type's own note.
    #[error("{0}")]
    Serialize(#[from] serde_json::Error),
}

/// The persistence seam. One implementation ships ([`JsonDoneStore`]); the daemon treats the whole
/// dependency as optional, so a manager built without one keeps the flag in memory exactly as
/// `session.rename` keeps a name.
#[async_trait::async_trait]
pub trait DoneStore: Send + Sync {
    /// The ids on disk, **oldest-written first**. A missing or malformed file is an empty list.
    ///
    /// # Errors
    ///
    /// I/O failures other than "no such file". A caller that cannot act on those should still boot;
    /// see the type-level note on [`DoneStoreError`].
    async fn load(&self) -> Result<Vec<String>, DoneStoreError>;

    /// Replace the file with `session_ids`, in the order given.
    ///
    /// # Errors
    ///
    /// Whatever the write failed with. The caller reports it into the session's own event stream —
    /// the flag is already applied in memory, so a store that will not write must not take the
    /// gesture down with it.
    async fn save(&self, session_ids: &[String]) -> Result<(), DoneStoreError>;
}

/// The flags, in memory: an insertion-ordered set of session ids, capped.
///
/// A `Vec` rather than a `HashSet` beside an order list, because the order **is** the eviction
/// policy and two containers would be two answers to "which is the oldest". Linear scan is right at
/// this size for the same reason the daemon's own `OrderedMap` scans linearly: the cap is a few
/// hundred, and a lookup happens once per summary built rather than once per event.
#[derive(Clone, Debug)]
pub struct DoneSet {
    /// Oldest write first, so the front is what eviction takes.
    order: Vec<String>,
    cap: usize,
}

impl Default for DoneSet {
    fn default() -> Self {
        Self::with_cap(DEFAULT_DONE_CAP)
    }
}

impl DoneSet {
    /// A cap of 0 is raised to 1: "remember nothing" is not a configuration this has, and silently
    /// dropping the flag the user just set would look like the gesture failing.
    #[must_use]
    pub fn with_cap(cap: usize) -> Self {
        Self { order: Vec::new(), cap: cap.max(1) }
    }

    /// Rehydrate from a store's `load`, keeping the **newest** `cap` ids.
    ///
    /// Duplicates collapse to their first occurrence: a hand-edited file may hold one, and two
    /// entries for one session would waste a cap slot and make the eviction order ambiguous.
    ///
    /// **De-duplicated before the cap is applied, not while it is.** Feeding the list straight into
    /// [`Self::mark`] deduplicates only against the ids still inside the window, so a repeat that
    /// arrives after its first occurrence has already been evicted reads as new and takes a second
    /// slot: `[a, b, c, a]` at a cap of 2 gives `[c, a]` rather than `[b, c]`. Two passes cost
    /// nothing at boot and make the answer independent of the cap. (Raised by an independent review.)
    #[must_use]
    pub fn from_ids(ids: impl IntoIterator<Item = String>, cap: usize) -> Self {
        let mut unique: Vec<String> = Vec::new();
        for id in ids {
            if !unique.iter().any(|seen| *seen == id) {
                unique.push(id);
            }
        }
        let mut set = Self::with_cap(cap);
        for id in unique {
            set.mark(id);
        }
        set
    }

    #[must_use]
    pub fn contains(&self, session_id: &str) -> bool {
        self.order.iter().any(|id| id == session_id)
    }

    /// The value `SessionSummary::done` takes for this session.
    ///
    /// `None` rather than `Some(false)` when it is not done: the protocol omits the field for the
    /// common case (spec §3.1), so the roster does not grow a key per session to say "no".
    #[must_use]
    pub fn flag(&self, session_id: &str) -> Option<bool> {
        self.contains(session_id).then_some(true)
    }

    /// Apply `done`, and say whether anything actually changed.
    ///
    /// The answer is what makes the command idempotent *cheaply*: `session.setDone` crosses a relay
    /// and may be retried (design D5), and a retry that changes nothing must not rewrite the file.
    pub fn set(&mut self, session_id: &str, done: bool) -> bool {
        if done {
            if self.contains(session_id) {
                return false;
            }
            self.mark(session_id.to_string());
            true
        } else {
            let Some(at) = self.order.iter().position(|id| id == session_id) else {
                return false;
            };
            self.order.remove(at);
            true
        }
    }

    /// Push onto the back and evict from the front. Re-marking an id already present keeps its
    /// original position, so a no-op command cannot buy a session another lifetime in the file at the
    /// expense of a flag somebody set later.
    fn mark(&mut self, session_id: String) {
        if self.contains(&session_id) {
            return;
        }
        self.order.push(session_id);
        while self.order.len() > self.cap {
            self.order.remove(0);
        }
    }

    /// The ids as they should be written: oldest first.
    #[must_use]
    pub fn ids(&self) -> &[String] {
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
}

/// `~/.cadre/done.json`.
///
/// The whole file is `{ "sessions": [...] }` — one key, so it has room to grow other per-session
/// flags without a migration, which is the shape
/// [`crate::projects::store::JsonProjectStore`] chose for `state.json` and for the same reason.
pub struct JsonDoneStore {
    path: PathBuf,
}

impl JsonDoneStore {
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// The default location, `~/.cadre/done.json`.
    #[must_use]
    pub fn at_home() -> Self {
        Self::new(crate::home::home_dir().join(".cadre").join("done.json"))
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct DoneFile {
    #[serde(default)]
    sessions: Vec<String>,
}

/// A scratch file no other writer can be using: `done.json.<pid>.<n>.tmp`.
///
/// The same construction, for the same reasons, as `cadred::paths::scratch_path` — the pid separates
/// two processes writing one state directory (a `cadre daemon` in a terminal and the desktop app's
/// own), and the counter separates two writes inside one process, which is what a person clicking
/// Done twice produces. A shared scratch name would put the corruption straight back: the loser's
/// half-written file is what the winner's `rename` would publish.
fn scratch_path(path: &std::path::Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    let mut scratch = path.file_name().map_or_else(
        || std::ffi::OsString::from("done.json"),
        std::ffi::OsStr::to_os_string,
    );
    scratch.push(format!(".{}.{seq}.tmp", std::process::id()));
    path.with_file_name(scratch)
}

#[async_trait::async_trait]
impl DoneStore for JsonDoneStore {
    async fn load(&self) -> Result<Vec<String>, DoneStoreError> {
        let raw = match tokio::fs::read_to_string(&self.path).await {
            Ok(raw) => raw,
            // A first run has no file. Anything else — a permission problem, a directory in the way
            // — is reported, because returning an empty list for it would present as "nothing is
            // done" and the next gesture would overwrite the file the daemon could not read.
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.into()),
        };
        match serde_json::from_str::<DoneFile>(&raw) {
            Ok(file) => Ok(file.sessions),
            // **Malformed costs the flags, not the boot**, which is the opposite of
            // `JsonProjectStore`'s refusal. See [`DoneStoreError`] for why the two differ. Loud,
            // because the next write replaces whatever was in there.
            Err(err) => {
                eprintln!(
                    "[cadre] {} is invalid ({err}) -- starting with no sessions marked done; the \
                     next Done gesture will replace the file",
                    self.path.display()
                );
                Ok(Vec::new())
            }
        }
    }

    async fn save(&self, session_ids: &[String]) -> Result<(), DoneStoreError> {
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let body = serde_json::to_string_pretty(&DoneFile { sessions: session_ids.to_vec() })?;
        // **Written to a sibling and renamed over the target**, where `JsonProjectStore::save`
        // truncates in place. The difference is what an interrupted write costs: a half-written
        // `done.json` reads as malformed on the next boot and every flag in it is gone, and this
        // file is rewritten on a *user gesture* — a click — rather than once at shutdown, so there
        // are far more moments at which a crash or a full disk can land inside the write. `rename`
        // within one directory replaces atomically on both platforms this ships on.
        //
        // **Both failure paths clean up.** A `write` that dies part-way (a full disk) has already
        // created the scratch, so returning through `?` would leave a truncated `done.json.<pid>.N.tmp`
        // in the state directory for ever — litter that accumulates one file per failed click. (Raised
        // by an independent review, which was right that only the `rename` path was covered.)
        let scratch = scratch_path(&self.path);
        if let Err(err) = tokio::fs::write(&scratch, format!("{body}\n")).await {
            let _ = tokio::fs::remove_file(&scratch).await;
            return Err(err.into());
        }
        if let Err(err) = tokio::fs::rename(&scratch, &self.path).await {
            let _ = tokio::fs::remove_file(&scratch).await;
            return Err(err.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadre-done-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[tokio::test]
    async fn round_trips_the_ids_in_write_order() {
        let dir = temp_dir("round-trip");
        let store = JsonDoneStore::new(dir.join("done.json"));
        store.save(&["s-1".to_string(), "s-2".to_string()]).await.expect("save");
        assert_eq!(store.load().await.expect("load"), vec!["s-1".to_string(), "s-2".to_string()]);
    }

    #[tokio::test]
    async fn a_missing_file_is_no_flags_rather_than_an_error() {
        let dir = temp_dir("missing");
        let store = JsonDoneStore::new(dir.join("nope.json"));
        assert_eq!(store.load().await.expect("load"), Vec::<String>::new());
    }

    /// The store's half of "a malformed file costs the flags, not the boot".
    #[tokio::test]
    async fn a_malformed_file_is_no_flags_rather_than_an_error() {
        let dir = temp_dir("malformed");
        let path = dir.join("done.json");
        std::fs::write(&path, "{ this is not json").expect("write");
        assert_eq!(JsonDoneStore::new(&path).load().await.expect("load"), Vec::<String>::new());
    }

    /// A file whose `sessions` key is the wrong *type* is malformed too — it must not coerce.
    #[tokio::test]
    async fn a_wrongly_typed_sessions_key_is_no_flags() {
        let dir = temp_dir("wrong-type");
        let path = dir.join("done.json");
        std::fs::write(&path, r#"{"sessions": "s-1"}"#).expect("write");
        assert_eq!(JsonDoneStore::new(&path).load().await.expect("load"), Vec::<String>::new());
    }

    /// The scratch file is not left behind, and is never mistaken for the store itself.
    #[tokio::test]
    async fn saving_leaves_exactly_one_file() {
        let dir = temp_dir("scratch");
        let store = JsonDoneStore::new(dir.join("done.json"));
        store.save(&["s-1".to_string()]).await.expect("save");
        store.save(&["s-1".to_string(), "s-2".to_string()]).await.expect("save");
        let names: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["done.json".to_string()]);
    }

    #[test]
    fn set_reports_whether_anything_changed() {
        let mut set = DoneSet::default();
        assert!(set.set("s-1", true));
        assert!(!set.set("s-1", true), "marking it again changes nothing");
        assert!(set.set("s-1", false));
        assert!(!set.set("s-1", false), "un-marking an unmarked session changes nothing");
    }

    #[test]
    fn flag_omits_the_field_rather_than_writing_false() {
        let mut set = DoneSet::default();
        assert_eq!(set.flag("s-1"), None);
        set.set("s-1", true);
        assert_eq!(set.flag("s-1"), Some(true));
    }

    #[test]
    fn evicts_the_oldest_written_id_at_the_cap() {
        let mut set = DoneSet::with_cap(2);
        set.set("s-1", true);
        set.set("s-2", true);
        set.set("s-3", true);
        assert_eq!(set.ids(), ["s-2".to_string(), "s-3".to_string()]);
        assert!(!set.contains("s-1"));
    }

    /// Re-marking does not refresh a session's position.
    #[test]
    fn re_marking_does_not_move_an_id_to_the_back() {
        let mut set = DoneSet::with_cap(2);
        set.set("s-1", true);
        set.set("s-2", true);
        set.set("s-1", true);
        set.set("s-3", true);
        assert_eq!(set.ids(), ["s-2".to_string(), "s-3".to_string()]);
    }

    #[test]
    fn from_ids_keeps_the_newest_at_the_cap_and_collapses_duplicates() {
        let ids = ["a", "b", "b", "c"].map(str::to_string);
        let set = DoneSet::from_ids(ids, 2);
        assert_eq!(set.ids(), ["b".to_string(), "c".to_string()]);
    }

    /// The duplicate that a one-pass `mark` loop misses: its first occurrence has already been
    /// evicted by the time the repeat arrives, so it reads as new and takes a second slot.
    #[test]
    fn from_ids_collapses_a_duplicate_whose_first_occurrence_was_already_evicted() {
        let ids = ["a", "b", "c", "a"].map(str::to_string);
        let set = DoneSet::from_ids(ids, 2);
        assert_eq!(set.ids(), ["b".to_string(), "c".to_string()]);
    }

    /// A `save` that cannot publish its scratch reports **and** removes it: one `.tmp` per failed
    /// click would otherwise accumulate in the state directory for ever.
    ///
    /// Provoked at the `rename`, by putting a directory where `done.json` should be. The `write`
    /// half's cleanup cannot be provoked from here — the scratch name carries a private counter, so a
    /// test cannot pre-block the exact path — and is defensive rather than fenced. Said out loud
    /// rather than covered by a case that would pass either way.
    #[tokio::test]
    async fn a_save_that_cannot_publish_leaves_no_scratch_behind() {
        let dir = temp_dir("failed-publish");
        let path = dir.join("done.json");
        std::fs::create_dir(&path).expect("a directory in the way");
        let store = JsonDoneStore::new(&path);

        assert!(store.save(&["s-1".to_string()]).await.is_err());

        let litter: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert_eq!(litter, Vec::<String>::new());
    }
}
