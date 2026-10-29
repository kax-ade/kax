//! Which step of [`crate::start_daemon`] a booting daemon is in, so a slow boot says where (#1546).
//!
//! A detached daemon has no stderr, and its log sink writes nothing until `start_daemon` returns.
//! So a boot that stalls before the port is bound leaves `daemon.log` empty, and `cadre daemon
//! start --wait` only sees a port that never opens. On the Windows nightly that happened to eight
//! daemons at once for over 30 s, with nothing to say which step they were in. `start_daemon` marks
//! each step here, and `cadre up` watches from an OS thread of its own (the runtime may be the thing
//! that is stuck) and writes a line for any step that runs long.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The step [`crate::start_daemon`] is in. Cheap to clone; every clone shares the same record.
#[derive(Clone, Debug, Default)]
pub struct BootProgress(Arc<Mutex<BootState>>);

#[derive(Debug, Default)]
struct BootState {
    current: Option<(&'static str, Instant)>,
    finished: Vec<(&'static str, Duration)>,
    done: bool,
}

impl BootProgress {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Start `step`, ending the one before it.
    pub fn enter(&self, step: &'static str) {
        let now = Instant::now();
        let mut state = self.lock();
        if let Some((previous, since)) = state.current.take() {
            state.finished.push((previous, now.duration_since(since)));
        }
        state.current = Some((step, now));
    }

    /// The boot is over, whichever way it ended.
    pub fn finish(&self) {
        let now = Instant::now();
        let mut state = self.lock();
        if let Some((previous, since)) = state.current.take() {
            state.finished.push((previous, now.duration_since(since)));
        }
        state.done = true;
    }

    /// The step under way and how long it has run, or `None` once the boot is over or before it
    /// began.
    #[must_use]
    pub fn current(&self) -> Option<(&'static str, Duration)> {
        let state = self.lock();
        if state.done {
            return None;
        }
        state.current.map(|(step, since)| (step, since.elapsed()))
    }

    /// Whether [`Self::finish`] has run.
    #[must_use]
    pub fn is_done(&self) -> bool {
        self.lock().done
    }

    /// Every finished step that took at least `at_least`, slowest first, and the boot's total.
    #[must_use]
    pub fn slow_steps(&self, at_least: Duration) -> (Vec<(&'static str, Duration)>, Duration) {
        let state = self.lock();
        let total = state
            .finished
            .iter()
            .map(|(_, took)| *took)
            .sum::<Duration>();
        let mut slow: Vec<_> = state
            .finished
            .iter()
            .copied()
            .filter(|(_, took)| *took >= at_least)
            .collect();
        slow.sort_by_key(|(_, took)| std::cmp::Reverse(*took));
        (slow, total)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BootState> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Marks a step on an optional [`BootProgress`], so `start_daemon` reads as one line per step.
pub(crate) fn enter(progress: Option<&BootProgress>, step: &'static str) {
    if let Some(progress) = progress {
        progress.enter(step);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_step_ends_the_one_before_it_and_finish_ends_the_last() {
        let boot = BootProgress::new();
        assert_eq!(boot.current(), None);
        boot.enter("one");
        assert_eq!(boot.current().map(|(step, _)| step), Some("one"));
        std::thread::sleep(Duration::from_millis(20));
        boot.enter("two");
        assert_eq!(boot.current().map(|(step, _)| step), Some("two"));
        boot.finish();
        assert!(boot.is_done());
        assert_eq!(boot.current(), None);
        // Only lower bounds: a busy machine can make any step slower, never faster.
        let (slow, total) = boot.slow_steps(Duration::from_millis(15));
        assert!(slow.iter().any(|(step, _)| *step == "one"), "{slow:?}");
        assert!(total >= Duration::from_millis(20), "{total:?}");
        let (all, _) = boot.slow_steps(Duration::ZERO);
        assert_eq!(all.len(), 2, "{all:?}");
    }
}
