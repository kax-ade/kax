//! `internal/availability.ts` + `availability.ts` — "can this machine launch the program this
//! adapter drives", and why not when it cannot.
//!
//! The distinction is *supported* vs *available*. A registered adapter says CADRE knows how to
//! drive a vendor; it says nothing about whether that vendor's CLI is installed here.
//! `cadre daemon status` used to print the first and call it the second — `vendors claude, codex`
//! on a machine with neither — which is the worst possible answer for the one line a user reads
//! while working out why a spawn failed.
//!
//! The reason string is the resolver's own failure message, verbatim, because those messages
//! already name the problem *and* the fix and are the same sentence the spawn would have failed
//! with. A second, shorter edition of them here would be a second thing to keep true.

use std::sync::Mutex;

/// Whether the program can be launched here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AdapterAvailability {
    Available,
    Unavailable { reason: String },
}

impl AdapterAvailability {
    #[must_use]
    pub fn is_available(&self) -> bool {
        matches!(self, Self::Available)
    }
}

/// A probe with the previous answer tried first.
///
/// # Why a memo at all
///
/// Resolution is a `PATH` walk with a `stat` per candidate, and on Windows a `stat` per candidate
/// *per `PATHEXT` entry*. Measured on the TypeScript side over a 65-entry `PATH`: 2.3 ms when the
/// program is found, 6.8 ms (~780 `stat`s) when it is not. This runs on every `daemon.info` —
/// which the desktop app polls — and on every relay `uplink.hello`, for each registered adapter.
///
/// # Why it is not a cache
///
/// Remembering "found" is safe because the answer is **re-checked**: one `stat` on the path last
/// resolved, and the moment it stops answering the memo is dropped and the full search runs again
/// (an uninstall, a version manager switching, an upgrade that moved it).
///
/// Remembering "not found" would be a different and much worse thing — a claim that the machine
/// has not changed. **A vendor CLI installed after the daemon started must become available
/// without a restart**, so a negative answer is never remembered and costs the full walk every
/// time.
///
/// A change of *method* on the Providers page is seen at once: the memo is filed under
/// [`crate::path_search::configured_generation`] and dropped when it moves. One accepted limitation,
/// inherited: a *change to the `CADRE_*_PATH` variable* inside one daemon's lifetime is not seen,
/// because a daemon does not get a new environment without restarting.
pub struct AvailabilityProbe {
    resolve: Box<dyn Fn() -> Result<String, String> + Send + Sync>,
    still_there: Box<dyn Fn(&str) -> bool + Send + Sync>,
    /// Where the memo's generation comes from: [`crate::path_search::configured_generation`],
    /// except in a test that has to be immune to a *concurrent* test changing it.
    generation: Box<dyn Fn() -> u64 + Send + Sync>,
    /// The remembered path, and the [`crate::path_search::configured_generation`] it was resolved
    /// under. A different generation means the owner changed how this vendor is found, and a path
    /// that is still on disk is no longer the answer — so the memo is dropped even though the
    /// cheap re-check would have kept it.
    resolved: Mutex<Option<(u64, String)>>,
}

impl std::fmt::Debug for AvailabilityProbe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AvailabilityProbe")
            .field(
                "memo",
                &self
                    .resolved
                    .lock()
                    .ok()
                    .and_then(|m| m.as_ref().map(|(_, p)| p.clone())),
            )
            .finish_non_exhaustive()
    }
}

impl AvailabilityProbe {
    /// `resolve` returns the executable path, or the reason resolution failed.
    #[must_use]
    pub fn new(resolve: impl Fn() -> Result<String, String> + Send + Sync + 'static) -> Self {
        Self {
            resolve: Box::new(resolve),
            still_there: Box::new(crate::path_search::is_executable_file),
            generation: Box::new(crate::path_search::configured_generation),
            resolved: Mutex::new(None),
        }
    }

    /// Substitute the cheap re-check. Tests use it to prove the memo is dropped rather than held.
    #[must_use]
    pub fn with_still_there(
        mut self,
        still_there: impl Fn(&str) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.still_there = Box::new(still_there);
        self
    }

    /// Substitute the generation source.
    ///
    /// The real one is **process-wide**, and cargo runs a crate's tests on parallel threads in one
    /// process. A test that changes a configured method — as
    /// `a_changed_method_drops_a_path_that_is_still_on_disk` must, to prove the real wiring — moves
    /// it for every probe at once, so a test asserting that the memo *holds* would lose it whenever
    /// that bump landed between its two checks. Such a test pins the generation with this instead.
    #[cfg(test)]
    #[must_use]
    fn with_generation(mut self, generation: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        self.generation = Box::new(generation);
        self
    }

