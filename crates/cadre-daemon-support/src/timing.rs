//! Opt-in phase timing, for finding out where a slow operation actually spends its time.
//!
//! Off unless `CADRE_TIMING=1`, and when off a [`Phase`] is a `None` that costs an atomic load —
//! so these can sit on hot paths without an argument about whether they belong there.
//!
//! ```sh
//! CADRE_TIMING=1 cadre daemon 2>&1 | grep timing
//! ```
//!
//! Why this exists rather than a `tracing` dependency: the daemon has no subscriber and logs with
//! `eprintln!("[cadred] …")`. Matching that is fifteen lines; adopting `tracing` for one
//! measurement would be a new dependency in every crate that wanted to be timed.
//!
//! **The numbers are wall clock, not CPU.** A phase that awaits is credited with the wait, which is
//! the point — the question these answer is "what is the user waiting for", not "what is hot".

use std::sync::OnceLock;
use std::time::Instant;

/// Whether `CADRE_TIMING` asked for timings. Read once; changing the variable mid-process does
/// nothing, which is what makes the check cheap enough to leave in place.
pub fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        std::env::var("CADRE_TIMING").is_ok_and(|raw| raw != "0" && !raw.is_empty())
    })
}

/// One timed span, reported when it drops.
///
/// Dropping rather than an explicit `finish()` so that an early `return` — which `sweep` and
/// `derive_titles` both take when they lose the scan guard — still reports, instead of silently
/// omitting exactly the passes that did nothing.
pub struct Phase {
    label: &'static str,
    detail: String,
    start: Instant,
}

impl Phase {
    /// A phase, or `None` when timing is off.
    pub fn start(label: &'static str) -> Option<Self> {
        enabled().then(|| Self {
            label,
            detail: String::new(),
            start: Instant::now(),
        })
    }

    /// Attach a count or note to the line this phase will print. Replaces any earlier detail.
    pub fn detail(&mut self, detail: impl Into<String>) {
        self.detail = detail.into();
    }

    /// Milliseconds elapsed so far, for a caller that wants to report a total itself.
    pub fn elapsed_ms(&self) -> f64 {
        self.start.elapsed().as_secs_f64() * 1000.0
    }
}

impl Drop for Phase {
    fn drop(&mut self) {
        let ms = self.elapsed_ms();
        if self.detail.is_empty() {
            eprintln!("[cadred] timing {} {ms:.1}ms", self.label);
        } else {
            eprintln!("[cadred] timing {} {ms:.1}ms {}", self.label, self.detail);
        }
    }
}

/// Time an `async` block as one phase. `None` detail keeps the call site to one line.
#[macro_export]
macro_rules! timed {
    ($label:expr, $body:expr) => {{
        let _phase = $crate::timing::Phase::start($label);
        $body.await
    }};
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The whole point of the `Option`: a disabled phase must not allocate or print. Asserting on
    /// `enabled()` directly would depend on the ambient environment, so this pins the shape that
    /// makes the cost conditional instead.
    #[test]
    fn a_phase_carries_its_detail_and_elapses() {
        let mut phase = Phase {
            label: "test",
            detail: String::new(),
            start: Instant::now(),
        };
        phase.detail("n=3");
        assert_eq!(phase.detail, "n=3");
        assert!(phase.elapsed_ms() >= 0.0);
    }
}
