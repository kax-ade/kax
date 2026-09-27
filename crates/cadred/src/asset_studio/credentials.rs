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

    /// The key the person typed into the plugin's own settings wins; then a provider profile
    /// named by `credentialProfile`; then the environment variable of that name.
    #[must_use]
    pub fn resolve(&self, profile: &str) -> Option<String> {
        crate::paths::plugin_secret(
            self.providers.state_dir(),
            super::router::ASSET_STUDIO_PLUGIN_ID,
            "apiKey",
        )
        .or_else(|| self.providers.active_credential(profile))
        .or_else(|| self.env.var(profile))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoEnv;
    impl EnvSource for NoEnv {
        fn var(&self, _name: &str) -> Option<String> {
            None
        }
    }

    #[test]
    fn the_key_typed_into_the_plugins_settings_wins_and_is_read_from_the_state_dir() {
        let dir = std::env::temp_dir().join(format!("cadred-credentials-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let credentials = StudioCredentials::with_store(
            Arc::new(ProvidersStore::new(dir.clone())),
            Arc::new(NoEnv),
        );
        assert_eq!(credentials.resolve("OPENAI_API_KEY"), None);
        crate::paths::write_plugin_secrets(
            &dir,
            super::super::router::ASSET_STUDIO_PLUGIN_ID,
            &[("apiKey".to_string(), Some("sk-plugin".to_string()))]
                .into_iter()
                .collect(),
        )
        .expect("secrets written");
        assert_eq!(
            credentials.resolve("OPENAI_API_KEY").as_deref(),
            Some("sk-plugin")
        );
        // An empty profile name used to short-circuit to None; the plugin's own key does not need one.
        assert_eq!(credentials.resolve("").as_deref(), Some("sk-plugin"));
    }
}