    /// Ask.
    #[must_use]
    pub fn check(&self) -> AdapterAvailability {
        match self.resolved() {
            Ok(_) => AdapterAvailability::Available,
            Err(reason) => AdapterAvailability::Unavailable { reason },
        }
    }

    /// **Which program**, not merely whether there is one — the same question [`Self::check`] asks,
    /// answered with the path instead of a boolean.
    ///
    /// [`Self::check`] delegates here, so there is one memo, one re-check and one `PATH` walk
    /// however the answer is wanted. It exists because "available" turned out to be the less useful
    /// half: the Providers page reports *which* `claude` this machine would launch and which build
    /// of it, and neither `CADRE_CLAUDE_PATH` outranking the search nor a version manager's shim is
    /// visible from a boolean.
    ///
    /// Everything this type's header says about the memo applies unchanged — a positive answer is
    /// remembered and **re-checked** with one `stat`, a negative one is never remembered.
    pub fn resolved(&self) -> Result<String, String> {
        // A poisoned lock here would mean a previous `resolve` panicked; the memo is an
        // optimisation, so recovering it and continuing is strictly better than propagating.
        let mut memo = self
            .resolved
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let generation = (self.generation)();
        if let Some((seen, path)) = memo.as_ref() {
            if *seen == generation && (self.still_there)(path) {
                return Ok(path.clone());
            }
            *memo = None;
        }
        let resolved = (self.resolve)();
        if let Ok(path) = &resolved {
            *memo = Some((generation, path.clone()));
        }
        resolved
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn a_positive_answer_is_memoised_but_re_checked() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let there = Arc::clone(&alive);
        let probe = AvailabilityProbe::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
            Ok("/usr/bin/claude".to_string())
        })
        .with_still_there(move |_| there.load(Ordering::SeqCst))
        // Frozen: what is under test is the re-check, and the process-wide generation is moved by
        // other tests running beside this one. See `with_generation`.
        .with_generation(|| 0);

        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "the second check must use the memo"
        );

        // The file stops answering — an uninstall, or a version manager switching. The memo has to
        // go, or the daemon advertises a program that is no longer there.
        alive.store(false, Ordering::SeqCst);
        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "a dropped memo must re-run the full search"
        );
    }

    #[test]
    fn a_changed_method_drops_a_path_that_is_still_on_disk() {
        // The file is still there, so the cheap re-check alone would keep it — but the owner has
        // just told the machine to find this vendor another way, and the memo must not outlive that.
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let probe = AvailabilityProbe::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
            Ok("/usr/bin/claude".to_string())
        })
        .with_still_there(|_| true);
        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // A key no resolver reads, so this cannot disturb a concurrent test's *resolution*. It does
        // move the process-wide generation, which is why the memo-holding test pins its own with
        // `with_generation`. This is the one test that reads the real counter, to prove the wiring,
        // and the only lib test that writes it: a second writer would make the `== 1` above racy.
        crate::path_search::set_configured_executable(
            "CADRE_AVAILABILITY_TEST_PATH",
            Some(crate::path_search::ConfiguredExecutable::Search),
        );
        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "a changed method must re-resolve"
        );
        crate::path_search::set_configured_executable("CADRE_AVAILABILITY_TEST_PATH", None);
    }

    #[test]
    fn a_negative_answer_is_never_remembered() {
        // The property that lets a CLI installed after the daemon started become available without
        // a restart. Asserted by counting: a memoised failure would resolve once.
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let probe = AvailabilityProbe::new(move || {
            let n = seen.fetch_add(1, Ordering::SeqCst);
            if n < 2 {
                Err("not found".to_string())
            } else {
                Ok("/usr/bin/claude".to_string())
            }
        })
        .with_still_there(|_| true);

        assert_eq!(
            probe.check(),
            AdapterAvailability::Unavailable {
                reason: "not found".into()
            }
        );
        assert_eq!(
            probe.check(),
            AdapterAvailability::Unavailable {
                reason: "not found".into()
            }
        );
        assert_eq!(probe.check(), AdapterAvailability::Available);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn the_reason_is_the_resolvers_own_message() {
        // Not a shorter edition of it: the resolver's sentence already names the fix.
        let probe = AvailabilityProbe::new(|| {
            Err("Claude Code was not found on PATH (looked for claude.exe), and …".to_string())
        });
        let AdapterAvailability::Unavailable { reason } = probe.check() else {
            panic!("expected unavailable");
        };
        assert!(reason.starts_with("Claude Code was not found on PATH"));
    }
}
