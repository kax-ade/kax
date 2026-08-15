//! `projects/store.ts` — where the project list lives between daemon runs.

use std::path::PathBuf;

use cadre_protocol::generated::ProjectInfo;

/// The persistence seam. One implementation ships (`JsonProjectStore`); tests use an in-memory
/// one, which is why this is a trait and not a struct with a path field.
#[async_trait::async_trait]
pub trait ProjectStore: Send + Sync {
    async fn load(&self) -> Result<Vec<ProjectInfo>, StoreError>;
    async fn save(&self, projects: &[ProjectInfo]) -> Result<(), StoreError>;
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// A `state.json` that exists but is not the shape it claims.
    ///
    /// The TypeScript raises `ZodError` here, and the distinction from `Io` is load-bearing: a
    /// missing file is empty-and-fine, a corrupt one is a refusal. Collapsing them would let a
    /// truncated `state.json` silently un-register every project the user added.
    #[error("{0}")]
    Malformed(#[from] serde_json::Error),
}

/// `~/.cadre/state.json`.
///
/// The whole file is `{ "projects": [...] }` — one key, so that the file has room to grow other
/// daemon state without a migration.
pub struct JsonProjectStore {
    path: PathBuf,
}

impl JsonProjectStore {
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// The default location, `~/.cadre/state.json`.
    #[must_use]
    pub fn at_home() -> Self {
        Self::new(crate::home::home_dir().join(".cadre").join("state.json"))
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StateFile {
    #[serde(default)]
    projects: Vec<ProjectInfo>,
}

#[async_trait::async_trait]
impl ProjectStore for JsonProjectStore {
    async fn load(&self) -> Result<Vec<ProjectInfo>, StoreError> {
        let raw = match tokio::fs::read_to_string(&self.path).await {
            Ok(raw) => raw,
            // **`NotFound` only.** The TypeScript checks `error.code === "ENOENT"` and rethrows
            // everything else, which is the right shape: a first run has no file, but a
            // permission error is a real failure and returning `[]` for it would present as "you
            // have no projects" and then overwrite the file the daemon could not read.
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.into()),
        };
        Ok(serde_json::from_str::<StateFile>(&raw)?.projects)
    }

    async fn save(&self, projects: &[ProjectInfo]) -> Result<(), StoreError> {
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let body = serde_json::to_string_pretty(&StateFile {
            projects: projects.to_vec(),
        })?;
        // Trailing newline, as the TypeScript writes: the file is meant to be readable and
        // diffable by hand, and a POSIX text file ends with one.
        tokio::fs::write(&self.path, format!("{body}\n")).await?;
        Ok(())
    }
}
