//! Ported from `packages/daemon/src/liveness.test.ts`, case for case, plus the cases the
//! TypeScript does not have (marked **new**).

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{SessionOccupant, SessionOccupantKind, Vendor};

use super::*;
use crate::testing::TempDir;

type AliveFn = Box<dyn Fn(i64) -> bool + Send + Sync>;
type TokenFn = Box<dyn Fn(i64) -> Option<String> + Send + Sync>;
type StopFn = Box<dyn Fn(i64) -> bool + Send + Sync>;
type HoldersFn = Box<dyn Fn(&std::path::Path) -> Option<Vec<i64>> + Send + Sync>;

/// The `probe()` helper from `liveness.test.ts:8` — everything alive, everything stoppable.
struct FakeProcess {
    alive: AliveFn,
    booted: i64,
    token: TokenFn,
    stop: StopFn,
    /// Who holds a file open. Defaults to "cannot say", which is what the Claude cases assume and
    /// what the Codex probe behaved like before it asked.
    holders: HoldersFn,
    /// The executable behind a pid. Defaults to "cannot say", as the real probe answers on a
    /// platform with no reader.
    name: TokenFn,
    /// The forced stop. Defaults to "could not", as the trait's default answers.
    kill: StopFn,
}

impl Default for FakeProcess {
    fn default() -> Self {
        Self {
            alive: Box::new(|_| true),
            booted: 0,
            token: Box::new(|_| Some("tok".into())),
            stop: Box::new(|_| true),
            holders: Box::new(|_| None),
            name: Box::new(|_| None),
            kill: Box::new(|_| false),
        }
    }
}

#[async_trait::async_trait]
impl ProcessProbe for FakeProcess {
    fn is_alive(&self, pid: i64) -> bool {
        (self.alive)(pid)
    }
    fn booted_at_ms(&self) -> i64 {
        self.booted
    }
    async fn start_token_of(&self, pid: i64) -> Option<String> {
        (self.token)(pid)
    }
    fn request_stop(&self, pid: i64) -> bool {
        (self.stop)(pid)
    }
    async fn holders_of(&self, path: &std::path::Path) -> Option<Vec<i64>> {
        (self.holders)(path)
    }
    fn name_of(&self, pid: i64) -> Option<String> {
        (self.name)(pid)
    }
    fn force_stop(&self, pid: i64) -> bool {
        (self.kill)(pid)
    }
}

fn probe(over: FakeProcess) -> Arc<dyn ProcessProbe> {
    Arc::new(over)
}

fn claude_dir(entries: &[(&str, &str)]) -> TempDir {
    let dir = TempDir::new("cadre-liveness");
    for (name, body) in entries {
        dir.write(name, body);
    }
    dir
}

#[tokio::test]
async fn names_the_process_running_a_session_with_its_pid_and_cwd() {
    let dir = claude_dir(&[(
        "1234.json",
        r#"{"pid":1234,"sessionId":"sess-a","cwd":"/work","startedAt":10,"procStart":"639218045301252010"}"#,
    )]);
    let probes = ClaudeLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
    probes.refresh().await;
    assert_eq!(
        probes.occupant_of(Vendor::Claude, "sess-a"),
        Some(SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(1234),
            cwd: Some("/work".into()),
            process_name: None,
            proc_start: Some("639218045301252010".into()),
            detail: None,
        })
    );
}

/// The warning wants a name a person can act on, and the OS has one: it rides the occupant when the
/// probe can read it, for the pid the registry named and no other.
#[tokio::test]
async fn names_the_executable_behind_the_pid_when_the_os_will_say() {
    let dir = claude_dir(&[(
        "1234.json",
        r#"{"pid":1234,"sessionId":"sess-a","cwd":"/work","startedAt":10}"#,
    )]);
    let probes = ClaudeLiveness::with_dir(
        dir.path(),
        probe(FakeProcess {
            name: Box::new(|pid| (pid == 1234).then(|| "claude.exe".to_string())),
            ..FakeProcess::default()
        }),
    );
    probes.refresh().await;
    let occupant = probes
        .occupant_of(Vendor::Claude, "sess-a")
        .expect("occupied");
    assert_eq!(occupant.process_name.as_deref(), Some("claude.exe"));
}

