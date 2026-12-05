//! The machine doing the work owns the sleep assertion, including when every UI disconnects.
//! A small dedicated thread samples the authoritative lifecycle once a second. OS acquisition
//! never runs on an adapter callback, under the manager lock, or on a Tokio executor thread.

use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use cadre_daemon::SessionManager;

use crate::daemon::DaemonLogHook;

const SAMPLE: Duration = Duration::from_secs(1);
const RETRY: Duration = Duration::from_secs(60);

trait Hold {
    fn check(&mut self) -> Result<(), String> {
        Ok(())
    }
}

trait Backend {
    type Guard: Hold;
    fn acquire(&mut self) -> Result<Self::Guard, String>;
}

struct Controller<B: Backend> {
    backend: B,
    guard: Option<B::Guard>,
    retry_at: Option<Instant>,
}

impl<B: Backend> Controller<B> {
    fn new(backend: B) -> Self {
        Self {
            backend,
            guard: None,
            retry_at: None,
        }
    }

    fn sample(&mut self, active: bool, now: Instant) -> Result<(), String> {
        if !active {
            self.guard = None;
            self.retry_at = None;
            return Ok(());
        }
        if let Some(guard) = &mut self.guard {
            if let Err(error) = guard.check() {
                self.guard = None;
                self.retry_at = Some(now + RETRY);
                return Err(error);
            }
            return Ok(());
        }
        if self.retry_at.is_some_and(|retry| now < retry) {
            return Ok(());
        }
        match self.backend.acquire() {
            Ok(guard) => {
                self.guard = Some(guard);
                self.retry_at = None;
                Ok(())
            }
            Err(error) => {
                self.retry_at = Some(now + RETRY);
                Err(error)
            }
        }
    }
}

