//! Raw-byte chat checkpoints. No Git command, filter, hook, branch or user index participates.
//! Restores retain displaced inodes under hidden, journalled backup names. External processes
//! running as the same OS user are not sandboxed; changed fingerprints refuse further writes.

use async_trait::async_trait;
use cadre_daemon::{
    rewind_files::{FileAnchor, FileCheckpoints, FileCut, FilePlan},
    ReplyContext,
};
use cadre_fs::{FsAccess, FsAuthorizer, FsDecision, FsRequester};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

#[cfg(any(unix, windows))]
const MAX_FILE: usize = 4 * 1024 * 1024;
#[cfg(any(unix, windows))]
const MAX_SNAPSHOT: usize = 64 * 1024 * 1024;
#[cfg(any(unix, windows))]
const MAX_STORE: u64 = 512 * 1024 * 1024;
const MAX_FILES: usize = 4096;
const MAX_RECORDS: usize = 128;

fn hash(bytes: &[u8]) -> String {
    crate::node_runtime::sha256_hex(bytes)
}
fn encoded<T: Serialize>(value: &T) -> Result<Vec<u8>, String> {
    serde_json::to_vec(value).map_err(|e| e.to_string())
}
fn io(error: impl std::fmt::Display) -> String {
    error.to_string()
}
fn read_stored(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    #[cfg(unix)]
    let file = {
        use rustix::fs::{open, FileType, Mode, OFlags};
        let fd = open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(io)?;
        let stat = rustix::fs::fstat(&fd).map_err(io)?;
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
            || stat.st_nlink != 1
            || stat.st_size < 0
            || stat.st_size as u64 > limit as u64
        {
            return Err(
                "checkpoint storage must contain bounded, singly-linked regular files".into(),
            );
        }
        std::fs::File::from(fd)
    };
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        let file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(io)?;
        cadre_daemon_support::win_fs::ensure_disk_file(&file).map_err(io)?;
        let id = cadre_daemon_support::win_fs::handle_identity(&file).map_err(io)?;
        if id.is_dir || id.is_reparse_point || id.links != 1 || id.size > limit as u64 {
            return Err(
                "checkpoint storage must contain bounded, singly-linked regular files".into(),
            );
        }
        file
    };
    #[cfg(not(any(unix, windows)))]
    let file = std::fs::File::open(path).map_err(io)?;
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io)?;
    if bytes.len() > limit {
        return Err("checkpoint storage exceeds its read limit".into());
    }
    Ok(bytes)
}
#[cfg(unix)]
fn durable_directory(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::create_dir(path) {
        Ok(()) => {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).map_err(io)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if !std::fs::symlink_metadata(path).map_err(io)?.is_dir() {
                return Err("checkpoint storage is not a plain directory".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            durable_directory(path.parent().ok_or("checkpoint directory has no parent")?)?;
            return durable_directory(path);
        }
        Err(error) => return Err(io(error)),
    }
    std::fs::File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(io)?;
    if let Some(parent) = path.parent() {
        std::fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(io)?;
    }
    Ok(())
}
#[cfg(windows)]
fn durable_directory(path: &Path) -> Result<(), String> {
    match std::fs::create_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let id = cadre_daemon_support::win_fs::physical_identity(path).map_err(io)?;
            if !id.is_dir {
                return Err("checkpoint storage is not a plain directory".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            durable_directory(path.parent().ok_or("checkpoint directory has no parent")?)?;
            return durable_directory(path);
        }
        Err(error) => return Err(io(error)),
    }
    Ok(())
}
fn unavailable(reason: &str) -> FilePlan {
    FilePlan {
        view: json!({"state":"unavailable","reason":reason,"files":[],"omitted":0}),
        private: Value::Null,
    }
}
fn cut_key(cut: &FileCut) -> Result<String, String> {
    // First-turn vendor preambles do not carry prior user context. Only fresh() admits an absent
    // transcript; an existing transcript supplies its verified zero-turn cut directly.
    if cut.turns == 0 {
        Ok("first".into())
    } else {
        Ok(hash(&encoded(cut)?))
    }
}
#[cfg(any(unix, windows))]
fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            let lower = part.to_ascii_lowercase();
            #[cfg(windows)]
            let windows_ok = !part.ends_with('.')
                && !part.ends_with(' ')
                && !part.contains(['<', '>', '"', '|', '?', '*'])
                && !windows::is_reserved_dos_name(&lower);
            #[cfg(not(windows))]
            let windows_ok = true;
            windows_ok
                && !lower.is_empty()
                && !lower.starts_with('.')
                && !matches!(
                    lower.as_str(),
                    "node_modules"
                        | "target"
                        | "dist"
                        | "build"
                        | "vendor"
                        | "coverage"
                        | "agents.md"
                        | "claude.md"
                        | "instructions.md"
                        | "id_rsa"
                        | "id_ed25519"
                )
                && ![".pem", ".p12", ".pfx", ".key"]
                    .iter()
                    .any(|suffix| lower.ends_with(suffix))
        })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    hash: String,
    bytes: usize,
    #[serde(default = "private_mode")]
    mode: u32,
    #[serde(default)]
    uid: u32,
    #[serde(default)]
    gid: u32,
}
fn private_mode() -> u32 {
    0o600
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Snapshot {
    files: BTreeMap<String, Stamp>,
    omitted: BTreeSet<String>,
    root: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Record {
    key: String,
    sent: String,
    native_id: Option<String>,
    seq: Option<i64>,
    before: Snapshot,
    after: Option<Snapshot>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Change {
    path: String,
    expected: Option<Stamp>,
    desired: Option<Stamp>,
    conflict: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Plan {
    cwd: String,
    root: String,
    checkpoint: String,
    changes: Vec<Change>,
}
#[cfg(any(unix, windows))]
fn retained_bytes(plan: &Plan, selected: &[String]) -> u64 {
    plan.changes
        .iter()
        .filter(|change| selected.contains(&change.path))
        .map(|change| {
            change
                .expected
                .as_ref()
                .map_or(0, |stamp| stamp.bytes as u64)
                + change
                    .desired
                    .as_ref()
                    .map_or(0, |stamp| stamp.bytes as u64)
        })
        .sum()
}
#[cfg(any(unix, windows))]
#[derive(Clone, Serialize, Deserialize)]
struct Journal {
    plan: Plan,
    selected: Vec<String>,
    done: BTreeSet<String>,
}

#[derive(Clone)]
pub struct Checkpoints {
    store: PathBuf,
    authorizer: Arc<FsAuthorizer>,
    fresh: Arc<Mutex<HashSet<String>>>,
    serial: Arc<tokio::sync::Mutex<()>>,
    #[cfg(any(unix, windows))]
    capture_budget: std::time::Duration,
    #[cfg(all(test, any(unix, windows)))]
    syncs: Arc<Mutex<Vec<&'static str>>>,
}
impl Checkpoints {
    #[cfg(unix)]
    fn storage_directory(&self, path: &Path) -> Result<(), String> {
        use rustix::fs::{open, Mode, OFlags};
        durable_directory(path)?;
        let fd = open(
            path,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(io)?;
        if rustix::fs::fstat(&fd).map_err(io)?.st_uid != rustix::process::geteuid().as_raw() {
            return Err("checkpoint storage must belong to the daemon user".into());
        }
        rustix::fs::fchmod(&fd, Mode::from_raw_mode(0o700)).map_err(io)?;
        rustix::fs::fsync(&fd).map_err(io)
    }
    #[cfg(windows)]
    fn storage_directory(&self, path: &Path) -> Result<(), String> {
        durable_directory(path)?;
        let id = cadre_daemon_support::win_fs::physical_identity(path).map_err(io)?;
        if !id.is_dir {
            return Err("checkpoint storage is not a plain directory".into());
        }
        Ok(())
    }
    pub fn new(store: PathBuf, authorizer: Arc<FsAuthorizer>) -> Arc<Self> {
        Arc::new(Self {
            store,
            authorizer,
            fresh: Arc::new(Mutex::new(HashSet::new())),
            serial: Arc::new(tokio::sync::Mutex::new(())),
            #[cfg(any(unix, windows))]
            capture_budget: std::time::Duration::from_secs(2),
            #[cfg(all(test, any(unix, windows)))]
            syncs: Arc::new(Mutex::new(Vec::new())),
        })
    }
    async fn transaction<T: Send + 'static>(
        &self,
        operation: impl FnOnce(Self, tokio::runtime::Handle) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let guard = Arc::clone(&self.serial).lock_owned().await;
        let worker = self.clone();
        let runtime = tokio::runtime::Handle::current();
        let (result, waiting) = tokio::sync::oneshot::channel();
        // A serialized thread leaves Tokio's filesystem pool available and retains cancellation guards.
        std::thread::Builder::new()
            .name("cadre-checkpoint".into())
            .spawn(move || {
                let _guard = guard;
                let _ = result.send(operation(worker, runtime));
            })
            .map_err(io)?;
        waiting.await.map_err(io)?
    }
    async fn authorize(
        &self,
        cwd: &str,
        ctx: Option<&ReplyContext>,
        access: FsAccess,
    ) -> Result<(), String> {
        let requester = FsRequester {
            connection_id: ctx
                .map_or("checkpoint-local", |c| c.connection_id.as_str())
                .into(),
            identity: ctx
                .and_then(|c| c.identity.as_ref())
                .map(|who| cadre_fs::CallerIdentity {
                    user_id: who.user_id.clone(),
                    name: who.name.clone(),
                }),
        };
        match self.authorizer.authorize(&requester, cwd, access).await {
            FsDecision::Allowed { .. } => Ok(()),
            _ => Err("filesystem access to this checkpoint is no longer permitted".into()),
        }
    }
    fn records_path(&self, session: &str) -> PathBuf {
        self.store
            .join(format!("{}.json", hash(session.as_bytes())))
    }
    fn records(&self, session: &str) -> Result<Vec<Record>, String> {
        let path = self.records_path(session);
        if !path.exists() {
            return Ok(vec![]);
        }
        let bytes = read_stored(&path, 8 * 1024 * 1024)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("checkpoint history exceeds its limit".into());
        }
        serde_json::from_slice(&bytes).map_err(io)
    }
    fn metadata_bytes<T: Serialize>(&self, path: &Path, value: &T) -> Result<Vec<u8>, String> {
        let bytes = encoded(value)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(
                "checkpoint metadata document is full; previous readable recovery was kept".into(),
            );
        }
        let used = std::fs::read_dir(&self.store)
            .map_err(io)?
            .try_fold(0u64, |total, entry| {
                let entry = entry.map_err(io)?;
                let metadata = entry.metadata().map_err(io)?;
                Ok::<_, String>(if metadata.is_file() && entry.path() != path {
                    total.saturating_add(metadata.len())
                } else {
                    total
                })
            })?;
        if used.saturating_add(bytes.len() as u64) > 64 * 1024 * 1024 {
            return Err("checkpoint metadata storage is full; existing recovery was kept".into());
        }
        Ok(bytes)
    }
    fn save<T: Serialize>(&self, path: &Path, value: &T) -> Result<(), String> {
        #[cfg(any(unix, windows))]
        self.storage_directory(&self.store)?;
        #[cfg(not(any(unix, windows)))]
        std::fs::create_dir_all(&self.store).map_err(io)?;
        let bytes = self.metadata_bytes(path, value)?;
        #[cfg(windows)]
        {
            let name = path
                .file_name()
                .ok_or("checkpoint metadata path has no file name")?;
            if path.parent() != Some(self.store.as_path()) {
                return Err(
                    "checkpoint metadata path must reside inside checkpoint storage".into(),
                );
            }
            cadre_daemon_support::win_fs::write_atomic(&self.store, Path::new(name), &bytes, true)
                .map_err(io)
        }
        #[cfg(not(windows))]
        {
            use std::io::Write;
            let temp = self.store.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
            let result = (|| {
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temp)
                    .map_err(io)?;
                file.write_all(&bytes).map_err(io)?;
                file.sync_all().map_err(io)?;
                std::fs::rename(&temp, path).map_err(io)?;
                #[cfg(unix)]
                {
                    std::fs::File::open(&self.store)
                        .and_then(|dir| dir.sync_all())
                        .map_err(io)
                }
                #[cfg(not(unix))]
                {
                    Ok(())
                }
            })();
            let _ = std::fs::remove_file(temp);
            result
        }
    }
    #[cfg(any(unix, windows))]
    fn blob(&self, bytes: &[u8]) -> Result<String, String> {
        let digest = hash(bytes);
        self.storage_directory(&self.store)?;
        let blobs_dir = self.store.join("blobs");
        self.storage_directory(&blobs_dir)?;
        let path = blobs_dir.join(&digest);
        #[cfg(unix)]
        let exists = path.exists();
        #[cfg(windows)]
        let exists = cadre_daemon_support::win_fs::physical_identity_raw(&path).is_ok();
        if exists {
            let stored = read_stored(&path, MAX_FILE)?;
            if stored != bytes {
                return Err("stored checkpoint bytes are corrupt; existing bytes were kept".into());
            }
            return Ok(digest);
        }
        let used = std::fs::read_dir(&blobs_dir)
            .map_err(io)?
            .try_fold(0u64, |total, file| {
                Ok::<_, String>(
                    total.saturating_add(file.map_err(io)?.metadata().map_err(io)?.len()),
                )
            })?;
        if used.saturating_add(bytes.len() as u64) > MAX_STORE {
            return Err(
                "file checkpoint storage is full; conversation sending remains available".into(),
            );
        }
        #[cfg(windows)]
        {
            cadre_daemon_support::win_fs::write_atomic(&blobs_dir, Path::new(&digest), bytes, true)
                .map_err(io)?;
            Ok(digest)
        }
        #[cfg(unix)]
        {
            use std::io::Write;
            let temporary = blobs_dir.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
            let result = (|| {
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temporary)
                    .map_err(io)?;
                file.write_all(bytes)
                    .and_then(|_| file.sync_all())
                    .map_err(io)?;
                std::fs::rename(&temporary, &path).map_err(io)?;
                std::fs::File::open(&blobs_dir)
                    .and_then(|dir| dir.sync_all())
                    .map_err(io)
            })();
            let _ = std::fs::remove_file(temporary);
            result?;
            Ok(digest)
        }
    }
    #[cfg(any(unix, windows))]
    fn bytes(&self, stamp: &Stamp) -> Result<Vec<u8>, String> {
        let bytes = read_stored(&self.store.join("blobs").join(&stamp.hash), MAX_FILE)?;
        if bytes.len() != stamp.bytes || hash(&bytes) != stamp.hash {
            return Err("checkpoint bytes are missing or changed; no replacement was used".into());
        }
        Ok(bytes)
    }
    fn capture(&self, cwd: &str) -> Result<Snapshot, String> {
        #[cfg(unix)]
        {
            self.capture_unix(cwd, std::time::Instant::now() + self.capture_budget)
        }
        #[cfg(windows)]
        {
            self.capture_windows(cwd, std::time::Instant::now() + self.capture_budget)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = cwd;
            Err("safe file checkpoints are unavailable on this platform".into())
        }
    }
}

