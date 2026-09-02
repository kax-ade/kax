use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::providers::ProvidersStore;

pub trait EnvSource: Send + Sync {
    fn var(&self, name: &str) -> Option<String>;
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ProcessEnv;

impl EnvSource for ProcessEnv {
    fn var(&self, name: &str) -> Option<String> {
        std::env::var(name).ok().filter(|value| !value.is_empty())
    }
}

#[derive(Clone)]
pub struct StudioCredentials {
    providers: Arc<ProvidersStore>,
    env: Arc<dyn EnvSource>,
}

impl StudioCredentials {
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self::with_store(
            Arc::new(ProvidersStore::new(state_dir.into())),
            Arc::new(ProcessEnv),
        )
    }

    #[must_use]
    pub fn with_store(providers: Arc<ProvidersStore>, env: Arc<dyn EnvSource>) -> Self {
        Self { providers, env }
    }

    #[must_use]
    pub fn state_dir(&self) -> &Path {
        self.providers.state_dir()
    }

    #[must_use]
    pub fn resolve(&self, profile: &str) -> Option<String> {
        self.providers
            .active_credential(profile)
            .or_else(|| self.env.var(profile))
    }
}
