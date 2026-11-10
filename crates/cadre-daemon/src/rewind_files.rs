//! Passive before/after file checkpoints, late-bound like the native transcript reader.
//! No file bytes enter the protocol or conversation ledger; plans name immutable local blobs.
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{ReplyContext, SessionManager};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FilePlan {
    pub view: Value,
    pub private: Value,
}

/// A native context boundary, not prompt text or a guessed live event offset.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FileCut {
    pub turns: usize,
    pub claude_entry: Option<String>,
    pub codex_turn: Option<String>,
}

#[derive(Clone, Debug)]
pub struct FileAnchor {
    pub cut: FileCut,
    pub native_id: String,
    pub seq: i64,
    pub text: String,
}
pub fn input_text(input: &cadre_protocol::generated::RewindInput) -> String {
    input
        .metadata
        .as_ref()
        .and_then(|data| data.get("fullText"))
        .and_then(Value::as_str)
        .unwrap_or(&input.text)
        .to_owned()
}

impl FileCut {
    pub(crate) fn from_read(read: &crate::branch::BranchRead) -> Self {
        Self {
            turns: read.turns,
            claude_entry: read.claude_entry.clone(),
            codex_turn: read.codex_turn.clone(),
        }
    }
}

#[async_trait]
pub trait FileCheckpoints: Send + Sync {
    /// Only a genuinely new empty-context spawn may consume an absent-transcript first cut.
    fn fresh(&self, session_id: &str);
    async fn before(
        &self,
        session_id: &str,
        cwd: &str,
        cut: Option<FileCut>,
        text: &str,
    ) -> Result<(), String>;
    async fn after(&self, session_id: &str, cwd: &str, anchor: FileAnchor) -> Result<(), String>;
    async fn preview(
        &self,
        session_id: &str,
        cwd: &str,
        anchor: FileAnchor,
        ctx: &ReplyContext,
    ) -> Result<FilePlan, String>;
    /// The permit is rechecked before each write. A failed/uncertain restore remains resumable
    /// under the same operation; it must never overwrite a file that changed after preview.
    async fn restore(
        &self,
        operation: &str,
        plan: &FilePlan,
        selected: &[String],
        ctx: &ReplyContext,
        permit: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(), String>;
}

/// Resolve aliases before comparing folders, including a root path and nested workspaces.
pub(crate) fn folders_overlap(a: &str, b: &str) -> bool {
    let canonical =
        |path: &str| std::fs::canonicalize(path).unwrap_or_else(|_| std::path::PathBuf::from(path));
    let a = canonical(a);
    let b = canonical(b);
    a.starts_with(&b) || b.starts_with(&a)
}

/// A cancellation-safe, short-lived admission barrier. The persistent source suspension remains
/// the crash barrier; after restart any other running agent makes a restore retry refuse.
pub(crate) struct RestoreRoot {
    manager: SessionManager,
    cwd: String,
    source: String,
    admitted: bool,
    _launches: tokio::sync::OwnedRwLockWriteGuard<()>,
}
impl RestoreRoot {
    fn writers(state: &crate::state::State, source: &str) -> Vec<(String, String)> {
        let mut writers: Vec<_> = state
            .summaries
            .values()
            .filter(|summary| {
                summary.session_id != source
                    && summary.status == cadre_protocol::generated::SessionStatus::Running
            })
            .map(|summary| (summary.session_id.clone(), summary.cwd.clone()))
            .collect();
        writers.sort();
        writers
    }
    /// Called on the blocking pool: path resolution never holds the session-state lock.
    pub(crate) fn safe_writers(&self) -> Option<Vec<(String, String)>> {
        let writers = self
            .manager
            .inner
            .with_state(|state| Self::writers(state, &self.source));
        (!writers
            .iter()
            .any(|(_, cwd)| folders_overlap(cwd, &self.cwd)))
        .then_some(writers)
    }
    pub(crate) fn writers_unchanged(
        &self,
        state: &crate::state::State,
        writers: &[(String, String)],
    ) -> bool {
        Self::writers(state, &self.source) == writers
    }
    pub(crate) async fn take(
        manager: &SessionManager,
        cwd: &str,
        source: &str,
    ) -> Result<Self, String> {
        let launches = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            Arc::clone(&manager.inner.file_launch_gate).write_owned(),
        )
        .await
        .map_err(|_| "a managed agent launch did not settle; the source remains suspended")?;
        let (manager, cwd, source) = (manager.clone(), cwd.to_owned(), source.to_owned());
        tokio::task::spawn_blocking(move || {
            let mut guard = Self {
                manager,
                cwd,
                source,
                admitted: false,
                _launches: launches,
            };
            let writers = guard.safe_writers().ok_or(
                "another managed agent may write this folder; stop it before restoring files",
            )?;
            guard.manager.inner.with_state(|state| {
                if state.file_restore_busy(&guard.cwd) || !guard.writers_unchanged(state, &writers)
                {
                    return Err("managed writers changed during file restore admission".to_owned());
                }
                state.file_restore_roots.insert(guard.cwd.clone());
                Ok(())
            })?;
            guard.admitted = true;
            Ok(guard)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

impl Drop for RestoreRoot {
    fn drop(&mut self) {
        if !self.admitted {
            return;
        }
        self.manager.inner.with_state(|state| {
            state.file_restore_roots.remove(&self.cwd);
        });
    }
}

impl SessionManager {
    pub fn set_file_checkpoints(&self, checkpoints: Arc<dyn FileCheckpoints>) {
        *self
            .inner
            .file_checkpoints
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(checkpoints);
    }
    pub(crate) fn file_checkpoints(&self) -> Option<Arc<dyn FileCheckpoints>> {
        self.inner
            .file_checkpoints
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
    pub(crate) async fn checkpoint_before(&self, session_id: &str, started: bool, text: &str) {
        if !started {
            return;
        }
        let Some(backend) = self.file_checkpoints() else {
            return;
        };
        let Some(summary) = self
            .inner
            .with_state(|state| state.summaries.get(session_id).cloned())
        else {
            return;
        };
        let cut = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            self.resolve_source(
                session_id,
                None,
                summary.vendor,
                summary.model.as_deref(),
                false,
                None,
            ),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .map(|source| FileCut::from_read(&source.read));
        if let Err(error) = backend.before(session_id, &summary.cwd, cut, text).await {
            eprintln!("[cadre] file checkpoint unavailable for {session_id}: {error}");
        }
    }
    pub(crate) async fn checkpoint_after(&self, session_id: &str) {
        let Some(backend) = self.file_checkpoints() else {
            return;
        };
        let Some(summary) = self
            .inner
            .with_state(|state| state.summaries.get(session_id).cloned())
        else {
            return;
        };
        let Some(source) = self.branch_source() else {
            return;
        };
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            source.read(crate::branch::BranchReadRequest {
                session_id: session_id.into(),
                anchor: crate::branch::Anchor::TurnsFromEnd {
                    later_turns: 0,
                    side: crate::branch::Side::User,
                },
                source_title: None,
                source_model: summary.model.clone(),
                target_vendor: summary.vendor,
                target_model: summary.model,
                recover_inputs: true,
                recovery_caller: Some(crate::branch::BranchRecoveryCaller {
                    connection_id: "checkpoint-local".into(),
                    identity: None,
                }),
            }),
        )
        .await;
        let Ok(Ok(read)) = read else {
            return;
        };
        let (Some(native_id), Some((seq, inputs))) = (&read.native_id, &read.recovered_inputs)
        else {
            return;
        };
        let Some(input) = inputs.first().filter(|_| inputs.len() == 1) else {
            return;
        };
        let anchor = FileAnchor {
            cut: FileCut::from_read(&read),
            native_id: native_id.clone(),
            seq: *seq,
            text: input_text(input),
        };
        if let Err(error) = backend.after(session_id, &summary.cwd, anchor).await {
            eprintln!("[cadre] completed file checkpoint unavailable for {session_id}: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn writer(manager: &SessionManager, id: &str, cwd: &str) {
        manager.inner.with_state(|state| {
            let summary = crate::state::spawned_summary(
                id,
                "machine",
                cadre_protocol::generated::Vendor::Claude,
                cwd,
                None,
                cadre_protocol::generated::SessionMode::Sdk,
                None,
                "2026-11-09T00:00:00Z".into(),
            );
            state.summaries.insert(id.into(), summary);
        });
    }

    #[tokio::test]
    async fn restoration_blocks_new_inputs_and_launches_even_in_other_folders() {
        let manager =
            SessionManager::new(crate::Deps::new(Arc::new(crate::AdapterRegistry::new())));
        let folders = tempfile::tempdir().unwrap();
        let root = folders.path().join("restored");
        let other = folders.path().join("other");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        writer(&manager, "other", &other.to_string_lossy());
        let guard = RestoreRoot::take(&manager, &root.to_string_lossy(), "source")
            .await
            .unwrap();
        assert!(manager.inner.file_launch_gate.try_read().is_err());
        assert!(manager
            .inner
            .with_state(|state| state.provider_suspended("other")));
        drop(guard);
        assert!(manager.inner.file_launch_gate.try_read().is_ok());
        assert!(!manager
            .inner
            .with_state(|state| state.provider_suspended("other")));
    }

    #[tokio::test]
    async fn changed_writer_metadata_invalidates_an_admission_snapshot() {
        let manager =
            SessionManager::new(crate::Deps::new(Arc::new(crate::AdapterRegistry::new())));
        let guard = RestoreRoot::take(&manager, "/restored", "source")
            .await
            .unwrap();
        let snapshot = guard.safe_writers().unwrap();
        writer(&manager, "new", "/another");
        assert!(!manager
            .inner
            .with_state(|state| guard.writers_unchanged(state, &snapshot)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_alias_of_another_writers_folder_refuses_admission() {
        let manager =
            SessionManager::new(crate::Deps::new(Arc::new(crate::AdapterRegistry::new())));
        let folders = tempfile::tempdir().unwrap();
        let root = folders.path().join("restored");
        let alias = folders.path().join("alias");
        std::fs::create_dir_all(&root).unwrap();
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        writer(&manager, "other", &alias.to_string_lossy());
        assert!(
            RestoreRoot::take(&manager, &root.to_string_lossy(), "source")
                .await
                .is_err()
        );
        assert!(manager
            .inner
            .with_state(|state| state.file_restore_roots.is_empty()));
        assert!(manager.inner.file_launch_gate.try_read().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn restore_admission_times_out_without_leaking_the_folder_barrier() {
        let manager =
            SessionManager::new(crate::Deps::new(Arc::new(crate::AdapterRegistry::new())));
        let launch = Arc::clone(&manager.inner.file_launch_gate)
            .read_owned()
            .await;
        let waiting = tokio::time::timeout(
            std::time::Duration::from_secs(21),
            RestoreRoot::take(&manager, "/repo", "source"),
        )
        .await;
        assert!(matches!(waiting, Ok(Err(error)) if error.contains("did not settle")));
        assert!(manager
            .inner
            .with_state(|state| state.file_restore_roots.is_empty()));
        drop(launch);
        let admitted = RestoreRoot::take(&manager, "/repo", "source")
            .await
            .unwrap();
        drop(admitted);
        assert!(manager
            .inner
            .with_state(|state| state.file_restore_roots.is_empty()));
    }
}
