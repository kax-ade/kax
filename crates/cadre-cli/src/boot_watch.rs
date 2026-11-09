//! A slow boot, reported in `daemon.log` while it is still slow (#1546).
//!
//! `cadred::start_daemon` marks each of its steps on a [`BootProgress`]. This thread reads it from
//! outside the runtime, so a step that blocks a runtime thread is still reported, and writes one
//! line when a single step has run for [`FIRST_REPORT`], then again each time that doubles. Nothing
//! is written for a boot that is not slow.
//!
//! The reason is the one `stall_watch` gives: a detached daemon's only voice is its log, and the log
//! sink is otherwise silent until the boot returns. A `cadre daemon start --wait` that gives up with
//! `starting` then leaves the reader nothing to go on.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use cadred::boot::BootProgress;

/// How long one step may run before it is reported.
pub const FIRST_REPORT: Duration = Duration::from_secs(5);

/// A whole boot at least this long gets a line naming its slowest steps once it is over.
pub const SLOW_BOOT: Duration = Duration::from_secs(2);

const TICK: Duration = Duration::from_millis(250);

/// When to next report a step, kept apart from the thread so it is testable.
#[derive(Debug)]
pub struct Reporter {
    step: Option<&'static str>,
    next: Duration,
}

impl Default for Reporter {
    fn default() -> Self {
        Self {
            step: None,
            next: FIRST_REPORT,
        }
    }
}

impl Reporter {
    /// Feed it the step under way and how long it has run; it answers with the line to write.
    pub fn observe(&mut self, step: &'static str, running: Duration) -> Option<String> {
        if self.step != Some(step) {
            self.step = Some(step);
            self.next = FIRST_REPORT;
        }
        if running < self.next {
            return None;
        }
        while self.next <= running {
            self.next *= 2;
        }
        Some(format!(
            "still starting: {step} has taken {}s so far",
            running.as_secs()
        ))
    }
}

/// The line for a finished boot, or `None` when it was not slow. A boot that failed is said to have
/// failed, so a slow failure is not logged as though the daemon had started.
#[must_use]
pub fn summary(progress: &BootProgress, started: bool) -> Option<String> {
    let (slow, total) = progress.slow_steps(Duration::from_millis(500));
    if total < SLOW_BOOT {
        return None;
    }
    let steps = slow
        .iter()
        .map(|(step, took)| format!("{step} {:.1}s", took.as_secs_f64()))
        .collect::<Vec<_>>();
    let total = total.as_secs_f64();
    let head = if started {
        format!("the daemon took {total:.1}s to start")
    } else {
        format!("the daemon failed to start after {total:.1}s")
    };
    Some(if steps.is_empty() {
        head
    } else {
        format!("{head}; slowest steps: {}", steps.join(", "))
    })
}

/// The running watch. Tells its thread to stop on drop, without waiting for it: the drop happens
/// on the runtime, and the thread notices within one tick.
pub struct BootWatch {
    stop: Arc<AtomicBool>,
}

impl Drop for BootWatch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Watch `progress` until it finishes, calling `report` from the watch's own thread.
///
/// # Errors
///
/// The OS refused the thread.
pub fn spawn(
    progress: BootProgress,
    report: impl Fn(&str) + Send + 'static,
) -> std::io::Result<BootWatch> {
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = Arc::clone(&stop);
    std::thread::Builder::new()
        .name("cadre-boot-watch".into())
        .spawn(move || {
            let mut reporter = Reporter::default();
            while !stopping.load(Ordering::SeqCst) && !progress.is_done() {
                if let Some((step, running)) = progress.current() {
                    if let Some(line) = reporter.observe(step, running) {
                        report(&line);
                    }
                }
                std::thread::sleep(TICK);
            }
        })?;
    Ok(BootWatch { stop })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_is_reported_once_it_is_slow_and_again_each_time_that_doubles() {
        let mut reporter = Reporter::default();
        assert_eq!(reporter.observe("lock", Duration::from_secs(4)), None);
        let first = reporter.observe("lock", Duration::from_secs(5));
        assert_eq!(
            first.as_deref(),
            Some("still starting: lock has taken 5s so far")
        );
        assert_eq!(reporter.observe("lock", Duration::from_secs(9)), None);
        assert!(reporter.observe("lock", Duration::from_secs(10)).is_some());
        assert_eq!(reporter.observe("lock", Duration::from_secs(19)), None);
        assert!(reporter.observe("lock", Duration::from_secs(20)).is_some());
    }

    #[test]
    fn a_new_step_starts_its_own_clock() {
        let mut reporter = Reporter::default();
        assert!(reporter.observe("one", Duration::from_secs(12)).is_some());
        assert_eq!(reporter.observe("two", Duration::from_secs(1)), None);
        assert!(reporter.observe("two", Duration::from_secs(5)).is_some());
    }

    #[test]
    fn a_quick_boot_writes_nothing() {
        let quick = BootProgress::new();
        quick.enter("one");
        quick.finish();
        assert_eq!(summary(&quick, true), None);
    }
}
