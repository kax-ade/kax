//! A panic inside a verb, through the real binary: the report message, not a bare Rust panic (#750).
//!
//! `CADRE_TEST_PANIC` is honoured only in debug builds (`panic_hook::TEST_PANIC_PERMITTED`), which
//! is what `cargo test` builds. The verb is `bindings` because it needs no daemon and no network,
//! so the only thing that can make it fail here is the deliberate panic.

use std::path::PathBuf;
use std::process::{Command, Output};

fn state_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cadre-panic-hook-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn cadre(state_dir: &PathBuf, args: &[&str], panic: bool) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_cadre"));
    command
        .args(args)
        .env("CADRE_CONFIG_DIR", state_dir)
        .env_remove("RUST_BACKTRACE");
    if panic {
        command.env("CADRE_TEST_PANIC", "1");
    } else {
        command.env_remove("CADRE_TEST_PANIC");
    }
    command.output().expect("run cadre")
}

#[test]
fn a_panic_in_a_verb_prints_the_report_message_the_version_and_the_log_location() {
    let dir = state_dir("verb");
    let output = cadre(&dir, &["bindings"], true);
    let stderr = String::from_utf8_lossy(&output.stderr);

    assert_eq!(
        output.status.code(),
        Some(101),
        "a main-thread panic exits 101: {stderr}"
    );
    assert!(
        stderr.starts_with(cadre_cli::panic_hook::HEADLINE),
        "{stderr}"
    );
    assert!(stderr.contains(&cadre_cli::cli::version_line()), "{stderr}");
    assert!(
        stderr.contains("deliberate panic requested by CADRE_TEST_PANIC"),
        "{stderr}"
    );
    let log = cadred::paths::log_path(&dir);
    assert!(stderr.contains(&log.display().to_string()), "{stderr}");
    assert!(
        !stderr.contains("panicked at"),
        "the default hook still ran: {stderr}"
    );
    // A CLI verb's panic belongs on its terminal, not in a daemon's log.
    assert!(!log.exists(), "a verb panic wrote the daemon log");
}

#[test]
fn a_panic_in_the_daemon_is_recorded_in_the_daemon_log() {
    let dir = state_dir("up");
    let output = cadre(&dir, &["up", "--no-mirror"], true);
    assert_eq!(output.status.code(), Some(101));
    let log = std::fs::read_to_string(cadred::paths::log_path(&dir)).expect("daemon.log written");
    let _ = std::fs::remove_dir_all(&dir);
    assert!(log.contains(" FATAL panic cadre crashed"), "{log}");
    assert!(
        log.contains("deliberate panic requested by CADRE_TEST_PANIC"),
        "{log}"
    );
}

#[test]
fn without_the_trigger_the_same_verb_succeeds_and_prints_no_report() {
    let dir = state_dir("off");
    let output = cadre(&dir, &["bindings"], false);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stdout}{stderr}");
    assert!(!stderr.contains("please report"), "{stderr}");
}
