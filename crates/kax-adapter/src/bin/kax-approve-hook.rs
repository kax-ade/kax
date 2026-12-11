//! The two lines `kaxd`'s `main` will contain, as a standalone binary.
//!
//! # Why this exists, and why it is *not* the production delivery path
//!
//! `pty::approval_hook`'s whole argument is that the shim must be **the daemon binary dispatching to
//! itself**: nothing generated, nothing to package, one path in dev and in prod. That is
//! [`kax_adapter::pty::should_run_approval_shim`] plus
//! [`kax_adapter::pty::run_approval_shim`], and in production `kaxd` calls them as its first
//! act.
//!
//! `kax-daemon` does not exist yet. Without this binary, the dispatch would be *described* and
//! never *executed*: `tests/live_pty.rs` needs a real executable to put on a real hook command line
//! so a real `claude` can run it. Cargo publishes it as `CARGO_BIN_EXE_kax-approve-hook`, which is
//! how that test reaches the code the daemon will run.
//!
//! It does not weaken the packaging argument. The failure mode this binary could have — being
//! missing from a build — takes the **tests** down, loudly, not the gate: production reads
//! `std::env::current_exe()` and finds `kaxd`, which exists by definition if a session is being
//! spawned at all. When `kax-daemon` lands, its `main` gains these three lines and this file
//! becomes a test fixture that also happens to be a working shim.

fn main() {
    if kax_adapter::pty::should_run_approval_shim(std::env::args()) {
        kax_adapter::pty::run_approval_shim();
    }
    // Reached only when somebody ran this by hand without the flag. Say so on **stderr** and exit
    // non-zero: a silent success here would look, to whoever is debugging a gate, exactly like a
    // shim that ran and approved something.
    eprintln!(
        "kax-approve-hook is KAX's PreToolUse approval shim. It is invoked by KAX with \
         `--approve-hook` and reads a hook payload on stdin; there is nothing to run by hand."
    );
    std::process::exit(2);
}
