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

#[cfg(unix)]
const MAX_FILE: usize = 4 * 1024 * 1024;
#[cfg(unix)]
const MAX_SNAPSHOT: usize = 64 * 1024 * 1024;
#[cfg(unix)]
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
#[cfg(unix)]
fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            let part = part.to_ascii_lowercase();
            !part.is_empty()
                && !part.starts_with('.')
                && !matches!(
                    part.as_str(),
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
                    .any(|suffix| part.ends_with(suffix))
        })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    hash: String,
    bytes: usize,
    executable: bool,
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
#[cfg(unix)]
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
#[cfg(unix)]
#[derive(Clone, Serialize, Deserialize)]
struct Journal {
    plan: Plan,
    selected: Vec<String>,
    done: BTreeSet<String>,
}

pub struct Checkpoints {
    store: PathBuf,
    authorizer: Arc<FsAuthorizer>,
    fresh: Mutex<HashSet<String>>,
    serial: tokio::sync::Mutex<()>,
    #[cfg(unix)]
    capture_budget: std::time::Duration,
}
impl Checkpoints {
    pub fn new(store: PathBuf, authorizer: Arc<FsAuthorizer>) -> Arc<Self> {
        Arc::new(Self {
            store,
            authorizer,
            fresh: Mutex::new(HashSet::new()),
            serial: tokio::sync::Mutex::new(()),
            #[cfg(unix)]
            capture_budget: std::time::Duration::from_secs(2),
        })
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
        let bytes = std::fs::read(path).map_err(io)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("checkpoint history exceeds its limit".into());
        }
        serde_json::from_slice(&bytes).map_err(io)
    }
    fn save<T: Serialize>(&self, path: &Path, value: &T) -> Result<(), String> {
        use std::io::Write;
        std::fs::create_dir_all(&self.store).map_err(io)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.store, std::fs::Permissions::from_mode(0o700))
                .map_err(io)?;
        }
        let bytes = encoded(value)?;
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
            std::fs::File::open(&self.store)
                .and_then(|dir| dir.sync_all())
                .map_err(io)
        })();
        let _ = std::fs::remove_file(temp);
        result
    }
    #[cfg(unix)]
    fn blob(&self, bytes: &[u8]) -> Result<String, String> {
        use std::io::Write;
        let digest = hash(bytes);
        std::fs::create_dir_all(&self.store).map_err(io)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.store, std::fs::Permissions::from_mode(0o700))
                .map_err(io)?;
        }
        std::fs::create_dir_all(self.store.join("blobs")).map_err(io)?;
        let path = self.store.join("blobs").join(&digest);
        if path.exists() {
            let stored = std::fs::read(&path).map_err(io)?;
            if stored != bytes {
                return Err("stored checkpoint bytes are corrupt; existing bytes were kept".into());
            }
            return Ok(digest);
        }
        let used = std::fs::read_dir(self.store.join("blobs"))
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
        let temporary = self
            .store
            .join("blobs")
            .join(format!(".{}.tmp", uuid::Uuid::new_v4()));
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
            std::fs::File::open(self.store.join("blobs"))
                .and_then(|dir| dir.sync_all())
                .map_err(io)
        })();
        let _ = std::fs::remove_file(temporary);
        result?;
        Ok(digest)
    }
    #[cfg(unix)]
    fn bytes(&self, stamp: &Stamp) -> Result<Vec<u8>, String> {
        let bytes = std::fs::read(self.store.join("blobs").join(&stamp.hash)).map_err(io)?;
        if bytes.len() != stamp.bytes || hash(&bytes) != stamp.hash {
            return Err("checkpoint bytes are missing or changed; no replacement was used".into());
        }
        Ok(bytes)
    }
    async fn capture(&self, cwd: &str) -> Result<Snapshot, String> {
        let cwd = cwd.to_owned();
        let store = self.store.clone();
        let authorizer = Arc::clone(&self.authorizer);
        let runtime = tokio::runtime::Handle::current();
        #[cfg(unix)]
        let deadline = std::time::Instant::now() + self.capture_budget;
        tokio::task::spawn_blocking(move || {
            let reader = Self::new(store, authorizer);
            #[cfg(unix)]
            {
                reader.capture_unix(&cwd, &runtime, deadline)
            }
            #[cfg(not(unix))]
            {
                let _ = (reader, cwd, runtime);
                Err("safe file checkpoints are unavailable on this platform".into())
            }
        })
        .await
        .map_err(io)?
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
        // The first attempted send spends this permission even if capturing its files fails.
        let fresh = self.fresh.lock().unwrap().remove(session);
        if !cfg!(unix) {
            return Err("safe file checkpoints are unavailable on this platform".into());
        }
        let _serial = self.serial.lock().await;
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
        records.last_mut().unwrap().before = self.capture(cwd).await?;
        self.save(&self.records_path(session), &records)
    }
    async fn after(&self, session: &str, cwd: &str, anchor: FileAnchor) -> Result<(), String> {
        let _serial = self.serial.lock().await;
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
        let after = self.capture(cwd).await?;
        if after.root != record.before.root {
            return Err("the checkpoint folder was replaced".into());
        }
        record.native_id = Some(anchor.native_id);
        record.seq = Some(anchor.seq);
        record.after = Some(after);
        self.save(&self.records_path(session), &records)
    }
    async fn preview(
        &self,
        session: &str,
        cwd: &str,
        anchor: FileAnchor,
        ctx: &ReplyContext,
    ) -> Result<FilePlan, String> {
        if !cfg!(unix) {
            return Ok(unavailable(
                "Safe project file restoration is unavailable on this platform.",
            ));
        }
        let _serial = self.serial.lock().await;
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
        let current = self.capture(cwd).await?;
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
        let mut changes: Vec<_> = changed
            .into_iter()
            .map(|path| {
                let expected = current.files.get(&path).cloned();
                let desired = target.files.get(&path).cloned();
                let conflict = if omitted
                    .iter()
                    .any(|skip| path == *skip || path.starts_with(&format!("{skip}/")))
                {
                    Some("This path was excluded from a checkpoint.".into())
                } else if outside.contains(&path)
                    || current.files.get(&path) != baseline.files.get(&path)
                {
                    Some("Changed outside a recorded answer; keep this file.".into())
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
    async fn restore(
        &self,
        operation: &str,
        plan: &FilePlan,
        selected: &[String],
        ctx: &ReplyContext,
        permit: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(), String> {
        let _serial = self.serial.lock().await;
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
        #[cfg(not(unix))]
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
    fn root(cwd: &str) -> Result<(OwnedFd, String), String> {
        let canonical = Path::new(cwd).canonicalize().map_err(io)?;
        let fd = open(&canonical, DIR, Mode::empty()).map_err(io)?;
        let stat = rustix::fs::fstat(&fd).map_err(io)?;
        Ok((
            fd,
            format!("{}:{}:{}", canonical.display(), stat.st_dev, stat.st_ino),
        ))
    }
    fn parent(root: &OwnedFd, path: &str, create: bool) -> Result<OwnedFd, String> {
        if !safe(path) {
            return Err("unsafe checkpoint path".into());
        }
        let mut fd = openat(root, ".", DIR, Mode::empty()).map_err(io)?;
        for part in path.split('/').take(path.split('/').count() - 1) {
            if create {
                match rustix::fs::mkdirat(&fd, part, Mode::from_raw_mode(0o755)) {
                    Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                    Err(error) => return Err(io(error)),
                }
            }
            fd = openat(&fd, part, DIR, Mode::empty()).map_err(io)?;
        }
        Ok(fd)
    }
    fn read_at(parent: &OwnedFd, name: &str) -> Result<Option<(Stamp, Vec<u8>)>, String> {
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
        if FileType::from_raw_mode(before.st_mode) != FileType::RegularFile
            || before.st_nlink != 1
            || before.st_size < 0
            || before.st_size as usize > MAX_FILE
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
        if before.st_size != after.st_size
            || before.st_mtime != after.st_mtime
            || before.st_mtime_nsec != after.st_mtime_nsec
            || before.st_ctime != after.st_ctime
            || before.st_ctime_nsec != after.st_ctime_nsec
            || before.st_mode != after.st_mode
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
                executable: before.st_mode & 0o111 != 0,
            },
            bytes,
        )))
    }
    fn stamp_at(root: &OwnedFd, path: &str) -> Result<Option<Stamp>, String> {
        // Missing parents mean an absent file; files/symlinks in their place are errors.
        let mut fd = openat(root, ".", DIR, Mode::empty()).map_err(io)?;
        for part in path.split('/').take(path.split('/').count() - 1) {
            fd = match openat(&fd, part, DIR, Mode::empty()) {
                Ok(fd) => fd,
                Err(rustix::io::Errno::NOENT) => return Ok(None),
                Err(error) => return Err(io(error)),
            };
        }
        read_at(&fd, path.rsplit('/').next().unwrap()).map(|value| value.map(|(stamp, _)| stamp))
    }
    struct Walk<'a> {
        owner: &'a Checkpoints,
        runtime: &'a tokio::runtime::Handle,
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
            self.runtime.block_on(self.owner.authorize(
                rule_path.to_str().ok_or("invalid rule path")?,
                None,
                FsAccess::Read,
            ))?;
            if let Some((_, bytes)) = read_at(directory, ".gitignore")? {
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
                if self
                    .runtime
                    .block_on(self.owner.authorize(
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
                    // A linked worktree or submodule has a .git file; a nested repo has a dir.
                    if rustix::fs::statat(&fd, ".git", AtFlags::SYMLINK_NOFOLLOW).is_ok() {
                        self.result.omitted.insert(path);
                        continue;
                    }
                    self.visit(&fd, &format!("{path}/"), depth + 1)?;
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
        pub(super) fn capture_unix(
            &self,
            cwd: &str,
            runtime: &tokio::runtime::Handle,
            deadline: std::time::Instant,
        ) -> Result<Snapshot, String> {
            let (fd, identity) = root(cwd)?;
            let rules = crate::gear_zero_sync::ignore::Rules::default();
            let matcher = crate::gear_zero_sync::ignore::Matcher::new(&rules)
                .map_err(|error| error.message)?;
            let mut walk = Walk {
                owner: self,
                runtime,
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
                    let bytes = std::fs::read(entry.path()).map_err(io)?;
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
                let bytes = std::fs::read(&journal_path).map_err(io)?;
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
                    let now = stamp_at(&root, path)?;
                    if now != change.expected && now != change.desired {
                        return Err(format!(
                            "{path}: changed since preview; no further files were restored"
                        ));
                    }
                }
                changes.push(change.clone());
            }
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
                let parent = parent(&root, &change.path, change.desired.is_some())?;
                let name = change.path.rsplit('/').next().unwrap();
                let temp = format!(
                    ".cadre-rewind-{}",
                    hash(format!("{operation}/{}", change.path).as_bytes())
                );
                let now = read_at(&parent, name)?.map(|(stamp, _)| stamp);
                let staged = read_at(&parent, &temp)?.map(|(stamp, _)| stamp);
                if now == change.desired && (staged == change.expected || change.expected.is_none())
                {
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
                            Mode::from_raw_mode(if desired.executable { 0o755 } else { 0o644 }),
                        )
                        .map_err(io)?;
                        let mut file = File::from(fd);
                        file.write_all(&self.bytes(desired)?)
                            .and_then(|_| file.sync_all())
                            .map_err(io)?;
                    } else if staged != change.desired {
                        return Err("the restore staging file changed; it was kept".into());
                    }
                    if !permit()
                        || read_at(&parent, name)?.map(|(stamp, _)| stamp) != change.expected
                    {
                        return Err(
                            "file or access changed before restore; staging retained".into()
                        );
                    }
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
                    rustix::fs::renameat_with(
                        &parent,
                        name,
                        &parent,
                        temp.as_str(),
                        RenameFlags::NOREPLACE,
                    )
                    .map_err(io)?;
                }
                rustix::fs::fsync(&parent).map_err(io)?;
                // The displaced inode is authoritative: an editor may have saved after the last
                // comparison. Preserve it, and put it back when the destination is still ours.
                let displaced = read_at(&parent, &temp)?.map(|(stamp, _)| stamp);
                if displaced != change.expected {
                    let ours = read_at(&parent, name)?.map(|(stamp, _)| stamp) == change.desired;
                    if ours {
                        let flags = if change.desired.is_some() {
                            RenameFlags::EXCHANGE
                        } else {
                            RenameFlags::NOREPLACE
                        };
                        rustix::fs::renameat_with(&parent, temp.as_str(), &parent, name, flags)
                            .map_err(io)?;
                        rustix::fs::fsync(&parent).map_err(io)?;
                    }
                    return Err(format!(
                        "{}: an editor raced restoration; displaced bytes were preserved",
                        change.path
                    ));
                }
                // Re-check the destination as well as the displaced inode. A writer can recreate
                // a removed path (or replace restored bytes) after the atomic rename.
                if !permit() || read_at(&parent, name)?.map(|(stamp, _)| stamp) != change.desired {
                    return Err(format!(
                        "{}: destination or access changed before commit; originals retained",
                        change.path
                    ));
                }
                journal.done.insert(change.path.clone());
                self.save(&journal_path, &journal)?;
            }
            Ok(())
        }
    }
}

