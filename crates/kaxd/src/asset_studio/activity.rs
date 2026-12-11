//! Process/epoch-owned activity, independent of whether a caller is still connected.
use std::time::{Duration, Instant};

pub(super) const HEARTBEAT_TTL: Duration = Duration::from_secs(15);
const MAX_HOLD: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Default)]
pub(super) struct Activity {
    epoch: u64,
    live: bool,
    call: bool,
    since: Option<Instant>,
    heard: Option<Instant>,
    warned_heartbeat: bool,
    warned_limit: bool,
}
impl Activity {
    pub(super) fn start(&mut self, epoch: u64) {
        *self = Self {
            epoch,
            live: true,
            ..Self::default()
        };
    }
    pub(super) fn end(&mut self, epoch: u64) {
        if self.epoch == epoch {
            self.live = false;
            self.call = false;
            self.since = None;
            self.heard = None;
        }
    }
    pub(super) fn call(&mut self, epoch: u64, active: bool) {
        if self.epoch == epoch && self.live {
            self.call = active;
        }
    }
    pub(super) fn observe(&mut self, epoch: u64, busy: bool, now: Instant) {
        if self.epoch != epoch || !self.live {
            return;
        }
        if busy {
            self.since.get_or_insert(now);
            self.heard = Some(now);
        } else {
            self.since = None;
            self.heard = None;
            self.warned_heartbeat = false;
            self.warned_limit = false;
        }
    }
    pub(super) fn outstanding(&self) -> bool {
        self.live && self.since.is_some()
    }
    pub(super) fn background(&self, now: Instant) -> bool {
        self.live
            && self
                .heard
                .is_some_and(|heard| now.duration_since(heard) < HEARTBEAT_TTL)
    }
    pub(super) fn sample(&mut self, now: Instant) -> (bool, Option<&'static str>) {
        if !self.live {
            return (false, None);
        }
        let reason = self.since.and_then(|since| {
            if now.duration_since(since) >= MAX_HOLD {
                Some("background work exceeded the six-hour sleep-prevention limit")
            } else if !self.background(now) {
                Some("background work stopped reporting its activity heartbeat")
            } else {
                None
            }
        });
        let warned = if self
            .since
            .is_some_and(|since| now.duration_since(since) >= MAX_HOLD)
        {
            &mut self.warned_limit
        } else {
            &mut self.warned_heartbeat
        };
        let warning = if reason.is_some() && !*warned {
            *warned = true;
            reason
        } else {
            None
        };
        (
            self.call || (self.since.is_some() && reason.is_none()),
            warning,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_settlement_and_old_epochs_cannot_leak_or_clear_a_new_hold() {
        let now = Instant::now();
        let mut a = Activity::default();
        a.start(1);
        a.observe(1, true, now);
        assert!(a.sample(now).0);
        a.call(1, true);
        a.observe(1, false, now);
        assert!(a.sample(now).0);
        a.call(1, false);
        assert!(!a.sample(now).0);
        a.start(2);
        a.observe(2, true, now);
        a.end(1);
        a.observe(1, false, now);
        assert!(a.sample(now).0);
        a.end(2);
        assert!(!a.sample(now).0);
    }
    #[test]
    fn missing_heartbeat_releases_and_warns_once_then_a_fresh_heartbeat_recovers() {
        let now = Instant::now();
        let mut a = Activity::default();
        a.start(1);
        a.observe(1, true, now);
        assert!(a.sample(now + HEARTBEAT_TTL / 2).0);
        let expired = now + HEARTBEAT_TTL;
        assert_eq!(
            a.sample(expired),
            (
                false,
                Some("background work stopped reporting its activity heartbeat")
            )
        );
        assert_eq!(a.sample(expired + HEARTBEAT_TTL), (false, None));
        a.observe(1, true, expired + HEARTBEAT_TTL);
        assert!(a.sample(expired + HEARTBEAT_TTL).0);
        a.observe(1, true, now + MAX_HOLD);
        assert_eq!(
            a.sample(now + MAX_HOLD),
            (
                false,
                Some("background work exceeded the six-hour sleep-prevention limit")
            )
        );
        a.observe(1, false, expired + HEARTBEAT_TTL);
        assert!(!a.sample(expired + HEARTBEAT_TTL).0);
    }
    #[test]
    fn endless_heartbeats_cannot_hold_forever_but_do_not_make_busy_work_idle() {
        let now = Instant::now();
        let mut a = Activity::default();
        a.start(1);
        a.observe(1, true, now);
        a.observe(1, true, now + MAX_HOLD);
        assert!(a.background(now + MAX_HOLD));
        assert_eq!(
            a.sample(now + MAX_HOLD),
            (
                false,
                Some("background work exceeded the six-hour sleep-prevention limit")
            )
        );
        a.observe(1, true, now + MAX_HOLD + HEARTBEAT_TTL);
        assert_eq!(a.sample(now + MAX_HOLD + HEARTBEAT_TTL), (false, None));
        a.observe(1, false, now + MAX_HOLD + HEARTBEAT_TTL);
        a.observe(1, true, now + MAX_HOLD + HEARTBEAT_TTL);
        assert!(a.sample(now + MAX_HOLD + HEARTBEAT_TTL).0);
    }
}
