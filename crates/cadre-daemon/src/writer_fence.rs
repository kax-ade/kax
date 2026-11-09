//! Native writer admission is independent of roster rows, event pumps and stop requests.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

use crate::adapter::AgentSession;
use crate::manager::SessionManager;

/// A fence that is still excluding Git mutations. Unknown exits remain visible until a reaper
/// supplies evidence; there is deliberately no API that treats a missing roster row as recovery.
#[derive(Clone, Debug)]
pub struct NativeWriterFence {
    pub id: u64,
    pub session_id: String,
    pub cwd: PathBuf,
    pub status: String,
}

struct Writer {
    info: NativeWriterFence,
    _lease: OwnedRwLockReadGuard<()>,
    agent: Option<Arc<dyn AgentSession>>,
    unique: bool,
}

#[derive(Default)]
pub(crate) struct WriterFences {
    locks: HashMap<PathBuf, Weak<RwLock<()>>>,
    writers: HashMap<u64, Writer>,
    next: u64,
    unique_sessions: HashSet<String>,
}

fn overlaps(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

/// Resolve symlinks even for test/future directories that do not exist yet. New Git destinations
/// are reserved through their canonical existing ancestor before creation.
fn canonical_cwd(path: &Path) -> Result<PathBuf, String> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|error| error.to_string())?
            .join(path)
    };
    let mut ancestor = absolute.as_path();
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| "the writer cwd has no existing ancestor".to_owned())?;
    }
    let mut canonical = ancestor
        .canonicalize()
        .map_err(|error| format!("cannot canonicalize writer cwd: {error}"))?;
    for component in absolute
        .strip_prefix(ancestor)
        .map_err(|e| e.to_string())?
        .components()
    {
        match component {
            std::path::Component::ParentDir => {
                canonical.pop();
            }
            std::path::Component::CurDir => {}
            other => canonical.push(other.as_os_str()),
        }
    }
    Ok(canonical)
}

impl WriterFences {
    fn prune(&mut self) {
        self.locks.retain(|_, lock| lock.strong_count() > 0);
    }

    fn lock_for(&mut self, path: &Path) -> Arc<RwLock<()>> {
        if let Some(lock) = self.locks.get(path).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(RwLock::new(()));
        self.locks.insert(path.to_owned(), Arc::downgrade(&lock));
        lock
    }

    fn admit(&mut self, path: &Path, session_id: &str) -> Result<u64, String> {
        let cwd = canonical_cwd(path)?;
        // Rebinding the same once-only session inherits its unique admission while keeping
        // the outgoing writer fenced until its reaper confirms exit.
        let unique = self.unique_sessions.remove(session_id)
            || self
                .writers
                .values()
                .any(|writer| writer.info.session_id == session_id && writer.unique);
        if let Some(held) = self.writers.values().find(|writer| {
            writer.info.session_id != session_id
                && overlaps(&cwd, &writer.info.cwd)
                && (unique || writer.unique)
        }) {
            return Err(format!("native writer refused: unique build custody conflicts with fence {} session {} in {}", held.info.id, held.info.session_id, held.info.cwd.display()));
        }
        self.prune();
        for (other, lock) in &self.locks {
            if overlaps(&cwd, other) {
                if let Some(lock) = lock.upgrade() {
                    let _probe = lock.try_read().map_err(|_| {
                        format!(
                            "native writer refused: Git custody holds {}",
                            other.display()
                        )
                    })?;
                }
            }
        }
        let lease = self
            .lock_for(&cwd)
            .try_read_owned()
            .map_err(|_| format!("native writer refused: Git custody holds {}", cwd.display()))?;
        self.next += 1;
        let id = self.next;
        self.writers.insert(
            id,
            Writer {
                info: NativeWriterFence {
                    id,
                    session_id: session_id.to_owned(),
                    cwd,
                    status: "launch pending; native exit is not yet known".into(),
                },
                _lease: lease,
                agent: None,
                unique,
            },
        );
        Ok(id)
    }

    fn exclusive(&mut self, path: &Path) -> Result<OwnedRwLockWriteGuard<()>, String> {
        if !path.exists()
            && path
                .components()
                .any(|part| part == std::path::Component::ParentDir)
        {
            return Err("a new Git worktree reservation cannot contain '..'".into());
        }
        let cwd = canonical_cwd(path)?;
        if cwd.exists() && !cwd.is_dir() {
            return Err("Git worktree must be a directory".into());
        }
        self.prune();
        for (other, lock) in &self.locks {
            if overlaps(&cwd, other) {
                if let Some(lock) = lock.upgrade() {
                    let _probe = lock.try_write().map_err(|_| {
                        let mut held: Vec<_> = self
                            .writers
                            .values()
                            .filter(|writer| overlaps(&cwd, &writer.info.cwd))
                            .map(|writer| {
                                format!(
                                    "fence {} session {}: {}",
                                    writer.info.id, writer.info.session_id, writer.info.status
                                )
                            })
                            .collect();
                        held.sort();
                        format!(
                            "Git custody refused: a native writer or operation holds {}{}",
                            other.display(),
                            if held.is_empty() {
                                String::new()
                            } else {
                                format!(" ({})", held.join("; "))
                            }
                        )
                    })?;
                }
            }
        }
        self.lock_for(&cwd)
            .try_write_owned()
            .map_err(|_| "Git custody refused: worktree is busy".into())
    }
}