#[cfg(all(test, unix))]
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
    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("project");
            let store = dir.path().join("state");
            std::fs::create_dir(&root).unwrap();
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
    async fn preview_bounds_the_union_of_individually_bounded_snapshots() {
        let f = Fixture::new();
        f.before(0).await;
        f.after(0).await;
        let mut records = f.backend.records("session").unwrap();
        let stamp = Stamp {
            hash: hash(b"recorded bytes"),
            bytes: 14,
            executable: false,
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
        std::fs::remove_dir(f.root.join("gone")).unwrap();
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
        use std::os::unix::fs::symlink;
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
        symlink(f.root.join("visible"), f.root.join("alias")).unwrap();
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
        use std::os::unix::fs::symlink;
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
        symlink(&outside, f.root.join("sub")).unwrap();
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
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.write("packages/source/run.sh", b"original");
        std::fs::set_permissions(
            f.root.join("packages/source/run.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        f.before(0).await;
        f.write("packages/source/run.sh", b"changed");
        std::fs::set_permissions(
            f.root.join("packages/source/run.sh"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        f.after(0).await;
        let plan = f.preview(0).await;
        f.restore(&plan, &["packages/source/run.sh"]).await.unwrap();
        assert_eq!(f.read("packages/source/run.sh"), b"original");
        assert_ne!(
            std::fs::metadata(f.root.join("packages/source/run.sh"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0
        );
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
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        f.write("large", &vec![0; MAX_FILE + 1]);
        f.before(0).await;
        assert!(f.backend.records("session").unwrap()[0]
            .before
            .files
            .is_empty());
        f.write("rules", b"large\n");
        symlink(f.root.join("rules"), f.root.join(".gitignore")).unwrap();
        assert!(f
            .backend
            .before("second", f.cwd(), Some(anchor(0).cut), "do work")
            .await
            .is_err());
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
}
