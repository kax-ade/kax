//! A loopback port nothing is listening on, for a test that needs one it cannot get from the OS.
//!
//! **Prefer port 0 wherever the thing being started can report the port it bound** - the relay
//! harnesses in `cadre-forwarder` and `cadre-relay-client` do that, and then there is no window at
//! all. This crate is for the cases that cannot: a daemon started with `--port`, a port a test
//! needs to be *closed* (a refused connect, a dead lock file), or one a server binds only after a
//! client is already pointed at it.
//!
//! Never bind `127.0.0.1:0` and release it to get such a port. That hands out a port from the
//! ephemeral range, which every outgoing connection on the host also draws its local port from,
//! and on macOS the probe listener itself can leak into a child spawned meanwhile (see
//! [`free_port`]). `a_dead_lock_is_an_unclean_exit_unless_a_forced_stop_marked_it` lost exactly
//! that race in nightly run 40822461864 (#1546): its "closed" port 57860 was accepting by the time
//! the status probe dialled it.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;

/// The ports [`free_port`] hands out: below every ephemeral range these tests run under. Linux
/// starts its range at 32768, and macOS and Windows at 49152.
pub const PORTS: std::ops::Range<u16> = 20_000..32_000;

/// A port nothing is listening on: for a daemon a test is about to start with `--port`, a server a
/// client is already pointed at, or a port a test needs to find closed.
///
/// **Not an OS-assigned port.** This used to bind `127.0.0.1:0` and release it, which hands out a
/// port from the *ephemeral* range - the same range every outgoing connection on the host is given
/// its local port from. Between the release and the daemon's own bind, any socket could take it:
/// this suite's own dials, a concurrent relay test, another job on the runner. The daemon then
/// refused to start with `port-in-use` (`a_daemon_start_prunes_older_account_backups...`, nightly
/// run 40489912042 on macOS, #1512). A port below the ephemeral range is never handed to an
/// outgoing socket, so only a listener that chose it explicitly can race for it.
///
/// Each process starts at its own offset and walks forward, so concurrent cases in one test binary
/// never collide with each other, and a port something already holds is skipped (see [`nothing_holds`]).
pub fn free_port() -> u16 {
    // The offset is fixed once per process and only the counter moves, so two calls in this process
    // land on different ports until the whole span has been walked.
    static START: OnceLock<u32> = OnceLock::new();
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let span = u32::from(PORTS.end - PORTS.start);
    let start = *START.get_or_init(|| {
        std::process::id().wrapping_mul(7919)
            ^ std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.subsec_nanos())
                .unwrap_or(0)
    });
    for _ in 0..span {
        let step = NEXT.fetch_add(1, Ordering::Relaxed);
        let offset = (start % span + step % span) % span;
        let port = PORTS.start + u16::try_from(offset).expect("the span fits a u16");
        if nothing_holds(port) {
            return port;
        }
    }
    panic!("every port in {PORTS:?} is taken");
}

/// Whether `port` is free, asked **without creating a listening socket on macOS**.
///
/// The obvious probe - bind the port, drop the listener - leaked that listener on macOS (#1512).
/// Darwin has no `SOCK_CLOEXEC`, so a socket is created inheritable and only marked close-on-exec by
/// a second call. These tests spawn `cadre` from many threads at once, and a spawn that lands in
/// that gap hands the child a copy of the probe socket; the bind and `listen` then happen on the
/// shared socket, the test's `drop` closes only its own copy, and the port stays *listening* in the
/// child - in the CLI, in the daemon it detaches, and in every `git`, `node` and `codex` that daemon
/// starts. Measured: `netstat -anv` showed the port LISTEN and owned by the test binary's pid while
/// those processes held it, and the case given that port failed `port-in-use ... not a CADRE
/// daemon` about once every five runs of `daemon_lifecycle`.
///
/// So on macOS this connects instead: refused means nothing listens. A connecting socket that leaks
/// the same way holds an ephemeral local port, never `port`. What it cannot see is a socket bound to
/// `port` that is not listening - in this range only an outgoing socket that chose its own local
/// port, which nothing on these hosts does. Elsewhere the bind probe is kept, and
/// is safe: Linux creates the socket with `SOCK_CLOEXEC` in one call, and Windows creates it
/// non-inheritable - and there a connect to a closed port takes about two seconds of SYN retries,
/// while the bind also catches the ranges Windows reserves (`netsh int ipv4 show
/// excludedportrange`), which refuse a bind but are not listening.
fn nothing_holds(port: u16) -> bool {
    #[cfg(target_os = "macos")]
    {
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        matches!(
            std::net::TcpStream::connect_timeout(&address, std::time::Duration::from_secs(1)),
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionRefused
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_port_something_listens_on_is_not_free() {
        // Bound and listening for the whole check, so the answer cannot depend on timing.
        let held = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = held.local_addr().expect("addr").port();
        assert!(!nothing_holds(port), "{port} is held and read as free");
        // Not followed by "and free once dropped": on macOS this very listener can leak into a `cadre`
        // a concurrent case spawns (see `nothing_holds`), and would then rightly still read as held.
        drop(held);
    }

    #[test]
    fn a_free_port_is_outside_every_ephemeral_range() {
        for _ in 0..50 {
            let port = free_port();
            assert!(PORTS.contains(&port), "{port} is outside {PORTS:?}");
            assert!(port < 32_768, "{port} is in Linux's ephemeral range");
        }
    }

    /// Concurrent cases each get their own port: none of these is bound after it is handed out, which
    /// is the window a daemon start races in.
    #[test]
    fn concurrent_free_ports_never_repeat() {
        let threads: Vec<_> = (0..8)
            .map(|_| std::thread::spawn(|| (0..100).map(|_| free_port()).collect::<Vec<_>>()))
            .collect();
        let mut seen = std::collections::HashSet::new();
        for thread in threads {
            for port in thread.join().expect("an allocating thread") {
                assert!(seen.insert(port), "{port} was handed out twice");
            }
        }
    }
}
