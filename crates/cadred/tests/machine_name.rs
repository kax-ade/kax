//! The machine-name setting: the file, the CAS token, and the two commands over it.
//!
//! The property most worth fencing is the negative one — an unconfigured daemon advertises
//! **nothing**, not its hostname — because getting it wrong is silent here and renames a fleet on
//! the relay. See `crates/cadred/src/machine_name.rs`.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, MachineNameReadCmd, MachineNameWriteCmd,
};
use cadred::machine_name::{answer, MachineNameStore};
use cadred::paths::{config_path, machine_name_version, read_machine_name, set_machine_name};

fn temp_dir(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("cadred-machine-name-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn read_cmd() -> ClientCommand {
    ClientCommand::MachineNameReadCmd(MachineNameReadCmd {
        r#type: MachineNameReadCmd::TYPE.to_string(),
        machine_id: "m-1".to_string(),
        request_id: Some("r-1".to_string()),
    })
}

fn write_cmd(name: Option<&str>, expected: Option<&str>) -> ClientCommand {
    ClientCommand::MachineNameWriteCmd(MachineNameWriteCmd {
        r#type: MachineNameWriteCmd::TYPE.to_string(),
        machine_id: "m-1".to_string(),
        name: name.map(str::to_string),
        expected_version: expected.map(str::to_string),
        request_id: Some("r-2".to_string()),
    })
}

fn now() -> String {
    "2026-09-02T00:00:00.000Z".to_string()
}

/// A store plus the names it broadcast, so a test can assert the uplinks were told.
fn recording_store(dir: &std::path::Path) -> (MachineNameStore, Arc<Mutex<Vec<Option<String>>>>) {
    let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
    let recorder = Arc::clone(&seen);
    let store = MachineNameStore::new(
        dir,
        Arc::new(move |name| recorder.lock().expect("recorder").push(name)),
    );
    (store, seen)
}

// ---- the file ----

#[test]
fn an_absent_config_advertises_no_name() {
    let dir = temp_dir("absent");
    assert_eq!(read_machine_name(&dir), None);
}

/// **The rule the fleet depends on.** A broken or nameless config must not fall back to the
/// hostname: the daemon advertises nothing, and the relay leaves every stored name alone.
#[test]
fn a_broken_or_nameless_config_advertises_no_name_rather_than_a_hostname() {
    let dir = temp_dir("broken");
    for contents in [
        "{ not json",
        "{}",
        r#"{"machine":{}}"#,
        r#"{"machine":{"name":""}}"#,
        r#"{"machine":{"name":"   "}}"#,
    ] {
        std::fs::write(config_path(&dir), contents).expect("write");
        assert_eq!(read_machine_name(&dir), None, "for {contents}");
    }
}

#[test]
fn a_name_round_trips_and_is_trimmed() {
    let dir = temp_dir("round-trip");
    set_machine_name(&dir, Some("  build box  "), None).expect("write");
    assert_eq!(read_machine_name(&dir).as_deref(), Some("build box"));
}

/// The section is patched, never re-serialised: an unrelated key beside it survives.
#[test]
fn writing_a_name_leaves_every_other_section_alone() {
    let dir = temp_dir("patch");
    std::fs::write(
        config_path(&dir),
        r#"{"mirror":{"enabled":false},"models":{"custom":{"claude":["opus"]}}}"#,
    )
    .expect("write");
    set_machine_name(&dir, Some("build box"), None).expect("write");

    let raw = std::fs::read_to_string(config_path(&dir)).expect("read");
    let document: serde_json::Value = serde_json::from_str(&raw).expect("parse");
    assert_eq!(document["mirror"]["enabled"], serde_json::json!(false));
    assert_eq!(
        document["models"]["custom"]["claude"][0],
        serde_json::json!("opus")
    );
    assert_eq!(document["machine"]["name"], serde_json::json!("build box"));
}

/// Clearing removes the key and then the empty section, rather than leaving `{"machine":{}}`.
#[test]
fn clearing_a_name_removes_the_section() {
    let dir = temp_dir("clear");
    set_machine_name(&dir, Some("build box"), None).expect("write");
    set_machine_name(&dir, None, None).expect("clear");

    let raw = std::fs::read_to_string(config_path(&dir)).expect("read");
    let document: serde_json::Value = serde_json::from_str(&raw).expect("parse");
    assert!(
        document.get("machine").is_none(),
        "an empty husk was left behind: {raw}"
    );
    assert_eq!(read_machine_name(&dir), None);
}

/// A blank write is the same request as a clear. The *command* is what distinguishes the two, so
/// this layer must not invent a third state.
#[test]
fn a_blank_name_clears_rather_than_storing_an_empty_string() {
    let dir = temp_dir("blank");
    set_machine_name(&dir, Some("build box"), None).expect("write");
    set_machine_name(&dir, Some("   "), None).expect("blank");
    assert_eq!(read_machine_name(&dir), None);
}

#[test]
fn an_unparseable_config_is_refused_rather_than_overwritten() {
    let dir = temp_dir("refuse");
    std::fs::write(config_path(&dir), "{ not json").expect("write");
    let err = set_machine_name(&dir, Some("build box"), None).expect_err("must refuse");
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    assert_eq!(
        std::fs::read_to_string(config_path(&dir)).expect("read"),
        "{ not json"
    );
}

// ---- the CAS token ----

#[test]
fn the_version_distinguishes_no_name_from_every_name() {
    let unset = machine_name_version(None);
    assert_ne!(unset, machine_name_version(Some("")));
    assert_ne!(unset, machine_name_version(Some("build box")));
    assert_ne!(
        machine_name_version(Some("a")),
        machine_name_version(Some("b"))
    );
    // Stable: the same input is the same token, which is what makes it comparable at all.
    assert_eq!(
        machine_name_version(Some("build box")),
        machine_name_version(Some("build box"))
    );
}

#[test]
fn a_stale_token_refuses_a_write_that_would_change_something() {
    let dir = temp_dir("stale");
    set_machine_name(&dir, Some("build box"), None).expect("write");
    let stale = machine_name_version(None);

    let err = set_machine_name(&dir, Some("ci-01"), Some(&stale)).expect_err("must refuse");
    assert!(
        cadred::paths::is_stale_model_list(&err),
        "wrong refusal: {err}"
    );
    assert_eq!(
        read_machine_name(&dir).as_deref(),
        Some("build box"),
        "a refused write changed the file"
    );
}

/// The idempotence escape: a retried frame carrying a stale token whose write is a no-op succeeds,
/// because a relay redelivery must not look like somebody else's edit.
#[test]
fn a_stale_token_whose_write_changes_nothing_is_accepted() {
    let dir = temp_dir("idempotent");
    set_machine_name(&dir, Some("build box"), None).expect("write");
    let stale = machine_name_version(None);
    set_machine_name(&dir, Some("build box"), Some(&stale)).expect("a no-op retry must succeed");
    assert_eq!(read_machine_name(&dir).as_deref(), Some("build box"));
}

// ---- the commands ----

#[test]
fn a_read_reports_the_value_the_token_and_the_fallback() {
    let dir = temp_dir("read");
    let (store, _) = recording_store(&dir);

    let DaemonEvent::MachineNameResult(result) =
        answer(&store, true, &now, &read_cmd()).expect("answered")
    else {
        panic!("a read must answer with machine.name.result");
    };
    assert_eq!(result.name, None);
    assert_eq!(result.request_id.as_deref(), Some("r-1"));
    assert_eq!(result.version, machine_name_version(None));
    // The fallback is reported so an editor can render it as a placeholder without guessing from
    // its own hostname, which on a remote machine is somebody else's.
    assert!(!result.hostname.is_empty());
    assert_eq!(result.hostname.trim(), result.hostname);
}

#[test]
fn a_write_answers_with_the_state_after_it_and_tells_the_uplinks() {
    let dir = temp_dir("write");
    let (store, broadcast) = recording_store(&dir);

    let DaemonEvent::MachineNameResult(result) =
        answer(&store, true, &now, &write_cmd(Some("build box"), None)).expect("answered")
    else {
        panic!("a write must answer with machine.name.result");
    };
    assert_eq!(result.name.as_deref(), Some("build box"));
    assert_eq!(result.version, machine_name_version(Some("build box")));
    assert_eq!(
        *broadcast.lock().expect("recorder"),
        vec![Some("build box".to_string())],
        "the uplinks were not told, so every relay would keep the old name until a reconnect"
    );
}

#[test]
fn clearing_broadcasts_the_absence_rather_than_a_blank() {
    let dir = temp_dir("write-clear");
    let (store, broadcast) = recording_store(&dir);
    answer(&store, true, &now, &write_cmd(Some("build box"), None)).expect("answered");
    answer(&store, true, &now, &write_cmd(None, None)).expect("answered");
    assert_eq!(
        *broadcast.lock().expect("recorder"),
        vec![Some("build box".to_string()), None]
    );
}

/// A caller who may not write is *told so*. Silence would be indistinguishable from a daemon that
/// does not know the command, and the client would sit on its deadline.
#[test]
fn a_write_without_the_permit_is_refused_out_loud_and_changes_nothing() {
    let dir = temp_dir("refused");
    let (store, broadcast) = recording_store(&dir);

    let event = answer(&store, false, &now, &write_cmd(Some("build box"), None)).expect("answered");
    let DaemonEvent::SessionEvent(refusal) = event else {
        panic!("a refusal travels as a session.event error");
    };
    assert_eq!(
        refusal.event.kind,
        cadre_protocol::generated::EventKind::Error
    );
    assert_eq!(refusal.request_id.as_deref(), Some("r-2"));
    assert_eq!(read_machine_name(&dir), None);
    assert!(
        broadcast.lock().expect("recorder").is_empty(),
        "a refused write announced something"
    );
}

/// A read needs no permit: the name is already on every `MachineInfo` anybody can see.
#[test]
fn a_read_is_answered_without_the_write_permit() {
    let dir = temp_dir("read-unpermitted");
    let (store, _) = recording_store(&dir);
    assert!(matches!(
        answer(&store, false, &now, &read_cmd()),
        Some(DaemonEvent::MachineNameResult(_))
    ));
}

/// Anything else falls through, so the host chain keeps looking rather than swallowing it.
#[test]
fn an_unrelated_command_is_not_answered_here() {
    let dir = temp_dir("unrelated");
    let (store, _) = recording_store(&dir);
    let unrelated = ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
        r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
    });
    assert!(answer(&store, true, &now, &unrelated).is_none());
}

