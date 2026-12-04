//! The supervisor against a real worker process: `cadre-echo-worker`, built from this package.

use std::path::{Path, PathBuf};
use std::time::Duration;

use cadre_adapter::queue::Events;
use cadre_adapter::types::{AgentAdapter, NormalizedEvent, SpawnOptions};
use cadre_protocol::generated::{EventKind, Vendor};
use cadre_protocol::lifecycle::InterruptOutcome;
use cadre_provider_host::{Limits, WorkerAdapter, WorkerSpec, WORKER_FAILURE_KEY};
use serde_json::{json, Value};

const ECHO: &str = env!("CARGO_BIN_EXE_cadre-echo-worker");

fn adapter_for(executable: &Path, limits: Limits) -> WorkerAdapter {
    WorkerAdapter::new(
        "echo-worker",
        Vendor::Claude,
        WorkerSpec {
            executable: executable.to_path_buf(),
            args: Vec::new(),
            limits,
            env_policy: cadre_provider_host::WorkerEnvPolicy::Isolated,
        },
    )
    .expect("a free id")
}

fn adapter() -> WorkerAdapter {
    adapter_for(Path::new(ECHO), Limits::default())
}

fn opts(env: &[(&str, &str)]) -> SpawnOptions {
    let mut opts = SpawnOptions::new(std::env::temp_dir().display().to_string());
    for (k, v) in env {
        opts.env.insert((*k).to_owned(), (*v).to_owned());
    }
    opts
}

async fn next(events: &mut Events) -> Option<NormalizedEvent> {
    tokio::time::timeout(Duration::from_secs(10), events.recv())
        .await
        .expect("an event, or the end, within 10s")
}

/// Events up to and including the first that matches `stop`.
async fn until(
    events: &mut Events,
    stop: impl Fn(&NormalizedEvent) -> bool,
) -> Vec<NormalizedEvent> {
    let mut seen = Vec::new();
    loop {
        let event = next(events)
            .await
            .unwrap_or_else(|| panic!("stream ended early: {seen:?}"));
        let done = stop(&event);
        seen.push(event);
        if done {
            return seen;
        }
    }
}

fn phase(event: &NormalizedEvent) -> Option<&str> {
    (event.kind == EventKind::Status)
        .then(|| event.data.get("phase").and_then(Value::as_str))
        .flatten()
}

fn is_error(event: &NormalizedEvent) -> bool {
    event.kind == EventKind::Error
}