impl SessionManager {
    /// Acquire exclusive Git custody. Hold this through mutation and durable custody publication.
    /// Refuses immediately while any overlapping cwd has a pending or unconfirmed native writer.
    pub async fn exclusive_worktree(
        &self,
        path: &Path,
    ) -> Result<OwnedRwLockWriteGuard<()>, String> {
        self.inner.writer_fences.lock().unwrap().exclusive(path)
    }

    #[must_use]
    pub fn native_writer_fences(&self) -> Vec<NativeWriterFence> {
        let mut fences: Vec<_> = self
            .inner
            .writer_fences
            .lock()
            .unwrap()
            .writers
            .values()
            .map(|writer| writer.info.clone())
            .collect();
        fences.sort_by_key(|fence| fence.id);
        fences
    }

    pub(crate) fn reserve_unique_writer(&self, session_id: &str) {
        self.inner
            .writer_fences
            .lock()
            .unwrap()
            .unique_sessions
            .insert(session_id.to_owned());
    }

    pub(crate) fn admit_native_writer(&self, cwd: &str, session_id: &str) -> Result<u64, String> {
        self.inner
            .writer_fences
            .lock()
            .unwrap()
            .admit(Path::new(cwd), session_id)
    }

    pub(crate) fn unconfirmed_native_writer(&self, session_id: &str) -> Option<String> {
        self.inner
            .writer_fences
            .lock()
            .unwrap()
            .writers
            .values()
            .find(|writer| writer.info.session_id == session_id)
            .map(|writer| {
                format!(
                    "Native writer fence {} remains in {}: {}",
                    writer.info.id,
                    writer.info.cwd.display(),
                    writer.info.status
                )
            })
    }

    pub(crate) fn cancel_native_admission(&self, id: u64) {
        // Only used before start() is invoked. Settlement also clears a failed-stop marker if
        // the outgoing writer's observed-exit task already retired the last real writer.
        settle_observation(&self.inner, id, Ok(()));
    }

    pub(crate) fn native_launch_failed(&self, id: u64, error: &str) {
        if let Some(writer) = self
            .inner
            .writer_fences
            .lock()
            .unwrap()
            .writers
            .get_mut(&id)
        {
            writer.info.status = format!("launch outcome uncertain: {error}");
        }
    }

    pub(crate) fn observe_native_writer(&self, id: u64, agent: Arc<dyn AgentSession>) {
        {
            let mut fences = self.inner.writer_fences.lock().unwrap();
            if let Some(writer) = fences.writers.get_mut(&id) {
                writer.agent = Some(Arc::clone(&agent));
                writer.info.status = "awaiting observed native process exit".into();
            }
        }
        let inner = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let result = agent.wait_for_exit().await;
            if let Some(inner) = inner.upgrade() {
                settle_observation(&inner, id, result.map_err(|e| e.to_string()));
            }
        });
    }

    /// Retry a retained reaper. An interrupted launch that never returned a handle cannot be
    /// cleared by this API: inspect the launch/process and retain coordinator uncertainty.
    pub async fn retry_native_writer_exit(&self, id: u64) -> Result<(), String> {
        let agent = {
            let fences = self.inner.writer_fences.lock().unwrap();
            let Some(writer) = fences.writers.get(&id) else {
                return Ok(());
            };
            writer.agent.clone().ok_or_else(|| {
                "launch did not return a process handle; exit cannot be safely confirmed".to_owned()
            })?
        };
        let result = observed_exit(&agent).await;
        settle_observation(&self.inner, id, result.clone());
        result
    }

    pub(crate) async fn confirm_native_exit(
        &self,
        agent: &Arc<dyn AgentSession>,
    ) -> Result<(), String> {
        let ids: Vec<_> = self
            .inner
            .writer_fences
            .lock()
            .unwrap()
            .writers
            .iter()
            .filter(|(_, writer)| {
                writer
                    .agent
                    .as_ref()
                    .is_some_and(|known| Arc::ptr_eq(known, agent))
            })
            .map(|(id, _)| *id)
            .collect();
        // Read-only mirrors have no native writer admission.
        if ids.is_empty() {
            return Ok(());
        }
        let result = observed_exit(agent).await;
        for id in ids {
            settle_observation(&self.inner, id, result.clone());
        }
        result
    }
}

async fn observed_exit(agent: &Arc<dyn AgentSession>) -> Result<(), String> {
    tokio::time::timeout(std::time::Duration::from_secs(10), agent.wait_for_exit())
        .await
        .map_err(|_| {
            "native exit is still unconfirmed after 10 seconds; writer fence retained".to_owned()
        })?
        .map_err(|error| format!("native exit is uncertain; writer fence retained: {error}"))
}

fn settle_observation(inner: &crate::manager::Inner, id: u64, result: Result<(), String>) {
    let mut fences = inner.writer_fences.lock().unwrap();
    match result {
        Ok(()) => {
            let removed = fences.writers.remove(&id);
            let settled = removed
                .map(|writer| writer.info.session_id)
                .filter(|session_id| {
                    !fences
                        .writers
                        .values()
                        .any(|writer| &writer.info.session_id == session_id)
                });
            drop(fences);
            if let Some(session_id) = settled {
                inner.with_state(|state| {
                    state.uncertain_stops.remove(&session_id);
                });
            }
        }
        Err(error) => {
            if let Some(writer) = fences.writers.get_mut(&id) {
                writer.info.status = format!("native exit uncertain: {error}");
            }
        }
    }
}
