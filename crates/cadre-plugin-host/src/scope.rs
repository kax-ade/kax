//! Temporal composability: [`PluginScope`] (Cordis `EffectScope` in Rust).
//!
//! Every kernel resource acquired by one plugin activation — service registrations, hook
//! attachments, event subscriptions, dynamic agent tools, file watchers, child handles — pushes a
//! disposer onto the plugin's [`PluginScope`]. When the plugin is disabled, reloaded, suspended
//! due to a lost dependency, or crashes, [`PluginScope::dispose`] unwinds every disposer in strict
//! **LIFO (Last-In, First-Out)** order, guaranteeing zero dangling routes or leaked handles.

use std::sync::{Arc, Mutex};

/// One reversible side effect owned by a [`PluginScope`].
pub type Disposer = Box<dyn FnOnce() + Send + 'static>;

/// Ledger of reversible side effects tied to a single plugin activation generation.
#[derive(Clone)]
pub struct PluginScope {
    inner: Arc<ScopeInner>,
}

struct ScopeInner {
    plugin_id: String,
    generation: u64,
    state: Mutex<ScopeState>,
}

struct ScopeState {
    disposed: bool,
    disposers: Vec<Disposer>,
}

impl std::fmt::Debug for PluginScope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        f.debug_struct("PluginScope")
            .field("plugin_id", &self.inner.plugin_id)
            .field("generation", &self.inner.generation)
            .field("disposed", &state.disposed)
            .field("pending_disposers", &state.disposers.len())
            .finish()
    }
}

impl PluginScope {
    /// Start a fresh scope for `(plugin_id, generation)`.
    #[must_use]
    pub fn new(plugin_id: impl Into<String>, generation: u64) -> Self {
        Self {
            inner: Arc::new(ScopeInner {
                plugin_id: plugin_id.into(),
                generation,
                state: Mutex::new(ScopeState {
                    disposed: false,
                    disposers: Vec::new(),
                }),
            }),
        }
    }

    #[must_use]
    pub fn plugin_id(&self) -> &str {
        &self.inner.plugin_id
    }

    #[must_use]
    pub fn generation(&self) -> u64 {
        self.inner.generation
    }

    #[must_use]
    pub fn is_disposed(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .disposed
    }

    /// Record a disposer to be unwound in LIFO order when this scope closes.
    ///
    /// If the scope has already been disposed, `disposer` runs immediately rather than leaking.
    pub fn on_dispose(&self, disposer: impl FnOnce() + Send + 'static) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.disposed {
            drop(state);
            disposer();
        } else {
            state.disposers.push(Box::new(disposer));
        }
    }

    /// Unwind every registered disposer in strict LIFO order. Idempotent.
    pub fn dispose(&self) {
        let disposers = {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.disposed {
                return;
            }
            state.disposed = true;
            std::mem::take(&mut state.disposers)
        };
        for disposer in disposers.into_iter().rev() {
            disposer();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwinds_disposers_in_strict_lifo_order_and_is_idempotent() {
        let log = Arc::new(Mutex::new(Vec::<u32>::new()));
        let scope = PluginScope::new("cadre.demo", 1);
        for step in [1u32, 2, 3] {
            let log = Arc::clone(&log);
            scope.on_dispose(move || log.lock().unwrap().push(step));
        }
        scope.dispose();
        assert_eq!(*log.lock().unwrap(), vec![3, 2, 1]);
        assert!(scope.is_disposed());

        // Second dispose is a no-op; registering after dispose executes immediately.
        scope.dispose();
        let log2 = Arc::clone(&log);
        scope.on_dispose(move || log2.lock().unwrap().push(99));
        assert_eq!(*log.lock().unwrap(), vec![3, 2, 1, 99]);
    }
}
