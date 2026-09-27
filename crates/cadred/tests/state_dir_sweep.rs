//! The start-time temp-file sweep against the **real** process table (#755).
//!
//! `harden.rs`'s unit tests inject the liveness answer; this is the one test that asks the OS, so
//! it lives here: it spawns a child, and `no_console_flash.rs` keeps spawning out of production
//! source files.

/// Acceptance: "No `*.tmp` survives a daemon restart" — a child that has exited is not alive, so
/// the temp file named after it is swept, while one named after this (live) process is kept.
#[test]
fn a_temp_file_from_an_exited_child_is_swept_and_a_live_ones_is_kept() {
    let dir = tempfile::tempdir().expect("tempdir");
    // Adopted first, as the daemon's start does: the walk only runs over a marked state dir (#882).
    cadred::paths::ensure_state_dir(dir.path()).expect("state dir");
    #[cfg(unix)]
    let mut child = std::process::Command::new("true").spawn().expect("spawn");
    #[cfg(windows)]
    let mut child = std::process::Command::new("cmd")
        .args(["/C", "exit"])
        .spawn()
        .expect("spawn");
    let pid = child.id();
    child.wait().expect("wait");
    // **`drop`, not just `wait`.** `Child` holds the process handle open until it is dropped, and
    // while any handle is open Windows keeps the process object alive: `OpenProcess` still
    // succeeds, so `is_alive` answers true for a process that has exited. Without this line the
    // sweep keeps the file and the test fails on the platform it was written for.
    drop(child);
    let stale = dir.path().join(format!("fence.json.{pid}.tmp"));
    std::fs::write(&stale, "{}").expect("write");
    let mine = dir
        .path()
        .join(format!("fence.json.{}.tmp", std::process::id()));
    std::fs::write(&mine, "{}").expect("write");

    let report = cadred::harden::harden_state_dir(dir.path());

    assert!(
        !stale.exists(),
        "an exited child's temp file survived: {report:?}"
    );
    assert!(mine.exists(), "this process's own temp file was removed");
}
