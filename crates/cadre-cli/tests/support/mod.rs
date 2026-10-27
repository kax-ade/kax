//! What more than one of this crate's integration tests needs. A directory, not a top-level file,
//! so Cargo does not build it as a test target of its own.

use std::sync::atomic::{AtomicU32, Ordering};

/// The ports [`free_port`] hands out: below every ephemeral range these tests run under. Linux
/// starts its range at 32768, and macOS and Windows at 49152.
pub const PORTS: std::ops::Range<u16> = 20_000..32_000;

/// A port nothing is listening on, for a daemon a test is about to start with `--port`.
///
/// **Not an OS-assigned port.** This used to bind `127.0.0.1:0` and release it, which hands out a
/// port from the *ephemeral* range - the same range every outgoing connection on the host is given
/// its local port from. Between the release and the daemon's own bind, any socket could take it:
/// this suite's own dials, a concurrent relay test, another job on the runner. The daemon then
/// refused to start with `port-in-use` (`a_daemon_start_prunes_older_account_backups...`, nightly
/// run 40489912042 on macOS, #1512). A port below the ephemeral range is never handed to an
/// outgoing socket, so only a listener that chose it explicitly can race for it.
///
/// Each process starts at its own offset and walks forward, so this suite's concurrent cases never
/// collide with each other, and a port something already holds - or one Windows has reserved, which
/// refuses the bind - is skipped.
pub fn free_port() -> u16 {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let span = u32::from(PORTS.end - PORTS.start);
    let seed = std::process::id().wrapping_mul(7919)
        ^ std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.subsec_nanos())
            .unwrap_or(0);
    for _ in 0..span {
        let offset = seed.wrapping_add(NEXT.fetch_add(1, Ordering::Relaxed)) % span;
        let port = PORTS.start + u16::try_from(offset).expect("the span fits a u16");
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    panic!("every port in {PORTS:?} is taken");
}

#[test]
fn a_free_port_is_outside_every_ephemeral_range() {
    for _ in 0..50 {
        let port = free_port();
        assert!(PORTS.contains(&port), "{port} is outside {PORTS:?}");
        assert!(port < 32_768, "{port} is in Linux's ephemeral range");
    }
}

#[test]
fn consecutive_free_ports_differ() {
    let first = free_port();
    let second = free_port();
    assert_ne!(first, second);
}
