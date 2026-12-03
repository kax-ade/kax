//! `conversation/store.ts` — the durable half of the split.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{BindingSpec, SessionMode, Vendor};
use rusqlite::{params, Connection, OptionalExtension};

/// One vendor transcript belonging to a conversation.
///
/// `native_session_id` is the dedup key (§3.3 "Identity"): resuming in place keeps it stable, so
/// rediscovery is idempotent and rescanning cannot mint a second conversation for one thread.
/// `owned` is the guard that stops CADRE copying or GC'ing a human's own files (§2.2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArtifactRecord {
    pub conversation_id: String,
    pub vendor: Vendor,
    pub native_session_id: String,
    pub machine_id: String,
    /// Where the vendor keeps it. Never relocated — the anti-lock-in property of §2.2.
    pub path: String,
    pub project_key: Option<String>,
    /// Set for subagent transcripts, which live beside the main one (§8.7).
    pub subpath: Option<String>,
    pub seq_from: Option<i64>,
    pub seq_to: Option<i64>,
    pub owned: bool,
}

/// A conversation a vendor was bound to, with its working directory and every span that vendor was
/// bound — what the #1476 repair weighs an unclaimed transcript against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundConversation {
    pub id: String,
    pub cwd: String,
    /// `(started_at, ended_at)` of every binding of the vendor asked about, oldest first. `None`
    /// is a binding never closed — still live, or left open by a daemon that did not shut down.
    pub bindings: Vec<(String, Option<String>)>,
    /// Whether any transcript of that vendor is filed under it already. A filed conversation is
    /// never given another by the repair, but it still counts as a possible owner: it may have
    /// written a second transcript an older daemon never filed.
    pub filed: bool,
}

