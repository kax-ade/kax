//! A heartbeat for the daemon's runtime, so a wedged daemon says so in `daemon.log` (#1368, #1370).
//!
//! The reporter's daemon ran at full CPU for over an hour without answering `daemon.info`, and its
//! log said nothing: every line `cadre up` writes is written *from* the runtime that had stopped
//! running. So the watch lives on its own OS thread. Once a second it spawns a one-line task onto
//! the runtime that records the time; when that record goes stale past a threshold, the runtime is
//! not running tasks, and the thread writes that down. When the beats resume it writes how long the
//! stall lasted. Neither line depends on the runtime, which is the point.
//!
//! What it cannot say is *why*: there is no portable way to sample another thread's stack from
//! here. "The event loop stopped for 94s at 16:52" beside the requests the app was making at the
//! time is still the difference between a report that can be acted on and one that cannot.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long the runtime may go without running a task before the watch reports it.
pub const DEFAULT_STALL_THRESHOLD: Duration = Duration::from_secs(10);

const TICK: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StallEvent {
    /// The runtime has run nothing for this long.
    Stalled(Duration),
    /// It is running again, after stalling for this long in total.
    Recovered(Duration),
}

impl StallEvent {
    /// The `daemon.log` line.
    #[must_use]
    pub fn log_line(self) -> String {
        match self {
            Self::Stalled(for_) => format!(
                "the daemon has stopped responding: its event loop has run nothing for {}s, so no \
                 request is being answered",
                for_.as_secs()
            ),
            Self::Recovered(after) => format!(
                "the daemon is responding again, after {}s without running anything",
                after.as_secs()
            ),
        }
    }
}

/// The decision, separate from the clock and the thread so it is testable.
#[derive(Debug)]
pub struct StallState {
    threshold: Duration,
    stalled: bool,
    longest: Duration,
}

impl StallState {
    #[must_use]
    pub fn new(threshold: Duration) -> Self {
        Self {
            threshold,
            stalled: false,
            longest: Duration::ZERO,
        }
    }

    /// Feed it the time since the last beat; it answers at most once per transition.
    pub fn observe(&mut self, since_beat: Duration) -> Option<StallEvent> {
        if self.stalled {
            self.longest = self.longest.max(since_beat);
            // A beat inside two ticks is the runtime running tasks again.
            if since_beat <= TICK * 2 {
                self.stalled = false;
                return Some(StallEvent::Recovered(self.longest));
            }
            return None;
        }
        if since_beat >= self.threshold {
            self.stalled = true;
            self.longest = since_beat;
            return Some(StallEvent::Stalled(since_beat));
        }
        None
    }
}

/// The running watch. Stops its thread on drop.
pub struct StallWatch {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for StallWatch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Watch `runtime`, calling `report` from the watch's own thread.
///
/// # Errors
///
/// The OS refused the thread.
pub fn spawn(
    runtime: tokio::runtime::Handle,
    threshold: Duration,
    report: impl Fn(StallEvent) + Send + 'static,
) -> std::io::Result<StallWatch> {
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = Arc::clone(&stop);
    let last_beat = Arc::new(Mutex::new(Instant::now()));
    let thread = std::thread::Builder::new()
        .name("cadre-stall-watch".into())
        .spawn(move || {
            let mut state = StallState::new(threshold);
            while !stopping.load(Ordering::SeqCst) {
                let beat = Arc::clone(&last_beat);
                // A stalled runtime queues these; each is one store, so the backlog costs nothing.
                runtime.spawn(async move {
                    *beat
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
                });
                std::thread::sleep(TICK);
                let since = last_beat
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .elapsed();
                if let Some(event) = state.observe(since) {
                    report(event);
                }
            }
        })?;
    Ok(StallWatch {
        stop,
        thread: Some(thread),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stall_is_reported_once_and_its_recovery_once_with_the_longest_gap() {
        let mut state = StallState::new(Duration::from_secs(10));
        assert_eq!(state.observe(Duration::from_secs(1)), None);
        assert_eq!(state.observe(Duration::from_secs(9)), None);
        assert_eq!(
            state.observe(Duration::from_secs(10)),
            Some(StallEvent::Stalled(Duration::from_secs(10)))
        );
        assert_eq!(state.observe(Duration::from_secs(40)), None);
        assert_eq!(
            state.observe(Duration::from_secs(1)),
            Some(StallEvent::Recovered(Duration::from_secs(40)))
        );
        assert_eq!(state.observe(Duration::from_secs(1)), None);
    }

    /// The property the module exists for: a runtime that runs nothing is noticed from outside it.
    #[test]
    fn a_runtime_blocked_by_a_task_is_reported_from_the_watch_thread() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&events);
        let watch = spawn(
            runtime.handle().clone(),
            Duration::from_secs(2),
            move |event| seen.lock().expect("events").push(event),
        )
        .expect("watch");
        runtime.block_on(async {
            // Beats are running: give the watch a couple of ticks of a healthy runtime.
            tokio::time::sleep(Duration::from_millis(1_500)).await;
            // Then block the only worker thread, the way a synchronous loop on the runtime would.
            std::thread::sleep(Duration::from_secs(4));
            tokio::time::sleep(Duration::from_millis(2_500)).await;
        });
        drop(watch);
        let events = events.lock().expect("events").clone();
        assert!(
            matches!(events.first(), Some(StallEvent::Stalled(_))),
            "{events:?}"
        );
        assert!(
            matches!(events.get(1), Some(StallEvent::Recovered(gap)) if *gap >= Duration::from_secs(2)),
            "{events:?}"
        );
    }
}