#[async_trait]
impl FileCheckpoints for Checkpoints {
    fn fresh(&self, session_id: &str) {
        let mut fresh = self.fresh.lock().unwrap();
        if fresh.len() < 4096 {
            fresh.insert(session_id.into());
        }
    }
    async fn before(
        &self,
        session: &str,
        cwd: &str,
        cut: Option<FileCut>,
        text: &str,
    ) -> Result<(), String> {
        let (session, cwd, text) = (session.to_owned(), cwd.to_owned(), text.to_owned());
        self.transaction(move |worker, runtime| {
            runtime.block_on(worker.before_inner(&session, &cwd, cut, &text))
        })
        .await
    }
    async fn after(&self, session: &str, cwd: &str, anchor: FileAnchor) -> Result<(), String> {
        let (session, cwd) = (session.to_owned(), cwd.to_owned());
        self.transaction(move |worker, runtime| {
            runtime.block_on(worker.after_inner(&session, &cwd, anchor))
        })
        .await
    }
    async fn preview(
        &self,
        session: &str,
        cwd: &str,
        anchor: FileAnchor,
        ctx: &ReplyContext,
    ) -> Result<FilePlan, String> {
        let (session, cwd, ctx) = (session.to_owned(), cwd.to_owned(), ctx.clone());
        self.transaction(move |worker, runtime| {
            runtime.block_on(worker.preview_inner(&session, &cwd, anchor, &ctx))
        })
        .await
    }
    async fn restore(
        &self,
        operation: &str,
        plan: &FilePlan,
        selected: &[String],
        ctx: &ReplyContext,
        permit: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(), String> {
        let (operation, plan, selected, ctx) = (
            operation.to_owned(),
            plan.clone(),
            selected.to_vec(),
            ctx.clone(),
        );
        self.transaction(move |worker, runtime| {
            runtime.block_on(worker.restore_inner(&operation, &plan, &selected, &ctx, permit))
        })
        .await
    }
}

impl Checkpoints {
    async fn before_inner(
        &self,
        session: &str,
        cwd: &str,
        cut: Option<FileCut>,
        text: &str,
    ) -> Result<(), String> {
        // The first attempted send spends this permission even if capturing its files fails.
        let fresh = self.fresh.lock().unwrap().remove(session);
        if !cfg!(any(unix, windows)) {
            return Err("safe file checkpoints are unavailable on this platform".into());
        }
        let verified = cut.is_some() || fresh;
        let key = match cut {
            Some(cut) => cut_key(&cut)?,
            None if fresh => "first".into(),
            None => format!("unverified-{}", uuid::Uuid::new_v4()),
        };
        let mut records = self.records(session)?;
        if records.len() >= MAX_RECORDS || records.iter().any(|record| record.key == key) {
            // A gap must invalidate older previews too, rather than attributing later writes to
            // the last successfully captured answer.
            if let Some(last) = records.last_mut() {
                last.before = Snapshot::default();
                last.after = None;
            }
            self.save(&self.records_path(session), &records)?;
            return Err(
                "this native boundary already has a checkpoint or its history is full".into(),
            );
        }
        records.push(Record {
            key,
            sent: hash(cadre_daemon::branch::normalize_prompt(text).as_bytes()),
            native_id: None,
            seq: None,
            before: Snapshot::default(),
            after: None,
        });
        // Reserve an incomplete boundary before any slow IO. Deadline/access failures leave this
        // durable gap; no partial snapshot can be offered, including after a daemon restart.
        self.save(&self.records_path(session), &records)?;
        if !verified {
            return Err("the native context boundary could not be verified".into());
        }
        self.authorize(cwd, None, FsAccess::Read).await?;
        records.last_mut().unwrap().before = self.capture(cwd)?;
        self.save(&self.records_path(session), &records)
    }
    async fn after_inner(
        &self,
        session: &str,
        cwd: &str,
        anchor: FileAnchor,
    ) -> Result<(), String> {
        let mut records = self.records(session)?;
        let Some(record) = records.last_mut().filter(|record| record.after.is_none()) else {
            return Ok(());
        };
        if record.before.root.is_empty() {
            return Err("the answer began without a complete file checkpoint".into());
        }
        if record.key != cut_key(&anchor.cut)?
            || record.sent != hash(cadre_daemon::branch::normalize_prompt(&anchor.text).as_bytes())
        {
            return Err("the completed native input does not match this file checkpoint".into());
        }
        self.authorize(cwd, None, FsAccess::Read).await?;
        let after = self.capture(cwd)?;
        if after.root != record.before.root {
            return Err("the checkpoint folder was replaced".into());
        }
        record.native_id = Some(anchor.native_id);
        record.seq = Some(anchor.seq);
        record.after = Some(after);
        self.save(&self.records_path(session), &records)
    }
    async fn preview_inner(
        &self,
        session: &str,
        cwd: &str,
        anchor: FileAnchor,
        ctx: &ReplyContext,
    ) -> Result<FilePlan, String> {
        if !cfg!(any(unix, windows)) {
            return Ok(unavailable(
                "Safe project file restoration is unavailable on this platform.",
            ));
        }
        self.authorize(cwd, Some(ctx), FsAccess::Write).await?;
        let records = self.records(session)?;
        let key = cut_key(&anchor.cut)?;
        let Some(index) = records.iter().position(|record| record.key == key) else {
            return Ok(unavailable(
                "No verified file checkpoint exists before this prompt.",
            ));
        };
        let matched = &records[index];
        if matched.native_id.as_deref() != Some(anchor.native_id.as_str())
            || matched.seq != Some(anchor.seq)
            || matched.sent != hash(cadre_daemon::branch::normalize_prompt(&anchor.text).as_bytes())
        {
            return Ok(unavailable(
                "The native prompt identity no longer matches its file checkpoint.",
            ));
        }
        let records = &records[index..];
        if records.iter().any(|record| record.after.is_none()) {
            return Ok(unavailable(
                "An answer has no completed file checkpoint. Rewind will keep its files.",
            ));
        }
        let current = self.capture(cwd)?;
        if records.iter().any(|record| {
            record.before.root != current.root
                || record.after.as_ref().unwrap().root != current.root
        }) {
            return Ok(unavailable("The project folder was replaced."));
        }
        let target = &records[0].before;
        let mut changed = BTreeSet::new();
        let mut outside = BTreeSet::new();
        let mut omitted = current.omitted.clone();
        for record in records {
            let after = record.after.as_ref().unwrap();
            omitted.extend(record.before.omitted.iter().chain(&after.omitted).cloned());
            for path in record.before.files.keys().chain(after.files.keys()) {
                if record.before.files.get(path) != after.files.get(path) {
                    changed.insert(path.clone());
                }
            }
        }
        for pair in records.windows(2) {
            let after = pair[0].after.as_ref().unwrap();
            for path in after.files.keys().chain(pair[1].before.files.keys()) {
                if after.files.get(path) != pair[1].before.files.get(path) {
                    outside.insert(path.clone());
                }
            }
        }
        let baseline = records.last().unwrap().after.as_ref().unwrap();
        #[cfg(windows)]
        let case_collisions: BTreeSet<String> = {
            let mut by_lower: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
            for path in changed
                .iter()
                .chain(current.files.keys())
                .chain(target.files.keys())
                .chain(baseline.files.keys())
            {
                by_lower
                    .entry(path.to_lowercase())
                    .or_default()
                    .insert(path.clone());
            }
            by_lower
                .into_values()
                .filter(|names| names.len() > 1)
                .flatten()
                .collect()
        };
        let mut changes: Vec<_> = changed
            .into_iter()
            .map(|path| {
                let expected = current.files.get(&path).cloned();
                let desired = target.files.get(&path).cloned();
                #[cfg(unix)]
                let missing_parent = desired.is_some() && !unix::has_parent(cwd, &path);
                #[cfg(windows)]
                let missing_parent = desired.is_some() && !windows::has_parent(cwd, &path);
                #[cfg(not(any(unix, windows)))]
                let missing_parent = false;
                #[cfg(windows)]
                let case_collision = case_collisions.contains(&path);
                #[cfg(not(windows))]
                let case_collision = false;
                let conflict = if omitted
                    .iter()
                    .any(|skip| path == *skip || path.starts_with(&format!("{skip}/")))
                {
                    Some("This path was excluded from a checkpoint.".into())
                } else if case_collision {
                    Some("Case-only rename or case-colliding path cannot be restored safely on this filesystem.".into())
                } else if outside.contains(&path)
                    || current.files.get(&path) != baseline.files.get(&path)
                {
                    Some("Changed outside a recorded answer; keep this file.".into())
                } else if missing_parent {
                    Some("The parent directory is unavailable; its access settings cannot be recreated safely.".into())
                } else {
                    None
                };
                Change {
                    path,
                    expected,
                    desired,
                    conflict,
                }
            })
            .filter(|change| change.expected != change.desired || change.conflict.is_some())
            .collect();
        // Every snapshot is bounded, but their union can still exceed the wire's row limit.
        // Omitted rows never enter the private plan and therefore cannot be selected/restored.
        if changes.len() > MAX_FILES {
            omitted.extend(changes.drain(MAX_FILES..).map(|change| change.path));
        }
        let plan = Plan {
            cwd: cwd.into(),
            root: current.root,
            checkpoint: key.clone(),
            changes,
        };
        let files: Vec<_> = plan.changes.iter().map(|change| json!({"path":change.path,"change":if change.desired.is_some(){"restore"}else{"remove"},"bytes":change.desired.as_ref().map_or(0, |stamp| stamp.bytes),"conflict":change.conflict})).collect();
        // Zod optional fields are omitted, never null.
        let files: Vec<_> = files
            .into_iter()
            .map(|mut value| {
                if value["conflict"].is_null() {
                    value.as_object_mut().unwrap().remove("conflict");
                }
                value
            })
            .collect();
        Ok(FilePlan {
            view: json!({"state":"available","checkpoint":key,"files":files,"omitted":omitted.len()}),
            private: serde_json::to_value(plan).map_err(io)?,
        })
    }
    async fn restore_inner(
        &self,
        operation: &str,
        plan: &FilePlan,
        selected: &[String],
        ctx: &ReplyContext,
        permit: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(), String> {
        let plan: Plan = serde_json::from_value(plan.private.clone()).map_err(io)?;
        self.authorize(&plan.cwd, Some(ctx), FsAccess::Write)
            .await?;
        if !permit() {
            return Err("file restore cancelled because the source or access changed".into());
        }
        #[cfg(unix)]
        {
            self.restore_unix(operation, plan, selected, ctx, permit)
                .await
        }
        #[cfg(windows)]
        {
            self.restore_windows(operation, plan, selected, ctx, permit)
                .await
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (operation, plan, selected, ctx, permit);
            Err("safe file restoration is unavailable on this platform".into())
        }
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    use rustix::fs::{open, openat, AtFlags, Dir, FileType, Mode, OFlags, RenameFlags};
    use std::{
        fs::File,
        io::{Read, Write},
        os::fd::OwnedFd,
    };
    const DIR: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    fn plain_permissions(fd: &impl std::os::fd::AsFd, _path: &Path) -> Result<(), String> {
        let mut names = [0u8; 8192];
        if rustix::fs::flistxattr(fd, &mut names[..]).map_err(io)? != 0 {
            return Err("extended file attributes or ACLs cannot be restored safely".into());
        }
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::MetadataExt;
            let before = rustix::fs::fstat(fd).map_err(io)?;
            let named = std::fs::metadata(_path).map_err(io)?;
            if named.dev() != before.st_dev as u64 || named.ino() != before.st_ino {
                return Err("file moved while checking ACLs".into());
            }
            if !exacl::getfacl(_path, None).map_err(io)?.is_empty() {
                return Err("extended ACLs cannot be restored safely".into());
            }
            let after = rustix::fs::fstat(fd).map_err(io)?;
            let named = std::fs::metadata(_path).map_err(io)?;
            if named.dev() != after.st_dev as u64
                || named.ino() != after.st_ino
                || before.st_ctime != after.st_ctime
                || before.st_ctime_nsec != after.st_ctime_nsec
            {
                return Err("file changed while checking ACLs".into());
            }
        }
        Ok(())
    }
    fn root(cwd: &str) -> Result<(OwnedFd, String), String> {
        let canonical = Path::new(cwd).canonicalize().map_err(io)?;
        let fd = open(&canonical, DIR, Mode::empty()).map_err(io)?;
        plain_permissions(&fd, &canonical)?;
        let stat = rustix::fs::fstat(&fd).map_err(io)?;
        Ok((
            fd,
            format!("{}:{}:{}", canonical.display(), stat.st_dev, stat.st_ino),
        ))
    }
    fn parent(root: &OwnedFd, cwd: &str, path: &str) -> Result<OwnedFd, String> {
        if !safe(path) {
            return Err("unsafe checkpoint path".into());
        }
        let mut fd = openat(root, ".", DIR, Mode::empty()).map_err(io)?;
        let mut full = PathBuf::from(cwd);
        plain_permissions(&fd, &full)?;
        for part in path.split('/').take(path.split('/').count() - 1) {
            fd = openat(&fd, part, DIR, Mode::empty()).map_err(io)?;
            full.push(part);
            plain_permissions(&fd, &full)?;
        }
        Ok(fd)
    }
    pub(super) fn has_parent(cwd: &str, path: &str) -> bool {
        root(cwd)
            .and_then(|(root, _)| parent(&root, cwd, path))
            .is_ok()
    }
    fn read_at(
        parent: &OwnedFd,
        name: &str,
        path: &Path,
    ) -> Result<Option<(Stamp, Vec<u8>)>, String> {
        let fd = match openat(
            parent,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(error) => return Err(io(error)),
        };
        let before = rustix::fs::fstat(&fd).map_err(io)?;
        plain_permissions(&fd, path)?;
        if FileType::from_raw_mode(before.st_mode) != FileType::RegularFile
            || before.st_nlink != 1
            || before.st_size < 0
            || before.st_size as usize > MAX_FILE
            || before.st_mode & 0o7000 != 0
        {
            return Err("not a bounded, singly-linked regular file".into());
        }
        let mut bytes = Vec::new();
        let mut file = File::from(fd);
        (&mut file)
            .take(MAX_FILE as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io)?;
        let after = rustix::fs::fstat(&file).map_err(io)?;
        plain_permissions(&file, path)?;
        if before.st_size != after.st_size
            || before.st_mtime != after.st_mtime
            || before.st_mtime_nsec != after.st_mtime_nsec
            || before.st_ctime != after.st_ctime
            || before.st_ctime_nsec != after.st_ctime_nsec
            || before.st_mode != after.st_mode
            || before.st_uid != after.st_uid
            || before.st_gid != after.st_gid
            || after.st_nlink != 1
            || bytes.len() > MAX_FILE
            || bytes.len() != before.st_size as usize
        {
            return Err("file changed while reading".into());
        }
        Ok(Some((
            Stamp {
                hash: hash(&bytes),
                bytes: bytes.len(),
                mode: before.st_mode as u32 & 0o777,
                uid: before.st_uid,
                gid: before.st_gid,
            },
            bytes,
        )))
    }
    fn stamp_at(root: &OwnedFd, cwd: &str, path: &str) -> Result<Option<Stamp>, String> {
        // Missing parents mean an absent file; files/symlinks in their place are errors.
        let mut fd = openat(root, ".", DIR, Mode::empty()).map_err(io)?;
        for part in path.split('/').take(path.split('/').count() - 1) {
            fd = match openat(&fd, part, DIR, Mode::empty()) {
                Ok(fd) => fd,
                Err(rustix::io::Errno::NOENT) => return Ok(None),
                Err(error) => return Err(io(error)),
            };
        }
        read_at(
            &fd,
            path.rsplit('/').next().unwrap(),
            &Path::new(cwd).join(path),
        )
        .map(|value| value.map(|(stamp, _)| stamp))
    }
    fn current_parent(
        cwd: &str,
        identity: &str,
        path: &str,
        opened: &OwnedFd,
    ) -> Result<(), String> {
        let (root, now) = root(cwd)?;
        if now != identity {
            return Err("checkpoint folder moved during restoration".into());
        }
        let current = parent(&root, cwd, path)?;
        let before = rustix::fs::fstat(opened).map_err(io)?;
        let now = rustix::fs::fstat(&current).map_err(io)?;
        if before.st_dev != now.st_dev || before.st_ino != now.st_ino {
            return Err("checkpoint parent moved during restoration; originals retained".into());
        }
        Ok(())
    }
    struct Walk<'a> {
        owner: &'a Checkpoints,
        cwd: &'a str,
        matcher: crate::gear_zero_sync::ignore::Matcher,
        rules: crate::gear_zero_sync::ignore::Rules,
        result: Snapshot,
        count: usize,
        bytes: usize,
        deadline: std::time::Instant,
    }
    impl Walk<'_> {
        fn visit(&mut self, directory: &OwnedFd, prefix: &str, depth: usize) -> Result<(), String> {
            self.check_deadline()?;
            if depth > 32 {
                return Err("checkpoint directory is too deep".into());
            }
            // Load rules through the same pinned directory handles and grant fence as data.
            // Recursive path-based rule discovery could enter a protected or replaced directory.
            let rule_path = Path::new(self.cwd).join(format!("{prefix}.gitignore"));
            futures::executor::block_on(self.owner.authorize(
                rule_path.to_str().ok_or("invalid rule path")?,
                None,
                FsAccess::Read,
            ))?;
            if let Some((_, bytes)) = read_at(directory, ".gitignore", &rule_path)? {
                if bytes.len() > crate::gear_zero_sync::ignore::MAX_BYTES as usize {
                    return Err("checkpoint ignore rules are too large".into());
                }
                self.rules.files.insert(
                    format!("{prefix}.gitignore"),
                    String::from_utf8(bytes).map_err(io)?,
                );
                self.rules.validate().map_err(|error| error.message)?;
                self.matcher = crate::gear_zero_sync::ignore::Matcher::new(&self.rules)
                    .map_err(|error| error.message)?;
            }
            let mut dir = Dir::read_from(directory).map_err(io)?;
            while let Some(entry) = dir.read() {
                self.check_deadline()?;
                let entry = entry.map_err(io)?;
                let Ok(name) = entry.file_name().to_str() else {
                    return Err("checkpoint names must be UTF-8".into());
                };
                if matches!(name, "." | "..") {
                    continue;
                }
                self.count += 1;
                if self.count > 16384 {
                    return Err("checkpoint contains too many entries".into());
                }
                let path = format!("{prefix}{name}");
                if !safe(&path) {
                    self.result.omitted.insert(path);
                    continue;
                }
                let full = Path::new(self.cwd).join(&path);
                if futures::executor::block_on(self.owner.authorize(
                    full.to_str().ok_or("invalid checkpoint path")?,
                    None,
                    FsAccess::Read,
                ))
                .is_err()
                {
                    self.result.omitted.insert(path);
                    continue;
                }
                let fd = match openat(
                    directory,
                    name,
                    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                    Mode::empty(),
                ) {
                    Ok(fd) => fd,
                    Err(_) => {
                        self.result.omitted.insert(path);
                        continue;
                    }
                };
                let stat = rustix::fs::fstat(&fd).map_err(io)?;
                let directory_entry = FileType::from_raw_mode(stat.st_mode) == FileType::Directory;
                if self
                    .matcher
                    .excludes(&path, directory_entry)
                    .map_err(|error| error.message)?
                {
                    self.result.omitted.insert(path);
                    continue;
                }
                if directory_entry {
                    if plain_permissions(&fd, &full).is_err() {
                        self.result.omitted.insert(path);
                        continue;
                    }
                    // A linked worktree or submodule has a .git file; a nested repo has a dir.
                    if rustix::fs::statat(&fd, ".git", AtFlags::SYMLINK_NOFOLLOW).is_ok() {
                        self.result.omitted.insert(path);
                        continue;
                    }
                    self.visit(&fd, &format!("{path}/"), depth + 1)?;
                } else {
                    let Some((mut stamp, bytes)) = read_at(directory, name, &full).unwrap_or(None)
                    else {
                        self.result.omitted.insert(path);
                        continue;
                    };
                    if self.result.files.len() >= MAX_FILES
                        || self.bytes + bytes.len() > MAX_SNAPSHOT
                    {
                        self.result.omitted.insert(path);
                        continue;
                    }
                    self.bytes += bytes.len();
                    stamp.hash = self.owner.blob(&bytes)?;
                    self.result.files.insert(path, stamp);
                }
            }
            Ok(())
        }
        fn check_deadline(&self) -> Result<(), String> {
            if std::time::Instant::now() >= self.deadline {
                Err("file checkpoint exceeded its two-second work budget; project files will be kept".into())
            } else {
                Ok(())
            }
        }
    }
    impl Checkpoints {
        fn sync_parent(&self, parent: &OwnedFd) -> Result<(), String> {
            rustix::fs::fsync(parent).map_err(io)?;
            #[cfg(test)]
            self.syncs.lock().unwrap().push("directory");
            Ok(())
        }
        fn sync_staging(&self, file: &File) -> Result<(), String> {
            file.sync_all().map_err(io)?;
            #[cfg(test)]
            self.syncs.lock().unwrap().push("staging");
            Ok(())
        }
        fn sync_backup(
            &self,
            parent: &OwnedFd,
            name: &str,
            path: &Path,
            expected: Option<&Stamp>,
        ) -> Result<(), String> {
            let Some(expected) = expected else {
                return Ok(());
            };
            let fd = openat(
                parent,
                name,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(io)?;
            if read_at(parent, name, path)?
                .as_ref()
                .map(|(stamp, _)| stamp)
                != Some(expected)
            {
                return Err("displaced original changed before syncing; it was retained".into());
            }
            let before = rustix::fs::fstat(&fd).map_err(io)?;
            rustix::fs::fsync(&fd).map_err(io)?;
            let named = rustix::fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).map_err(io)?;
            if before.st_dev != named.st_dev
                || before.st_ino != named.st_ino
                || read_at(parent, name, path)?
                    .as_ref()
                    .map(|(stamp, _)| stamp)
                    != Some(expected)
            {
                return Err("displaced original changed while syncing; it was retained".into());
            }
            #[cfg(test)]
            self.syncs.lock().unwrap().push("backup");
            Ok(())
        }
        fn staging_permissions(file: &File, desired: &Stamp) -> Result<(), String> {
            let stat = rustix::fs::fstat(file).map_err(io)?;
            if stat.st_uid != desired.uid || stat.st_gid != desired.gid {
                rustix::fs::fchown(
                    file,
                    Some(rustix::process::Uid::from_raw(desired.uid)),
                    Some(rustix::process::Gid::from_raw(desired.gid)),
                )
                .map_err(io)?;
            }
            rustix::fs::fchmod(file, Mode::from_raw_mode(desired.mode as _)).map_err(io)
        }
        pub(super) fn capture_unix(
            &self,
            cwd: &str,
            deadline: std::time::Instant,
        ) -> Result<Snapshot, String> {
            let (fd, identity) = root(cwd)?;
            let rules = crate::gear_zero_sync::ignore::Rules::default();
            let matcher = crate::gear_zero_sync::ignore::Matcher::new(&rules)
                .map_err(|error| error.message)?;
            let mut walk = Walk {
                owner: self,
                cwd,
                matcher,
                rules,
                result: Snapshot {
                    root: identity,
                    ..Snapshot::default()
                },
                count: 0,
                bytes: 0,
                deadline,
            };
            walk.visit(&fd, "", 0)?;
            walk.check_deadline()?;
            Ok(walk.result)
        }
        pub(super) async fn restore_unix(
            &self,
            operation: &str,
            plan: Plan,
            selected: &[String],
            ctx: &ReplyContext,
            permit: Arc<dyn Fn() -> bool + Send + Sync>,
        ) -> Result<(), String> {
            let (root, identity) = root(&plan.cwd)?;
            if identity != plan.root {
                return Err("the checkpoint folder was replaced".into());
            }
            let operation = hash(operation.as_bytes());
            let journal_path = self.store.join(format!("restore-{operation}.json"));
            if !journal_path.exists() {
                // Reserve retained backups and staging bytes. Saturation never deletes originals.
                let mut reserved = 0u64;
                let mut operations = 0usize;
                for entry in std::fs::read_dir(&self.store).map_err(io)? {
                    let entry = entry.map_err(io)?;
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if !name.starts_with("restore-") || !name.ends_with(".json") {
                        continue;
                    }
                    operations += 1;
                    let bytes = read_stored(&entry.path(), 8 * 1024 * 1024)?;
                    if bytes.len() > 8 * 1024 * 1024 {
                        return Err("restore journal exceeds its limit".into());
                    }
                    let old: Journal = serde_json::from_slice(&bytes).map_err(io)?;
                    reserved = reserved.saturating_add(retained_bytes(&old.plan, &old.selected));
                }
                if operations >= 1024
                    || reserved.saturating_add(retained_bytes(&plan, selected)) > MAX_STORE
                {
                    return Err("retained file recovery storage is full; backups were kept and no new restore started".into());
                }
            }
            let mut journal = if journal_path.exists() {
                let bytes = read_stored(&journal_path, 8 * 1024 * 1024)?;
                if bytes.len() > 8 * 1024 * 1024 {
                    return Err("restore journal exceeds its limit".into());
                }
                let old: Journal = serde_json::from_slice(&bytes).map_err(io)?;
                if encoded(&old.plan)? != encoded(&plan)? || old.selected != selected {
                    return Err("this restore operation already has another selection".into());
                }
                old
            } else {
                Journal {
                    plan: plan.clone(),
                    selected: selected.to_vec(),
                    done: BTreeSet::new(),
                }
            };
            let unique: BTreeSet<_> = selected.iter().collect();
            if unique.len() != selected.len() {
                return Err("duplicate file selection".into());
            }
            let mut changes = Vec::new();
            for path in selected {
                let change = plan
                    .changes
                    .iter()
                    .find(|change| change.path == *path)
                    .ok_or("selected file was not in the checkpoint preview")?;
                if change.conflict.is_some() || !safe(path) {
                    return Err(format!("{path}: this file must be kept"));
                }
                if let Some(stamp) = &change.desired {
                    self.bytes(stamp)?;
                }
                // Validate every path before starting any new mutation. A completed journal entry
                // stays completed even when somebody edited that restored file afterwards.
                if !journal.done.contains(path) {
                    let now = stamp_at(&root, &plan.cwd, path)?;
                    if now != change.expected && now != change.desired {
                        return Err(format!(
                            "{path}: changed since preview; no further files were restored"
                        ));
                    }
                }
                changes.push(change.clone());
            }
            // Reserve the largest journal before touching any project file. Completion repeats
            // selected names, so checking only the empty done-set would permit an unfinishable restore.
            let mut completed = journal.clone();
            completed.done.extend(selected.iter().cloned());
            self.metadata_bytes(&journal_path, &completed)?;
            self.save(&journal_path, &journal)?;
            for change in changes {
                if journal.done.contains(&change.path) {
                    continue;
                }
                self.authorize(
                    Path::new(&plan.cwd)
                        .join(&change.path)
                        .to_str()
                        .ok_or("invalid file path")?,
                    Some(ctx),
                    FsAccess::Write,
                )
                .await?;
                if !permit() {
                    return Err("file restore cancelled; completed paths and displaced originals are retained".into());
                }
                let parent = parent(&root, &plan.cwd, &change.path)?;
                current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                let name = change.path.rsplit('/').next().unwrap();
                let temp = format!(
                    ".cadre-rewind-{}",
                    hash(format!("{operation}/{}", change.path).as_bytes())
                );
                let destination = Path::new(&plan.cwd).join(&change.path);
                let staging_path = destination.with_file_name(&temp);
                let now = read_at(&parent, name, &destination)?.map(|(stamp, _)| stamp);
                let staged = read_at(&parent, &temp, &staging_path)?.map(|(stamp, _)| stamp);
                if now == change.desired && (staged == change.expected || change.expected.is_none())
                {
                    current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                    self.sync_backup(&parent, &temp, &staging_path, change.expected.as_ref())?;
                    self.sync_parent(&parent)?;
                    journal.done.insert(change.path.clone());
                    self.save(&journal_path, &journal)?;
                    continue;
                }
                if now != change.expected {
                    return Err(format!(
                        "{}: changed while restoring; backup retained",
                        change.path
                    ));
                }
                if let Some(desired) = &change.desired {
                    if staged.is_none() {
                        let fd = openat(
                            &parent,
                            temp.as_str(),
                            OFlags::WRONLY
                                | OFlags::CREATE
                                | OFlags::EXCL
                                | OFlags::NOFOLLOW
                                | OFlags::CLOEXEC,
                            Mode::from_raw_mode(0o600),
                        )
                        .map_err(io)?;
                        let mut file = File::from(fd);
                        plain_permissions(&file, &staging_path)?;
                        file.write_all(&self.bytes(desired)?).map_err(io)?;
                        Self::staging_permissions(&file, desired)?;
                        self.sync_staging(&file)?;
                    } else if staged.as_ref() == Some(desired) {
                        let fd = openat(
                            &parent,
                            temp.as_str(),
                            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                            Mode::empty(),
                        )
                        .map_err(io)?;
                        let before = rustix::fs::fstat(&fd).map_err(io)?;
                        self.sync_staging(&File::from(fd))?;
                        let named =
                            rustix::fs::statat(&parent, temp.as_str(), AtFlags::SYMLINK_NOFOLLOW)
                                .map_err(io)?;
                        if before.st_dev != named.st_dev
                            || before.st_ino != named.st_ino
                            || read_at(&parent, &temp, &staging_path)?.map(|(stamp, _)| stamp)
                                != change.desired
                        {
                            return Err("complete restore staging changed while syncing; all bytes were kept".into());
                        }
                    } else {
                        let (_, partial) = read_at(&parent, &temp, &staging_path)?
                            .ok_or("restore staging disappeared")?;
                        let bytes = self.bytes(desired)?;
                        if !bytes.starts_with(&partial) {
                            return Err("the restore staging file changed; it was kept".into());
                        }
                        let fd = openat(
                            &parent,
                            temp.as_str(),
                            OFlags::RDWR
                                | OFlags::APPEND
                                | OFlags::NOFOLLOW
                                | OFlags::NONBLOCK
                                | OFlags::CLOEXEC,
                            Mode::empty(),
                        )
                        .map_err(io)?;
                        let mut file = File::from(fd);
                        let stat = rustix::fs::fstat(&file).map_err(io)?;
                        let named =
                            rustix::fs::statat(&parent, temp.as_str(), AtFlags::SYMLINK_NOFOLLOW)
                                .map_err(io)?;
                        let mut opened = Vec::new();
                        (&mut file)
                            .take(MAX_FILE as u64 + 1)
                            .read_to_end(&mut opened)
                            .map_err(io)?;
                        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
                            || stat.st_nlink != 1
                            || stat.st_dev != named.st_dev
                            || stat.st_ino != named.st_ino
                            || opened != partial
                            || read_at(&parent, &temp, &staging_path)?.map(|(stamp, _)| stamp)
                                != staged
                        {
                            return Err("the restore staging file changed; it was kept".into());
                        }
                        // An interrupted write can only leave a prefix. Append without discarding
                        // any existing bytes; unrelated staging content is never rewritten.
                        file.write_all(&bytes[partial.len()..]).map_err(io)?;
                        Self::staging_permissions(&file, desired)?;
                        self.sync_staging(&file)?;
                        if read_at(&parent, &temp, &staging_path)?.map(|(stamp, _)| stamp)
                            != change.desired
                        {
                            return Err(
                                "restore staging changed while completing it; all bytes were kept"
                                    .into(),
                            );
                        }
                    }
                    if !permit()
                        || read_at(&parent, name, &destination)?.map(|(stamp, _)| stamp)
                            != change.expected
                        || read_at(&parent, &temp, &staging_path)?.map(|(stamp, _)| stamp)
                            != change.desired
                    {
                        return Err(
                            "file or access changed before restore; staging retained".into()
                        );
                    }
                    current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                    let flags = if change.expected.is_some() {
                        RenameFlags::EXCHANGE
                    } else {
                        RenameFlags::NOREPLACE
                    };
                    rustix::fs::renameat_with(&parent, temp.as_str(), &parent, name, flags)
                        .map_err(io)?;
                } else {
                    if staged.is_some() {
                        return Err(
                            "the removal backup already exists with an uncertain state".into()
                        );
                    }
                    if !permit() {
                        return Err("file restore cancelled before removal".into());
                    }
                    current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                    rustix::fs::renameat_with(
                        &parent,
                        name,
                        &parent,
                        temp.as_str(),
                        RenameFlags::NOREPLACE,
                    )
                    .map_err(io)?;
                }
                self.sync_parent(&parent)?;
                // The displaced inode is authoritative: an editor may have saved after the last
                // comparison. Preserve it, and put it back when the destination is still ours.
                current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                let displaced = read_at(&parent, &temp, &staging_path)?.map(|(stamp, _)| stamp);
                if displaced != change.expected {
                    let ours = read_at(&parent, name, &destination)?.map(|(stamp, _)| stamp)
                        == change.desired;
                    if ours {
                        current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                        let flags = if change.desired.is_some() {
                            RenameFlags::EXCHANGE
                        } else {
                            RenameFlags::NOREPLACE
                        };
                        rustix::fs::renameat_with(&parent, temp.as_str(), &parent, name, flags)
                            .map_err(io)?;
                        self.sync_parent(&parent)?;
                    }
                    return Err(format!(
                        "{}: an editor raced restoration; displaced bytes were preserved",
                        change.path
                    ));
                }
                // Re-check the destination as well as the displaced inode. A writer can recreate
                // a removed path (or replace restored bytes) after the atomic rename.
                self.sync_backup(&parent, &temp, &staging_path, change.expected.as_ref())?;
                if !permit()
                    || read_at(&parent, name, &destination)?.map(|(stamp, _)| stamp)
                        != change.desired
                {
                    return Err(format!(
                        "{}: destination or access changed before commit; originals retained",
                        change.path
                    ));
                }
                current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                journal.done.insert(change.path.clone());
                self.save(&journal_path, &journal)?;
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use cadre_daemon_support::win_fs::{self, PhysicalIdentity};
    use std::{
        fs::{File, OpenOptions},
        io::{Read, Seek, SeekFrom, Write},
        os::windows::fs::{MetadataExt, OpenOptionsExt},
    };
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_READONLY,
        FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, FILE_ATTRIBUTE_RECALL_ON_OPEN,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    const RESERVED_DOS_NAMES: &[&str] = &[
        "con",
        "prn",
        "aux",
        "nul",
        "com0",
        "com1",
        "com2",
        "com3",
        "com4",
        "com5",
        "com6",
        "com7",
        "com8",
        "com9",
        "com\u{00b9}",
        "com\u{00b2}",
        "com\u{00b3}",
        "lpt0",
        "lpt1",
        "lpt2",
        "lpt3",
        "lpt4",
        "lpt5",
        "lpt6",
        "lpt7",
        "lpt8",
        "lpt9",
        "lpt\u{00b9}",
        "lpt\u{00b2}",
        "lpt\u{00b3}",
    ];
    const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    // Omitting FILE_SHARE_DELETE while requesting FILE_LIST_DIRECTORY causes NTFS to block
    // concurrent renames or deletions of the pinned directory and all of its ancestors.
    const DIR_PIN_ACCESS: u32 = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES;
    const DIR_PIN_SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;
    const NOFOLLOW_FLAGS: u32 = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
    const DISALLOWED_FILE_ATTRS: u32 = FILE_ATTRIBUTE_DEVICE
        | FILE_ATTRIBUTE_OFFLINE
        | FILE_ATTRIBUTE_RECALL_ON_OPEN
        | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

    pub(super) fn is_reserved_dos_name(lower: &str) -> bool {
        let stem = lower.split('.').next().unwrap_or(lower);
        RESERVED_DOS_NAMES.contains(&stem)
    }

    fn validate_entry_name(name: &str) -> Result<(), String> {
        let lower = name.to_ascii_lowercase();
        if name.is_empty()
            || matches!(name, "." | "..")
            || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
            || name.chars().any(char::is_control)
            || name.ends_with('.')
            || name.ends_with(' ')
            || is_reserved_dos_name(&lower)
        {
            return Err("invalid Windows checkpoint entry name".into());
        }
        Ok(())
    }

    fn join_relative(base: &str, rel: &str) -> PathBuf {
        let mut out = PathBuf::from(base);
        for part in rel.split('/').filter(|part| !part.is_empty()) {
            out.push(part);
        }
        out
    }

    struct PinnedDir {
        handle: File,
        _ancestors: Vec<File>,
        identity: PhysicalIdentity,
        final_path: PathBuf,
    }

    impl PinnedDir {
        fn open(path: &Path) -> std::io::Result<Self> {
            let handle = OpenOptions::new()
                .access_mode(DIR_PIN_ACCESS)
                .share_mode(DIR_PIN_SHARE)
                .custom_flags(NOFOLLOW_FLAGS)
                .open(path)?;
            let identity = win_fs::handle_identity(&handle)?;
            if identity.is_reparse_point {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "reparse points and symbolic links are not allowed",
                ));
            }
            if !identity.is_dir {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::NotADirectory,
                    "path is not a directory",
                ));
            }
            let final_path = win_fs::final_path(&handle)?;
            Ok(Self {
                handle,
                _ancestors: Vec::new(),
                identity,
                final_path,
            })
        }