#[tokio::test]
async fn reports_nothing_for_a_session_with_no_entry() {
    let dir = claude_dir(&[("1234.json", r#"{"pid":1234,"sessionId":"other"}"#)]);
    let probes = ClaudeLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
    probes.refresh().await;
    assert_eq!(probes.occupant_of(Vendor::Claude, "sess-a"), None);
}

/// The rule that reversed late in the design, and the one most likely to be "corrected" back.
///
/// No signal is **`dead`**, not a cautious `occupied`. `None` here is "nothing seen", never
/// "nothing running".
#[tokio::test]
async fn reports_nothing_when_the_registry_cannot_be_read_at_all() {
    let probes = ClaudeLiveness::with_dir(
        std::env::temp_dir().join("cadre-no-such-dir-9f2a"),
        probe(FakeProcess::default()),
    );
    probes.refresh().await;
    assert_eq!(probes.occupant_of(Vendor::Claude, "sess-a"), None);
}

/// One corrupt file must not blind the probe to every *other* session.
///
/// This assertion was inverted in the TypeScript, and the inversion is instructive: failing the
/// whole read used to be the **cautious** move, because no-signal read `occupied`. Once no-signal
/// became `dead`, the same line became the most permissive outcome available.
#[tokio::test]
async fn skips_an_entry_that_will_not_parse_without_discarding_the_rest() {
    let dir = claude_dir(&[
        ("1234.json", r#"{"pid":1234,"sessionId":"sess-a"}"#),
        ("9.json", "{ not json"),
    ]);
    let probes = ClaudeLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
    probes.refresh().await;
    let occupant = probes
        .occupant_of(Vendor::Claude, "sess-a")
        .expect("occupant");
    assert_eq!(occupant.kind, SessionOccupantKind::Process);
    assert_eq!(occupant.pid, Some(1234));
}

#[tokio::test]
async fn treats_a_dead_pid_as_no_occupant() {
    let dir = claude_dir(&[("1234.json", r#"{"pid":1234,"sessionId":"sess-a"}"#)]);
    let probes = ClaudeLiveness::with_dir(
        dir.path(),
        probe(FakeProcess {
            alive: Box::new(|_| false),
            ..FakeProcess::default()
        }),
    );
    probes.refresh().await;
    assert_eq!(probes.occupant_of(Vendor::Claude, "sess-a"), None);
}

/// Pid reuse, bounded to one uptime. An entry claiming to have started before the machine booted
/// describes a process that no longer exists, whatever now holds the number.
#[tokio::test]
async fn treats_an_entry_that_predates_this_boot_as_stale() {
    let dir = claude_dir(&[(
        "1234.json",
        r#"{"pid":1234,"sessionId":"sess-a","startedAt":500}"#,
    )]);
    let probes = ClaudeLiveness::with_dir(
        dir.path(),
        probe(FakeProcess {
            booted: 1000,
            ..FakeProcess::default()
        }),
    );
    probes.refresh().await;
    assert_eq!(probes.occupant_of(Vendor::Claude, "sess-a"), None);
}

/// **new** — the `sameSnapshot` half of `refresh`, which the TypeScript never asserts on directly
/// even though the manager's re-emit path is driven by the boolean it returns.
#[tokio::test]
async fn refresh_reports_change_only_when_the_answer_moved() {
    let dir = claude_dir(&[("1234.json", r#"{"pid":1234,"sessionId":"sess-a"}"#)]);
    let probes = ClaudeLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
    assert!(probes.refresh().await, "unknown -> known is a change");
    assert!(!probes.refresh().await, "an identical read is not a change");
    dir.write(
        "1234.json",
        r#"{"pid":1234,"sessionId":"sess-a","procStart":"NEW"}"#,
    );
    assert!(probes.refresh().await, "a changed procStart is a change");
    std::fs::remove_file(dir.join("1234.json")).unwrap();
    assert!(probes.refresh().await, "an entry going away is a change");
}

/// **new** — two unknown snapshots differ only in their `reason` text, and a reason is diagnostic
/// rather than state. Without this, a daemon polling a directory that does not exist would report
/// a liveness change on every single sweep.
#[tokio::test]
async fn two_unreadable_reads_are_not_a_change() {
    let probes = ClaudeLiveness::with_dir(
        std::env::temp_dir().join("cadre-no-such-dir-7c1e"),
        probe(FakeProcess::default()),
    );
    assert!(!probes.refresh().await);
    assert!(!probes.refresh().await);
}

mod stop {
    use super::*;

    /// Every case needs a registry the stop can **re-read**: the occupant it was handed came from
    /// a snapshot that may be seconds old, and signalling a pid without re-checking is how a
    /// reused number gets an unrelated program killed.
    fn with_entry(extra: &str) -> TempDir {
        claude_dir(&[(
            "1234.json",
            &format!(r#"{{"pid":1234,"sessionId":"sess-a"{extra}}}"#),
        )])
    }

    fn process_occupant(pid: i64, proc_start: Option<&str>) -> SessionOccupant {
        SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(pid),
            proc_start: proc_start.map(str::to_string),
            cwd: None,
            process_name: None,
            detail: None,
        }
    }

    #[tokio::test]
    async fn asks_waits_and_reports_success_once_the_process_is_gone() {
        let dir = with_entry("");
        let alive = Arc::new(AtomicBool::new(true));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::new(ClaudeLivenessOptions {
            dir: Some(dir.path().into()),
            stop_timeout: Duration::from_millis(500),
            stop_poll: Duration::from_millis(5),
            processes: Some(probe(FakeProcess {
                alive: {
                    let alive = Arc::clone(&alive);
                    Box::new(move |_| alive.load(Ordering::SeqCst))
                },
                stop: {
                    let alive = Arc::clone(&alive);
                    let asked = Arc::clone(&asked);
                    Box::new(move |pid| {
                        asked.lock().unwrap().push(pid);
                        let alive = Arc::clone(&alive);
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                            alive.store(false, Ordering::SeqCst);
                        });
                        true
                    })
                },
                ..FakeProcess::default()
            })),
        });
        assert_eq!(
            probes
                .stop(
                    Vendor::Claude,
                    "sess-a",
                    &process_occupant(1234, None),
                    false
                )
                .await,
            None
        );
        assert_eq!(*asked.lock().unwrap(), vec![1234]);
    }

    /// **Refuses rather than escalating.** An unkillable process is a reason to stop, not an
    /// obstacle to route around — force-killing it is how a CLI mid-write leaves a truncated JSONL
    /// record.
    #[tokio::test]
    async fn refuses_when_the_process_will_not_stop_and_never_force_kills() {
        let dir = with_entry("");
        let probes = ClaudeLiveness::new(ClaudeLivenessOptions {
            dir: Some(dir.path().into()),
            stop_timeout: Duration::from_millis(40),
            stop_poll: Duration::from_millis(5),
            processes: Some(probe(FakeProcess::default())),
        });
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, None),
                false,
            )
            .await
            .expect("a refusal")
            .message;
        assert!(refusal.contains("did not stop"), "{refusal}");
        assert!(refusal.contains("refusing to force-kill"), "{refusal}");
    }

    /// The pid is alive but is a *different* process: the original exited and the number was
    /// reused. Without comparing start tokens either side, that reads as "unstoppable" and refuses
    /// forever.
    #[tokio::test]
    async fn counts_a_reused_pid_as_stopped_by_comparing_start_tokens() {
        let dir = with_entry("");
        let flipped = Arc::new(AtomicBool::new(false));
        let probes = ClaudeLiveness::new(ClaudeLivenessOptions {
            dir: Some(dir.path().into()),
            stop_timeout: Duration::from_millis(200),
            stop_poll: Duration::from_millis(5),
            processes: Some(probe(FakeProcess {
                token: {
                    let flipped = Arc::clone(&flipped);
                    Box::new(move |_| {
                        Some(if flipped.load(Ordering::SeqCst) {
                            "after".into()
                        } else {
                            "before".into()
                        })
                    })
                },
                stop: {
                    let flipped = Arc::clone(&flipped);
                    Box::new(move |_| {
                        let flipped = Arc::clone(&flipped);
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                            flipped.store(true, Ordering::SeqCst);
                        });
                        true
                    })
                },
                ..FakeProcess::default()
            })),
        });
        assert_eq!(
            probes
                .stop(
                    Vendor::Claude,
                    "sess-a",
                    &process_occupant(1234, None),
                    false
                )
                .await,
            None
        );
    }

    #[tokio::test]
    async fn refuses_when_the_signal_cannot_be_delivered_at_all() {
        let dir = with_entry("");
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: Box::new(|_| false),
                ..FakeProcess::default()
            }),
        );
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, None),
                false,
            )
            .await
            .expect("a refusal")
            .message;
        assert!(
            refusal.contains("could not signal") || refusal.contains("cannot ask"),
            "{refusal}"
        );
    }

    /// The occupant came from a snapshot; between then and now the process may have exited and its
    /// pid been reused. Signalling on the strength of the stale row is how an unrelated program
    /// gets killed.
    #[tokio::test]
    async fn refuses_to_signal_a_pid_the_registry_now_describes_differently() {
        let dir = with_entry(r#","procStart":"NOW""#);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, Some("THEN")),
                false,
            )
            .await
            .expect("a refusal")
            .message;
        assert!(
            refusal.contains("no longer the process CADRE saw"),
            "{refusal}"
        );
        assert!(
            stopped.lock().unwrap().is_empty(),
            "it signalled a process it had just decided was the wrong one"
        );
    }

    #[tokio::test]
    async fn reports_success_without_signalling_when_the_process_is_already_gone() {
        let dir = claude_dir(&[]);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        assert_eq!(
            probes
                .stop(
                    Vendor::Claude,
                    "sess-a",
                    &process_occupant(1234, None),
                    false
                )
                .await,
            None
        );
        assert!(stopped.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn refuses_an_occupant_that_names_nothing() {
        let dir = claude_dir(&[]);
        let probes = ClaudeLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &SessionOccupant {
                    kind: SessionOccupantKind::Unnamed,
                    pid: None,
                    proc_start: None,
                    cwd: None,
                    process_name: None,
                    detail: None,
                },
                false,
            )
            .await
            .expect("a refusal")
            .message;
        assert!(refusal.contains("nothing nameable"), "{refusal}");
    }

    /// **new, and the reason it exists is a defect in the TypeScript.**
    ///
    /// `parseEntry` accepts any JSON number as a pid, so a corrupt `~/.claude/sessions/*.json` can
    /// publish `pid: 0`. On POSIX `kill(0, SIGTERM)` signals every process in cadred's own process
    /// group; `kill(-1, …)` signals every process the user can signal. The TypeScript has nothing
    /// between the registry and `process.kill`.
    #[tokio::test]
    async fn refuses_a_non_positive_pid_rather_than_signalling_a_process_group() {
        let dir = claude_dir(&[("0.json", r#"{"pid":0,"sessionId":"sess-a"}"#)]);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        for pid in [0, -1] {
            let refusal = probes
                .stop(
                    Vendor::Claude,
                    "sess-a",
                    &process_occupant(pid, None),
                    false,
                )
                .await
                .expect("a refusal")
                .message;
            assert!(refusal.contains("not a process id"), "{refusal}");
        }
        assert!(
            stopped.lock().unwrap().is_empty(),
            "a process group was signalled"
        );
    }

    /// A process that ignores the graceful request: refused as **forceable** without `kill`, and
    /// nothing is killed - the kill is the person's call, not the probe's.
    #[tokio::test]
    async fn an_ignored_request_is_forceable_and_not_killed_unasked() {
        let dir = with_entry("");
        let killed = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::new(ClaudeLivenessOptions {
            dir: Some(dir.path().into()),
            stop_timeout: Duration::from_millis(30),
            stop_poll: Duration::from_millis(5),
            processes: Some(probe(FakeProcess {
                kill: {
                    let killed = Arc::clone(&killed);
                    Box::new(move |pid| {
                        killed.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            })),
        });
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, None),
                false,
            )
            .await
            .expect("a refusal");
        assert!(refusal.forceable, "{}", refusal.message);
        assert!(
            killed.lock().unwrap().is_empty(),
            "killed without being asked"
        );
    }

    /// Windows: the graceful request can never be delivered. With `kill`, the process is force
    /// stopped and the stop succeeds once it is gone.
    #[tokio::test]
    async fn kill_force_stops_a_process_that_cannot_be_asked() {
        let dir = with_entry("");
        let alive = Arc::new(AtomicBool::new(true));
        let killed = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::new(ClaudeLivenessOptions {
            dir: Some(dir.path().into()),
            stop_timeout: Duration::from_millis(500),
            stop_poll: Duration::from_millis(5),
            processes: Some(probe(FakeProcess {
                alive: {
                    let alive = Arc::clone(&alive);
                    Box::new(move |_| alive.load(Ordering::SeqCst))
                },
                stop: Box::new(|_| false),
                kill: {
                    let alive = Arc::clone(&alive);
                    let killed = Arc::clone(&killed);
                    Box::new(move |pid| {
                        killed.lock().unwrap().push(pid);
                        alive.store(false, Ordering::SeqCst);
                        true
                    })
                },
                ..FakeProcess::default()
            })),
        });
        let without = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, None),
                false,
            )
            .await
            .expect("a refusal");
        assert!(without.forceable, "{}", without.message);
        assert!(killed.lock().unwrap().is_empty());

        assert_eq!(
            probes
                .stop(
                    Vendor::Claude,
                    "sess-a",
                    &process_occupant(1234, None),
                    true
                )
                .await,
            None
        );
        assert_eq!(*killed.lock().unwrap(), vec![1234]);
    }

    /// A kill the OS refuses is a refusal, and not one a further kill could change.
    #[tokio::test]
    async fn a_kill_the_os_refuses_is_reported_and_not_forceable() {
        let dir = with_entry("");
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: Box::new(|_| false),
                ..FakeProcess::default()
            }),
        );
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, None),
                true,
            )
            .await
            .expect("a refusal");
        assert!(!refusal.forceable);
        assert!(
            refusal.message.contains("could not force stop"),
            "{}",
            refusal.message
        );
    }

    /// A probe whose graceful request can never be delivered (Windows) and whose start token reads
    /// `first` once - the read `stop_pid` takes before asking - then `later` for every read after.
    fn token_changes_after_the_first_read(
        first: Option<&'static str>,
        later: Option<&'static str>,
        killed: &Arc<Mutex<Vec<i64>>>,
    ) -> Arc<dyn ProcessProbe> {
        let reads = Arc::new(AtomicUsize::new(0));
        let killed = Arc::clone(killed);
        probe(FakeProcess {
            token: Box::new(move |_| {
                let read = reads.fetch_add(1, Ordering::SeqCst);
                (if read == 0 { first } else { later }).map(str::to_string)
            }),
            stop: Box::new(|_| false),
            kill: Box::new(move |pid| {
                killed.lock().unwrap().push(pid);
                true
            }),
            ..FakeProcess::default()
        })
    }

    /// The re-check `stop_pid` makes **after** the graceful attempt and before the kill, which the
    /// vendor's registry check cannot stand in for: the pid now names a different process, so the
    /// one the person confirmed is gone and nothing is killed.
    #[tokio::test]
    async fn kill_spares_a_pid_reused_after_the_graceful_attempt() {
        let dir = with_entry("");
        let killed = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            token_changes_after_the_first_read(Some("A"), Some("B"), &killed),
        );
        assert_eq!(
            probes
                .stop(
                    Vendor::Claude,
                    "sess-a",
                    &process_occupant(1234, None),
                    true
                )
                .await,
            None
        );
        assert!(killed.lock().unwrap().is_empty(), "killed a reused pid");
    }

    /// Fails closed: a start time that cannot be read is no identification, so nothing is killed.
    #[tokio::test]
    async fn kill_refuses_a_pid_whose_start_time_cannot_be_read() {
        let dir = with_entry("");
        let killed = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            token_changes_after_the_first_read(Some("A"), None, &killed),
        );
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, None),
                true,
            )
            .await
            .expect("a refusal");
        assert!(!refusal.forceable);
        assert!(
            refusal.message.contains("could not read"),
            "{}",
            refusal.message
        );
        assert!(
            killed.lock().unwrap().is_empty(),
            "killed an unidentified pid"
        );
    }

    /// `kill` does not skip re-verification: a pid the registry now describes differently is
    /// refused, not forced, and the refusal is not one a kill could change.
    #[tokio::test]
    async fn kill_never_reaches_a_pid_the_registry_now_describes_differently() {
        let dir = with_entry(r#","procStart":"NOW""#);
        let killed = Arc::new(Mutex::new(Vec::new()));
        let probes = ClaudeLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: Box::new(|_| false),
                kill: {
                    let killed = Arc::clone(&killed);
                    Box::new(move |pid| {
                        killed.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        let refusal = probes
            .stop(
                Vendor::Claude,
                "sess-a",
                &process_occupant(1234, Some("THEN")),
                true,
            )
            .await
            .expect("a refusal");
        assert!(!refusal.forceable);
        assert!(
            killed.lock().unwrap().is_empty(),
            "killed the wrong process"
        );
    }
}

mod codex {
    use super::*;

    fn locks(names: &[&str]) -> TempDir {
        let dir = TempDir::new("cadre-codexlocks");
        for name in names {
            dir.write(name, "");
        }
        dir
    }

    /// A process probe that answers "who holds this file" from a table keyed on the lock's stem.
    fn holders(table: &[(&str, &[i64])]) -> Arc<dyn ProcessProbe> {
        let table: Vec<(String, Vec<i64>)> = table
            .iter()
            .map(|(stem, pids)| ((*stem).to_string(), pids.to_vec()))
            .collect();
        probe(FakeProcess {
            holders: Box::new(move |path| {
                let stem = path.file_stem()?.to_string_lossy().into_owned();
                table
                    .iter()
                    .find(|(s, _)| *s == stem)
                    .map(|(_, pids)| pids.clone())
            }),
            ..FakeProcess::default()
        })
    }

    fn unnamed() -> SessionOccupant {
        SessionOccupant {
            kind: SessionOccupantKind::Unnamed,
            pid: None,
            proc_start: None,
            cwd: None,
            process_name: None,
            detail: None,
        }
    }

    fn named(pid: i64) -> SessionOccupant {
        SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(pid),
            proc_start: None,
            cwd: None,
            process_name: None,
            detail: None,
        }
    }

    /// Measured on codex-cli 0.147.0: the lock appears when a thread starts being written and is
    /// removed when it stops. It names a thread and carries no pid, so when the OS cannot say who
    /// holds it open the occupant is `unnamed`.
    #[tokio::test]
    async fn reports_an_unnamed_occupant_for_a_held_writer_lock_nobody_can_attribute() {
        let dir = locks(&["019ff51e-d88c-7361-8f10-fcee7db6e98c.lock"]);
        let probes = CodexLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
        probes.refresh().await;
        let occupant = probes
            .occupant_of(Vendor::Codex, "019ff51e-d88c-7361-8f10-fcee7db6e98c")
            .expect("occupant");
        assert_eq!(occupant.kind, SessionOccupantKind::Unnamed);
        assert_eq!(occupant.pid, None);
    }

    /// **new** — the reason "CADRE cannot tell which one" was wrong. The lock file is zero
    /// bytes and the command line names no thread, but the writer keeps the file *open*, and the
    /// OS knows who has it open (measured: the Restart Manager named `codex.exe`, pid 101676).
    #[tokio::test]
    async fn names_the_process_holding_the_lock_open() {
        let dir = locks(&["thread-a.lock"]);
        let probes = CodexLiveness::with_dir(dir.path(), holders(&[("thread-a", &[4242])]));
        probes.refresh().await;
        assert_eq!(
            probes.occupant_of(Vendor::Codex, "thread-a"),
            Some(named(4242))
        );
    }

    /// Two holders is an ambiguous answer, and offering to stop one of them is offering to stop
    /// the wrong one half the time. Zero is a lock nobody holds — most likely a crash's residue,
    /// but indistinguishable from an incomplete walk, so it is not read as awakenable either.
    #[tokio::test]
    async fn keeps_an_ambiguous_or_empty_holder_answer_unnamed() {
        let dir = locks(&["two.lock", "none.lock"]);
        let probes =
            CodexLiveness::with_dir(dir.path(), holders(&[("two", &[1, 2]), ("none", &[])]));
        probes.refresh().await;
        for thread in ["two", "none"] {
            let occupant = probes.occupant_of(Vendor::Codex, thread).expect("occupant");
            assert_eq!(occupant.kind, SessionOccupantKind::Unnamed, "{thread}");
            assert_eq!(occupant.pid, None, "{thread}");
        }
    }

    #[tokio::test]
    async fn ignores_the_directorys_own_coordination_lock() {
        let dir = locks(&[".coordination.lock"]);
        let probes = CodexLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
        probes.refresh().await;
        assert_eq!(probes.occupant_of(Vendor::Codex, ".coordination"), None);
    }

    #[tokio::test]
    async fn reports_nothing_for_a_thread_with_no_lock_so_it_is_awakenable() {
        let dir = locks(&["someone-else.lock"]);
        let probes = CodexLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
        probes.refresh().await;
        assert_eq!(probes.occupant_of(Vendor::Codex, "mine"), None);
    }

    /// Stopping requires naming, and an `unnamed` occupant names nothing.
    #[tokio::test]
    async fn refuses_to_stop_what_it_cannot_identify() {
        let probes = CodexLiveness::with_dir("/nope", probe(FakeProcess::default()));
        let refusal = probes
            .stop(Vendor::Codex, "thread-a", &unnamed(), false)
            .await
            .expect("a refusal")
            .message;
        assert!(refusal.contains("cannot tell which one"), "{refusal}");
    }

    /// **new** — a named holder is asked to stop and waited for, the way a Claude pid is.
    #[tokio::test]
    async fn stops_a_named_holder_and_reports_success_once_it_is_gone() {
        let dir = locks(&["thread-a.lock"]);
        let alive = Arc::new(AtomicBool::new(true));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let probes = CodexLiveness::new(CodexLivenessOptions {
            dir: Some(dir.path().into()),
            stop_timeout: Duration::from_millis(500),
            stop_poll: Duration::from_millis(5),
            processes: Some(probe(FakeProcess {
                holders: Box::new(|_| Some(vec![4242])),
                alive: {
                    let alive = Arc::clone(&alive);
                    Box::new(move |_| alive.load(Ordering::SeqCst))
                },
                stop: {
                    let alive = Arc::clone(&alive);
                    let asked = Arc::clone(&asked);
                    Box::new(move |pid| {
                        asked.lock().unwrap().push(pid);
                        let alive = Arc::clone(&alive);
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                            alive.store(false, Ordering::SeqCst);
                        });
                        true
                    })
                },
                ..FakeProcess::default()
            })),
        });
        probes.refresh().await;
        assert_eq!(
            probes
                .stop(Vendor::Codex, "thread-a", &named(4242), false)
                .await,
            None
        );
        assert_eq!(*asked.lock().unwrap(), vec![4242]);
    }

    /// **new** — the Codex desktop app: one `app-server` holds every open thread's lock. Ending it
    /// to free one conversation ends all of them, so the stop is refused and says why.
    #[tokio::test]
    async fn refuses_to_stop_a_process_that_holds_other_conversations_too() {
        let dir = locks(&["a.lock", "b.lock", "c.lock"]);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = CodexLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                holders: Box::new(|_| Some(vec![7])),
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        probes.refresh().await;
        let refusal = probes
            .stop(Vendor::Codex, "a", &named(7), false)
            .await
            .expect("a refusal")
            .message;
        assert!(refusal.contains("2 other codex conversations"), "{refusal}");
        assert!(
            stopped.lock().unwrap().is_empty(),
            "it signalled a process it had just decided holds other conversations"
        );
    }

    /// **new** — the same process moved on to another thread between the snapshot and the stop
    /// (an interactive `codex` after `/new`). The conversation the reader asked about is free, and
    /// the pid now holds a *different* one, so signalling it would end the wrong conversation.
    /// The stop reports success and signals nothing.
    #[tokio::test]
    async fn does_not_signal_a_pid_that_has_moved_on_to_another_thread() {
        let dir = locks(&["thread-a.lock"]);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = CodexLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                holders: Box::new(|_| Some(vec![4242])),
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        probes.refresh().await;
        let occupant = probes
            .occupant_of(Vendor::Codex, "thread-a")
            .expect("occupant");
        assert_eq!(occupant.pid, Some(4242));

        // Between the snapshot and the click: A released, B taken, same pid.
        std::fs::remove_file(dir.join("thread-a.lock")).unwrap();
        dir.write("thread-b.lock", "");

        assert_eq!(
            probes
                .stop(Vendor::Codex, "thread-a", &occupant, false)
                .await,
            None
        );
        assert!(
            stopped.lock().unwrap().is_empty(),
            "it signalled a process that no longer holds the conversation it was asked about"
        );
        // ...and B is still B's: the pid is reported as its occupant, untouched.
        assert_eq!(
            probes.occupant_of(Vendor::Codex, "thread-b").map(|o| o.pid),
            Some(Some(4242))
        );
    }

    /// **new** — a lock directory that cannot be read at stop time is *no answer*, and is refused.
    /// Reading it as "released" would report a take-over as successful on the strength of a read
    /// that failed, and the awakening would proceed to a second writer.
    #[tokio::test]
    async fn refuses_when_the_lock_directory_cannot_be_read_at_stop_time() {
        let dir = locks(&["thread-a.lock"]);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = CodexLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                holders: Box::new(|_| Some(vec![4242])),
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        probes.refresh().await;
        let occupant = probes
            .occupant_of(Vendor::Codex, "thread-a")
            .expect("occupant");

        std::fs::remove_dir_all(dir.path()).unwrap();

        let refusal = probes
            .stop(Vendor::Codex, "thread-a", &occupant, false)
            .await
            .expect("a refusal")
            .message;
        assert!(refusal.contains("could not read"), "{refusal}");
        assert!(stopped.lock().unwrap().is_empty());
    }

    /// **new** — the occupant is from an old snapshot; the lock it named is gone. Nothing to do.
    #[tokio::test]
    async fn reports_success_without_signalling_when_the_lock_is_already_released() {
        let dir = locks(&[]);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let probes = CodexLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                stop: {
                    let stopped = Arc::clone(&stopped);
                    Box::new(move |pid| {
                        stopped.lock().unwrap().push(pid);
                        true
                    })
                },
                ..FakeProcess::default()
            }),
        );
        assert_eq!(
            probes
                .stop(Vendor::Codex, "thread-a", &named(4242), false)
                .await,
            None
        );
        assert!(stopped.lock().unwrap().is_empty());
    }

    /// **new** — the Codex probe has its own change detector rather than sharing
    /// `sameSnapshot`, and nothing in the TypeScript exercises it.
    #[tokio::test]
    async fn refresh_reports_change_only_when_the_lock_set_moved() {
        let dir = locks(&["a.lock"]);
        let probes = CodexLiveness::with_dir(dir.path(), probe(FakeProcess::default()));
        assert!(probes.refresh().await);
        assert!(!probes.refresh().await);
        dir.write("b.lock", "");
        assert!(probes.refresh().await);
        std::fs::remove_file(dir.join("a.lock")).unwrap();
        std::fs::write(dir.join("c.lock"), "").unwrap();
        assert!(
            probes.refresh().await,
            "same size, different members, still a change"
        );
    }

    /// **new** — the holder is part of the answer. The same lock set with a holder that became
    /// nameable is a change the client has to hear about, or it goes on saying "cannot tell".
    #[tokio::test]
    async fn refresh_reports_change_when_a_holder_becomes_nameable() {
        let dir = locks(&["a.lock"]);
        let answer: Arc<Mutex<Option<Vec<i64>>>> = Arc::new(Mutex::new(None));
        let probes = CodexLiveness::with_dir(
            dir.path(),
            probe(FakeProcess {
                holders: {
                    let answer = Arc::clone(&answer);
                    Box::new(move |_| answer.lock().unwrap().clone())
                },
                ..FakeProcess::default()
            }),
        );
        assert!(probes.refresh().await);
        assert!(!probes.refresh().await);
        *answer.lock().unwrap() = Some(vec![99]);
        assert!(probes.refresh().await, "a pid appearing is a change");
        assert!(!probes.refresh().await);
    }

    /// The real probe, on a file this very process holds open. Skipped only where the platform's
    /// answer is a child process that may not exist (`lsof` on macOS).
    #[cfg(any(windows, target_os = "linux"))]
    #[tokio::test]
    async fn the_real_probe_names_this_process_as_the_holder_of_a_file_it_has_open() {
        let dir = locks(&[]);
        let path = dir.join("held.lock");
        let held = std::fs::File::create(&path).unwrap();
        let holders = DefaultProcessProbe::new()
            .holders_of(&path)
            .await
            .expect("the OS answered");
        assert_eq!(holders, vec![i64::from(std::process::id())]);
        drop(held);
        let after = DefaultProcessProbe::new()
            .holders_of(&path)
            .await
            .expect("the OS answered");
        assert_eq!(after, Vec::<i64>::new(), "released, so nobody holds it");
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[tokio::test]
    async fn the_real_batch_probe_distinguishes_all_idle_and_mixed_held_locks() {
        let dir = locks(&[
            "stale-a.lock",
            "stale-b.lock",
            "stale-c.lock",
            "stale-d.lock",
            "stale-e.lock",
        ]);
        let stale: Vec<std::path::PathBuf> =
            ["stale-a", "stale-b", "stale-c", "stale-d", "stale-e"]
                .iter()
                .map(|name| dir.join(format!("{name}.lock")))
                .collect();
        let probe = DefaultProcessProbe::new();
        let idle = probe.holders_of_batch(&stale).await;
        assert_eq!(idle, vec![Some(Vec::new()); stale.len()]);

        let active_path = dir.join("active.lock");
        let held = std::fs::File::create(&active_path).unwrap();
        let mut mixed = stale.clone();
        mixed.insert(2, active_path);
        let answers = probe.holders_of_batch(&mixed).await;
        assert_eq!(answers.len(), mixed.len());
        assert_eq!(answers[2], Some(vec![i64::from(std::process::id())]));
        for (idx, answer) in answers.iter().enumerate() {
            if idx != 2 {
                assert_eq!(
                    *answer,
                    Some(Vec::new()),
                    "stale index {idx} must stay unheld"
                );
            }
        }
        drop(held);
    }

    #[tokio::test]
    async fn refresh_batches_all_lock_files_into_one_holders_of_batch_call() {
        struct CountingBatchProbe {
            batch_calls: std::sync::atomic::AtomicUsize,
            single_calls: std::sync::atomic::AtomicUsize,
            prepared: std::sync::Mutex<Vec<i64>>,
        }
        #[async_trait::async_trait]
        impl ProcessProbe for CountingBatchProbe {
            fn is_alive(&self, _pid: i64) -> bool {
                true
            }
            fn booted_at_ms(&self) -> i64 {
                0
            }
            async fn start_token_of(&self, _pid: i64) -> Option<String> {
                None
            }
            fn request_stop(&self, _pid: i64) -> bool {
                false
            }
            async fn holders_of(&self, _path: &std::path::Path) -> Option<Vec<i64>> {
                self.single_calls
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Some(vec![])
            }
            async fn holders_of_batch(
                &self,
                paths: &[std::path::PathBuf],
            ) -> Vec<Option<Vec<i64>>> {
                self.batch_calls
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                paths
                    .iter()
                    .map(|p| {
                        let name = p.file_name().unwrap().to_string_lossy();
                        if name == "t-a.lock" || name == "t-b.lock" {
                            Some(vec![4242])
                        } else {
                            Some(vec![])
                        }
                    })
                    .collect()
            }
            async fn prepare_name(&self, pid: i64) {
                self.prepared.lock().unwrap().push(pid);
            }
        }

        let dir = locks(&["t-a.lock", "t-b.lock", "t-c.lock"]);
        let probe = Arc::new(CountingBatchProbe {
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            single_calls: std::sync::atomic::AtomicUsize::new(0),
            prepared: std::sync::Mutex::new(Vec::new()),
        });
        let codex = CodexLiveness::with_dir(dir.path(), probe.clone());
        assert!(codex.refresh().await);
        assert_eq!(
            probe.batch_calls.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(
            probe.single_calls.load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        assert_eq!(
            *probe.prepared.lock().unwrap(),
            vec![4242],
            "duplicate holder pids prepared once"
        );
        assert_eq!(
            codex.occupant_of(Vendor::Codex, "t-a").and_then(|o| o.pid),
            Some(4242)
        );
        assert_eq!(
            codex.occupant_of(Vendor::Codex, "t-b").and_then(|o| o.pid),
            Some(4242)
        );
        assert_eq!(
            codex.occupant_of(Vendor::Codex, "t-c").map(|o| o.kind),
            Some(SessionOccupantKind::Unnamed)
        );
    }
}

mod vendor_dispatch {
    use super::*;

    #[tokio::test]
    async fn routes_each_vendor_to_its_own_probe() {
        let dir = TempDir::new("cadre-vendorlive");
        dir.write("1234.json", r#"{"pid":1234,"sessionId":"sess-a"}"#);
        let dispatch = VendorLiveness::new()
            .with(
                Vendor::Claude,
                Arc::new(ClaudeLiveness::with_dir(
                    dir.path(),
                    probe(FakeProcess::default()),
                )),
            )
            .with(
                Vendor::Codex,
                Arc::new(CodexLiveness::with_dir(
                    std::env::temp_dir().join("cadre-no-locks-1a2b"),
                    probe(FakeProcess::default()),
                )),
            );
        dispatch.refresh().await;
        assert_eq!(
            dispatch
                .occupant_of(Vendor::Claude, "sess-a")
                .map(|o| o.kind),
            Some(SessionOccupantKind::Process)
        );
        assert_eq!(dispatch.occupant_of(Vendor::Codex, "sess-a"), None);
    }

    #[tokio::test]
    async fn reports_nothing_for_a_vendor_it_has_no_probe_for() {
        let dispatch = VendorLiveness::new();
        assert_eq!(dispatch.occupant_of(Vendor::Claude, "anything"), None);
    }

    /// **new** — `Promise.all(...).some(Boolean)`: one probe reporting a change is a change,
    /// and a dispatcher that short-circuited on the first `false` would drop it.
    #[tokio::test]
    async fn one_probe_reporting_a_change_makes_the_dispatch_report_one() {
        struct Fixed(bool, Arc<AtomicUsize>);
        #[async_trait::async_trait]
        impl LivenessProbe for Fixed {
            fn occupant_of(&self, _: Vendor, _: &str) -> Option<SessionOccupant> {
                None
            }
            async fn refresh(&self) -> bool {
                self.1.fetch_add(1, Ordering::SeqCst);
                self.0
            }
            async fn stop(
                &self,
                _: Vendor,
                _: &str,
                _: &SessionOccupant,
                _: bool,
            ) -> Option<StopRefusal> {
                None
            }
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let dispatch = VendorLiveness::new()
            .with(Vendor::Claude, Arc::new(Fixed(false, Arc::clone(&calls))))
            .with(Vendor::Codex, Arc::new(Fixed(true, Arc::clone(&calls))));
        assert!(dispatch.refresh().await);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "every probe is refreshed, not just until one answers"
        );
    }

    #[tokio::test]
    async fn refuses_to_stop_a_vendor_it_cannot_reach() {
        let dispatch = VendorLiveness::new();
        let refusal = dispatch
            .stop(
                Vendor::Codex,
                "anything",
                &SessionOccupant {
                    kind: SessionOccupantKind::Unnamed,
                    pid: None,
                    proc_start: None,
                    cwd: None,
                    process_name: None,
                    detail: None,
                },
                false,
            )
            .await
            .expect("a refusal")
            .message;
        assert_eq!(refusal, "this daemon cannot stop a codex process");
    }
}