/// **The order the uplinks are told in is the order the disk was written in.**
///
/// `patch_config`'s lock is released when the write returns, so without a second lock across
/// write-read-announce two writers can interleave: A reads `alpha`, B writes `beta` and announces
/// it, then A announces the `alpha` it read earlier -- leaving every relay advertising a name the
/// disk does not hold, until the next reconnect quietly puts it back. Raised by an independent
/// review.
///
/// # The sleep is the test, not a flake
///
/// The window is a few instructions wide, so eight threads racing eight fast writes reproduce
/// nothing: measured green against the unlocked implementation five runs out of five, which is a
/// test that would have shipped the bug. Widening it is the only way to observe the order at all.
///
/// So the announcement itself is slow, and the *first* writer's is much slower than the second's --
/// which is exactly the shape a real fan-out has when one binding's socket is wedged. Unlocked, the
/// slow writer wakes last and announces the name it read before the other one wrote; locked, the
/// second writer cannot start until the first has finished announcing. Measured red without the
/// lock and green with it.
#[test]
fn the_last_name_announced_is_the_one_on_disk() {
    let dir = temp_dir("ordering");
    let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
    let recorder = Arc::clone(&seen);
    let store = Arc::new(MachineNameStore::new(
        &dir,
        Arc::new(move |name: Option<String>| {
            // The first writer holds the wire far longer than the second, so an unserialised pair
            // records in the opposite order to the one it wrote in.
            let hold = if name.as_deref() == Some("alpha") {
                400
            } else {
                20
            };
            std::thread::sleep(std::time::Duration::from_millis(hold));
            recorder.lock().expect("recorder").push(name);
        }),
    ));

    let slow = {
        let store = Arc::clone(&store);
        std::thread::spawn(move || {
            let _ = store.write(Some("alpha"), None);
        })
    };
    // Long enough that `alpha` is definitely on disk and definitely mid-announcement, short enough
    // that it is still announcing when this lands.
    std::thread::sleep(std::time::Duration::from_millis(100));
    store.write(Some("beta"), None).expect("second write");
    slow.join().expect("writer panicked");

    let announced = seen.lock().expect("recorder").clone();
    assert_eq!(announced.len(), 2, "every write must announce exactly once");
    assert_eq!(
        announced.last().expect("at least one").as_deref(),
        read_machine_name(&dir).as_deref(),
        "the last announcement disagrees with the file, so every relay is left advertising a stale          name until its next reconnect: announced {announced:?}",
    );
}

/// A failed write must not announce: the uplinks would advertise a name the disk never took, and
/// the next reconnect would silently take it back.
#[test]
fn a_failed_write_announces_nothing() {
    let dir = temp_dir("failed");
    std::fs::write(config_path(&dir), "{ not json").expect("write");
    let (store, broadcast) = recording_store(&dir);

    let event = answer(&store, true, &now, &write_cmd(Some("build box"), None)).expect("answered");
    assert!(
        matches!(event, DaemonEvent::SessionEvent(_)),
        "a failure must be reported"
    );
    assert!(broadcast.lock().expect("recorder").is_empty());
}