        fn verify_unchanged(&self) -> Result<(), String> {
            let now_id = win_fs::handle_identity(&self.handle).map_err(io)?;
            let now_path = win_fs::final_path(&self.handle).map_err(io)?;
            if now_id.volume != self.identity.volume
                || now_id.file_id != self.identity.file_id
                || !now_id.is_dir
                || now_id.is_reparse_point
                || now_path != self.final_path
            {
                return Err("checkpoint directory moved or changed".into());
            }
            Ok(())
        }

        fn open_child_dir(&self, name: &str) -> std::io::Result<Self> {
            validate_entry_name(name)
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))?;
            self.verify_unchanged()
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))?;
            let mut child = Self::open(&self.final_path.join(name))?;
            if child.final_path.parent() != Some(self.final_path.as_path()) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "child directory escaped verified parent",
                ));
            }
            if child.final_path.file_name().and_then(|n| n.to_str()) != Some(name) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "child directory case does not match checkpoint path",
                ));
            }
            self.verify_unchanged()
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))?;
            // Keep the parent handle pinned inside the child so moving/replacing any intermediate
            // directory remains blocked at the NTFS kernel level for the child's entire lifetime.
            if let Ok(pinned_parent) = self.handle.try_clone() {
                child._ancestors.push(pinned_parent);
            }
            for ancestor in &self._ancestors {
                if let Ok(cloned) = ancestor.try_clone() {
                    child._ancestors.push(cloned);
                }
            }
            Ok(child)
        }
    }

    fn root(cwd: &str) -> Result<(PinnedDir, String), String> {
        let canonical = Path::new(cwd).canonicalize().map_err(io)?;
        let dir = PinnedDir::open(&canonical).map_err(io)?;
        let identity = format!(
            "{}:{}:{}",
            dir.final_path.display(),
            dir.identity.volume,
            dir.identity.file_id
        );
        Ok((dir, identity))
    }

    fn parent(root: &PinnedDir, path: &str) -> Result<PinnedDir, String> {
        if !safe(path) {
            return Err("unsafe checkpoint path".into());
        }
        root.verify_unchanged()?;
        let mut dir = PinnedDir::open(&root.final_path).map_err(io)?;
        if dir.identity.volume != root.identity.volume
            || dir.identity.file_id != root.identity.file_id
        {
            return Err("checkpoint folder changed while opening parent".into());
        }
        let segments: Vec<_> = path.split('/').collect();
        for part in &segments[..segments.len() - 1] {
            dir = dir.open_child_dir(part).map_err(io)?;
        }
        Ok(dir)
    }

    pub(super) fn has_parent(cwd: &str, path: &str) -> bool {
        root(cwd).and_then(|(root, _)| parent(&root, path)).is_ok()
    }

    fn stamp_from_handle(
        file: &mut File,
        parent: &PinnedDir,
        exact_name: Option<&str>,
    ) -> Result<(Stamp, Vec<u8>, PhysicalIdentity), String> {
        win_fs::ensure_disk_file(file).map_err(io)?;
        let before_id = win_fs::handle_identity(file).map_err(io)?;
        let before_meta = file.metadata().map_err(io)?;
        let before_attrs = before_meta.file_attributes();
        let before_mtime = before_meta.last_write_time();
        if before_id.is_dir
            || before_id.is_reparse_point
            || before_id.links != 1
            || before_id.size > MAX_FILE as u64
            || (before_attrs & DISALLOWED_FILE_ATTRS) != 0
        {
            return Err("not a bounded, singly-linked regular file".into());
        }
        if win_fs::has_named_streams(file).map_err(io)? {
            return Err("files with named alternate data streams cannot be restored safely".into());
        }
        if !win_fs::has_inherited_only_dacl(file).map_err(io)? {
            return Err("extended file attributes or ACLs cannot be restored safely".into());
        }
        let opened_final = win_fs::final_path(file).map_err(io)?;
        if opened_final.parent() != Some(parent.final_path.as_path()) {
            return Err("file escaped its verified parent directory".into());
        }
        if let Some(expected) = exact_name {
            if opened_final.file_name().and_then(|n| n.to_str()) != Some(expected) {
                return Err("filename case on disk does not match checkpoint path".into());
            }
        }
        parent.verify_unchanged()?;
        file.seek(SeekFrom::Start(0)).map_err(io)?;
        let mut bytes = Vec::new();
        file.take(MAX_FILE as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io)?;
        let after_id = win_fs::handle_identity(file).map_err(io)?;
        let after_meta = file.metadata().map_err(io)?;
        let after_final = win_fs::final_path(file).map_err(io)?;
        if before_id != after_id
            || before_attrs != after_meta.file_attributes()
            || before_mtime != after_meta.last_write_time()
            || after_id.links != 1
            || after_final != opened_final
            || bytes.len() > MAX_FILE
            || bytes.len() as u64 != before_id.size
            || win_fs::has_named_streams(file).map_err(io)?
            || !win_fs::has_inherited_only_dacl(file).map_err(io)?
        {
            return Err("file changed while reading".into());
        }
        let mode = if (before_attrs & FILE_ATTRIBUTE_READONLY) != 0 {
            0o444
        } else {
            0o644
        };
        Ok((
            Stamp {
                hash: hash(&bytes),
                bytes: bytes.len(),
                mode,
                uid: 0,
                gid: 0,
            },
            bytes,
            before_id,
        ))
    }

    fn read_at_mode(
        parent: &PinnedDir,
        name: &str,
        exact_case: bool,
    ) -> Result<Option<(Stamp, Vec<u8>)>, String> {
        validate_entry_name(name)?;
        parent.verify_unchanged()?;
        let mut file = match OpenOptions::new()
            .read(true)
            .share_mode(SHARE_ALL)
            .custom_flags(NOFOLLOW_FLAGS)
            .open(parent.final_path.join(name))
        {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io(error)),
        };
        let (stamp, bytes, _) = stamp_from_handle(&mut file, parent, exact_case.then_some(name))?;
        Ok(Some((stamp, bytes)))
    }

    fn read_at(parent: &PinnedDir, name: &str) -> Result<Option<(Stamp, Vec<u8>)>, String> {
        read_at_mode(parent, name, true)
    }

    fn stamp_at(root: &PinnedDir, path: &str) -> Result<Option<Stamp>, String> {
        // Missing parents mean an absent file; files/reparse points in their place are errors.
        root.verify_unchanged()?;
        let mut dir = PinnedDir::open(&root.final_path).map_err(io)?;
        let segments: Vec<_> = path.split('/').collect();
        for part in &segments[..segments.len() - 1] {
            dir = match dir.open_child_dir(part) {
                Ok(child) => child,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(io(error)),
            };
        }
        read_at(&dir, segments.last().unwrap()).map(|value| value.map(|(stamp, _)| stamp))
    }

    fn current_parent(
        cwd: &str,
        identity: &str,
        path: &str,
        opened: &PinnedDir,
    ) -> Result<(), String> {
        opened.verify_unchanged()?;
        let (root, now) = root(cwd)?;
        if now != identity {
            return Err("checkpoint folder moved during restoration".into());
        }
        let current = parent(&root, path)?;
        if opened.identity.volume != current.identity.volume
            || opened.identity.file_id != current.identity.file_id
            || opened.final_path != current.final_path
        {
            return Err("checkpoint parent moved during restoration; originals retained".into());
        }
        Ok(())
    }

    fn rename_verified_file(
        parent: &PinnedDir,
        from_name: &str,
        to_name: &str,
        expected: &Stamp,
    ) -> Result<(), String> {
        validate_entry_name(from_name)?;
        validate_entry_name(to_name)?;
        parent.verify_unchanged()?;
        // Hold FILE_SHARE_READ only so no concurrent writer or deleter can mutate the verified
        // handle before SetFileInformationByHandle(FileRenameInfo) commits the move.
        let mut file = OpenOptions::new()
            .access_mode(GENERIC_READ | DELETE)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(NOFOLLOW_FLAGS)
            .open(parent.final_path.join(from_name))
            .map_err(io)?;
        let (stamp, _, _) = stamp_from_handle(&mut file, parent, Some(from_name))?;
        if stamp != *expected {
            return Err("file changed before rename".into());
        }
        parent.verify_unchanged()?;
        win_fs::rename_open_handle(&file, &parent.final_path.join(to_name), false).map_err(io)?;
        Ok(())
    }

    fn sync_existing_file(
        parent: &PinnedDir,
        name: &str,
        expected: &Stamp,
        changed_before: &str,
        changed_while: &str,
    ) -> Result<(), String> {
        validate_entry_name(name)?;
        parent.verify_unchanged()?;
        let path = parent.final_path.join(name);
        match OpenOptions::new()
            .access_mode(GENERIC_READ | GENERIC_WRITE)
            .share_mode(SHARE_ALL)
            .custom_flags(NOFOLLOW_FLAGS)
            .open(&path)
        {
            Ok(mut file) => {
                let (before_stamp, _, before_id) =
                    stamp_from_handle(&mut file, parent, Some(name))?;
                if before_stamp != *expected {
                    return Err(changed_before.into());
                }
                file.sync_all().map_err(io)?;
                let (after_stamp, _, after_id) = stamp_from_handle(&mut file, parent, Some(name))?;
                drop(file);
                if before_id != after_id
                    || after_stamp != *expected
                    || read_at(parent, name)?.map(|(stamp, _)| stamp).as_ref() != Some(expected)
                {
                    return Err(changed_while.into());
                }
                Ok(())
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::PermissionDenied
                    && (expected.mode & 0o222) == 0 =>
            {
                // FlushFileBuffers requires GENERIC_WRITE, which Windows denies on
                // FILE_ATTRIBUTE_READONLY files without altering attributes. Verify the read-only
                // file's identity and bytes directly without mutating it.
                if read_at(parent, name)?.map(|(stamp, _)| stamp).as_ref() != Some(expected) {
                    return Err(changed_before.into());
                }
                Ok(())
            }
            Err(error) => Err(io(error)),
        }
    }

    struct Walk<'a> {
        owner: &'a Checkpoints,
        cwd: &'a str,
        matcher: crate::gear_zero_sync::ignore::Matcher,
        rules: crate::gear_zero_sync::ignore::Rules,
        result: Snapshot,
        count: usize,
        bytes: usize,
        deadline: std::time::Instant,
    }

    impl Walk<'_> {
        fn visit(
            &mut self,
            directory: &PinnedDir,
            prefix: &str,
            depth: usize,
        ) -> Result<(), String> {
            self.check_deadline()?;
            if depth > 32 {
                return Err("checkpoint directory is too deep".into());
            }
            directory.verify_unchanged()?;
            // Load rules through the same pinned directory handles and grant fence as data.
            let rule_path = join_relative(self.cwd, &format!("{prefix}.gitignore"));
            futures::executor::block_on(self.owner.authorize(
                rule_path.to_str().ok_or("invalid rule path")?,
                None,
                FsAccess::Read,
            ))?;
            if let Some((_, bytes)) = read_at_mode(directory, ".gitignore", false)? {
                if bytes.len() > crate::gear_zero_sync::ignore::MAX_BYTES as usize {
                    return Err("checkpoint ignore rules are too large".into());
                }
                self.rules.files.insert(
                    format!("{prefix}.gitignore"),
                    String::from_utf8(bytes).map_err(io)?,
                );
                self.rules.validate().map_err(|error| error.message)?;
                self.matcher = crate::gear_zero_sync::ignore::Matcher::new(&self.rules)
                    .map_err(|error| error.message)?;
            }
            for entry in std::fs::read_dir(&directory.final_path).map_err(io)? {
                self.check_deadline()?;
                directory.verify_unchanged()?;
                let entry = entry.map_err(io)?;
                let file_name = entry.file_name();
                let Some(name) = file_name.to_str() else {
                    return Err("checkpoint names must be UTF-8".into());
                };
                if matches!(name, "." | "..") {
                    continue;
                }
                self.count += 1;
                if self.count > 16384 {
                    return Err("checkpoint contains too many entries".into());
                }
                let path = format!("{prefix}{name}");
                if !safe(&path) {
                    self.result.omitted.insert(path);
                    continue;
                }
                let full = join_relative(self.cwd, &path);
                if futures::executor::block_on(self.owner.authorize(
                    full.to_str().ok_or("invalid checkpoint path")?,
                    None,
                    FsAccess::Read,
                ))
                .is_err()
                {
                    self.result.omitted.insert(path);
                    continue;
                }
                let entry_path = directory.final_path.join(name);
                let probe = match OpenOptions::new()
                    .access_mode(FILE_READ_ATTRIBUTES)
                    .share_mode(SHARE_ALL)
                    .custom_flags(NOFOLLOW_FLAGS)
                    .open(&entry_path)
                {
                    Ok(handle) => handle,
                    Err(_) => {
                        self.result.omitted.insert(path);
                        continue;
                    }
                };
                let Ok(id) = win_fs::handle_identity(&probe) else {
                    self.result.omitted.insert(path);
                    continue;
                };
                if id.is_reparse_point {
                    self.result.omitted.insert(path);
                    continue;
                }
                let Ok(entry_final) = win_fs::final_path(&probe) else {
                    self.result.omitted.insert(path);
                    continue;
                };
                if entry_final.parent() != Some(directory.final_path.as_path()) {
                    self.result.omitted.insert(path);
                    continue;
                }
                let directory_entry = id.is_dir;
                drop(probe);
                if self
                    .matcher
                    .excludes(&path, directory_entry)
                    .map_err(|error| error.message)?
                {
                    self.result.omitted.insert(path);
                    continue;
                }
                if directory_entry {
                    let Ok(child_dir) = directory.open_child_dir(name) else {
                        self.result.omitted.insert(path);
                        continue;
                    };
                    // A linked worktree or submodule has a .git file; a nested repo has a dir.
                    // Treat only NotFound as absence so unreadable markers still omit the subtree.
                    match win_fs::physical_identity_raw(&child_dir.final_path.join(".git")) {
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                        _ => {
                            self.result.omitted.insert(path);
                            continue;
                        }
                    }
                    self.visit(&child_dir, &format!("{path}/"), depth + 1)?;
                } else {
                    let Some((mut stamp, bytes)) = read_at(directory, name).unwrap_or(None) else {
                        self.result.omitted.insert(path);
                        continue;
                    };
                    if self.result.files.len() >= MAX_FILES
                        || self.bytes + bytes.len() > MAX_SNAPSHOT
                    {
                        self.result.omitted.insert(path);
                        continue;
                    }
                    self.bytes += bytes.len();
                    stamp.hash = self.owner.blob(&bytes)?;
                    self.result.files.insert(path, stamp);
                }
            }
            Ok(())
        }

        fn check_deadline(&self) -> Result<(), String> {
            if std::time::Instant::now() >= self.deadline {
                Err("file checkpoint exceeded its two-second work budget; project files will be kept".into())
            } else {
                Ok(())
            }
        }
    }

    impl Checkpoints {
        fn sync_parent(&self, parent: &PinnedDir) -> Result<(), String> {
            // Windows NTFS does not permit unprivileged FlushFileBuffers on directory handles;
            // directory metadata is journalled by NTFS alongside per-file FlushFileBuffers.
            parent.verify_unchanged()
        }

        fn sync_staging(&self, file: &File) -> Result<(), String> {
            file.sync_all().map_err(io)?;
            #[cfg(test)]
            self.syncs.lock().unwrap().push("staging");
            Ok(())
        }

        fn sync_staging_existing(
            &self,
            parent: &PinnedDir,
            name: &str,
            desired: &Stamp,
        ) -> Result<(), String> {
            sync_existing_file(
                parent,
                name,
                desired,
                "complete restore staging changed before syncing; all bytes were kept",
                "complete restore staging changed while syncing; all bytes were kept",
            )?;
            #[cfg(test)]
            self.syncs.lock().unwrap().push("staging");
            Ok(())
        }

        fn sync_backup(
            &self,
            parent: &PinnedDir,
            name: &str,
            expected: Option<&Stamp>,
        ) -> Result<(), String> {
            let Some(expected) = expected else {
                return Ok(());
            };
            sync_existing_file(
                parent,
                name,
                expected,
                "displaced original changed before syncing; it was retained",
                "displaced original changed while syncing; it was retained",
            )?;
            #[cfg(test)]
            self.syncs.lock().unwrap().push("backup");
            Ok(())
        }

        fn staging_permissions(file: &File, desired: &Stamp) -> Result<(), String> {
            let want_readonly = (desired.mode & 0o222) == 0;
            let mut perms = file.metadata().map_err(io)?.permissions();
            if perms.readonly() != want_readonly {
                perms.set_readonly(want_readonly);
                file.set_permissions(perms).map_err(io)?;
            }
            Ok(())
        }

        pub(super) fn capture_windows(
            &self,
            cwd: &str,
            deadline: std::time::Instant,
        ) -> Result<Snapshot, String> {
            let (dir, identity) = root(cwd)?;
            let rules = crate::gear_zero_sync::ignore::Rules::default();
            let matcher = crate::gear_zero_sync::ignore::Matcher::new(&rules)
                .map_err(|error| error.message)?;
            let mut walk = Walk {
                owner: self,
                cwd,
                matcher,
                rules,
                result: Snapshot {
                    root: identity,
                    ..Snapshot::default()
                },
                count: 0,
                bytes: 0,
                deadline,
            };
            walk.visit(&dir, "", 0)?;
            walk.check_deadline()?;
            Ok(walk.result)
        }

        pub(super) async fn restore_windows(
            &self,
            operation: &str,
            plan: Plan,
            selected: &[String],
            ctx: &ReplyContext,
            permit: Arc<dyn Fn() -> bool + Send + Sync>,
        ) -> Result<(), String> {
            let (root, identity) = root(&plan.cwd)?;
            if identity != plan.root {
                return Err("the checkpoint folder was replaced".into());
            }
            let operation = hash(operation.as_bytes());
            let journal_path = self.store.join(format!("restore-{operation}.json"));
            let journal_exists = win_fs::physical_identity_raw(&journal_path).is_ok();
            if !journal_exists {
                // Reserve retained backups and staging bytes. Saturation never deletes originals.
                let mut reserved = 0u64;
                let mut operations = 0usize;
                for entry in std::fs::read_dir(&self.store).map_err(io)? {
                    let entry = entry.map_err(io)?;
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if !name.starts_with("restore-") || !name.ends_with(".json") {
                        continue;
                    }
                    operations += 1;
                    let bytes = read_stored(&entry.path(), 8 * 1024 * 1024)?;
                    if bytes.len() > 8 * 1024 * 1024 {
                        return Err("restore journal exceeds its limit".into());
                    }
                    let old: Journal = serde_json::from_slice(&bytes).map_err(io)?;
                    reserved = reserved.saturating_add(retained_bytes(&old.plan, &old.selected));
                }
                if operations >= 1024
                    || reserved.saturating_add(retained_bytes(&plan, selected)) > MAX_STORE
                {
                    return Err("retained file recovery storage is full; backups were kept and no new restore started".into());
                }
            }
            let mut journal = if journal_exists {
                let bytes = read_stored(&journal_path, 8 * 1024 * 1024)?;
                if bytes.len() > 8 * 1024 * 1024 {
                    return Err("restore journal exceeds its limit".into());
                }
                let old: Journal = serde_json::from_slice(&bytes).map_err(io)?;
                if encoded(&old.plan)? != encoded(&plan)? || old.selected != selected {
                    return Err("this restore operation already has another selection".into());
                }
                old
            } else {
                Journal {
                    plan: plan.clone(),
                    selected: selected.to_vec(),
                    done: BTreeSet::new(),
                }
            };
            let unique: BTreeSet<_> = selected.iter().collect();
            if unique.len() != selected.len() {
                return Err("duplicate file selection".into());
            }
            let unique_ci: BTreeSet<_> = selected.iter().map(|path| path.to_lowercase()).collect();
            if unique_ci.len() != selected.len() {
                return Err("case-colliding file selection cannot be restored safely".into());
            }
            let mut changes = Vec::new();
            for path in selected {
                let change = plan
                    .changes
                    .iter()
                    .find(|change| change.path == *path)
                    .ok_or("selected file was not in the checkpoint preview")?;
                if change.conflict.is_some() || !safe(path) {
                    return Err(format!("{path}: this file must be kept"));
                }
                self.authorize(
                    join_relative(&plan.cwd, path)
                        .to_str()
                        .ok_or("invalid file path")?,
                    Some(ctx),
                    FsAccess::Write,
                )
                .await?;
                if let Some(stamp) = &change.desired {
                    self.bytes(stamp)?;
                }
                // Validate every path before starting any new mutation. A completed journal entry
                // stays completed even when somebody edited that restored file afterwards.
                if !journal.done.contains(path) {
                    let now = stamp_at(&root, path)?;
                    let mid_swap_recovery =
                        if now.is_none() && change.expected.is_some() && change.desired.is_some() {
                            if let Ok(dir) = parent(&root, path) {
                                let op_hash = hash(format!("{operation}/{path}").as_bytes());
                                let temp = format!(".cadre-rewind-{op_hash}");
                                let swap = format!(".cadre-rewind-swap-{op_hash}");
                                let staged = read_at(&dir, &temp)?.map(|(stamp, _)| stamp);
                                let swapped = read_at(&dir, &swap)?.map(|(stamp, _)| stamp);
                                staged == change.expected && swapped == change.desired
                            } else {
                                false
                            }
                        } else {
                            false
                        };
                    if !mid_swap_recovery && now != change.expected && now != change.desired {
                        return Err(format!(
                            "{path}: changed since preview; no further files were restored"
                        ));
                    }
                }
                changes.push(change.clone());
            }
            // Reserve the largest journal before touching any project file. Completion repeats
            // selected names, so checking only the empty done-set would permit an unfinishable restore.
            let mut completed = journal.clone();
            completed.done.extend(selected.iter().cloned());
            self.metadata_bytes(&journal_path, &completed)?;
            self.save(&journal_path, &journal)?;
            for change in changes {
                if journal.done.contains(&change.path) {
                    continue;
                }
                self.authorize(
                    join_relative(&plan.cwd, &change.path)
                        .to_str()
                        .ok_or("invalid file path")?,
                    Some(ctx),
                    FsAccess::Write,
                )
                .await?;
                if !permit() {
                    return Err("file restore cancelled; completed paths and displaced originals are retained".into());
                }
                let parent = parent(&root, &change.path)?;
                current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                let name = change.path.rsplit('/').next().unwrap();
                let op_hash = hash(format!("{operation}/{}", change.path).as_bytes());
                let temp = format!(".cadre-rewind-{op_hash}");
                let swap = format!(".cadre-rewind-swap-{op_hash}");
                let now = read_at(&parent, name)?.map(|(stamp, _)| stamp);
                let staged = read_at(&parent, &temp)?.map(|(stamp, _)| stamp);
                let swapped = read_at(&parent, &swap)?.map(|(stamp, _)| stamp);
                if now == change.desired
                    && (staged == change.expected || change.expected.is_none())
                    && swapped.is_none()
                {
                    current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                    self.sync_backup(&parent, &temp, change.expected.as_ref())?;
                    self.sync_parent(&parent)?;
                    journal.done.insert(change.path.clone());
                    self.save(&journal_path, &journal)?;
                    continue;
                }
                let mut handled = false;
                if let (Some(expected), Some(desired)) = (&change.expected, &change.desired) {
                    if now.is_none()
                        && staged.as_ref() == Some(expected)
                        && swapped.as_ref() == Some(desired)
                    {
                        // Crash recovery after Step 3b (original displaced to backup, desired in swap).
                        self.sync_staging_existing(&parent, &swap, desired)?;
                        if !permit()
                            || read_at(&parent, name)?.is_some()
                            || read_at(&parent, &swap)?.map(|(stamp, _)| stamp).as_ref()
                                != Some(desired)
                        {
                            return Err(
                                "file or access changed before restore; staging retained".into()
                            );
                        }
                        current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                        rename_verified_file(&parent, &swap, name, desired)?;
                        handled = true;
                    } else if now.as_ref() == Some(expected)
                        && staged.is_none()
                        && swapped.as_ref() == Some(desired)
                    {
                        // Crash recovery after Step 3a (desired moved to swap, original still in place).
                        self.sync_staging_existing(&parent, &swap, desired)?;
                        if !permit()
                            || read_at(&parent, name)?.map(|(stamp, _)| stamp).as_ref()
                                != Some(expected)
                            || read_at(&parent, &swap)?.map(|(stamp, _)| stamp).as_ref()
                                != Some(desired)
                        {
                            return Err(
                                "file or access changed before restore; staging retained".into()
                            );
                        }
                        current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                        if let Err(err) = rename_verified_file(&parent, name, &temp, expected) {
                            let _ = rename_verified_file(&parent, &swap, &temp, desired);
                            return Err(format!(
                                "{}: an editor raced restoration; displaced bytes were preserved ({err})",
                                change.path
                            ));
                        }
                        if let Err(err) = rename_verified_file(&parent, &swap, name, desired) {
                            if rename_verified_file(&parent, &temp, name, expected).is_ok() {
                                let _ = rename_verified_file(&parent, &swap, &temp, desired);
                                return Err(format!(
                                    "{}: restore publish failed; original file was restored ({err})",
                                    change.path
                                ));
                            }
                            return Err(format!(
                                "{}: restore publish failed and rollback could not restore the live path; original is retained in backup and retry can resume ({err})",
                                change.path
                            ));
                        }
                        handled = true;
                    }
                }
                if !handled {
                    if swapped.is_some() {
                        return Err(
                            "the restore swap file already exists with an uncertain state".into(),
                        );
                    }
                    if now != change.expected {
                        return Err(format!(
                            "{}: changed while restoring; backup retained",
                            change.path
                        ));
                    }
                    if let Some(desired) = &change.desired {
                        if staged.is_none() {
                            let mut file = OpenOptions::new()
                                .write(true)
                                .access_mode(GENERIC_WRITE | DELETE)
                                .create_new(true)
                                .share_mode(0)
                                .custom_flags(NOFOLLOW_FLAGS)
                                .open(parent.final_path.join(&temp))
                                .map_err(io)?;
                            let stage_res = (|| -> Result<(), String> {
                                win_fs::ensure_disk_file(&file).map_err(io)?;
                                let staging_final = win_fs::final_path(&file).map_err(io)?;
                                if staging_final.parent() != Some(parent.final_path.as_path()) {
                                    return Err(
                                        "restore staging escaped its verified parent directory"
                                            .into(),
                                    );
                                }
                                file.write_all(&self.bytes(desired)?).map_err(io)?;
                                Self::staging_permissions(&file, desired)?;
                                self.sync_staging(&file)
                            })();
                            if stage_res.is_err() {
                                win_fs::mark_delete_on_close(&file);
                            }
                            drop(file);
                            stage_res?;
                        } else if staged.as_ref() == Some(desired) {
                            self.sync_staging_existing(&parent, &temp, desired)?;
                        } else {
                            let (_, partial) =
                                read_at(&parent, &temp)?.ok_or("restore staging disappeared")?;
                            let bytes = self.bytes(desired)?;
                            if !bytes.starts_with(&partial) {
                                return Err("the restore staging file changed; it was kept".into());
                            }
                            let mut file = OpenOptions::new()
                                .read(true)
                                .write(true)
                                .share_mode(FILE_SHARE_READ)
                                .custom_flags(NOFOLLOW_FLAGS)
                                .open(parent.final_path.join(&temp))
                                .map_err(io)?;
                            let (before_stamp, opened, _) =
                                stamp_from_handle(&mut file, &parent, Some(&temp))?;
                            if opened != partial || Some(before_stamp) != staged {
                                return Err("the restore staging file changed; it was kept".into());
                            }
                            // An interrupted write can only leave a prefix. Append without
                            // discarding any existing bytes; unrelated staging content is never
                            // rewritten.
                            file.seek(SeekFrom::End(0)).map_err(io)?;
                            file.write_all(&bytes[partial.len()..]).map_err(io)?;
                            Self::staging_permissions(&file, desired)?;
                            self.sync_staging(&file)?;
                            drop(file);
                            if read_at(&parent, &temp)?.map(|(stamp, _)| stamp) != change.desired {
                                return Err(
                                    "restore staging changed while completing it; all bytes were kept"
                                        .into(),
                                );
                            }
                        }
                        if !permit()
                            || read_at(&parent, name)?.map(|(stamp, _)| stamp) != change.expected
                            || read_at(&parent, &temp)?.map(|(stamp, _)| stamp) != change.desired
                        {
                            return Err(
                                "file or access changed before restore; staging retained".into()
                            );
                        }
                        current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                        if let Some(expected) = &change.expected {
                            // Windows lacks atomic RENAME_EXCHANGE; perform a non-destructive
                            // three-step swap using replace=false handle-bound renames so neither
                            // the displaced original nor any concurrent write is ever overwritten.
                            rename_verified_file(&parent, &temp, &swap, desired)?;
                            if let Err(err) = rename_verified_file(&parent, name, &temp, expected) {
                                let _ = rename_verified_file(&parent, &swap, &temp, desired);
                                return Err(format!(
                                    "{}: an editor raced restoration; displaced bytes were preserved ({err})",
                                    change.path
                                ));
                            }
                            if let Err(err) = rename_verified_file(&parent, &swap, name, desired) {
                                if rename_verified_file(&parent, &temp, name, expected).is_ok() {
                                    let _ = rename_verified_file(&parent, &swap, &temp, desired);
                                    return Err(format!(
                                        "{}: restore publish failed; original file was restored ({err})",
                                        change.path
                                    ));
                                }
                                return Err(format!(
                                    "{}: restore publish failed and rollback could not restore the live path; original is retained in backup and retry can resume ({err})",
                                    change.path
                                ));
                            }
                        } else {
                            rename_verified_file(&parent, &temp, name, desired)?;
                        }
                    } else {
                        if staged.is_some() {
                            return Err(
                                "the removal backup already exists with an uncertain state".into(),
                            );
                        }
                        if !permit() {
                            return Err("file restore cancelled before removal".into());
                        }
                        current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                        let expected = change
                            .expected
                            .as_ref()
                            .ok_or("missing expected stamp for removal")?;
                        rename_verified_file(&parent, name, &temp, expected)?;
                    }
                }
                self.sync_parent(&parent)?;
                // The displaced file is authoritative: an editor may have saved concurrently.
                // Preserve it, and roll back when the destination is still ours.
                current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                let displaced = read_at(&parent, &temp)?.map(|(stamp, _)| stamp);
                if displaced != change.expected {
                    let ours = read_at(&parent, name)?.map(|(stamp, _)| stamp) == change.desired;
                    if ours {
                        current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                        if let (Some(desired), Some(actual_displaced)) =
                            (&change.desired, &displaced)
                        {
                            if rename_verified_file(&parent, name, &swap, desired).is_ok() {
                                if rename_verified_file(&parent, &temp, name, actual_displaced)
                                    .is_ok()
                                {
                                    let _ = rename_verified_file(&parent, &swap, &temp, desired);
                                } else {
                                    let _ = rename_verified_file(&parent, &swap, name, desired);
                                }
                            }
                        } else if let Some(actual_displaced) = &displaced {
                            let _ = rename_verified_file(&parent, &temp, name, actual_displaced);
                        }
                        self.sync_parent(&parent)?;
                    }
                    return Err(format!(
                        "{}: an editor raced restoration; displaced bytes were preserved",
                        change.path
                    ));
                }
                // Re-check the destination as well as the displaced backup. A writer can recreate
                // a removed path (or replace restored bytes) after the atomic rename.
                self.sync_backup(&parent, &temp, change.expected.as_ref())?;
                if !permit() || read_at(&parent, name)?.map(|(stamp, _)| stamp) != change.desired {
                    return Err(format!(
                        "{}: destination or access changed before commit; originals retained",
                        change.path
                    ));
                }
                current_parent(&plan.cwd, &plan.root, &change.path, &parent)?;
                journal.done.insert(change.path.clone());
                self.save(&journal_path, &journal)?;
            }
            Ok(())
        }
    }
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::*;
    use cadre_fs::{FsProtectedRoot, FsRootGrant, FsRootKind};
    use cadre_protocol::generated::Role;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    struct Fixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        store: PathBuf,
        backend: Arc<Checkpoints>,
        writable: Arc<AtomicBool>,
    }
    #[cfg(windows)]
    fn create_junction(link: &Path, target: &Path) {
        use std::os::windows::process::CommandExt as _;
        let status = cadre_process::command("cmd")
            .creation_flags(0x0800_0000)
            .args([
                "/C",
                "mklink",
                "/J",
                link.to_str().unwrap(),
                target.to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }
    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let raw_root = dir.path().join("project");
            let store = dir.path().join("state");
            std::fs::create_dir(&raw_root).unwrap();
            #[cfg(windows)]
            let root = PathBuf::from(cadre_fs::paths::strip_verbatim(
                &raw_root.canonicalize().unwrap().to_string_lossy(),
            ));
            #[cfg(not(windows))]
            let root = raw_root;
            let grant = root.to_string_lossy().into_owned();
            let writable = Arc::new(AtomicBool::new(true));
            let access = writable.clone();
            let authorizer = Arc::new(
                FsAuthorizer::new(
                    Arc::new(move || {
                        vec![FsRootGrant::new(
                            "project",
                            FsRootKind::Project,
                            grant.clone(),
                        )]
                    }),
                    Arc::new(move |_| {
                        Some(if access.load(Ordering::SeqCst) {
                            Role::Owner
                        } else {
                            Role::Observer
                        })
                    }),
                )
                .with_protected_roots(vec![FsProtectedRoot::new(
                    root.join("private-state").to_string_lossy().into_owned(),
                )]),
            );
            let backend = Checkpoints::new(store.clone(), authorizer);
            Self {
                _dir: dir,
                root,
                store,
                backend,
                writable,
            }
        }
        fn cwd(&self) -> &str {
            self.root.to_str().unwrap()
        }
        fn write(&self, path: &str, bytes: &[u8]) {
            let path = self.root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        fn read(&self, path: &str) -> Vec<u8> {
            std::fs::read(self.root.join(path)).unwrap()
        }
        async fn before(&self, turn: usize) {
            self.backend
                .before("session", self.cwd(), Some(anchor(turn).cut), "do work")
                .await
                .unwrap();
        }
        async fn after(&self, turn: usize) {
            self.backend
                .after("session", self.cwd(), anchor(turn))
                .await
                .unwrap();
        }
        async fn preview(&self, turn: usize) -> FilePlan {
            self.backend
                .preview("session", self.cwd(), anchor(turn), &ReplyContext::direct())
                .await
                .unwrap()
        }
        async fn restore(&self, plan: &FilePlan, paths: &[&str]) -> Result<(), String> {
            self.backend
                .restore(
                    "operation",
                    plan,
                    &paths.iter().map(|p| (*p).into()).collect::<Vec<_>>(),
                    &ReplyContext::direct(),
                    Arc::new(|| true),
                )
                .await
        }
    }
    fn anchor(turn: usize) -> FileAnchor {
        FileAnchor {
            cut: FileCut {
                turns: turn,
                claude_entry: Some(format!("entry-{turn}")),
                codex_turn: None,
            },
            native_id: "native-session".into(),
            seq: (turn * 10) as i64,
            text: "do work".into(),
        }
    }

    #[tokio::test]
    async fn a_missing_parent_is_not_recreated_with_invented_permissions() {
        let f = Fixture::new();
        f.write("gone/note.txt", b"original");
        f.before(0).await;
        std::fs::remove_dir_all(f.root.join("gone")).unwrap();
        f.after(0).await;
        let plan = f.preview(0).await;
        assert!(f.restore(&plan, &["gone/note.txt"]).await.is_err());
        assert!(!f.root.join("gone").exists());
    }

    #[tokio::test]
    async fn oversized_history_is_refused_before_replacing_readable_records() {
        let f = Fixture::new();
        f.before(0).await;
        f.after(0).await;
        let path = f.backend.records_path("session");
        let previous = std::fs::read(&path).unwrap();
        let mut records = f.backend.records("session").unwrap();
        #[cfg(unix)]
        let (uid, gid) = (
            rustix::process::geteuid().as_raw(),
            rustix::process::getegid().as_raw(),
        );
        #[cfg(windows)]
        let (uid, gid) = (0, 0);
        let stamp = Stamp {
            hash: hash(b"x"),
            bytes: 1,
            mode: 0o600,
            uid,
            gid,
        };
        let files: BTreeMap<_, _> = (0..MAX_FILES)
            .map(|index| (format!("{}/{index}", "a".repeat(460)), stamp.clone()))
            .collect();
        records[0].before.files = files.clone();
        records[0].after.as_mut().unwrap().files = files;
        records.push(records[0].clone());
        assert!(encoded(&records).unwrap().len() > 8 * 1024 * 1024);
        assert!(f.backend.save(&path, &records).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), previous);
        assert!(f.backend.records("session").is_ok());
    }

    #[tokio::test]
    async fn completion_journal_capacity_is_reserved_before_any_file_mutation() {
        let f = Fixture::new();
        f.write("a", b"original");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let mut preview = f.preview(0).await;
        let mut plan: Plan = serde_json::from_value(preview.private.clone()).unwrap();
        let desired = plan.changes[0].desired.clone();
        #[cfg(unix)]
        plan.changes.extend((0..3500).map(|index| Change {
            path: format!("{}/{}/{index}", "\"".repeat(200), "\"".repeat(200)),
            expected: None,
            desired: desired.clone(),
            conflict: None,
        }));
        #[cfg(windows)]
        plan.changes.extend((0..6000).map(|index| Change {
            path: format!("{}/{}/{index}", "x".repeat(250), "y".repeat(250)),
            expected: None,
            desired: desired.clone(),
            conflict: None,
        }));
        let selected: Vec<_> = plan
            .changes
            .iter()
            .map(|change| change.path.clone())
            .collect();
        let mut journal = Journal {
            plan: plan.clone(),
            selected: selected.clone(),
            done: BTreeSet::new(),
        };
        assert!(encoded(&journal).unwrap().len() < 8 * 1024 * 1024);
        journal.done.extend(selected.iter().cloned());
        assert!(encoded(&journal).unwrap().len() > 8 * 1024 * 1024);
        preview.private = serde_json::to_value(plan).unwrap();
        let result = f
            .backend
            .restore(
                "operation",
                &preview,
                &selected,
                &ReplyContext::direct(),
                Arc::new(|| true),
            )
            .await;
        assert!(result.is_err());
        assert_eq!(
            f.read("a"),
            b"answer",
            "capacity must refuse before even the first valid path changes"
        );
    }

    #[tokio::test]
    async fn complete_read_only_staging_can_resume_without_write_access() {
        #[cfg(unix)]
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.write("a", b"original");
        #[cfg(unix)]
        std::fs::set_permissions(f.root.join("a"), std::fs::Permissions::from_mode(0o444)).unwrap();
        #[cfg(windows)]
        {
            let mut perms = std::fs::metadata(f.root.join("a")).unwrap().permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(f.root.join("a"), perms).unwrap();
        }
        f.before(0).await;
        #[cfg(windows)]
        {
            #[allow(clippy::permissions_set_readonly_false)]
            {
                let mut perms = std::fs::metadata(f.root.join("a")).unwrap().permissions();
                perms.set_readonly(false);
                std::fs::set_permissions(f.root.join("a"), perms).unwrap();
            }
        }
        std::fs::remove_file(f.root.join("a")).unwrap();
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let temporary = format!(
            ".cadre-rewind-{}",
            hash(format!("{}/a", hash(b"operation")).as_bytes())
        );
        f.write(&temporary, b"original");
        #[cfg(unix)]
        std::fs::set_permissions(
            f.root.join(&temporary),
            std::fs::Permissions::from_mode(0o444),
        )
        .unwrap();
        #[cfg(windows)]
        {
            let mut perms = std::fs::metadata(f.root.join(&temporary))
                .unwrap()
                .permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(f.root.join(&temporary), perms).unwrap();
        }
        f.restore(&plan, &["a"]).await.unwrap();
        assert_eq!(f.read("a"), b"original");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(f.root.join("a"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o444
        );
        #[cfg(windows)]
        assert!(std::fs::metadata(f.root.join("a"))
            .unwrap()
            .permissions()
            .readonly());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn special_permission_bits_are_omitted_instead_of_silently_discarded() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.write("special", b"original");
        std::fs::set_permissions(
            f.root.join("special"),
            std::fs::Permissions::from_mode(0o2640),
        )
        .unwrap();
        f.before(0).await;
        let records = f.backend.records("session").unwrap();
        assert!(!records[0].before.files.contains_key("special"));
        assert!(records[0].before.omitted.contains("special"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn special_metadata_files_refuse_without_waiting_for_a_writer() {
        use std::{io::Write, os::unix::fs::OpenOptionsExt};
        let f = Fixture::new();
        std::fs::create_dir(&f.store).unwrap();
        let path = f.backend.records_path("session");
        rustix::fs::mkfifoat(
            rustix::fs::CWD,
            &path,
            rustix::fs::Mode::from_raw_mode(0o600),
        )
        .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            let mut file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32)
                .open(path)
                .unwrap();
            file.write_all(b"[]").unwrap();
        });
        let result = f
            .backend
            .before("session", f.cwd(), Some(anchor(0).cut), "do work")
            .await;
        release.join().unwrap();
        assert!(
            result.is_err(),
            "a FIFO must be refused, not consumed as metadata"
        );
    }

    #[cfg(target_os = "linux")]
    #[ignore = "requires CAP_CHOWN; explicitly run in the dedicated Linux review container"]
    #[test]
    fn a_foreign_storage_directory_is_refused_without_chmod() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        std::fs::create_dir(&f.store).unwrap();
        std::fs::set_permissions(&f.store, std::fs::Permissions::from_mode(0o750)).unwrap();
        let directory = std::fs::File::open(&f.store).unwrap();
        rustix::fs::fchown(
            &directory,
            Some(rustix::process::Uid::from_raw(12345)),
            None,
        )
        .unwrap();
        assert!(f
            .backend
            .save(&f.backend.records_path("session"), &Vec::<Record>::new())
            .is_err());
        assert_eq!(
            std::fs::metadata(&f.store).unwrap().permissions().mode() & 0o777,
            0o750
        );
    }

    #[tokio::test]
    async fn preview_bounds_the_union_of_individually_bounded_snapshots() {
        let f = Fixture::new();
        f.before(0).await;
        f.after(0).await;
        let mut records = f.backend.records("session").unwrap();
        let stamp = Stamp {
            hash: hash(b"recorded bytes"),
            bytes: 14,
            mode: 0o644,
            uid: 0,
            gid: 0,
        };
        // Model two valid full snapshots with disjoint paths without slow filesystem setup.
        records[0].before.files = (0..MAX_FILES)
            .map(|index| (format!("a/{index:04}"), stamp.clone()))
            .collect();
        records[0].after.as_mut().unwrap().files = (0..MAX_FILES)
            .map(|index| (format!("b/{index:04}"), stamp.clone()))
            .collect();
        f.backend
            .save(&f.backend.records_path("session"), &records)
            .unwrap();
        let preview = f.preview(0).await;
        let files = preview.view["files"].as_array().unwrap();
        assert_eq!(files.len(), MAX_FILES);
        assert_eq!(preview.view["omitted"], MAX_FILES);
        assert_eq!(
            preview.private["changes"].as_array().unwrap().len(),
            MAX_FILES
        );
        assert!(files
            .iter()
            .all(|file| file["path"].as_str().unwrap().starts_with("a/")));
    }

    #[tokio::test]
    async fn expired_capture_leaves_a_durable_gap_and_never_offers_partial_files() {
        let mut f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        Arc::get_mut(&mut f.backend).unwrap().capture_budget = std::time::Duration::ZERO;
        let error = f
            .backend
            .before("session", f.cwd(), Some(anchor(1).cut), "do work")
            .await
            .unwrap_err();
        assert!(error.contains("work budget"));
        let records = f.backend.records("session").unwrap();
        assert_eq!(records.len(), 2);
        assert!(records[1].before.files.is_empty());
        assert!(records[1].after.is_none());
        let reopened = Checkpoints::new(f.store.clone(), f.backend.authorizer.clone());
        let preview = reopened
            .preview("session", f.cwd(), anchor(0), &ReplyContext::direct())
            .await
            .unwrap();
        assert_eq!(preview.view["state"], "unavailable");
        assert!(preview.view["files"].as_array().unwrap().is_empty());
        assert_eq!(f.read("a"), b"answer");
    }

    #[tokio::test]
    async fn failed_first_capture_spends_the_empty_context_permission() {
        let mut f = Fixture::new();
        f.backend.fresh("session");
        Arc::get_mut(&mut f.backend).unwrap().capture_budget = std::time::Duration::ZERO;
        assert!(f
            .backend
            .before("session", f.cwd(), None, "first")
            .await
            .is_err());
        Arc::get_mut(&mut f.backend).unwrap().capture_budget = std::time::Duration::from_secs(2);
        assert!(f
            .backend
            .before("session", f.cwd(), None, "second")
            .await
            .unwrap_err()
            .contains("could not be verified"));
        assert_eq!(f.backend.records("session").unwrap().len(), 2);
    }

    #[tokio::test]
    async fn an_unverified_later_boundary_invalidates_earlier_file_provenance_after_restart() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        assert!(f
            .backend
            .before("session", f.cwd(), None, "unverified input")
            .await
            .is_err());
        let reopened = Checkpoints::new(f.store.clone(), f.backend.authorizer.clone());
        let preview = reopened
            .preview("session", f.cwd(), anchor(0), &ReplyContext::direct())
            .await
            .unwrap();
        assert_eq!(preview.view["state"], "unavailable");
        assert_eq!(f.read("a"), b"answer");
    }

    #[tokio::test]
    async fn a_reused_native_boundary_cannot_recomplete_an_invalidated_capture() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        assert!(f
            .backend
            .before("session", f.cwd(), Some(anchor(0).cut), "do work")
            .await
            .is_err());
        assert!(f
            .backend
            .after("session", f.cwd(), anchor(0))
            .await
            .is_err());
        assert_eq!(f.preview(0).await.view["state"], "unavailable");
    }

    #[tokio::test]
    async fn selected_raw_files_restore_and_added_files_remove_without_touching_unselected_or_unrelated_work(
    ) {
        let f = Fixture::new();
        f.write("a.bin", b"old\0raw\r\n");
        f.write("gone/note.txt", b"bring back");
        f.write("keep.txt", b"old keep");
        f.before(0).await;
        f.write("a.bin", b"agent");
        f.write("added.txt", b"new");
        f.write("keep.txt", b"new keep");
        std::fs::remove_file(f.root.join("gone/note.txt")).unwrap();
        f.after(0).await;
        f.write("unrelated.txt", b"person");
        let plan = f.preview(0).await;
        assert_eq!(plan.view["state"], "available");
        f.restore(&plan, &["a.bin", "added.txt", "gone/note.txt"])
            .await
            .unwrap();
        assert_eq!(f.read("a.bin"), b"old\0raw\r\n");
        assert!(!f.root.join("added.txt").exists());
        assert_eq!(f.read("gone/note.txt"), b"bring back");
        assert_eq!(f.read("keep.txt"), b"new keep");
        assert_eq!(f.read("unrelated.txt"), b"person");
    }
    #[tokio::test]
    async fn edits_between_answers_are_conflicts_even_when_a_later_answer_changed_that_file_again()
    {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer1");
        f.after(0).await;
        f.write("a", b"person between");
        f.before(1).await;
        f.write("a", b"answer2");
        f.after(1).await;
        let plan = f.preview(0).await;
        assert!(plan.view["files"][0]["conflict"]
            .as_str()
            .unwrap()
            .contains("outside"));
        assert!(f.restore(&plan, &["a"]).await.is_err());
        assert_eq!(f.read("a"), b"answer2");
    }
    #[tokio::test]
    async fn edits_after_the_last_answer_are_not_offered_for_restoration() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        f.write("a", b"person after");
        let plan = f.preview(0).await;
        assert!(plan.view["files"][0]["conflict"].is_string());
        assert!(f.restore(&plan, &["a"]).await.is_err());
    }
    #[tokio::test]
    async fn native_session_position_and_full_input_must_all_match_the_checkpoint() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        for field in ["native", "seq", "text"] {
            let mut wrong = anchor(0);
            match field {
                "native" => wrong.native_id = "other".into(),
                "seq" => wrong.seq += 1,
                _ => wrong.text = "different prompt".into(),
            }
            let plan = f
                .backend
                .preview("session", f.cwd(), wrong, &ReplyContext::direct())
                .await
                .unwrap();
            assert_eq!(plan.view["state"], "unavailable", "{field}");
        }
    }
    #[tokio::test]
    async fn an_unfinished_or_unobserved_answer_never_claims_file_provenance() {
        let f = Fixture::new();
        f.before(0).await;
        assert_eq!(f.preview(0).await.view["state"], "unavailable");
        let mut wrong = anchor(0);
        wrong.text = "previous late settle".into();
        assert!(f.backend.after("session", f.cwd(), wrong).await.is_err());
        assert_eq!(f.preview(0).await.view["state"], "unavailable");
    }
    #[tokio::test]
    async fn absent_transcripts_are_admitted_once_only_for_a_known_fresh_spawn() {
        let f = Fixture::new();
        assert!(f
            .backend
            .before("old", f.cwd(), None, "do work")
            .await
            .is_err());
        f.backend.fresh("new");
        f.backend
            .before("new", f.cwd(), None, "do work")
            .await
            .unwrap();
        assert!(f
            .backend
            .before("new", f.cwd(), None, "do work")
            .await
            .is_err());
    }
    #[tokio::test]
    async fn secrets_instructions_ignored_paths_nested_repos_and_links_are_excluded() {
        let f = Fixture::new();
        for path in [
            ".env",
            "AGENTS.md",
            "CLAUDE.md",
            "notes/Instructions.md",
            "node_modules/a",
            "ignored/a",
            "private-state/signing",
            "nested/.git/config",
            "nested/a",
            "key.pem",
            "visible",
        ] {
            f.write(path, b"original");
        }
        f.write(".gitignore", b"ignored/\n");
        #[cfg(unix)]
        std::os::unix::fs::symlink(f.root.join("visible"), f.root.join("alias")).unwrap();
        #[cfg(windows)]
        {
            let outside = f._dir.path().join("outside-target");
            std::fs::create_dir(&outside).unwrap();
            std::fs::write(outside.join("secret.txt"), b"outside").unwrap();
            create_junction(&f.root.join("alias"), &outside);
        }
        std::fs::hard_link(f.root.join("visible"), f.root.join("hard")).unwrap();
        f.before(0).await;
        let records = f.backend.records("session").unwrap();
        let captured = &records[0].before;
        assert!(
            captured.files.is_empty(),
            "all files, including both hard-link names, are protected"
        );
        assert!(captured.omitted.contains("nested"));
        assert!(captured.omitted.contains("private-state"));
        assert!(captured.omitted.contains("alias"));
    }
    #[tokio::test]
    async fn a_change_after_preview_refuses_all_new_mutations() {
        let f = Fixture::new();
        for path in ["a", "b"] {
            f.write(path, b"before");
        }
        f.before(0).await;
        for path in ["a", "b"] {
            f.write(path, b"answer");
        }
        f.after(0).await;
        let plan = f.preview(0).await;
        f.write("b", b"new edit");
        assert!(f.restore(&plan, &["a", "b"]).await.is_err());
        assert_eq!(f.read("a"), b"answer");
        assert_eq!(f.read("b"), b"new edit");
    }
    #[tokio::test]
    async fn cancellation_and_restart_resume_the_same_journal_without_rewriting_completed_paths() {
        let f = Fixture::new();
        for path in ["a", "b"] {
            f.write(path, b"before");
        }
        f.before(0).await;
        for path in ["a", "b"] {
            f.write(path, b"answer");
        }
        f.after(0).await;
        let plan = f.preview(0).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let permit_calls = calls.clone();
        let selection = vec!["a".into(), "b".into()];
        let result = f
            .backend
            .restore(
                "operation",
                &plan,
                &selection,
                &ReplyContext::direct(),
                Arc::new(move || permit_calls.fetch_add(1, Ordering::SeqCst) < 4),
            )
            .await;
        assert!(result.is_err());
        assert_eq!(f.read("a"), b"before");
        assert_eq!(f.read("b"), b"answer");
        f.write("a", b"edit after completed restore");
        let restarted = Checkpoints::new(f.store.clone(), f.backend.authorizer.clone());
        restarted
            .restore(
                "operation",
                &plan,
                &selection,
                &ReplyContext::direct(),
                Arc::new(|| true),
            )
            .await
            .unwrap();
        assert_eq!(f.read("a"), b"edit after completed restore");
        assert_eq!(f.read("b"), b"before");
    }
    #[tokio::test]
    async fn a_symlink_swapped_in_after_preview_does_not_write_outside_the_project() {
        let f = Fixture::new();
        f.write("sub/a", b"before");
        f.before(0).await;
        f.write("sub/a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let outside = f._dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("a"), b"outside").unwrap();
        std::fs::rename(f.root.join("sub"), f.root.join("old-sub")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, f.root.join("sub")).unwrap();
        #[cfg(windows)]
        create_junction(&f.root.join("sub"), &outside);
        assert!(f.restore(&plan, &["sub/a"]).await.is_err());
        assert_eq!(std::fs::read(outside.join("a")).unwrap(), b"outside");
    }
    #[tokio::test]
    async fn a_revoked_filesystem_write_role_refuses_even_a_previously_valid_plan() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        f.writable.store(false, Ordering::SeqCst);
        assert!(f.restore(&plan, &["a"]).await.is_err());
        assert_eq!(f.read("a"), b"answer");
    }
    #[tokio::test]
    async fn a_replaced_root_and_corrupted_blob_both_refuse_without_writing() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let old = f.root.with_extension("old");
        std::fs::rename(&f.root, &old).unwrap();
        std::fs::create_dir(&f.root).unwrap();
        f.write("a", b"answer");
        assert!(f.restore(&plan, &["a"]).await.is_err());
        assert_eq!(f.read("a"), b"answer");
        std::fs::remove_dir_all(&f.root).unwrap();
        std::fs::rename(old, &f.root).unwrap();
        let target: Plan = serde_json::from_value(plan.private.clone()).unwrap();
        let digest = &target.changes[0].desired.as_ref().unwrap().hash;
        std::fs::write(f.store.join("blobs").join(digest), b"corrupt").unwrap();
        assert!(f.restore(&plan, &["a"]).await.is_err());
        assert_eq!(f.read("a"), b"answer");
    }
    #[tokio::test]
    async fn a_new_selection_cannot_reuse_a_completed_restore_operation() {
        let f = Fixture::new();
        for path in ["a", "b"] {
            f.write(path, b"before");
        }
        f.before(0).await;
        for path in ["a", "b"] {
            f.write(path, b"answer");
        }
        f.after(0).await;
        let plan = f.preview(0).await;
        f.restore(&plan, &["a"]).await.unwrap();
        assert!(f.restore(&plan, &["b"]).await.is_err());
        assert_eq!(f.read("b"), b"answer");
    }
    #[tokio::test]
    async fn executable_bits_and_source_packages_are_checkpointed_without_git() {
        #[cfg(unix)]
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.write("packages/source/run.sh", b"original");
        #[cfg(unix)]
        std::fs::set_permissions(
            f.root.join("packages/source/run.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        f.before(0).await;
        f.write("packages/source/run.sh", b"changed");
        #[cfg(unix)]
        std::fs::set_permissions(
            f.root.join("packages/source/run.sh"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        f.after(0).await;
        let plan = f.preview(0).await;
        f.restore(&plan, &["packages/source/run.sh"]).await.unwrap();
        assert_eq!(f.read("packages/source/run.sh"), b"original");
        #[cfg(unix)]
        assert_ne!(
            std::fs::metadata(f.root.join("packages/source/run.sh"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0
        );
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn restoration_preserves_private_and_group_permissions() {
        use std::os::unix::fs::PermissionsExt;
        for mode in [0o600, 0o700, 0o640, 0o750] {
            let f = Fixture::new();
            f.write("private.txt", b"private original");
            std::fs::set_permissions(
                f.root.join("private.txt"),
                std::fs::Permissions::from_mode(mode),
            )
            .unwrap();
            f.before(0).await;
            f.write("private.txt", b"answer");
            f.after(0).await;
            let plan = f.preview(0).await;
            f.restore(&plan, &["private.txt"]).await.unwrap();
            assert_eq!(f.read("private.txt"), b"private original");
            assert_eq!(
                std::fs::metadata(f.root.join("private.txt"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                mode
            );
        }
    }
    #[tokio::test]
    async fn interrupted_staging_resumes_by_completing_only_the_verified_prefix() {
        for partial in [b"".as_slice(), b"ori".as_slice()] {
            let f = Fixture::new();
            f.write("a", b"original");
            f.before(0).await;
            f.write("a", b"answer");
            f.after(0).await;
            let plan = f.preview(0).await;
            let temporary = format!(
                ".cadre-rewind-{}",
                hash(format!("{}/a", hash(b"operation")).as_bytes())
            );
            f.write(&temporary, partial);
            f.restore(&plan, &["a"]).await.unwrap();
            assert_eq!(f.read("a"), b"original");
            assert_eq!(f.read(&temporary), b"answer");
        }
    }
    #[tokio::test]
    async fn unrelated_staging_bytes_are_preserved_without_replacing_the_destination() {
        let f = Fixture::new();
        f.write("a", b"original");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let temporary = format!(
            ".cadre-rewind-{}",
            hash(format!("{}/a", hash(b"operation")).as_bytes())
        );
        f.write(&temporary, b"unrelated work");
        assert!(f.restore(&plan, &["a"]).await.is_err());
        assert_eq!(f.read("a"), b"answer");
        assert_eq!(f.read(&temporary), b"unrelated work");
    }
    #[tokio::test]
    async fn a_matching_stage_is_synced_before_publishing() {
        #[cfg(unix)]
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.write("a", b"original");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        #[cfg(unix)]
        let target: Plan = serde_json::from_value(plan.private.clone()).unwrap();
        let temporary = format!(
            ".cadre-rewind-{}",
            hash(format!("{}/a", hash(b"operation")).as_bytes())
        );
        f.write(&temporary, b"original");
        #[cfg(unix)]
        std::fs::set_permissions(
            f.root.join(&temporary),
            std::fs::Permissions::from_mode(target.changes[0].desired.as_ref().unwrap().mode),
        )
        .unwrap();
        f.restore(&plan, &["a"]).await.unwrap();
        #[cfg(unix)]
        assert_eq!(
            *f.backend.syncs.lock().unwrap(),
            vec!["staging", "directory", "backup"]
        );
        #[cfg(windows)]
        assert_eq!(*f.backend.syncs.lock().unwrap(), vec!["staging", "backup"]);
    }
    #[tokio::test]
    async fn recovered_renames_sync_the_parent_before_recording_completion() {
        let f = Fixture::new();
        f.write("a", b"original");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let target: Plan = serde_json::from_value(plan.private.clone()).unwrap();
        f.restore(&plan, &["a"]).await.unwrap();
        f.backend
            .save(
                &f.store.join(format!("restore-{}.json", hash(b"operation"))),
                &Journal {
                    plan: target,
                    selected: vec!["a".into()],
                    done: BTreeSet::new(),
                },
            )
            .unwrap();
        f.backend.syncs.lock().unwrap().clear();
        f.restore(&plan, &["a"]).await.unwrap();
        #[cfg(unix)]
        assert_eq!(
            *f.backend.syncs.lock().unwrap(),
            vec!["backup", "directory"]
        );
        #[cfg(windows)]
        assert_eq!(*f.backend.syncs.lock().unwrap(), vec!["backup"]);
    }
    #[tokio::test]
    async fn moving_an_open_parent_outside_the_project_refuses_the_write() {
        let f = Fixture::new();
        f.write("sub/a", b"original");
        f.before(0).await;
        f.write("sub/a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let original = f.root.join("sub");
        let moved = f._dir.path().join("displaced");
        let outside = moved.clone();
        let calls = AtomicUsize::new(0);
        #[cfg(windows)]
        let rename_blocked = Arc::new(AtomicBool::new(false));
        #[cfg(windows)]
        let rename_blocked_cb = Arc::clone(&rename_blocked);
        let result = f
            .backend
            .restore(
                "operation",
                &plan,
                &["sub/a".into()],
                &ReplyContext::direct(),
                Arc::new(move || {
                    if calls.fetch_add(1, Ordering::SeqCst) == 2 {
                        #[cfg(unix)]
                        {
                            std::fs::rename(&original, &outside).unwrap();
                            std::fs::create_dir(&original).unwrap();
                            std::fs::write(original.join("a"), b"answer").unwrap();
                        }
                        #[cfg(windows)]
                        {
                            // On Windows, pinning the parent directory without FILE_SHARE_DELETE
                            // prevents concurrent renames of the open directory at the OS level.
                            if std::fs::rename(&original, &outside).is_err() {
                                rename_blocked_cb.store(true, Ordering::SeqCst);
                            }
                        }
                    }
                    true
                }),
            )
            .await;
        #[cfg(unix)]
        {
            assert!(result.is_err());
            assert_eq!(std::fs::read(moved.join("a")).unwrap(), b"answer");
            assert_eq!(f.read("sub/a"), b"answer");
        }
        #[cfg(windows)]
        {
            assert!(
                rename_blocked.load(Ordering::SeqCst),
                "pinned Windows parent handle must block moving directory outside project"
            );
            assert!(result.is_ok());
            assert!(!moved.exists());
            assert_eq!(f.read("sub/a"), b"original");
        }
    }
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn files_with_posix_acl_restrictions_are_omitted_from_checkpoints() {
        let f = Fixture::new();
        f.write("restricted", b"private");
        let file = std::fs::File::open(f.root.join("restricted")).unwrap();
        // Linux ACL v2: owner rw, owning group none, mask r, other none.
        let mut acl = 2u32.to_le_bytes().to_vec();
        for (tag, permissions) in [(1u16, 6u16), (4, 0), (16, 4), (32, 0)] {
            acl.extend_from_slice(&tag.to_le_bytes());
            acl.extend_from_slice(&permissions.to_le_bytes());
            acl.extend_from_slice(&u32::MAX.to_le_bytes());
        }
        rustix::fs::fsetxattr(
            &file,
            "system.posix_acl_access",
            &acl,
            rustix::fs::XattrFlags::empty(),
        )
        .unwrap();
        f.before(0).await;
        let records = f.backend.records("session").unwrap();
        assert!(!records[0].before.files.contains_key("restricted"));
        assert!(records[0].before.omitted.contains("restricted"));
    }
    #[test]
    fn captures_do_not_require_a_second_blocking_worker() {
        let f = Fixture::new();
        f.write("a", b"original");
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                f.backend
                    .before("session", f.cwd(), Some(anchor(0).cut), "do work"),
            )
            .await
        });
        runtime.shutdown_timeout(std::time::Duration::from_millis(100));
        assert!(result.is_ok(), "capture starved its own blocking worker");
        result.unwrap().unwrap();
    }
    #[cfg(target_os = "linux")]
    #[ignore = "requires CAP_CHOWN; explicitly run in the dedicated Linux review container"]
    #[tokio::test]
    async fn restoration_preserves_the_original_owner_and_group() {
        use std::os::unix::fs::MetadataExt;
        let f = Fixture::new();
        f.write("a", b"original");
        let file = std::fs::File::open(f.root.join("a")).unwrap();
        rustix::fs::fchown(
            &file,
            Some(rustix::process::Uid::from_raw(12345)),
            Some(rustix::process::Gid::from_raw(12346)),
        )
        .unwrap();
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        f.restore(&plan, &["a"]).await.unwrap();
        let metadata = std::fs::metadata(f.root.join("a")).unwrap();
        assert_eq!((metadata.uid(), metadata.gid()), (12345, 12346));
        assert_eq!(f.read("a"), b"original");
    }
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn checkpoint_metadata_io_does_not_block_runtime_timers() {
        let f = Fixture::new();
        let started = std::time::Instant::now();
        let (result, heartbeat) = tokio::join!(
            f.backend.transaction(|_, _| {
                std::thread::sleep(std::time::Duration::from_millis(350));
                Ok(())
            }),
            async {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                started.elapsed()
            }
        );
        result.unwrap();
        assert!(
            heartbeat < std::time::Duration::from_millis(200),
            "runtime timer stalled for {heartbeat:?}"
        );
    }
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn aborted_restore_retains_serialization_and_permit_until_worker_exits() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let (entered, waiting) = tokio::sync::oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let retained = Arc::new(());
        let pin = Arc::clone(&retained);
        let backend = Arc::clone(&f.backend);
        let task = tokio::spawn(async move {
            backend
                .transaction(move |worker, runtime| {
                    let permit: Arc<dyn Fn() -> bool + Send + Sync> =
                        Arc::new(move || Arc::strong_count(&pin) > 0);
                    entered.send(()).unwrap();
                    blocked.recv().unwrap();
                    runtime.block_on(worker.restore_inner(
                        "operation",
                        &plan,
                        &["a".into()],
                        &ReplyContext::direct(),
                        permit,
                    ))
                })
                .await
        });
        waiting.await.unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(f.backend.serial.try_lock().is_err());
        assert_eq!(Arc::strong_count(&retained), 2);
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while f.backend.serial.try_lock().is_err() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(Arc::strong_count(&retained), 1);
        assert_eq!(f.read("a"), b"before");
    }
    #[tokio::test]
    async fn retained_backup_budget_refuses_new_mutations_without_deleting_recovery() {
        let f = Fixture::new();
        f.write("a", b"before");
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let mut reserved: Plan = serde_json::from_value(plan.private.clone()).unwrap();
        reserved.changes[0].expected.as_mut().unwrap().bytes = MAX_STORE as usize;
        f.backend
            .save(
                &f.store.join("restore-prior.json"),
                &Journal {
                    plan: reserved,
                    selected: vec!["a".into()],
                    done: BTreeSet::new(),
                },
            )
            .unwrap();
        assert!(f
            .restore(&plan, &["a"])
            .await
            .unwrap_err()
            .contains("storage is full"));
        assert_eq!(f.read("a"), b"answer");
        assert!(f.store.join("restore-prior.json").exists());
    }
    #[tokio::test]
    async fn linked_ignore_rules_refuse_capture_and_oversize_files_never_enter_blobs() {
        let f = Fixture::new();
        f.write("large", &vec![0; MAX_FILE + 1]);
        f.before(0).await;
        assert!(f.backend.records("session").unwrap()[0]
            .before
            .files
            .is_empty());
        f.write("rules", b"large\n");
        #[cfg(unix)]
        std::os::unix::fs::symlink(f.root.join("rules"), f.root.join(".gitignore")).unwrap();
        #[cfg(windows)]
        {
            let outside = f._dir.path().join("outside-ignore");
            std::fs::create_dir(&outside).unwrap();
            create_junction(&f.root.join(".gitignore"), &outside);
        }
        assert!(f
            .backend
            .before("second", f.cwd(), Some(anchor(0).cut), "do work")
            .await
            .is_err());
        #[cfg(windows)]
        {
            std::fs::remove_dir(f.root.join(".gitignore")).unwrap();
            std::fs::hard_link(f.root.join("rules"), f.root.join(".gitignore")).unwrap();
            assert!(f
                .backend
                .before("third", f.cwd(), Some(anchor(0).cut), "do work")
                .await
                .is_err());
        }
    }
    #[tokio::test]
    async fn managed_turn_captures_and_applies_real_files_through_the_rewind_transaction() {
        use cadre_daemon::{
            adapter::NormalizedEvent,
            branch::{BranchRead, BranchReadRequest, BranchSource, RenderedSeed},
            testing::{FakeAdapter, FakeAdapterOptions},
            AdapterRegistry, Deps, SessionManager,
        };
        use cadre_protocol::generated::{ClientCommand, DaemonEvent, EventKind, Vendor, Viewer};
        struct Native;
        #[async_trait]
        impl BranchSource for Native {
            async fn read(&self, _: BranchReadRequest) -> Result<BranchRead, String> {
                Ok(BranchRead {
                    vendor: Vendor::Claude,
                    native_id: Some("native".into()),
                    turns: 0,
                    at_end: false,
                    claude_entry: None,
                    codex_turn: None,
                    seed: RenderedSeed {
                        text: String::new(),
                        turns: 0,
                        omitted_turns: 0,
                        truncated: false,
                    },
                    recovered_inputs: Some((
                        42,
                        serde_json::from_value(json!([{ "text":"do work", "attachments":[] }]))
                            .unwrap(),
                    )),
                })
            }
        }
        let f = Fixture::new();
        f.write("a", b"original");
        let adapter = FakeAdapter::new(FakeAdapterOptions {
            id: "claude".into(),
            vendor: Some(Vendor::Claude),
            keep_open: true,
            ..Default::default()
        });
        let mut registry = AdapterRegistry::new();
        registry.register(adapter.clone());
        let mut deps = Deps::new(Arc::new(registry));
        deps.new_id = cadre_daemon::testing::seq_ids(&["session"]);
        deps.session_meta_store = Some(Arc::new(
            cadre_daemon_support::conversation::store::SqliteConversationStore::new(
                f.store.join("ledger.db"),
            ),
        ));
        let manager = SessionManager::new(deps);
        manager.set_machine_owner("owner");
        manager.set_branch_source(Arc::new(Native));
        manager.set_file_checkpoints(f.backend.clone());
        let replies = Arc::new(Mutex::new(Vec::<DaemonEvent>::new()));
        let sink = replies.clone();
        let ctx = ReplyContext {
            identity: Some(Viewer {
                user_id: "owner".into(),
                name: "Owner".into(),
                avatar: None,
            }),
            reply: Arc::new(move |event| sink.lock().unwrap().push(event)),
            ..ReplyContext::direct()
        };
        let command = |value| serde_json::from_value::<ClientCommand>(value).unwrap();
        manager.handle(command(json!({"type":"session.spawn","machineId":"m","vendor":"claude","cwd":f.cwd(),"args":{}})), &ctx).await;
        manager.handle(command(json!({"type":"session.input","sessionId":"session","clientMsgId":"work","userId":"owner","text":"do work","mentions":[]})), &ctx).await;
        assert_eq!(f.backend.records("session").unwrap().len(), 1);
        f.write("a", b"agent edit");
        adapter
            .last_session()
            .unwrap()
            .queue()
            .push(NormalizedEvent::new(
                EventKind::Status,
                json!({"phase":"result"}),
            ));
        for _ in 0..1000 {
            if f.backend.records("session").unwrap()[0].after.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        assert!(f.backend.records("session").unwrap()[0].after.is_some());
        let rewind = json!({"type":"session.rewind","machineId":"m","sessionId":"session","requestId":"restore","action":"preview","at":{"space":"history","seq":42,"side":"user"}});
        manager.handle(command(rewind.clone()), &ctx).await;
        let preview = replies
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|event| match event {
                DaemonEvent::SessionRewindResult(result) => Some(result.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(
            preview.recovery.unwrap().file_preview.unwrap().files[0].path,
            "a"
        );
        let mut apply = rewind;
        apply["action"] = "apply".into();
        apply["expectedVersion"] = preview.version.unwrap().into();
        apply["fileSelection"] = json!(["a"]);
        manager.handle(command(apply), &ctx).await;
        let result = replies
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|event| match event {
                DaemonEvent::SessionRewindResult(result) => Some(result.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(
            serde_json::to_value(result.outcome).unwrap(),
            "applied",
            "{:?}",
            result.error
        );
        assert_eq!(f.read("a"), b"original");
        assert_eq!(
            result.recovery.unwrap().restored_files,
            Some(vec!["a".into()])
        );
        assert_eq!(adapter.starts().len(), 1);
        assert_eq!(adapter.last_session().unwrap().sent(), vec!["do work"]);
    }
    #[tokio::test]
    async fn crash_after_rename_before_done_journal_recovers_replacements_removals_and_creations() {
        for mode in ["replace", "remove", "create"] {
            let f = Fixture::new();
            if mode != "remove" {
                f.write("a", b"before");
            }
            f.before(0).await;
            if mode == "create" {
                std::fs::remove_file(f.root.join("a")).unwrap();
            } else {
                f.write("a", b"answer");
            }
            f.after(0).await;
            let plan = f.preview(0).await;
            f.restore(&plan, &["a"]).await.unwrap();
            let journal_path = f.store.join(format!("restore-{}.json", hash(b"operation")));
            let mut journal: Journal =
                serde_json::from_slice(&std::fs::read(&journal_path).unwrap()).unwrap();
            journal.done.clear();
            f.backend.save(&journal_path, &journal).unwrap();
            let restarted = Checkpoints::new(f.store.clone(), f.backend.authorizer.clone());
            restarted
                .restore(
                    "operation",
                    &plan,
                    &["a".into()],
                    &ReplyContext::direct(),
                    Arc::new(|| true),
                )
                .await
                .unwrap();
            if mode == "remove" {
                assert!(!f.root.join("a").exists());
            } else {
                assert_eq!(f.read("a"), b"before");
            }
        }
    }
    #[tokio::test]
    async fn an_editor_recreating_a_removed_path_before_commit_is_reported_without_overwriting_it()
    {
        let f = Fixture::new();
        f.before(0).await;
        f.write("a", b"answer");
        f.after(0).await;
        let plan = f.preview(0).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let path = f.root.join("a");
        let result = f
            .backend
            .restore(
                "operation",
                &plan,
                &["a".into()],
                &ReplyContext::direct(),
                Arc::new(move || {
                    if count.fetch_add(1, Ordering::SeqCst) == 3 {
                        std::fs::write(&path, b"editor saved new work").unwrap();
                    }
                    true
                }),
            )
            .await;
        assert!(
            result.is_err(),
            "a concurrent replacement must not be reported restored"
        );
        assert_eq!(f.read("a"), b"editor saved new work");
        let journal: Journal = serde_json::from_slice(
            &std::fs::read(f.store.join(format!("restore-{}.json", hash(b"operation")))).unwrap(),
        )
        .unwrap();
        assert!(journal.done.is_empty());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_mid_swap_crash_recovers_after_step_3a_and_step_3b() {
        for stage in ["after_3a", "after_3b"] {
            let f = Fixture::new();
            f.write("a", b"original");
            f.before(0).await;
            f.write("a", b"answer");
            f.after(0).await;
            let plan = f.preview(0).await;
            let op_hash = hash(format!("{}/a", hash(b"operation")).as_bytes());
            let temp = format!(".cadre-rewind-{op_hash}");
            let swap = format!(".cadre-rewind-swap-{op_hash}");
            if stage == "after_3a" {
                // Step 3a moved staged desired bytes into swap; target still has expected bytes.
                f.write(&swap, b"original");
            } else {
                // Step 3b moved original target into backup (temp); target is absent, swap has desired.
                std::fs::remove_file(f.root.join("a")).unwrap();
                f.write(&temp, b"answer");
                f.write(&swap, b"original");
            }
            f.restore(&plan, &["a"]).await.unwrap();
            assert_eq!(f.read("a"), b"original", "{stage}");
            assert_eq!(f.read(&temp), b"answer", "{stage}");
            assert!(!f.root.join(&swap).exists(), "{stage}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_readonly_attributes_restore_and_remove_cleanly() {
        let f = Fixture::new();
        f.write("ro_to_rw.txt", b"readonly original");
        {
            let mut perms = std::fs::metadata(f.root.join("ro_to_rw.txt"))
                .unwrap()
                .permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(f.root.join("ro_to_rw.txt"), perms).unwrap();
        }
        f.write("rw_to_ro.txt", b"writable original");
        f.before(0).await;
        // Turn ro_to_rw writable and edit it.
        #[allow(clippy::permissions_set_readonly_false)]
        {
            let mut perms = std::fs::metadata(f.root.join("ro_to_rw.txt"))
                .unwrap()
                .permissions();
            perms.set_readonly(false);
            std::fs::set_permissions(f.root.join("ro_to_rw.txt"), perms).unwrap();
        }
        f.write("ro_to_rw.txt", b"edited writable");
        // Edit rw_to_ro and mark it read-only.
        f.write("rw_to_ro.txt", b"edited readonly");
        {
            let mut perms = std::fs::metadata(f.root.join("rw_to_ro.txt"))
                .unwrap()
                .permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(f.root.join("rw_to_ro.txt"), perms).unwrap();
        }
        // Add a brand-new read-only file.
        f.write("added_ro.txt", b"added readonly");
        {
            let mut perms = std::fs::metadata(f.root.join("added_ro.txt"))
                .unwrap()
                .permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(f.root.join("added_ro.txt"), perms).unwrap();
        }
        f.after(0).await;
        let plan = f.preview(0).await;
        f.restore(&plan, &["ro_to_rw.txt", "rw_to_ro.txt", "added_ro.txt"])
            .await
            .unwrap();
        assert_eq!(f.read("ro_to_rw.txt"), b"readonly original");
        assert!(std::fs::metadata(f.root.join("ro_to_rw.txt"))
            .unwrap()
            .permissions()
            .readonly());
        assert_eq!(f.read("rw_to_ro.txt"), b"writable original");
        assert!(!std::fs::metadata(f.root.join("rw_to_ro.txt"))
            .unwrap()
            .permissions()
            .readonly());
        assert!(!f.root.join("added_ro.txt").exists());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_rejects_dos_names_ads_and_reparse_point_storage() {
        for bad in [
            "CON",
            "sub/nul.txt",
            "com0",
            "com1",
            "com\u{00b9}",
            "LPT0.txt",
            "LPT9.log",
            "lpt\u{00b2}.bin",
            "file.txt:ads",
            "sub/trailing.",
            "sub/trailing ",
            "sub\\backslash",
            "sub/bad<name>",
        ] {
            assert!(!safe(bad), "expected unsafe Windows path: {bad}");
        }
        let f = Fixture::new();
        let outside_store = f._dir.path().join("outside-store");
        std::fs::create_dir(&outside_store).unwrap();
        create_junction(&f.store, &outside_store);
        assert!(f
            .backend
            .before("session", f.cwd(), Some(anchor(0).cut), "do work")
            .await
            .is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_case_only_rename_is_marked_as_conflict_and_preserved() {
        let f = Fixture::new();
        f.write("foo.txt", b"unchanged");
        f.before(0).await;
        std::fs::rename(f.root.join("foo.txt"), f.root.join("Foo.txt")).unwrap();
        f.after(0).await;
        let plan = f.preview(0).await;
        let files = plan.view["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert!(
            files.iter().all(|file| file["conflict"].is_string()),
            "both spellings of a case-only rename must be marked as conflicts: {files:?}"
        );
        assert!(f.restore(&plan, &["foo.txt", "Foo.txt"]).await.is_err());
        assert!(f.root.join("Foo.txt").exists());
        assert_eq!(f.read("Foo.txt"), b"unchanged");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_omits_files_with_named_ads_or_explicit_dacl() {
        let f = Fixture::new();
        f.write("with_ads.txt", b"primary");
        let ads_path = format!("{}:secret", f.root.join("with_ads.txt").to_str().unwrap());
        std::fs::write(&ads_path, b"hidden").unwrap();

        use std::os::windows::process::CommandExt as _;
        f.write("explicit_acl.txt", b"restricted");
        use std::os::windows::process::CommandExt as _;
        let status = cadre_process::command("icacls")
            .creation_flags(0x0800_0000)
            .args([
                f.root.join("explicit_acl.txt").to_str().unwrap(),
                "/inheritance:d",
            ])
            .status()
            .unwrap();
        assert!(status.success(), "icacls /inheritance:d failed");

        f.write("plain.txt", b"normal");
        f.before(0).await;
        let records = f.backend.records("session").unwrap();
        let captured = &records[0].before;
        assert!(captured.files.contains_key("plain.txt"));
        assert!(!captured.files.contains_key("with_ads.txt"));
        assert!(captured.omitted.contains("with_ads.txt"));
        assert!(!captured.files.contains_key("explicit_acl.txt"));
        assert!(captured.omitted.contains("explicit_acl.txt"));
    }
}