pub(crate) struct Monitor {
    stop: mpsc::Sender<()>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Monitor {
    pub(crate) fn start(
        manager: SessionManager,
        plugins: std::sync::Arc<crate::plugins::PluginsShared>,
        log: Option<DaemonLogHook>,
    ) -> Option<Self> {
        if std::env::var("CADRE_KEEP_AWAKE").as_deref() == Ok("0") {
            return None;
        }
        Self::spawn(
            move || {
                let plugin_work = plugins.has_active_work();
                manager.has_active_work() || plugin_work
            },
            SystemBackend,
            log,
        )
    }

    fn spawn<B: Backend + Send + 'static>(
        active: impl Fn() -> bool + Send + 'static,
        backend: B,
        log: Option<DaemonLogHook>,
    ) -> Option<Self> {
        let (stop, receiver) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("cadre-keep-awake".into())
            .spawn(move || {
                // The platform guard is created and dropped on this thread; in particular a native
                // Windows HANDLE need not be declared Send merely to move its owner into a task.
                let mut controller = Controller::new(backend);
                loop {
                    if let Err(error) = controller.sample(active(), Instant::now()) {
                        report(&log, &error);
                    }
                    match receiver.recv_timeout(SAMPLE) {
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            });
        match thread {
            Ok(thread) => Some(Self {
                stop,
                thread: Mutex::new(Some(thread)),
            }),
            Err(error) => {
                eprintln!("[cadre] keep-awake monitor could not start: {error}");
                None
            }
        }
    }

    pub(crate) fn stop(&self) {
        let _ = self.stop.send(());
        if let Some(thread) = self
            .thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            let _ = thread.join();
        }
    }

    #[cfg(test)]
    pub(crate) fn is_running(&self) -> bool {
        self.thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }
}

impl Drop for Monitor {
    fn drop(&mut self) {
        self.stop();
    }
}

fn report(log: &Option<DaemonLogHook>, error: &str) {
    let message =
        format!("keep-awake unavailable: {error}; work continues and the machine may sleep");
    if let Some(DaemonLogHook(hook)) = log {
        hook(&message);
    } else {
        eprintln!("[cadre] {message}");
    }
}

struct SystemBackend;

#[cfg(any(target_os = "macos", windows))]
impl Hold for cadre_daemon_support::power::SleepInhibitor {}

#[cfg(target_os = "linux")]
impl Hold for cadre_daemon_support::power::SleepInhibitor {
    fn check(&mut self) -> Result<(), String> {
        cadre_daemon_support::power::SleepInhibitor::check(self)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
impl Backend for SystemBackend {
    type Guard = cadre_daemon_support::power::SleepInhibitor;
    fn acquire(&mut self) -> Result<Self::Guard, String> {
        Self::Guard::acquire()
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
impl Backend for SystemBackend {
    type Guard = ();
    fn acquire(&mut self) -> Result<(), String> {
        Err("unsupported operating system".into())
    }
}
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
impl Hold for () {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };

    #[derive(Clone, Default)]
    struct Fake {
        acquired: Arc<AtomicUsize>,
        dropped: Arc<AtomicUsize>,
        fail: Arc<AtomicBool>,
        dead: Arc<AtomicBool>,
    }
    struct FakeGuard(Fake);
    impl Hold for FakeGuard {
        fn check(&mut self) -> Result<(), String> {
            if self.0.dead.load(Ordering::SeqCst) {
                Err("lost inhibitor".into())
            } else {
                Ok(())
            }
        }
    }
    impl Drop for FakeGuard {
        fn drop(&mut self) {
            self.0.dropped.fetch_add(1, Ordering::SeqCst);
        }
    }
    impl Backend for Fake {
        type Guard = FakeGuard;
        fn acquire(&mut self) -> Result<FakeGuard, String> {
            self.acquired.fetch_add(1, Ordering::SeqCst);
            if self.fail.load(Ordering::SeqCst) {
                Err("OS refused".into())
            } else {
                Ok(FakeGuard(self.clone()))
            }
        }
    }

    #[test]
    fn idle_does_not_inhibit_and_overlapping_work_uses_one_released_guard() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone());
        let now = Instant::now();
        controller.sample(false, now).unwrap();
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 0);
        controller.sample(true, now).unwrap();
        controller.sample(true, now + SAMPLE).unwrap();
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 1);
        controller.sample(false, now + SAMPLE * 2).unwrap();
        assert_eq!(fake.dropped.load(Ordering::SeqCst), 1);
        controller.sample(true, now + SAMPLE * 3).unwrap();
        drop(controller);
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 2);
        assert_eq!(fake.dropped.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn os_failure_is_reported_once_per_retry_window_and_next_turn_can_retry() {
        let fake = Fake::default();
        fake.fail.store(true, Ordering::SeqCst);
        let mut controller = Controller::new(fake.clone());
        let now = Instant::now();
        assert_eq!(controller.sample(true, now), Err("OS refused".into()));
        controller.sample(true, now + SAMPLE).unwrap();
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 1);
        assert!(controller.sample(true, now + RETRY).is_err());
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 2);
        controller.sample(false, now + RETRY).unwrap();
        fake.fail.store(false, Ordering::SeqCst);
        controller.sample(true, now + RETRY).unwrap();
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 3);
        assert!(controller.guard.is_some());
    }

    #[test]
    fn a_dead_helper_is_released_reported_and_reacquired_after_backoff() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone());
        let now = Instant::now();
        controller.sample(true, now).unwrap();
        fake.dead.store(true, Ordering::SeqCst);
        assert!(controller.sample(true, now + SAMPLE).is_err());
        assert_eq!(fake.dropped.load(Ordering::SeqCst), 1);
        controller.sample(true, now + SAMPLE * 2).unwrap();
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 1);
        fake.dead.store(false, Ordering::SeqCst);
        controller.sample(true, now + SAMPLE + RETRY).unwrap();
        assert_eq!(fake.acquired.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn stop_and_drop_join_the_monitor_and_release_before_returning() {
        for explicit in [false, true] {
            let fake = Fake::default();
            let monitor = Monitor::spawn(|| true, fake.clone(), None).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while fake.acquired.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
                std::thread::yield_now();
            }
            assert_eq!(fake.acquired.load(Ordering::SeqCst), 1);
            if explicit {
                monitor.stop();
                monitor.stop();
            }
            drop(monitor);
            assert_eq!(fake.dropped.load(Ordering::SeqCst), 1);
        }
    }
}