fn texts(events: &[NormalizedEvent]) -> Vec<String> {
    events
        .iter()
        .filter(|e| e.kind == EventKind::AssistantText)
        .filter_map(|e| {
            e.data
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect()
}

async fn assert_ended(events: &mut Events) {
    assert!(next(events).await.is_none(), "the stream should have ended");
}

#[tokio::test]
async fn a_handshake_and_a_turn_produce_ordered_events_and_a_stop_ends_cleanly() {
    let adapter = adapter();
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    let init = until(&mut events, |e| phase(e) == Some("init")).await;
    let worker = &init.last().expect("init").data["providerWorker"];
    assert_eq!(worker["name"], "cadre-echo-worker");
    assert_eq!(worker["protocolVersion"], 1);
    assert_eq!(worker["sha256"].as_str().map(str::len), Some(64));

    session.send("hello").await.expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    let shape: Vec<_> = turn
        .iter()
        .map(|e| (e.kind, phase(e).map(str::to_owned)))
        .collect();
    assert_eq!(
        shape,
        vec![
            (EventKind::Status, Some("turn/started".into())),
            (EventKind::AssistantText, None),
            (EventKind::AssistantText, None),
            (EventKind::Status, Some("result".into())),
        ]
    );
    assert_eq!(texts(&turn), vec!["echo: ", "hello"]);
    // A second turn after the first settled is accepted.
    session.send("again").await.expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    assert_eq!(texts(&turn), vec!["echo: ", "again"]);

    assert!(session
        .vendor_session_id()
        .is_some_and(|h| h.starts_with("echo-v1:")));
    session.stop().await.expect("stopped");
    // A requested stop ends the stream with no error.
    while let Some(event) = next(&mut events).await {
        assert!(!is_error(&event), "{event:?}");
    }
}

/// The child gets the spec's `env` and what a program needs to start -- and **nothing else**.
///
/// The defect this pins: an `env` laid over the whole inherited environment handed every
/// configured worker whatever credential the daemon was started with. The probe variable is planted
/// in this test process's own environment, so inheritance alone would carry it into the worker;
/// the allowlist plus `env_clear` is what stops it. `PATH` is checked in the same breath, because an
/// allowlist that strips too much is a worker that cannot find its own runtime.
#[tokio::test]
async fn a_worker_inherits_no_credential_but_keeps_what_it_needs_to_start() {
    const SECRET: &str = "CADRE_TEST_INHERITED_SECRET";
    std::env::set_var(SECRET, "s3cr3t-from-the-daemons-own-environment");
    std::env::set_var("XDG_CONFIG_HOME", "/tmp/cadre-test-xdg");
    std::env::set_var("LC_CADRE_PROBE", "C");
    let adapter = adapter();
    let (session, mut events) = adapter
        .start(opts(&[("CADRE_TEST_SPECIFIED", "from-the-spec")]))
        .await
        .expect("start");
    let _ = until(&mut events, |e| phase(e) == Some("init")).await;

    session
        .send(&format!("env:{SECRET}"))
        .await
        .expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    assert_eq!(
        texts(&turn),
        vec!["<unset>"],
        "a credential in the daemon's environment reached the worker"
    );

    session
        .send("env:CADRE_TEST_SPECIFIED")
        .await
        .expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    assert_eq!(
        texts(&turn),
        vec!["from-the-spec"],
        "the spec's own env must still be set"
    );

    session.send("env:PATH").await.expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    assert_ne!(
        texts(&turn),
        vec!["<unset>"],
        "PATH must survive the allowlist"
    );

    // The runtime context an agent worker needs is not a secret and survives: where its
    // configuration lives, and its locale (`LC_*` by prefix).
    for (name, value) in [
        ("XDG_CONFIG_HOME", "/tmp/cadre-test-xdg"),
        ("LC_CADRE_PROBE", "C"),
    ] {
        session
            .send(&format!("env:{name}"))
            .await
            .expect("accepted");
        let turn = until(&mut events, |e| phase(e) == Some("result")).await;
        assert_eq!(texts(&turn), vec![value], "{name} must reach the worker");
    }

    session.stop().await.expect("stopped");
    std::env::remove_var(SECRET);
}

#[tokio::test]
async fn a_worker_speaking_another_protocol_version_is_refused() {
    let err = adapter()
        .start(opts(&[("ECHO_WORKER_CLAIM_VERSION", "99")]))
        .await
        .expect_err("refused");
    let text = err.to_string();
    assert!(
        text.contains("speaks provider protocol version 99"),
        "{text}"
    );
    assert!(text.contains("speaks 1"), "{text}");
}

#[tokio::test]
async fn an_unsupported_capability_is_refused_with_the_workers_reason_and_supported_ones_work() {
    let adapter = adapter();
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    let err = session
        .set_permission_mode("plan")
        .await
        .expect_err("unsupported");
    assert!(
        err.to_string().contains("the echo worker has no approvals"),
        "{err}"
    );
    session.set_model("m-2").await.expect("supported");
    let seen = until(&mut events, |e| phase(e) == Some("model")).await;
    assert_eq!(seen.last().expect("model").data["model"], "m-2");
    assert!(!session.session_scoped_approvals());
    session.stop().await.expect("stopped");
}

#[tokio::test]
async fn an_oversized_frame_fails_the_session_rather_than_being_read() {
    let adapter = adapter_for(
        Path::new(ECHO),
        Limits {
            max_frame_bytes: 16 * 1024,
            ..Limits::default()
        },
    );
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    session.send("oversize:40000").await.expect("accepted");
    let seen = until(&mut events, is_error).await;
    assert!(texts(&seen).iter().all(|t| t.len() < 16 * 1024));
    let failure = &seen.last().expect("error").data[WORKER_FAILURE_KEY];
    assert_eq!(failure["cause"], "oversize");
    assert_eq!(failure["replayed"], false);
    assert_ended(&mut events).await;
    assert!(
        session.send("more").await.is_err(),
        "a failed session takes no turns"
    );
}

fn log_lines(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(str::to_owned)
        .collect()
}

#[tokio::test]
async fn a_crash_mid_turn_is_an_error_that_names_the_turn_and_recovery_never_replays_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let log = dir.path().join("log");
    let log_s = log.display().to_string();
    let adapter = adapter();
    let (session, mut events) = adapter
        .start(opts(&[("ECHO_WORKER_LOG", &log_s)]))
        .await
        .expect("start");
    let handle = session.vendor_session_id().expect("resumable");

    session.send("crash-mid-turn").await.expect("accepted");
    let seen = until(&mut events, is_error).await;
    assert_eq!(texts(&seen), vec!["partial"]);
    assert!(
        seen.iter().all(|e| phase(e) != Some("result")),
        "a crash is never a completion: {seen:?}"
    );
    let error = seen.last().expect("error");
    let failure = &error.data[WORKER_FAILURE_KEY];
    assert_eq!(failure["cause"], "exited");
    assert_eq!(failure["exitCode"], 101);
    let turn_id = failure["turnInFlight"]["turnId"]
        .as_str()
        .expect("a turn id")
        .to_owned();
    assert!(turn_id.ends_with("/turn-1"), "{turn_id}");
    assert_eq!(failure["turnInFlight"]["acknowledged"], true);
    assert_eq!(failure["recovery"], "resume");
    assert_eq!(failure["resumeHandle"], handle.as_str());
    assert_eq!(failure["replayed"], false);
    let message = error.data["message"].as_str().expect("message");
    assert!(message.contains("will not be resent"), "{message}");
    assert!(
        message.contains("crashing mid-turn"),
        "the stderr tail: {message}"
    );
    assert_ended(&mut events).await;
    let refused = session.send("after the crash").await.expect_err("dead");
    assert!(refused.to_string().contains("never replayed"), "{refused}");

    // Explicit recovery: the resume handshake, told the in-flight turn id, never the text.
    let mut recover = opts(&[("ECHO_WORKER_LOG", &log_s)]);
    recover
        .args
        .insert("resume".into(), Value::String(handle.clone()));
    let (resumed, mut events) = adapter.start(recover).await.expect("resumed");
    let seen = until(&mut events, |e| phase(e) == Some("recovered")).await;
    let recovered = &seen.last().expect("recovered").data;
    assert_eq!(recovered["resumeFormat"], "echo-v1");
    assert_eq!(
        recovered["inFlightTurn"],
        json!({ "turnId": turn_id, "fate": "incomplete" })
    );
    assert_eq!(recovered["replayed"], false);

    let lines = log_lines(&log);
    assert_eq!(
        lines,
        vec![
            format!("send {turn_id} crash-mid-turn"),
            format!("resume {turn_id}")
        ],
        "the crashed turn was sent exactly once and recovery resent nothing"
    );

    resumed
        .send("fresh")
        .await
        .expect("a new turn after recovery");
    let fresh = log_lines(&log).pop().expect("the fresh send was logged");
    assert!(
        !fresh.contains(&turn_id),
        "a recovered session never reuses the crashed turn's id: {fresh}"
    );
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    assert_eq!(texts(&turn), vec!["echo: ", "fresh"]);
    resumed.stop().await.expect("stopped");
}

/// A recovery that itself crashes, inside `session/resume`, must not forget the turn it was
/// recovering: the next recovery is still told the original accepted turn's id.
#[tokio::test]
async fn a_crash_during_recovery_keeps_the_original_turn_for_the_next_recovery() {
    let dir = tempfile::tempdir().expect("tempdir");
    let log = dir.path().join("log");
    let log_s = log.display().to_string();
    let adapter = adapter();
    let (session, mut events) = adapter
        .start(opts(&[("ECHO_WORKER_LOG", &log_s)]))
        .await
        .expect("start");
    let handle = session.vendor_session_id().expect("resumable");
    session.send("crash-mid-turn").await.expect("accepted");
    let seen = until(&mut events, is_error).await;
    let turn_id = seen.last().expect("error").data[WORKER_FAILURE_KEY]["turnInFlight"]["turnId"]
        .as_str()
        .expect("a turn id")
        .to_owned();

    let mut crashing = opts(&[
        ("ECHO_WORKER_LOG", &log_s),
        ("ECHO_WORKER_CRASH_ON_RESUME", "1"),
    ]);
    crashing
        .args
        .insert("resume".into(), Value::String(handle.clone()));
    assert!(
        adapter.start(crashing).await.is_err(),
        "the recovery crashed"
    );

    let mut recover = opts(&[("ECHO_WORKER_LOG", &log_s)]);
    recover
        .args
        .insert("resume".into(), Value::String(handle.clone()));
    let (resumed, mut events) = adapter.start(recover).await.expect("resumed");
    let seen = until(&mut events, |e| phase(e) == Some("recovered")).await;
    assert_eq!(
        seen.last().expect("recovered").data["inFlightTurn"]["turnId"],
        turn_id.as_str(),
        "the second recovery must still be told the original turn"
    );
    assert_eq!(
        log_lines(&log).last().map(String::as_str),
        Some(format!("resume {turn_id}").as_str())
    );
    resumed.stop().await.expect("stopped");
}

#[tokio::test]
async fn a_crash_before_the_ack_reports_a_turn_that_may_or_may_not_have_landed() {
    let adapter = adapter();
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    let err = session.send("crash-before-ack").await.expect_err("no ack");
    assert!(err.to_string().contains("could not take the turn"), "{err}");
    let seen = until(&mut events, is_error).await;
    let failure = &seen.last().expect("error").data[WORKER_FAILURE_KEY];
    assert_eq!(failure["cause"], "exited");
    assert_eq!(failure["turnInFlight"]["acknowledged"], false);
    assert!(failure["turnInFlight"]["turnId"]
        .as_str()
        .is_some_and(|t| t.ends_with("/turn-1")));
    assert!(seen.last().expect("error").data["message"]
        .as_str()
        .is_some_and(|m| m.contains("may or may not have reached")));
    assert_ended(&mut events).await;
}

#[tokio::test]
async fn an_unanswered_request_misses_its_deadline_and_fails_the_session() {
    let adapter = adapter_for(
        Path::new(ECHO),
        Limits {
            request_timeout: Duration::from_millis(500),
            ..Limits::default()
        },
    );
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    let err = session.send("hang").await.expect_err("deadline");
    assert!(err.to_string().contains("in time"), "{err}");
    let seen = until(&mut events, is_error).await;
    let failure = &seen.last().expect("error").data[WORKER_FAILURE_KEY];
    assert_eq!(failure["cause"], "deadline");
    assert_eq!(failure["turnInFlight"]["acknowledged"], false);
    assert_ended(&mut events).await;
}

#[tokio::test]
async fn stderr_noise_never_reaches_the_protocol_stream() {
    let adapter = adapter();
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    session.send("noisy").await.expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result") || is_error(e)).await;
    assert!(turn.iter().all(|e| !is_error(e)), "{turn:?}");
    assert_eq!(texts(&turn), vec!["echo: ", "noisy"]);
    session.send("still alive").await.expect("accepted");
    let turn = until(&mut events, |e| phase(e) == Some("result")).await;
    assert_eq!(texts(&turn), vec!["echo: ", "still alive"]);
    session.stop().await.expect("stopped");
}

/// Replace `path` the way a careless in-place update would: new bytes, renamed over the old name.
///
/// `Err` with the staged path when the OS refused in [`os_refuses_a_running_executable`]'s way: the
/// replacement under test cannot happen there. The caller must then show the *running* worker was
/// the cause, through [`succeeds_once_stopped`].
fn replace_in_place(path: &Path) -> Result<(), PathBuf> {
    let mut bytes = std::fs::read(path).expect("read");
    bytes.extend_from_slice(b"a different generation");
    let staging = path.with_extension("new");
    std::fs::write(&staging, bytes).expect("write");
    match std::fs::rename(&staging, path) {
        Ok(()) => Ok(()),
        Err(err) if os_refuses_a_running_executable(&err) => Err(staging),
        Err(err) => panic!("rename over: {err}"),
    }
}

/// After a refusal and a stopped session, require the very operation that was refused to succeed.
///
/// That is what makes a refusal a *pass* rather than a hole: Windows reports 5 and 32 for causes
/// other than a running image (permissions, a stray handle), and those would refuse again here.
/// Retried briefly because the child's exit can trail `stop`; a refusal that outlives that is real.
async fn succeeds_once_stopped(what: &str, attempt: impl Fn() -> std::io::Result<()>) {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        match attempt() {
            Ok(()) => return,
            Err(err) if std::time::Instant::now() >= deadline => {
                panic!("{what} still refused after the worker stopped: {err}")
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
}

/// The OS refused to change a file because a process is running it.
///
/// Linux refuses a *write* to a running executable (ETXTBSY) but allows a rename over it. Windows
/// refuses both: the write is a sharing violation (`ERROR_SHARING_VIOLATION`, 32) and the rename
/// over the image is `ERROR_ACCESS_DENIED` (5), seen in the nightly. Either way the in-place
/// replacement these tests model cannot happen — a stronger guarantee than the check under test —
/// so the refusal is the passing outcome. The Windows codes are gated to Windows because 5 is EIO
/// on Unix, which must still fail the test.
fn os_refuses_a_running_executable(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::ExecutableFileBusy {
        return true;
    }
    cfg!(windows) && matches!(err.raw_os_error(), Some(5 | 32))
}

fn private_copy(dir: &Path) -> PathBuf {
    let path = dir.join("echo-worker-copy");
    std::fs::copy(ECHO, &path).expect("copy the worker");
    path
}

/// A **relative** executable is resolved against the session's `cwd` before it is hashed, so the
/// pinned file and the launched file are necessarily one program.
///
/// Before that, the bare name was hashed against the *daemon's* own directory while the child was
/// launched against the session's `cwd`: two different programs could satisfy one pin, and here the
/// bare name exists only under the session `cwd`, so an unresolved hash cannot even find it. A
/// successful start is therefore the property -- the old code refused this worker as unreadable.
#[tokio::test]
async fn a_relative_executable_resolves_against_the_session_cwd() {
    let dir = tempfile::tempdir().expect("tempdir");
    let worker = private_copy(dir.path());
    let name = worker.file_name().expect("a name").to_owned();
    let adapter = adapter_for(Path::new(&name), Limits::default());
    let mut options = opts(&[]);
    options.cwd = dir.path().display().to_string();
    let (session, mut events) = adapter.start(options).await.expect("started from the cwd");
    let init = until(&mut events, |e| phase(e) == Some("init")).await;
    // The pin names the resolved bytes, not the bare name.
    assert_eq!(
        init.last().expect("init").data["providerWorker"]["sha256"]
            .as_str()
            .map(str::len),
        Some(64)
    );
    session.stop().await.expect("stopped");
}

#[tokio::test]
async fn an_executable_replaced_in_place_is_refused_for_the_live_session_and_its_recovery() {
    let dir = tempfile::tempdir().expect("tempdir");
    let worker = private_copy(dir.path());
    let adapter = adapter_for(&worker, Limits::default());
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    let handle = session.vendor_session_id().expect("resumable");
    session.send("before").await.expect("accepted");
    until(&mut events, |e| phase(e) == Some("result")).await;

    if let Err(staging) = replace_in_place(&worker) {
        // Windows: the running worker cannot be renamed over, so nothing was replaced to refuse.
        session.stop().await.expect("stopped");
        succeeds_once_stopped("rename over", || std::fs::rename(&staging, &worker)).await;
        return;
    }
    let err = session.send("after").await.expect_err("refused");
    assert!(err.to_string().contains("replaced in place"), "{err}");
    let seen = until(&mut events, is_error).await;
    assert!(
        texts(&seen).is_empty(),
        "the turn never reached the worker: {seen:?}"
    );
    assert_eq!(
        seen.last().expect("error").data[WORKER_FAILURE_KEY]["turnInFlight"],
        Value::Null
    );
    assert_ended(&mut events).await;

    // Recovering the pinned binding against the new bytes is refused too.
    let mut recover = opts(&[]);
    recover.args.insert("resume".into(), Value::String(handle));
    let err = adapter.start(recover).await.expect_err("pinned");
    assert!(err.to_string().contains("pinned to sha256"), "{err}");

    // A *new* session is free to use the new generation.
    std::fs::copy(ECHO, &worker).expect("restore a runnable worker");
    let (fresh, _events) = adapter.start(opts(&[])).await.expect("a new session");
    fresh.stop().await.expect("stopped");
}

#[tokio::test]
async fn a_resume_handle_in_a_format_the_worker_cannot_read_is_refused() {
    let mut recover = opts(&[]);
    recover
        .args
        .insert("resume".into(), Value::String("other-v9:abc".into()));
    let err = adapter().start(recover).await.expect_err("refused");
    assert!(
        err.to_string()
            .contains("cannot resume a session in format"),
        "{err}"
    );
}

#[test]
fn a_missing_worker_probes_unavailable_with_its_path() {
    let missing = adapter_for(Path::new("/definitely/not/here"), Limits::default());
    match missing.probe() {
        Some(cadre_adapter::availability::AdapterAvailability::Unavailable { reason }) => {
            assert!(reason.contains("/definitely/not/here"), "{reason}");
        }
        other => panic!("{other:?}"),
    }
    assert!(matches!(
        adapter().probe(),
        Some(cadre_adapter::availability::AdapterAvailability::Available)
    ));
}

#[tokio::test]
async fn a_same_size_replacement_with_its_mtime_restored_is_still_caught() {
    let dir = tempfile::tempdir().expect("tempdir");
    let worker = private_copy(dir.path());
    let adapter = adapter_for(&worker, Limits::default());
    let (session, mut events) = adapter.start(opts(&[])).await.expect("start");
    let mtime = std::fs::metadata(&worker)
        .and_then(|m| m.modified())
        .expect("mtime");
    // Same length, one byte different, and the old mtime put back: size+mtime cannot tell.
    let mut bytes = std::fs::read(&worker).expect("read");
    let last = bytes.len() - 1;
    bytes[last] ^= 0xff;
    match std::fs::write(&worker, &bytes) {
        Ok(()) => {}
        // Linux (ETXTBSY) and Windows (a sharing violation) refuse to write an executable while it
        // runs. The in-place replacement this test models cannot happen there at all - a stronger
        // guarantee than the check under test - so that refusal is the passing outcome, and the
        // rest only runs where the OS allows the rewrite (macOS). Without this the test could never
        // pass on the Linux or Windows legs.
        Err(err) if os_refuses_a_running_executable(&err) => {
            session.stop().await.expect("stopped");
            succeeds_once_stopped("rewrite", || std::fs::write(&worker, &bytes)).await;
            return;
        }
        Err(err) => panic!("rewrite: {err}"),
    }
    std::fs::File::options()
        .write(true)
        .open(&worker)
        .and_then(|f| f.set_modified(mtime))
        .expect("restore mtime");
    let err = session.send("after").await.expect_err("refused");
    assert!(err.to_string().contains("replaced in place"), "{err}");
    until(&mut events, is_error).await;
}

/// An `alreadyIdle` interrupt must not free a turn that claimed the slot while it was outstanding.
///
/// The worker answers about the turn in flight when it *received* the request, so a send that claims
/// the slot before the reply lands is a different turn than the one the answer is about. Clearing the
/// slot by value rather than unconditionally is the whole of the fix: without it the reply erases the
/// newer turn, and the crash that follows reports no turn in flight -- the send that replaced an
/// interrupted turn becomes invisible, and the next send is let in beside it.
#[tokio::test]
async fn an_already_idle_interrupt_does_not_free_a_turn_that_claimed_the_slot_meanwhile() {
    let adapter = adapter();
    let (session, mut events) = adapter
        // 300ms between the interrupt request and its reply: long enough for the send below to land.
        .start(opts(&[("ECHO_WORKER_INTERRUPT_DELAY_MS", "300")]))
        .await
        .expect("start");
    let _ = until(&mut events, |e| phase(e) == Some("init")).await;

    // The slot is empty when the interrupt is captured, and a turn claims it 80ms later -- while the
    // reply is still outstanding. `alreadyIdle` is the echo worker's only answer.
    let (interrupted, racing) = tokio::join!(session.interrupt(), async {
        tokio::time::sleep(Duration::from_millis(80)).await;
        session.send("never-settles").await
    });
    assert_eq!(
        interrupted.expect("interrupted"),
        InterruptOutcome::AlreadyIdle
    );
    racing.expect("the second turn claims the slot and hangs");

    // The reply has landed by now. The hung turn still holds the slot, so a third send is refused
    // *because of it*; without the fix the reply erased the claim and this send is accepted.
    let refused = session.send("third").await;
    assert!(
        refused
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("still in flight")),
        "a turn claimed during the interrupt must still hold the slot: {refused:?}"
    );
}

#[tokio::test]
async fn two_concurrent_sends_cannot_both_become_the_turn_in_flight() {
    let adapter = adapter_for(
        Path::new(ECHO),
        Limits {
            request_timeout: Duration::from_millis(800),
            ..Limits::default()
        },
    );
    let (session, _events) = adapter.start(opts(&[])).await.expect("start");
    // Both turns hang: `send` awaits before it claims the slot, so either may claim first, and a
    // turn that settled quickly would free the slot before the other arrived — a race in the test,
    // not the property. Whichever claims first stays in flight, so the other must be refused.
    let (first, second) = tokio::join!(session.send("hang"), session.send("hang"));
    let refused = [&first, &second]
        .iter()
        .filter(|r| {
            r.as_ref()
                .err()
                .is_some_and(|e| e.to_string().contains("still in flight"))
        })
        .count();
    assert_eq!(
        refused, 1,
        "exactly one send is refused: {first:?} / {second:?}"
    );
}
