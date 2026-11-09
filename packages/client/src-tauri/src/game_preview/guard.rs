//! Native policy uses bounded console counters and real host physical footprint. It does not
//! claim that host memory measures a WebKit renderer, or infer per-view CPU/heap/PID ownership.
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

pub const ADMISSION_BYTES: u64 = 4 * 1024 * 1024 * 1024;
pub const STOP_BYTES: u64 = 6 * 1024 * 1024 * 1024;

pub fn admit(host_bytes: u64) -> Result<(), &'static str> {
    if host_bytes >= ADMISSION_BYTES {
        return Err("The desktop is under memory pressure. Stop other work before starting another preview.");
    }
    Ok(())
}

/// The host pressure band reported to the desktop bridge. This is deliberately about the
/// desktop process' physical footprint; it never pretends to identify a WebKit renderer.
pub fn pressure_band(host_bytes: u64) -> &'static str {
    if host_bytes >= STOP_BYTES {
        "stop"
    } else if host_bytes >= ADMISSION_BYTES {
        "admission"
    } else {
        "normal"
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub armed: bool,
    pub calls: u32,
    pub dropped: u32,
    pub errors: u32,
    pub forwarded: u32,
}
impl Snapshot {
    pub fn parse(value: &str) -> Result<Self, &'static str> {
        if value.len() > 256 {
            return Err("Invalid preview guard reply");
        }
        let sample: Self =
            serde_json::from_str(value).map_err(|_| "Invalid preview guard reply")?;
        if !sample.armed
            || sample.dropped > sample.calls
            || sample.errors > sample.calls
            || sample.forwarded > 256
            || sample.forwarded > sample.calls
        {
            return Err("Preview console protection is unavailable");
        }
        Ok(sample)
    }
}
#[derive(Default)]
pub struct Watchdog {
    previous: Option<(Instant, u32, u32)>,
    flooding_since: Option<Instant>,
}
impl Watchdog {
    pub fn sample(
        &mut self,
        snapshot: Snapshot,
        now: Instant,
        host_bytes: u64,
    ) -> Result<(), &'static str> {
        if host_bytes >= STOP_BYTES {
            return Err("The desktop is under memory pressure. Stop other work before reloading this captured build.");
        }
        // A delayed native/UI task must not let catch-up polls erase an existing sustained
        // flood. Ignore too-close samples without changing either counters or flood history.
        if self.previous.is_some_and(|(before, _, _)| {
            now.saturating_duration_since(before) < Duration::from_millis(250)
        }) {
            return Ok(());
        }
        let flooding = self.previous.is_some_and(|(before, calls, errors)| {
            let elapsed = now.saturating_duration_since(before);
            let seconds = elapsed.as_secs_f64();
            seconds >= 0.25
                && (f64::from(snapshot.calls.saturating_sub(calls)) / seconds >= 1000.
                    || f64::from(snapshot.errors.saturating_sub(errors)) / seconds >= 100.)
        });
        self.previous = Some((now, snapshot.calls, snapshot.errors));
        if flooding {
            let since = *self.flooding_since.get_or_insert(now);
            if now.saturating_duration_since(since) >= Duration::from_secs(3) {
                return Err("This preview stopped after a sustained console flood. Fix the logging before reloading the captured build.");
            }
        } else {
            self.flooding_since = None;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(calls: u32, errors: u32) -> Snapshot {
        Snapshot {
            armed: true,
            calls,
            dropped: calls,
            errors,
            forwarded: 0,
        }
    }
    #[test]
    fn a_sustained_flood_stops_but_bursts_and_a_normal_game_do_not() {
        let now = Instant::now();
        let mut guard = Watchdog::default();
        for second in 0..8 {
            assert!(guard
                .sample(
                    sample(second * 50, 0),
                    now + Duration::from_secs(second.into()),
                    1
                )
                .is_ok());
        }
        assert!(guard
            .sample(sample(10000, 0), now + Duration::from_secs(8), 1)
            .is_ok());
        assert!(guard
            .sample(sample(10001, 0), now + Duration::from_secs(9), 1)
            .is_ok());
        for second in 10..13 {
            assert!(guard
                .sample(
                    sample(10001 + (second - 9) * 2000, 0),
                    now + Duration::from_secs(second.into()),
                    1
                )
                .is_ok());
        }
        assert!(guard
            .sample(sample(22001, 0), now + Duration::from_secs(13), 1)
            .is_err());
    }
    #[test]
    fn catch_up_samples_cannot_reset_a_sustained_flood() {
        let now = Instant::now();
        let mut guard = Watchdog::default();
        assert!(guard.sample(sample(0, 0), now, 1).is_ok());
        for second in 1..4 {
            let time = now + Duration::from_secs(second);
            assert!(guard
                .sample(sample(second as u32 * 2000, 0), time, 1)
                .is_ok());
            assert!(guard
                .sample(
                    sample(second as u32 * 2000 + 1, 0),
                    time + Duration::from_millis(10),
                    1
                )
                .is_ok());
        }
        assert!(guard
            .sample(sample(8000, 0), now + Duration::from_secs(4), 1)
            .is_err());
    }
    #[test]
    fn slow_successful_transactions_cannot_hide_continuous_flooding() {
        let now = Instant::now();
        let mut guard = Watchdog::default();
        assert!(guard.sample(sample(0, 0), now, 1).is_ok());
        assert!(guard
            .sample(sample(12000, 0), now + Duration::from_secs(6), 1)
            .is_ok());
        assert!(guard
            .sample(sample(24000, 0), now + Duration::from_secs(12), 1)
            .is_err());
    }
    #[test]
    fn malformed_or_disabled_guards_and_real_host_stop_pressure_are_refused() {
        for text in [
            "{}",
            "{\"armed\":false,\"calls\":0,\"dropped\":0,\"errors\":0,\"forwarded\":0}",
            "{\"armed\":true,\"calls\":0,\"dropped\":1,\"errors\":0,\"forwarded\":0}",
        ] {
            assert!(Snapshot::parse(text).is_err());
        }
        assert!(admit(ADMISSION_BYTES - 1).is_ok());
        assert!(admit(ADMISSION_BYTES).is_err());
        assert!(admit(STOP_BYTES).is_err());
        assert_eq!(pressure_band(ADMISSION_BYTES - 1), "normal");
        assert_eq!(pressure_band(ADMISSION_BYTES), "admission");
        assert_eq!(pressure_band(STOP_BYTES), "stop");
        let mut guard = Watchdog::default();
        assert!(guard
            .sample(sample(0, 0), Instant::now(), STOP_BYTES)
            .is_err());
    }

    #[test]
    fn valid_snapshot_serializes_only_bounded_counter_fields() {
        let value = serde_json::to_value(sample(12, 3)).expect("snapshot serializes");
        assert_eq!(
            value,
            serde_json::json!({
                "armed": true,
                "calls": 12,
                "dropped": 12,
                "errors": 3,
                "forwarded": 0
            })
        );
    }
}
