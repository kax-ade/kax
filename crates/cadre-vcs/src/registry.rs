//! Provider lookup and detection — `packages/daemon/src/vcs/registry.ts`.
//!
//! Registration order is the resolution order, and `none` is skipped during detection and used
//! as the fallback. That much is a direct port.
//!
//! The one addition is [`VcsDetection::errors`], and it exists because making
//! [`crate::error::VcsError::Spawn`] a real error would otherwise have *broken* a case the
//! TypeScript accidentally got right. There, a machine with no `git` produces exit code 0 and
//! empty stdout, `detectRoot` reads an empty toplevel, returns `null`, and detection falls
//! through to `none` — the correct outcome, reached by a bug. Propagating the error with `?`
//! here would instead fail every project on that machine. So detection keeps the fallback and
//! *records* why each provider declined, which is the thing the TypeScript can never tell you:
//! "no VCS here" and "git is not installed" look identical to it.

use std::path::Path;
use std::sync::Arc;

use crate::error::{Result, VcsError};
use crate::provider::{DetectResult, VcsProvider};

/// Which provider owns a path, and what it found.
///
/// `Debug` is hand-written: `Arc<dyn VcsProvider>` cannot derive it (adding `Debug` to the trait
/// would force every implementation to carry one), and a detection that cannot be printed makes
/// every `expect`/`assert` on it print nothing useful.
pub struct VcsDetection {
    pub provider: Arc<dyn VcsProvider>,
    pub detect: DetectResult,
    /// Providers that failed to answer, in registration order. Empty on the happy path, and
    /// non-empty only when the fallback was reached *despite* a provider wanting to try.
    pub errors: Vec<(&'static str, VcsError)>,
}

impl std::fmt::Debug for VcsDetection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VcsDetection")
            .field("provider", &self.provider.kind())
            .field("detect", &self.detect)
            .field("errors", &self.errors)
            .finish()
    }
}

/// The set of providers this daemon has.
#[derive(Default)]
pub struct VcsRegistry {
    providers: Vec<Arc<dyn VcsProvider>>,
}

impl VcsRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, provider: Arc<dyn VcsProvider>) {
        self.providers.push(provider);
    }

    /// First provider whose `kind` matches, or `None`.
    #[must_use]
    pub fn resolve(&self, kind: &str) -> Option<Arc<dyn VcsProvider>> {
        self.providers
            .iter()
            .find(|provider| provider.kind() == kind)
            .map(Arc::clone)
    }

    /// First provider (excluding `none`) that claims `path`, else `none` with `path` as the root.
    ///
    /// # Errors
    ///
    /// Only when no provider claimed the path *and* `none` is not registered — the TypeScript's
    /// `"none VCS provider is not registered"`. A provider that fails outright does not fail
    /// detection; see the module docs.
    pub async fn detect(&self, path: &Path) -> Result<VcsDetection> {
        let mut errors = Vec::new();
        for provider in &self.providers {
            if provider.kind() == "none" {
                continue;
            }
            match provider.detect_root(path).await {
                Ok(Some(detect)) => {
                    return Ok(VcsDetection {
                        provider: Arc::clone(provider),
                        detect,
                        errors,
                    })
                }
                Ok(None) => {}
                Err(error) => errors.push((provider.kind(), error)),
            }
        }

        let none = self
            .resolve("none")
            .ok_or_else(|| VcsError::Message("none VCS provider is not registered".to_string()))?;
        Ok(VcsDetection {
            provider: none,
            detect: DetectResult::at(path),
            errors,
        })
    }
}