/// One row of the lineage that lets a conversation span vendors (§2.2).
///
/// The TypeScript writes `interface BindingRecord extends BindingSpec`; here the spec is a field,
/// because `liveBinding` immediately destructures the extra keys back off it and a nested struct
/// says that plainly.
#[derive(Clone, Debug, PartialEq)]
pub struct BindingRecord {
    pub conversation_id: String,
    pub spec: BindingSpec,
    pub started_at: String,
    pub ended_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConversationRecord {
    pub id: String,
    pub project_id: Option<String>,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// What `createConversation` is given.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct NewConversation {
    pub id: String,
    pub project_id: Option<String>,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub at: String,
}

/// One PTY-backed process, keyed by the vendor session it is executing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveSessionRecord {
    pub native_session_id: String,
    pub pid: i64,
    pub cwd: String,
    pub started_at: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ConversationError {
    #[error("{0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// A `vendor` or `mode` column holding something the protocol does not define. Distinct from
    /// [`ConversationError::Sqlite`] because the database is fine and the *data* is not, which is
    /// the difference between "retry" and "somebody wrote to this file by hand".
    #[error("unrecognised {field} in the database: {value:?}")]
    Unrecognised { field: &'static str, value: String },
}

/// The durable half of the split (§2.2).
///
/// Async even though SQLite is synchronous — see [`SqliteConversationStore`] for what the async
/// is actually buying (a `spawn_blocking` hop and a lazy open), and why the TypeScript's reason
/// for it does not carry over.
#[async_trait::async_trait]
pub trait ConversationStore: Send + Sync {
    async fn create_conversation(&self, record: NewConversation) -> Result<(), ConversationError>;
    async fn get_conversation(
        &self,
        id: &str,
    ) -> Result<Option<ConversationRecord>, ConversationError>;
    async fn record_artifact(&self, artifact: ArtifactRecord) -> Result<(), ConversationError>;
    async fn artifacts_for(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<ArtifactRecord>, ConversationError>;
    /// The conversation owning this vendor transcript, or `None`. Idempotent rediscovery (§3.3).
    async fn conversation_for_native_id(
        &self,
        native_session_id: &str,
    ) -> Result<Option<String>, ConversationError>;
    /// End the live binding, if any, and open a new one — **in one transaction**.
    ///
    /// Atomicity is invariant I1: two live bindings mean two processes with the same
    /// `--session-id` writing the same transcript in the same cwd, which is corruption rather
    /// than a tunable race.
    async fn open_binding(
        &self,
        conversation_id: &str,
        binding: BindingSpec,
        at: &str,
    ) -> Result<(), ConversationError>;
    async fn close_binding(&self, conversation_id: &str, at: &str)
        -> Result<(), ConversationError>;
    async fn live_binding(
        &self,
        conversation_id: &str,
    ) -> Result<Option<BindingSpec>, ConversationError>;
    async fn binding_history(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<BindingRecord>, ConversationError>;
    async fn close(&self) -> Result<(), ConversationError>;

    /// Every conversation a `vendor` binding ran in that has a `cwd`, with whether a transcript of
    /// that vendor is filed under it (#1476).
    ///
    /// The candidates for re-linking a transcript an older daemon never filed. Defaulted to none so
    /// a store with no history to repair — every test double — needs nothing to stay valid; the
    /// repair then does nothing, which is what it did before it existed.
    async fn conversations_bound_to(
        &self,
        _vendor: Vendor,
    ) -> Result<Vec<BoundConversation>, ConversationError> {
        Ok(Vec::new())
    }

    /// PTY-backed processes this daemon owns (§2.2's `live_session`).
    ///
    /// **Optional**, unlike everything above it. The conversation/binding rows are what the split
    /// *is* — a store that cannot hold them is not a store — whereas this table answers a question
    /// only a daemon that launches processes has, and several in-memory stores (in tests, and in
    /// anything embedding the manager) have no business growing a process table to stay valid.
    ///
    /// Modelled as a downcast rather than as three methods that might fail: the TypeScript's
    /// `recordLiveSession?:` lets a caller *ask* whether the capability is there, and a default
    /// method returning an error would only let it find out by trying.
    fn as_live_sessions(&self) -> Option<&dyn LiveSessionStore> {
        None
    }
}

#[async_trait::async_trait]
pub trait LiveSessionStore: Send + Sync {
    async fn record_live_session(&self, record: LiveSessionRecord)
        -> Result<(), ConversationError>;
    async fn clear_live_session(&self, native_session_id: &str) -> Result<(), ConversationError>;
    async fn live_sessions(&self) -> Result<Vec<LiveSessionRecord>, ConversationError>;
}

/// **Byte-identical to `store.ts`'s `SCHEMA`.** The same file has to satisfy both readers, so this
/// is a copy and not a re-derivation; the comments are the TypeScript's too, because they explain
/// choices this port did not make.
const SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  title TEXT,
  -- Not in the design's literal schema (§2.2), and the schema cannot do its job without it: every
  -- resume path -- native --resume, transcript restore, project association -- needs the working
  -- directory, and no other table carries it (artifact.path is the transcript, not the cwd).
  cwd TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact (
  conversation_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  -- (vendor, native_session_id) rather than the design's bare UNIQUE on the id: the id namespaces
  -- are the vendors' own — Claude UUIDs, Codex ULIDs — and nothing guarantees they never collide.
  -- A collision under the bare constraint would silently rewrite one vendor's artifact row with
  -- another's path.
  native_session_id TEXT NOT NULL,
  project_key TEXT,
  subpath TEXT,
  machine_id TEXT NOT NULL,
  path TEXT NOT NULL,
  seq_from INTEGER,
  seq_to INTEGER,
  owned INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS artifact_native_id ON artifact (vendor, native_session_id);
CREATE INDEX IF NOT EXISTS artifact_by_conversation ON artifact (conversation_id);
CREATE TABLE IF NOT EXISTS binding (
  conversation_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  mode TEXT NOT NULL,
  profile_id TEXT,
  model TEXT,
  endpoint TEXT,
  mcp TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
-- Terminal size (§7.3) is added by MIGRATIONS below as term_cols / term_rows -- not here, because
-- CREATE TABLE IF NOT EXISTS does nothing to a database that already exists, so a P1 cadre.db would
-- keep the old shape and every INSERT would fail with 'no such column'. Named term_* because ROWS is
-- a SQL keyword (window-frame syntax) and a bare column of that name is a trap for the next query.
-- Invariant I1, as a database constraint rather than a code convention: at most one row per
-- conversation may have ended_at IS NULL.
CREATE UNIQUE INDEX IF NOT EXISTS binding_one_live
  ON binding (conversation_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS binding_by_conversation ON binding (conversation_id, started_at);
-- §2.2 specifies this 'from the SessionStart hook'; §3.3 then measures that
-- ~/.claude/sessions/<pid>.json is already an accurate live registry and the hook is unnecessary
-- for liveness. P2 fills it from the other side: a PTY this daemon launched appears in no vendor
-- registry, so its liveness is CADRE's own to record.
CREATE TABLE IF NOT EXISTS live_session (
  native_session_id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  cwd TEXT NOT NULL,
  started_at TEXT NOT NULL
);
-- What a *person* chose about a session: the name they typed, and whether they filed it away. See
-- `crate::session_meta` for the whole rationale; the two that matter here are the key and the
-- placement.
--
-- Keyed by **session_id, not conversation_id**. Columns on `conversation` would have been the
-- obvious home and are wrong: `conversation_id` is NULL for every mirrored session until somebody
-- awakens it, which is exactly the population that accumulates and therefore exactly the one a user
-- names or files. A mirrored session's id is derived from its transcript and is stable across
-- restarts, which is what makes this key readable at boot.
--
-- A whole new table needs no MIGRATIONS entry, unlike a new *column*: CREATE TABLE IF NOT EXISTS
-- does create it on a database that already exists. `upgrades_a_database_written_before_session_meta`
-- proves that rather than assuming it, because the comment beside `live_session` above records what
-- it cost to assume the opposite once.
CREATE TABLE IF NOT EXISTS session_meta (
  session_id TEXT PRIMARY KEY,
  name TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  parent_session_id TEXT,
  kept INTEGER NOT NULL DEFAULT 0,
  branched_from TEXT,
  pending_branch_seed TEXT,
  suspension TEXT,
  rewind_ledger TEXT
);
-- What a transcript said it was about, so a restart inherits it instead of re-deriving from zero.
-- See [`crate::mirror_title`] for why this is not a column on `session_meta`: that table means a
-- person chose this name, and `mark_title` reads its presence to decide whether it may write
-- `summary.name` at all — so a derived title stored there would freeze the row it describes.
--
-- `size` is the transcript's length when the title was read. It is the same growth trigger the
-- in-memory memo uses, persisted: Claude rewrites its `ai-title` as a conversation develops, so a
-- title is only good for the file length it was derived at.
--
-- `cwd` is where the conversation ran. It arrived for #485, which asked at boot whether the folder
-- was registered and deleted the rows that said no; that pass is gone and the column is provenance
-- now — which folder a remembered title belongs to, for a conversation whose transcript may since
-- have moved. NULL for a row written before the column existed, and no longer grounds for dropping
-- one — see [`crate::mirror_title::MirrorTitleRecord::cwd`].
CREATE TABLE IF NOT EXISTS mirror_title (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  cwd TEXT
);
-- What `locate` read out of a transcript, so a restart does not read it again.
--
-- `mirror_title` above saves the *title* pass; this saves the *adoption* pass, which is the larger
-- of the two. Discovery walks both vendor roots on every boot and, for each `.jsonl` it has not seen,
-- opens the file to learn which session it is and where it ran. `tracked` and the `rejected` memo are
-- in memory only, so after a restart every file is unseen again: ~2,507 of them on the machine this
-- was written for, ~180 ms warm and ~28 s cold. Keyed by `(size, modified_ms)`, an unchanged file
-- needs a `stat` and nothing more.
--
-- Keyed by **path**, unlike `mirror_title`, because that is the question being asked — have I read
-- this file before — and it is asked before anything knows a session id. A vendor that moves a file
-- costs one re-read at the new path, which is correct rather than merely acceptable: the old path is
-- retired by the same sweep that retires a deleted transcript.
--
-- **A NULL `session_id` means `locate` refused the file**, and storing that is most of the value:
-- roughly 1,500 of those 2,507 are subagent transcripts and non-interactive rollouts that are re-read
-- and re-refused on every boot. `size` and `modified_ms` are the refusal's key exactly as they are the
-- adoption's — mtime alone cannot see a completing write, which is why both are in the comparison.
CREATE TABLE IF NOT EXISTS mirror_entry (
  path TEXT PRIMARY KEY,
  vendor TEXT NOT NULL,
  session_id TEXT,
  resume_id TEXT,
  cwd TEXT,
  size INTEGER NOT NULL,
  modified_ms INTEGER NOT NULL,
  created_ms INTEGER,
  updated_at TEXT NOT NULL,
  parent_session_id TEXT,
  parent_tool_call_id TEXT,
  subagent_path TEXT,
  rules INTEGER,
  spawn_source TEXT,
  spawn_source_detail TEXT
);
-- One-time migrations that have already run, so they do not run again. The only key so far is
-- `done.json`, the file `session_meta` replaced: the fold has to be idempotent across restarts even
-- after the user has cleared every flag it carried over, so an empty table cannot be the question,
-- and the file is deliberately left on disk rather than deleted.
-- Who composed each turn this daemon delivered, so a conversation rebuilt from the vendor's
-- transcript -- a restart's rediscovery, a history page past the replay ring -- can say so again
-- (#1133). See `crate::turn_attribution`. Hashes of the text, never the text.
CREATE TABLE IF NOT EXISTS turn_attribution (
  vendor TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  sent_hash TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  attribution TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS turn_attribution_by_session
  ON turn_attribution (vendor, native_session_id);
CREATE TABLE IF NOT EXISTS daemon_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
";

/// Additive column migrations, applied after [`SCHEMA`] and each ignored when it has already run.
///
/// SQLite has no `ADD COLUMN IF NOT EXISTS`, and it raises a plain error for a duplicate column,
/// so "try it and swallow the failure" *is* the idempotent form. Kept to additive changes only:
/// anything that rewrites data needs a version counter, and nothing here does yet.
const MIGRATIONS: &[&str] = &[
    "ALTER TABLE binding ADD COLUMN profile_id TEXT",
    "ALTER TABLE binding ADD COLUMN term_cols INTEGER",
    "ALTER TABLE binding ADD COLUMN term_rows INTEGER",
    // `conversation.cwd` is declared in [`SCHEMA`] above as well, which reads like a duplicate and
    // is not: the declaration serves a database being created now, and this serves one that already
    // exists. The column was added to `SCHEMA` after the first databases were written, so those kept
    // the five-column shape and every `create_conversation` failed with `no column named cwd` — and
    // a spawn records its conversation before it launches anything, so the daemon could start no
    // session at all. Exactly what the comment beside `live_session` warns about, missed once.
    "ALTER TABLE conversation ADD COLUMN cwd TEXT",
    // `mirror_title.cwd`, declared in [`SCHEMA`] as well and for the same non-duplicate reason as
    // the line above: #471 shipped the four-column table, so every database written between #471 and
    // #485 has it, and `put` would fail with `no column named cwd` on all of them. Unlike the
    // conversation case that failure is not fatal — a lost title costs one re-derivation — which is
    // exactly why it needs the migration rather than being caught by something breaking loudly.
    "ALTER TABLE mirror_title ADD COLUMN cwd TEXT",
    // `session_meta.parent_session_id` shipped on 2026-09-02 and was withdrawn the next day (see
    // `crate::session_meta`'s module doc). Nothing reads or writes it; the migration stays because a
    // database that already has the column must keep matching a database that never did.
    "ALTER TABLE session_meta ADD COLUMN parent_session_id TEXT",
    // `session_meta.kept` (#977): a conversation somebody took over, so it is never hidden as an
    // agent's run. `DEFAULT 0` gives every row written before it the answer it always had.
    "ALTER TABLE session_meta ADD COLUMN kept INTEGER NOT NULL DEFAULT 0",
    // `session_meta.branched_from` (#1027): what a branched session was branched from, as the
    // protocol's `SessionBranchOrigin` JSON. NULL on every row written before — none was a branch.
    "ALTER TABLE session_meta ADD COLUMN branched_from TEXT",
    "ALTER TABLE session_meta ADD COLUMN pending_branch_seed TEXT",
    "ALTER TABLE session_meta ADD COLUMN suspension TEXT",
    "ALTER TABLE session_meta ADD COLUMN rewind_ledger TEXT",
    // `mirror_entry`'s subagent link and its rules version (`crate::mirror_entry::LOCATE_RULES`).
    // Declared in `SCHEMA` for a database created now, added here for every one written before -
    // and `rules` being NULL on those rows is what makes every cached refusal re-locate once, which
    // is the whole point: the subagent transcripts those rows refused are sessions now.
    "ALTER TABLE mirror_entry ADD COLUMN parent_session_id TEXT",
    "ALTER TABLE mirror_entry ADD COLUMN parent_tool_call_id TEXT",
    "ALTER TABLE mirror_entry ADD COLUMN rules INTEGER",
    // What started the conversation (#977). NULL on every older row, which is harmless: those rows
    // were written under `LOCATE_RULES` 2, so `matches` refuses them and they are located again.
    "ALTER TABLE mirror_entry ADD COLUMN spawn_source TEXT",
    "ALTER TABLE mirror_entry ADD COLUMN spawn_source_detail TEXT",
    "ALTER TABLE mirror_entry ADD COLUMN subagent_path TEXT",
];

/// SQLite's own wording for a column that is already there — the one failure a rerun may ignore.
fn is_duplicate_column(err: &rusqlite::Error) -> bool {
    err.to_string().to_lowercase().contains("duplicate column")
}

/// SQLite under `~/.cadre/`, through `rusqlite` — the same file `node:sqlite` writes (§1.2, §2.2).
///
/// **Opened lazily.** The TypeScript has two reasons and only one of them survives the port:
/// `node:sqlite` is unflagged only from Node 24 and this repo supports Node 22, which `rusqlite`
/// makes irrelevant. The reason that does carry over is the one with a test: *a store constructed
/// by a test harness that then writes nothing must not leave a database file behind in a real home
/// directory.*
///
/// # What the `async` is buying
///
/// Not what it buys in the TypeScript (there it is the lazy `import`). Here every statement runs
/// under [`tokio::task::spawn_blocking`], because `rusqlite` is synchronous and a `PRAGMA
/// synchronous` fsync on a slow disk would otherwise stall a runtime worker — including the one
/// pumping transcript events. The `Mutex` is what makes one connection usable from many tasks;
/// SQLite's own threading modes are not something to rely on across a C-binding boundary.
///
/// Holds paths and ids, never transcript content (§2.2).
pub struct SqliteConversationStore {
    path: PathBuf,
    db: tokio::sync::Mutex<Option<Arc<Mutex<Connection>>>>,
}

impl SqliteConversationStore {
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            db: tokio::sync::Mutex::new(None),
        }
    }

    /// The default location, `~/.cadre/cadre.db`.
    #[must_use]
    pub fn at_home() -> Self {
        Self::new(crate::home::home_dir().join(".cadre").join("cadre.db"))
    }

    async fn open(&self) -> Result<Arc<Mutex<Connection>>, ConversationError> {
        let mut guard = self.db.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(Arc::clone(existing));
        }
        let path = self.path.clone();
        // A failed open must not poison every later call — the TypeScript drops its rejected
        // promise for the same reason. Here that is free: nothing is stored unless it succeeded.
        let connection =
            tokio::task::spawn_blocking(move || -> Result<Connection, ConversationError> {
                // `:memory:` is SQLite's in-memory database, not a path — creating a directory for it
                // would leave a stray `:memory:`-shaped folder wherever the process happened to run.
                if path != Path::new(":memory:") {
                    if let Some(parent) = path.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                }
                let db = Connection::open(&path)?;
                // WAL + synchronous=NORMAL is SQLite's crash-safe fast write configuration: cold
                // boot writes hundreds of mirror_entry / mirror_title cache rows, and default
                // DELETE journal + FULL sync turns each row into multiple fsyncs.
                if path != Path::new(":memory:") {
                    db.execute_batch(
                        "PRAGMA journal_mode = WAL;
                         PRAGMA synchronous = NORMAL;
                         PRAGMA busy_timeout = 5000;",
                    )?;
                }
                // SQLite creates the file `0o644`, and it holds binding and conversation rows (#755).
                // Best-effort: the daemon's start-time hardening covers a file this misses.
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt as _;
                    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
                }
                db.execute_batch(SCHEMA)?;
                for migration in MIGRATIONS {
                    if let Err(err) = db.execute_batch(migration) {
                        // Only "already applied" is tolerable. Swallowing everything would let a
                        // locked, corrupt or permission-denied database open successfully and then
                        // fail on the first binding write, with the error surfacing somewhere that
                        // cannot explain it.
                        if !is_duplicate_column(&err) {
                            return Err(err.into());
                        }
                    }
                }
                Ok(db)
            })
            .await
            .expect("sqlite open task")?;
        let shared = Arc::new(Mutex::new(connection));
        *guard = Some(Arc::clone(&shared));
        Ok(shared)
    }

    /// Has this one-time migration already run?
    ///
    /// # Errors
    ///
    /// Whatever the read failed with.
    pub async fn migration_flag(&self, key: &str) -> Result<bool, ConversationError> {
        let key = key.to_string();
        self.with_db(move |db| {
            Ok(db
                .query_row(
                    "SELECT value FROM daemon_meta WHERE key = ?",
                    params![key],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .is_some())
        })
        .await
    }

    /// Record that it has, stamped with `at` so a later reader can see *when*.
    ///
    /// # Errors
    ///
    /// Whatever the write failed with.
    pub async fn set_migration_flag(&self, key: &str, at: &str) -> Result<(), ConversationError> {
        let key = key.to_string();
        let at = at.to_string();
        self.with_db(move |db| {
            db.execute(
                "INSERT INTO daemon_meta (key, value) VALUES (?, ?) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, at],
            )?;
            Ok(())
        })
        .await
    }

    /// Publish a migration's rows **and** its marker in one transaction.
    ///
    /// Two calls would not do. Saving the rows and then failing to mark the migration leaves a boot
    /// that has already imported the flags and a file that will import them again — so a user who
    /// clears one in between has it resurrected by the next restart, which is the exact failure the
    /// marker exists to prevent. Marking first and then failing to save would lose the import
    /// instead. One transaction has neither half. (Raised by an independent review.)
    ///
    /// # Errors
    ///
    /// Whatever the transaction failed with; nothing is left applied.
    pub async fn commit_session_meta_migration(
        &self,
        records: Vec<crate::session_meta::SessionMetaRecord>,
        key: &str,
        at: &str,
    ) -> Result<(), ConversationError> {
        let key = key.to_string();
        let at = at.to_string();
        self.with_db(move |db| {
            in_transaction(db, |db| {
                replace_session_meta(db, &records)?;
                db.execute(
                    "INSERT INTO daemon_meta (key, value) VALUES (?, ?) \
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, at],
                )?;
                Ok(())
            })
        })
        .await
    }

    async fn with_db<T, F>(&self, work: F) -> Result<T, ConversationError>
    where
        F: FnOnce(&Connection) -> Result<T, ConversationError> + Send + 'static,
        T: Send + 'static,
    {
        let db = self.open().await?;
        tokio::task::spawn_blocking(move || {
            let connection = db.lock().expect("sqlite connection");
            work(&connection)
        })
        .await
        .expect("sqlite task")
    }
}

/// Rolls the transaction back unless it is disarmed — the cleanup half of [`in_transaction`].
///
/// A `Drop` guard rather than two `if` arms, so an **unwind** through the body is cleaned up too.
/// (Raised by an independent review.) Be clear about what that is worth here: a panic inside `work`
/// happens while `with_db` holds the connection `Mutex`, which poisons it, and every later
/// `db.lock().expect("sqlite connection")` then panics as well. So on today's code a panicking body
/// is already fatal to the store in a louder way than an open transaction would be, and this guard is
/// defence in depth rather than the fix for an observable bug. It earns its place by making the
/// helper correct on its own terms instead of correct-because-of-something-two-functions-away.
struct RollbackOnDrop<'a>(Option<&'a Connection>);

impl RollbackOnDrop<'_> {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for RollbackOnDrop<'_> {
    fn drop(&mut self) {
        let Some(db) = self.0 else { return };
        if db.execute_batch("ROLLBACK").is_ok() {
            return;
        }
        /*
          **A rollback that fails is only worth reporting when it left us latched**, and those are two
          different situations behind one `Err`.

          SQLite auto-rolls-back some failures itself, and `ROLLBACK` then returns "cannot rollback -
          no transaction is active" — a complaint about work already done, and noise. What matters is
          the other case: still inside a transaction, on a connection every store trait shares, which
          is the wedge this whole helper exists to prevent arriving by a second route. Swallowing both
          hid it behind whatever error sent us here. (Raised by an independent review.)
        */
        if !db.is_autocommit() {
            eprintln!(
                "[cadre] the conversation store is stuck inside a transaction: a rollback failed \
                 and the connection is shared, so later writes will fail until the daemon restarts"
            );
        }
    }
}

/// Run `work` inside `BEGIN IMMEDIATE` … `COMMIT`, rolling back on **any** exit that is not a commit.
///
/// # Why this is a function and not four copies
///
/// It was four copies. `rusqlite`'s `transaction()` needs `&mut Connection`, which
/// [`SqliteConversationStore::with_db`] deliberately does not hand out (one shared handle behind a
/// `Mutex`), so the explicit form has to exist. What it must not do is stay hand-copied, because the
/// part that gets omitted is invisible at every individual site — three of the four omitted it, and
/// the issue that prompted this fix counted only two of the three.
///
/// # The part that was omitted
///
/// **SQLite leaves the transaction *active* when `COMMIT` returns `SQLITE_BUSY`**, and the documented
/// recovery is to `ROLLBACK`. Three sites rolled back when the *body* failed and did nothing when the
/// `COMMIT` itself failed, so a busy commit returned its error to one caller and left an open
/// transaction on the handle every other store trait shares. The next writer then fails with
/// `cannot start a transaction within a transaction` and keeps failing until the daemon restarts —
/// reported nowhere near the cause. Issue #515.
///
/// Not a likely failure. No pragmas are set, so this is rollback-journal mode on a single connection
/// with little self-contention; what reaches it is another process holding a **read** transaction on
/// the file when this one tries to upgrade to EXCLUSIVE (a backup tool, an editor, a second daemon),
/// or a disk error. Low-probability, high-blast-radius and **latching**, which is the shape that gets
/// diagnosed as "the daemon randomly stopped persisting things".
///
/// # Why `BEGIN IMMEDIATE` rather than `BEGIN DEFERRED`
///
/// **Not** because deferred would let two writers interleave a read-then-write — it would not. A
/// deferred transaction takes SHARED on its first read and RESERVED on its first *write*, and only
/// one connection may hold RESERVED, so a second writer is refused at its first write rather than
/// allowed to duplicate the first one's decision. The comment this replaced claimed otherwise, on
/// three of these call sites, and was wrong. (Raised by an independent review; checked against
/// SQLite's lock ladder rather than taken on trust.)
///
/// The real reason is **where** the refusal lands. `IMMEDIATE` takes the writer slot at `BEGIN`, so a
/// contended transaction fails before it has read anything and the caller retries a clean attempt.
/// Deferred fails part-way, after the reads that chose what to write, which is a harder thing to
/// recover from and a much harder thing to reason about at each call site.
///
/// # Errors
///
/// Whatever `work`, `BEGIN` or `COMMIT` failed with. Nothing is left applied. The connection is left
/// usable unless the rollback *also* failed, which is the one case this cannot repair — and which it
/// therefore reports, rather than returning an error about something else and staying quiet about the
/// store being latched.
pub(super) fn in_transaction<T>(
    db: &Connection,
    work: impl FnOnce(&Connection) -> Result<T, ConversationError>,
) -> Result<T, ConversationError> {
    db.execute_batch("BEGIN IMMEDIATE")?;
    // Armed from here: every path out below this line rolls back except the disarm after a commit.
    let mut guard = RollbackOnDrop(Some(db));
    let value = work(db)?;
    db.execute_batch("COMMIT")?;
    guard.disarm();
    Ok(value)
}

/// The vendor's spelling in the `conversations` table.
///
/// Delegates to the protocol's own table rather than restating it. This used to be a third
/// hand-written `match` over `Vendor` — one of three in this workspace — and a vendor added to the
/// enum compiled here only because each of them had to be edited by hand. The protocol's version
/// is fenced against serde's renames (`wire_names_agree_with_serde`), so this inherits that fence
/// instead of needing its own.
fn vendor_str(vendor: Vendor) -> &'static str {
    cadre_protocol::binding::vendor_wire_name(vendor)
}

/// …and back. Derived from [`vendor_str`] over the protocol's own vendor list, so the two
/// directions cannot disagree and a new vendor needs no edit here at all.
fn parse_vendor(raw: &str) -> Result<Vendor, ConversationError> {
    cadre_protocol::binding::VENDORS
        .into_iter()
        .find(|vendor| vendor_str(*vendor) == raw)
        .ok_or_else(|| ConversationError::Unrecognised {
            field: "vendor",
            value: raw.to_string(),
        })
}

fn mode_str(mode: SessionMode) -> &'static str {
    match mode {
        SessionMode::Sdk => "sdk",
        SessionMode::Pty => "pty",
        SessionMode::Acp => "acp",
    }
}

fn parse_mode(raw: &str) -> Result<SessionMode, ConversationError> {
    match raw {
        "sdk" => Ok(SessionMode::Sdk),
        "pty" => Ok(SessionMode::Pty),
        "acp" => Ok(SessionMode::Acp),
        other => Err(ConversationError::Unrecognised {
            field: "mode",
            value: other.to_string(),
        }),
    }
}

/// The three statements `openBinding` runs between `BEGIN IMMEDIATE` and `COMMIT`.
///
/// Split out so the caller's rollback path is one `if`, rather than a `?` in the middle of a
/// transaction that would leave it open.
fn open_binding_body(
    db: &Connection,
    conversation_id: &str,
    binding: &BindingSpec,
    at: &str,
) -> Result<(), ConversationError> {
    db.execute(
        "UPDATE binding SET ended_at = ? WHERE conversation_id = ? AND ended_at IS NULL",
        params![at, conversation_id],
    )?;
    db.execute(
        "INSERT INTO binding (conversation_id, vendor, mode, profile_id, model, endpoint, mcp,          term_cols, term_rows, started_at, ended_at)          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        params![
            conversation_id,
            vendor_str(binding.vendor),
            mode_str(binding.mode),
            binding.profile_id,
            binding.model,
            binding.endpoint,
            binding
                .mcp
                .as_ref()
                .map(|mcp| serde_json::to_string(mcp).expect("mcp names are strings")),
            binding.cols,
            binding.rows,
            at,
        ],
    )?;
    db.execute(
        "UPDATE conversation SET updated_at = ? WHERE id = ?",
        params![at, conversation_id],
    )?;
    Ok(())
}

#[async_trait::async_trait]
impl ConversationStore for SqliteConversationStore {
    async fn create_conversation(&self, record: NewConversation) -> Result<(), ConversationError> {
        self.with_db(move |db| {
            db.execute(
                "INSERT INTO conversation (id, project_id, title, cwd, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?) \
                 ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at",
                params![
                    record.id,
                    record.project_id,
                    record.title,
                    record.cwd,
                    record.at,
                    record.at
                ],
            )?;
            Ok(())
        })
        .await
    }

    async fn get_conversation(
        &self,
        id: &str,
    ) -> Result<Option<ConversationRecord>, ConversationError> {
        let id = id.to_string();
        self.with_db(move |db| {
            let row = db
                .query_row(
                    "SELECT id, project_id, title, cwd, created_at, updated_at FROM conversation \
                     WHERE id = ?",
                    params![id],
                    |row| {
                        Ok(ConversationRecord {
                            id: row.get(0)?,
                            project_id: row.get(1)?,
                            title: row.get(2)?,
                            cwd: row.get(3)?,
                            created_at: row.get(4)?,
                            updated_at: row.get(5)?,
                        })
                    },
                )
                .optional()?;
            Ok(row)
        })
        .await
    }

    async fn record_artifact(&self, artifact: ArtifactRecord) -> Result<(), ConversationError> {
        self.with_db(move |db| {
            // `(vendor, native_session_id)` is UNIQUE, so rediscovery of the same transcript
            // updates rather than duplicating — the idempotency §2.2 asks the constraint to
            // provide.
            db.execute(
                "INSERT INTO artifact (conversation_id, vendor, native_session_id, project_key, \
                 subpath, machine_id, path, seq_from, seq_to, owned) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT(vendor, native_session_id) DO UPDATE SET \
                   conversation_id = excluded.conversation_id, path = excluded.path, \
                   project_key = excluded.project_key, subpath = excluded.subpath, \
                   machine_id = excluded.machine_id, \
                   seq_from = excluded.seq_from, seq_to = excluded.seq_to, owned = excluded.owned",
                params![
                    artifact.conversation_id,
                    vendor_str(artifact.vendor),
                    artifact.native_session_id,
                    artifact.project_key,
                    artifact.subpath,
                    artifact.machine_id,
                    artifact.path,
                    artifact.seq_from,
                    artifact.seq_to,
                    i64::from(artifact.owned),
                ],
            )?;
            Ok(())
        })
        .await
    }

    async fn artifacts_for(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<ArtifactRecord>, ConversationError> {
        let conversation_id = conversation_id.to_string();
        self.with_db(move |db| {
            let mut stmt = db.prepare(
                "SELECT conversation_id, vendor, native_session_id, project_key, subpath, \
                 machine_id, path, seq_from, seq_to, owned FROM artifact WHERE conversation_id = ?",
            )?;
            let rows = stmt.query_map(params![conversation_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, Option<i64>>(7)?,
                    row.get::<_, Option<i64>>(8)?,
                    row.get::<_, i64>(9)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let row = row?;
                out.push(ArtifactRecord {
                    conversation_id: row.0,
                    vendor: parse_vendor(&row.1)?,
                    native_session_id: row.2,
                    project_key: row.3,
                    subpath: row.4,
                    machine_id: row.5,
                    path: row.6,
                    seq_from: row.7,
                    seq_to: row.8,
                    owned: row.9 != 0,
                });
            }
            Ok(out)
        })
        .await
    }

    async fn conversation_for_native_id(
        &self,
        native_session_id: &str,
    ) -> Result<Option<String>, ConversationError> {
        let native_session_id = native_session_id.to_string();
        self.with_db(move |db| {
            Ok(db
                .query_row(
                    "SELECT conversation_id FROM artifact WHERE native_session_id = ?",
                    params![native_session_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?)
        })
        .await
    }

    async fn open_binding(
        &self,
        conversation_id: &str,
        binding: BindingSpec,
        at: &str,
    ) -> Result<(), ConversationError> {
        let conversation_id = conversation_id.to_string();
        let at = at.to_string();
        self.with_db(move |db| {
            // Atomicity here is invariant I1 (see the trait): two live bindings mean two processes
            // with the same `--session-id` writing the same transcript in the same cwd. The
            // `BEGIN IMMEDIATE` argument lives in [`in_transaction`] now — and note that the version
            // of this comment which claimed deferred would let two writers both end the binding and
            // both insert was **wrong**; only one connection may hold RESERVED, so the second is
            // refused at its first write. What `IMMEDIATE` buys is that the refusal arrives before
            // the `UPDATE` has read anything, so the retry is a clean attempt.
            in_transaction(db, |db| {
                open_binding_body(db, &conversation_id, &binding, &at)
            })
        })
        .await
    }

    async fn close_binding(
        &self,
        conversation_id: &str,
        at: &str,
    ) -> Result<(), ConversationError> {
        let conversation_id = conversation_id.to_string();
        let at = at.to_string();
        self.with_db(move |db| {
            db.execute(
                "UPDATE binding SET ended_at = ? WHERE conversation_id = ? AND ended_at IS NULL",
                params![at, conversation_id],
            )?;
            Ok(())
        })
        .await
    }

    async fn live_binding(
        &self,
        conversation_id: &str,
    ) -> Result<Option<BindingSpec>, ConversationError> {
        Ok(self
            .binding_history(conversation_id)
            .await?
            .into_iter()
            .find(|row| row.ended_at.is_none())
            .map(|row| row.spec))
    }

    async fn binding_history(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<BindingRecord>, ConversationError> {
        let conversation_id = conversation_id.to_string();
        self.with_db(move |db| {
            // `ORDER BY started_at, rowid` — the timestamps are caller-supplied and two bindings
            // opened in the same millisecond would otherwise come back in an arbitrary order,
            // which is exactly the pair a rebind produces.
            let mut stmt = db.prepare(
                "SELECT conversation_id, vendor, mode, profile_id, model, endpoint, mcp, term_cols, \
                 term_rows, started_at, ended_at FROM binding WHERE conversation_id = ? \
                 ORDER BY started_at, rowid",
            )?;
            let rows = stmt.query_map(params![conversation_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<i64>>(7)?,
                    row.get::<_, Option<i64>>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, Option<String>>(10)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let row = row?;
                out.push(BindingRecord {
                    conversation_id: row.0,
                    spec: BindingSpec {
                        vendor: parse_vendor(&row.1)?,
                        mode: parse_mode(&row.2)?,
                        profile_id: row.3,
                        model: row.4,
                        /*
                          **Deliberately not a column, and `None` is the point rather than a gap.**

                          Every other field here is persisted so an awakening relaunches the binding
                          it had. The permission mode is the one field where restoring the last
                          value is the wrong answer: `bypass` means "stop asking anybody", and a
                          conversation that comes back days later with the gate still off would be
                          running on a decision nobody made about *this* session, in a window nobody
                          had open when it was taken. So an awakened binding starts where a fresh
                          one does — asking — and somebody has to say otherwise again, in front of
                          the conversation they are saying it about.

                          Fail-closed by construction: adding a column later would silently reverse
                          this, so it is stated here rather than left to be inferred from a schema.
                        */
                        permission_mode: None,
                        endpoint: row.5,
                        mcp: row
                            .6
                            .as_deref()
                            .map(serde_json::from_str::<Vec<String>>)
                            .transpose()
                            .map_err(|err| ConversationError::Unrecognised {
                                field: "mcp",
                                value: err.to_string(),
                            })?,
                        cols: row.7,
                        rows: row.8,
                    },
                    started_at: row.9,
                    ended_at: row.10,
                });
            }
            Ok(out)
        })
        .await
    }

    async fn conversations_bound_to(
        &self,
        vendor: Vendor,
    ) -> Result<Vec<BoundConversation>, ConversationError> {
        let vendor = vendor_str(vendor).to_string();
        self.with_db(move |db| {
            let mut stmt = db.prepare(
                "SELECT c.id, c.cwd, b.started_at, b.ended_at, \
                   EXISTS (SELECT 1 FROM artifact a \
                           WHERE a.conversation_id = c.id AND a.vendor = ?1) \
                 FROM conversation c JOIN binding b ON b.conversation_id = c.id \
                 WHERE b.vendor = ?1 AND c.cwd IS NOT NULL AND c.cwd != '' \
                 ORDER BY c.id, b.started_at, b.rowid",
            )?;
            let rows = stmt.query_map(params![vendor], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, bool>(4)?,
                ))
            })?;
            let mut out: Vec<BoundConversation> = Vec::new();
            for row in rows {
                let (id, cwd, started, ended, filed) = row?;
                match out.last_mut() {
                    Some(last) if last.id == id => last.bindings.push((started, ended)),
                    _ => out.push(BoundConversation {
                        id,
                        cwd,
                        bindings: vec![(started, ended)],
                        filed,
                    }),
                }
            }
            Ok(out)
        })
        .await
    }

    async fn close(&self) -> Result<(), ConversationError> {
        // Awaited, not ignored: closing while an open is in flight would leave the freshly created
        // handle owned by nobody, and on Windows an unclosed handle makes the state directory
        // undeletable — a leak that surfaces as an unrelated failure somewhere else. The async
        // mutex is what serialises against a concurrent `open()`.
        let taken = self.db.lock().await.take();
        if let Some(db) = taken {
            // Dropping the last `Arc` closes the connection. Any statement still running holds a
            // clone, so this cannot pull the file out from under one.
            drop(db);
        }
        Ok(())
    }

    fn as_live_sessions(&self) -> Option<&dyn LiveSessionStore> {
        Some(self)
    }
}

/// `session_meta`: what a person named or filed away. See [`crate::session_meta`].
#[async_trait::async_trait]
impl crate::session_meta::SessionMetaStore for SqliteConversationStore {
    async fn load(
        &self,
    ) -> Result<
        Vec<crate::session_meta::SessionMetaRecord>,
        crate::session_meta::SessionMetaStoreError,
    > {
        Ok(self
            .with_db(move |db| {
                // **`ORDER BY rowid`, which is exactly the order `save` was given.** The eviction
                // queue is what this order *is* — a restart that re-read the rows in some other
                // order would evict a different session than the daemon that wrote them would have —
                // and `save` replaces the whole table in one transaction, so SQLite hands out rowids
                // in write order and nothing else is needed. If `save` ever stops replacing the whole
                // table, this has to change with it.
                //
                // **Not `updated_at` first**, which an earlier draft used and an independent review
                // was right to call the weaker key: it is a wall clock, so a machine whose clock goes
                // backwards would sort a row that was *just* changed to the front of the queue and
                // evict it next. The column is kept because it is worth having in the table, not
                // because anything sorts by it.
                let mut stmt = db.prepare(
                    "SELECT session_id, name, done, updated_at, kept, branched_from, pending_branch_seed, suspension, rewind_ledger FROM session_meta \
                     ORDER BY rowid",
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok(crate::session_meta::SessionMetaRecord {
                        session_id: row.get(0)?,
                        name: row.get(1)?,
                        done: row.get::<_, i64>(2)? != 0,
                        updated_at: row.get(3)?,
                        kept: row.get::<_, i64>(4)? != 0,
                        branched_from: row.get(5)?,
                        pending_branch_seed: row.get(6)?,
                        suspension: row.get(7)?,
                        rewind_ledger: row.get(8)?,
                    })
                })?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .await?)
    }

    async fn save(
        &self,
        records: &[crate::session_meta::SessionMetaRecord],
    ) -> Result<(), crate::session_meta::SessionMetaStoreError> {
        let records = records.to_vec();
        Ok(self
            .with_db(move |db| {
                // `BEGIN IMMEDIATE` for `open_binding`'s reason: the write lock is taken before the
                // `DELETE`, so a second writer serialises cleanly rather than both emptying the table
                // and interleaving their inserts. The whole-set replace is the contract
                // (`SessionMetaStore::save`) — it is what makes eviction free and what keeps the
                // in-memory order authoritative.
                in_transaction(db, |db| replace_session_meta(db, &records))
            })
            .await?)
    }
}

/// The body of `SessionMetaStore::save`, split out so the caller's rollback path is one `if` rather
/// than a `?` in the middle of an open transaction. Same shape as [`open_binding_body`].
fn replace_session_meta(
    db: &Connection,
    records: &[crate::session_meta::SessionMetaRecord],
) -> Result<(), ConversationError> {
    db.execute("DELETE FROM session_meta", [])?;
    for record in records {
        db.execute(
            "INSERT INTO session_meta (session_id, name, done, updated_at, kept, branched_from, pending_branch_seed, suspension, rewind_ledger)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                record.session_id,
                record.name,
                i64::from(record.done),
                record.updated_at,
                i64::from(record.kept),
                record.branched_from,
                record.pending_branch_seed,
                record.suspension,
                record.rewind_ledger
            ],
        )?;
    }
    Ok(())
}

/// `turn_attribution`: who composed each delivered turn. See [`crate::turn_attribution`].
#[async_trait::async_trait]
impl crate::turn_attribution::TurnAttributionStore for SqliteConversationStore {
    async fn load(
        &self,
    ) -> Result<
        Vec<crate::turn_attribution::TurnAttributionRecord>,
        crate::turn_attribution::TurnAttributionStoreError,
    > {
        self.with_db(move |db| {
            let mut stmt = db.prepare(
                "SELECT vendor, native_session_id, text_hash, sent_hash, sent_at, attribution
                 FROM turn_attribution ORDER BY rowid",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(crate::turn_attribution::TurnAttributionRecord {
                    vendor: row.get(0)?,
                    native_session_id: row.get(1)?,
                    text_hash: row.get(2)?,
                    sent_hash: row.get(3)?,
                    sent_at: row.get(4)?,
                    attribution: row.get(5)?,
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await
        .map_err(|err| crate::turn_attribution::TurnAttributionStoreError::Store(err.to_string()))
    }

    async fn put(
        &self,
        record: &crate::turn_attribution::TurnAttributionRecord,
        cap: usize,
    ) -> Result<(), crate::turn_attribution::TurnAttributionStoreError> {
        let record = record.clone();
        self.with_db(move |db| {
            db.execute(
                "INSERT INTO turn_attribution
                   (vendor, native_session_id, text_hash, sent_hash, sent_at, attribution)
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    record.vendor,
                    record.native_session_id,
                    record.text_hash,
                    record.sent_hash,
                    record.sent_at,
                    record.attribution
                ],
            )?;
            // Append-only, so `rowid` is the insertion order and the oldest rows are the lowest.
            // Under the cap the subquery finds no row and this deletes nothing.
            db.execute(
                "DELETE FROM turn_attribution WHERE rowid <= (
                     SELECT rowid FROM turn_attribution ORDER BY rowid DESC LIMIT 1 OFFSET ?
                 )",
                params![i64::try_from(cap).unwrap_or(i64::MAX)],
            )?;
            Ok(())
        })
        .await
        .map_err(|err| crate::turn_attribution::TurnAttributionStoreError::Store(err.to_string()))
    }
}

/// `mirror_title`: what a transcript said it was about. See [`crate::mirror_title`].
#[async_trait::async_trait]
impl crate::mirror_title::MirrorTitleStore for SqliteConversationStore {
    async fn load(
        &self,
    ) -> Result<
        Vec<crate::mirror_title::MirrorTitleRecord>,
        crate::mirror_title::MirrorTitleStoreError,
    > {
        self.with_db(move |db| {
            let mut stmt =
                db.prepare("SELECT session_id, title, size, updated_at, cwd FROM mirror_title")?;
            let rows = stmt.query_map([], |row| {
                Ok(crate::mirror_title::MirrorTitleRecord {
                    session_id: row.get(0)?,
                    title: row.get(1)?,
                    // Stored as SQLite's signed INTEGER, so a value that somehow went negative is a
                    // corrupt row rather than a real length. Clamped to 0, which re-derives it on the
                    // next sweep — the safe direction, since `titled_size` only ever *skips* work.
                    size: u64::try_from(row.get::<_, i64>(2)?).unwrap_or(0),
                    updated_at: row.get(3)?,
                    // An empty string is folded into `None` alongside a real NULL. Both mean "this
                    // row cannot answer the scope question", and treating `""` as a *directory* would
                    // hand `within("", cwd)` the empty root it explicitly refuses — so the row would
                    // survive the purge by being unanswerable in a second way.
                    cwd: row
                        .get::<_, Option<String>>(4)?
                        .filter(|cwd| !cwd.is_empty()),
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await
        .map_err(|err| crate::mirror_title::MirrorTitleStoreError::Store(err.to_string()))
    }

    async fn put(
        &self,
        record: &crate::mirror_title::MirrorTitleRecord,
        cap: usize,
    ) -> Result<(), crate::mirror_title::MirrorTitleStoreError> {
        let record = record.clone();
        self.with_db(move |db| {
            let cap_i64 = i64::try_from(cap).unwrap_or(i64::MAX);
            in_transaction(db, |db| {
                // UPSERT rather than the whole-table replace `session_meta` uses: this is written once
                // per derivation, and a cold boot deriving several hundred titles would otherwise rewrite
                // the entire table once per title.
                db.execute(
                    "INSERT INTO mirror_title (session_id, title, size, updated_at, cwd)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(session_id) DO UPDATE SET title = excluded.title,
                         size = excluded.size, updated_at = excluded.updated_at, cwd = excluded.cwd",
                    params![
                        record.session_id,
                        record.title,
                        i64::try_from(record.size).unwrap_or(i64::MAX),
                        record.updated_at,
                        record.cwd
                    ],
                )?;
                // Only run the full-table sort prune when the row count actually exceeds `cap`.
                // Under cap (almost every write), `SELECT COUNT(*)` avoids sorting the whole table
                // and allocating a temp B-tree on every insert.
                let count: i64 =
                    db.query_row("SELECT COUNT(*) FROM mirror_title", [], |row| row.get(0))?;
                if count > cap_i64 {
                    db.execute(
                        "DELETE FROM mirror_title WHERE session_id IN (
                             SELECT session_id FROM mirror_title
                             ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
                         )",
                        params![cap_i64],
                    )?;
                }
                Ok(())
            })
        })
        .await
        .map_err(|err| crate::mirror_title::MirrorTitleStoreError::Store(err.to_string()))
    }

    async fn delete(
        &self,
        session_ids: &[String],
    ) -> Result<(), crate::mirror_title::MirrorTitleStoreError> {
        if session_ids.is_empty() {
            // Before opening the database, not just before the statement. `with_db` *creates* the
            // file on first use, and the #485 purge calls this on every boot with nothing to do once
            // the one-time work is done — so without this a daemon whose store is otherwise untouched
            // would be handed a database it never asked for. Same property the lazy open exists for.
            return Ok(());
        }
        let session_ids = session_ids.to_vec();
        self.with_db(move |db| {
            // One transaction, one prepared statement, re-executed. Not a generated `IN (?, ?, …)`:
            // that is a fresh statement per call whose length is the caller's list, and SQLite caps a
            // statement's parameters (999 by default) — the purge's list is bounded only by
            // `DEFAULT_MIRROR_TITLE_CAP`, which is 8,192. So the shape that reads as the obvious one
            // would work on the reported 197 rows and fail on a full table.
            //
            // Nothing here reads before writing, so `BEGIN IMMEDIATE`'s early lock buys this site
            // nothing on its own — it is used because one transaction idiom in the file is worth
            // more than the distinction. See [`in_transaction`].
            in_transaction(db, |db| {
                let mut stmt = db.prepare("DELETE FROM mirror_title WHERE session_id = ?")?;
                for id in &session_ids {
                    stmt.execute(params![id])?;
                }
                Ok(())
            })
        })
        .await
        .map_err(|err| crate::mirror_title::MirrorTitleStoreError::Store(err.to_string()))
    }
}

/// The `locate` cache — see [`crate::mirror_entry`] for what it saves and why it is keyed by path.
#[async_trait::async_trait]
impl crate::mirror_entry::MirrorEntryStore for SqliteConversationStore {
    async fn load(
        &self,
    ) -> Result<
        Vec<crate::mirror_entry::MirrorEntryRecord>,
        crate::mirror_entry::MirrorEntryStoreError,
    > {
        self.with_db(move |db| {
            let mut stmt = db.prepare(
                "SELECT path, vendor, session_id, resume_id, cwd, size, modified_ms, updated_at,
                        parent_session_id, parent_tool_call_id, rules, spawn_source,
                        spawn_source_detail, subagent_path
                 FROM mirror_entry",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(crate::mirror_entry::MirrorEntryRecord {
                    path: row.get(0)?,
                    vendor: row.get(1)?,
                    session_id: row.get(2)?,
                    resume_id: row.get(3)?,
                    cwd: row.get(4)?,
                    // Clamped like `mirror_title.size`, and in the same safe direction: a corrupt
                    // length reads as 0, which matches no real file, so the entry is re-read rather
                    // than trusted. A cache whose failure mode is "do the work again" is the only
                    // acceptable one here, because the alternative is registering a session under
                    // the wrong id.
                    size: u64::try_from(row.get::<_, i64>(5)?).unwrap_or(0),
                    modified_ms: row.get(6)?,
                    updated_at: row.get(7)?,
                    parent_session_id: row.get(8)?,
                    parent_tool_call_id: row.get(9)?,
                    // A row written before the column is `None`, which `matches` reads as "older
                    // than this build's rules" and re-locates - the migration the column exists for.
                    rules: row
                        .get::<_, Option<i64>>(10)?
                        .and_then(|rules| u32::try_from(rules).ok()),
                    spawn_source: row.get(11)?,
                    spawn_source_detail: row.get(12)?,
                    subagent_path: row.get(13)?,
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await
        .map_err(|err| crate::mirror_entry::MirrorEntryStoreError::Store(err.to_string()))
    }

    async fn put(
        &self,
        record: &crate::mirror_entry::MirrorEntryRecord,
        cap: usize,
    ) -> Result<(), crate::mirror_entry::MirrorEntryStoreError> {
        let record = record.clone();
        self.with_db(move |db| {
            let cap_i64 = i64::try_from(cap).unwrap_or(i64::MAX);
            in_transaction(db, |db| {
                db.execute(
                    "INSERT INTO mirror_entry (path, vendor, session_id, resume_id, cwd, size,
                         modified_ms, updated_at, parent_session_id, parent_tool_call_id, rules,
                         spawn_source, spawn_source_detail, subagent_path)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(path) DO UPDATE SET vendor = excluded.vendor,
                         session_id = excluded.session_id, resume_id = excluded.resume_id,
                         cwd = excluded.cwd, size = excluded.size,
                         modified_ms = excluded.modified_ms, updated_at = excluded.updated_at,
                         parent_session_id = excluded.parent_session_id,
                         parent_tool_call_id = excluded.parent_tool_call_id, rules = excluded.rules,
                         spawn_source = excluded.spawn_source,
                         spawn_source_detail = excluded.spawn_source_detail, subagent_path = excluded.subagent_path",
                    params![
                        record.path,
                        record.vendor,
                        record.session_id,
                        record.resume_id,
                        record.cwd,
                        i64::try_from(record.size).unwrap_or(i64::MAX),
                        record.modified_ms,
                        record.updated_at,
                        record.parent_session_id,
                        record.parent_tool_call_id,
                        record.rules.map(i64::from),
                        record.spawn_source,
                        record.spawn_source_detail,
                        record.subagent_path
                    ],
                )?;
                let count: i64 =
                    db.query_row("SELECT COUNT(*) FROM mirror_entry", [], |row| row.get(0))?;
                if count > cap_i64 {
                    db.execute(
                        "DELETE FROM mirror_entry WHERE path IN (
                             SELECT path FROM mirror_entry
                             ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
                         )",
                        params![cap_i64],
                    )?;
                }
                Ok(())
            })
        })
        .await
        .map_err(|err| crate::mirror_entry::MirrorEntryStoreError::Store(err.to_string()))
    }

    async fn delete(
        &self,
        paths: &[String],
    ) -> Result<(), crate::mirror_entry::MirrorEntryStoreError> {
        if paths.is_empty() {
            // Before opening the database, as in `MirrorTitleStore::delete`: a sweep that retired
            // nothing must not create a `cadre.db` for a daemon that never wrote one.
            return Ok(());
        }
        let paths = paths.to_vec();
        self.with_db(move |db| {
            // One prepared statement re-executed rather than a generated `IN (?, ?, …)`, for
            // `MirrorTitleStore::delete`'s reason: SQLite caps a statement at 999 parameters by
            // default and this list is bounded only by `DEFAULT_MIRROR_ENTRY_CAP`, which is 16,384.
            in_transaction(db, |db| {
                let mut stmt = db.prepare("DELETE FROM mirror_entry WHERE path = ?")?;
                for path in &paths {
                    stmt.execute(params![path])?;
                }
                Ok(())
            })
        })
        .await
        .map_err(|err| crate::mirror_entry::MirrorEntryStoreError::Store(err.to_string()))
    }
}

/// §2.2's `live_session`: the PTY-backed processes this daemon owns.
#[async_trait::async_trait]
impl LiveSessionStore for SqliteConversationStore {
    async fn record_live_session(
        &self,
        record: LiveSessionRecord,
    ) -> Result<(), ConversationError> {
        self.with_db(move |db| {
            db.execute(
                "INSERT INTO live_session (native_session_id, pid, cwd, started_at) \
                 VALUES (?, ?, ?, ?) \
                 ON CONFLICT(native_session_id) DO UPDATE SET \
                   pid = excluded.pid, cwd = excluded.cwd, started_at = excluded.started_at",
                params![
                    record.native_session_id,
                    record.pid,
                    record.cwd,
                    record.started_at
                ],
            )?;
            Ok(())
        })
        .await
    }

    async fn clear_live_session(&self, native_session_id: &str) -> Result<(), ConversationError> {
        let native_session_id = native_session_id.to_string();
        self.with_db(move |db| {
            db.execute(
                "DELETE FROM live_session WHERE native_session_id = ?",
                params![native_session_id],
            )?;
            Ok(())
        })
        .await
    }

    async fn live_sessions(&self) -> Result<Vec<LiveSessionRecord>, ConversationError> {
        self.with_db(move |db| {
            let mut stmt = db.prepare(
                "SELECT native_session_id, pid, cwd, started_at FROM live_session \
                 ORDER BY started_at",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(LiveSessionRecord {
                    native_session_id: row.get(0)?,
                    pid: row.get(1)?,
                    cwd: row.get(2)?,
                    started_at: row.get(3)?,
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await
    }
}
