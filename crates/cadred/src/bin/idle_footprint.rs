//! Measure an idle `cadred`'s private memory, from outside the process.
//!
//! ```text
//! cargo build --release -p cadre-cli
//! cargo run --release -p cadred --bin idle_footprint
//! ```
//!
//! The daemon it measures is the `cadre` binary running `cadre up`, because after the CLI port
//! there is no separate `cadred` executable — the daemon is a library this sampler's sibling
//! binary composes. The measurement is unchanged in kind: the same `start_daemon`, in a process of
//! its own, weighed from outside.
//!
//! # Why this exists
//!
//! `docs/superpowers/specs/2026-08-06-rust-engine-port-evaluation.md` §3.4 measured the Node daemon
//! at **~129–135 MB** (once eager mirror indexing was fixed, which it since has been) and
//! *estimated* Rust at **15–40 MB**, explicitly at "low-medium confidence, not measured for this
//! workload". `cadre-daemon-support`'s `mirror_footprint` example then measured **discovery alone**
//! at +1.1 MB over a 6.4 MB baseline and was careful to say what that was not: "This measures
//! discovery, not a daemon… T1's `< 150 MB for cadre up` is a whole-process target and only the
//! composition root can be weighed against it." This program is that weighing.
//!
//! # The counter, named
//!
//! **`PROCESS_MEMORY_COUNTERS_EX.PrivateUsage`** via `GetProcessMemoryInfo`.
//!
//! Its name has to be said precisely, because "private working set" is a *third* quantity and this
//! is not it. `PrivateUsage` is **private committed bytes** — Task Manager's "Commit size", and
//! `Get-Process`'s `PrivateMemorySize64` — i.e. everything this process has committed that is not
//! shared, resident or not. `WorkingSetSize` is what is *resident*, including shared pages
//! (mapped DLLs), which is why it is the larger number here. Task Manager's "Memory (private
//! working set)" column is the intersection of the two — resident **and** private — and there is no
//! `PROCESS_MEMORY_COUNTERS` field for it at all; it comes from `QueryWorkingSetEx` page by page.
//!
//! Both counters that *are* available are printed, so a reader can see the gap rather than having
//! to trust which one was chosen, and the summary line names its counter. `PagefileUsage` is
//! printed too: it and `PrivateUsage` differing is the signal that something was being paged while
//! the sample was taken.
//!
//! Measured **from outside** deliberately. A process reporting its own footprint has to run the
//! reporting code, which allocates, on the thread whose allocation is being measured; more
//! importantly it could only report at moments it chose. A sampler that opens a handle sees the
//! same counters the OS shows any observer, at moments the daemon does not control.
//!
//! # What is running while it is measured
//!
//! Printed by the program, so the number can never be quoted without its conditions: the state dir,
//! whether mirror discovery is on, the corpus it swept, and whether a relay binding was configured.

use std::io::BufRead as _;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// Long enough to cover at least two 15 s mirror rescan sweeps plus the cold one.
const OBSERVE: Duration = Duration::from_secs(45);
const SAMPLE_EVERY: Duration = Duration::from_secs(3);

fn main() {
    let exe = std::env::args()
        .nth(1)
        .map_or_else(default_daemon_path, PathBuf::from);
    if !exe.exists() {
        eprintln!(
            "no cadre at {}. Build it first:\n    cargo build --release -p cadre-cli",
            exe.display()
        );
        std::process::exit(2);
    }

    // A temp `CADRE_CONFIG_DIR`, not the real `~/.cadre`. Two reasons, and both would otherwise
    // make the number wrong rather than merely impolite: this machine's real state dir may hold a
    // relay binding, which would start an uplink and measure a *different daemon*; and taking the
    // real lock would refuse to start if the developer's own daemon were running.
    let state_dir = std::env::temp_dir().join(format!("cadred-footprint-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&state_dir);
    std::fs::create_dir_all(&state_dir).expect("state dir");

    let home = home_dir();
    let claude_root = home.join(".claude").join("projects");
    let codex_root = home.join(".codex").join("sessions");
    let (claude_files, claude_bytes) = corpus(&claude_root);
    let (codex_files, codex_bytes) = corpus(&codex_root);

    println!("binary   : {}", exe.display());
    println!(
        "state dir: {} (empty: no bindings, no projects)",
        state_dir.display()
    );
    println!(
        "corpus   : {claude_files} files / {:.2} GB under {}",
        claude_bytes as f64 / 1e9,
        claude_root.display()
    );
    println!(
        "           {codex_files} files / {:.2} GB under {}",
        codex_bytes as f64 / 1e9,
        codex_root.display()
    );
    println!("mirror   : ON (the default; `--no-mirror` is not passed)");
    println!("sessions : 0");
    println!();

    let mut child = cadre_process::command(&exe)
        // Port 0: never contend with a daemon the developer is already running.
        .args(["up", "--port", "0"])
        .env("CADRE_CONFIG_DIR", &state_dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .spawn()
        .expect("spawn cadre up");

    let stdout = child.stdout.take().expect("stdout");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
        {
            println!("[cadre] {line}");
            let _ = tx.send(line);
        }
    });
    // The daemon prints its URL once the port is answering, so this is "up", not "spawned".
    let Ok(banner) = rx.recv_timeout(Duration::from_secs(30)) else {
        let _ = child.kill();
        eprintln!("cadre up never reported a listening URL");
        std::process::exit(1);
    };
    let url = banner
        .rsplit(' ')
        .next()
        .expect("a url on the banner")
        .to_string();

    // Warm the adapter probes before the clock starts. `AdapterRegistry::advertisement` is what
    // walks `PATH` looking for `claude` and `codex`, and it runs only when something asks — so a
    // daemon nobody had ever spoken to would be measured *before* paying a cost every real daemon
    // pays within its first `daemon.info`. One round trip, then the client disconnects, so the
    // samples below are still of a daemon with zero attached clients.
    let warmed = warm_up(&url);
    println!(
        "probe warm-up (one daemon.info): {}",
        if warmed { "done" } else { "FAILED" }
    );
    // Counted **before** the samples as well as after, because "the daemon was still busy adopting
    // during the window" is otherwise an unanswerable objection to a flat memory trace. Two equal
    // numbers say discovery's cold sweep had already finished.
    let before = count_sessions(&url, &state_dir);
    println!("sessions listed before sampling: {before:?}");

    println!();
    println!("  t(s)   PrivateUsage   WorkingSet   PagefileUsage");
    let started = Instant::now();
    let mut last = Sample::default();
    let mut peak = Sample::default();
    while started.elapsed() < OBSERVE {
        std::thread::sleep(SAMPLE_EVERY);
        let Some(sample) = sample(child.id()) else {
            eprintln!("the process could no longer be sampled (did it exit?)");
            break;
        };
        println!(
            "  {:>4.0}   {:>9.1} MB   {:>7.1} MB   {:>10.1} MB",
            started.elapsed().as_secs_f64(),
            sample.private as f64 / 1e6,
            sample.working_set as f64 / 1e6,
            sample.pagefile as f64 / 1e6,
        );
        if sample.private > peak.private {
            peak = sample;
        }
        last = sample;
    }

    // **The evidence that mirroring was actually on.** A daemon whose discovery silently found
    // nothing would produce a beautiful footprint number that measures a different program. Asking
    // it over its own socket is the only answer that cannot be assumed: `session.list` on a daemon
    // with zero spawned sessions returns exactly the discovered mirrors.
    let mirrors = count_sessions(&url, &state_dir);
    println!();
    match mirrors {
        // `session.list` returns every session summary the daemon holds. Nothing was spawned here,
        // and the only other producer of a summary is mirror discovery — so on *this* daemon the
        // count is the adopted-mirror count. Spelled out because the protocol field does not say so.
        Some(count) => println!(
            "sessions listed after sampling: {count} (nothing was spawned, so every one of them is \
             a discovered mirror)\n\
             — a 0 here would mean discovery found nothing and the number below measures a daemon \
             with mirroring effectively off"
        ),
        None => println!("sessions listed after sampling: UNKNOWN — session.list did not answer"),
    }
    println!(
        "idle private committed bytes (PROCESS_MEMORY_COUNTERS_EX.PrivateUsage, MB = 10^6 B): \
         {:.1} MB (peak over {} s: {:.1} MB)",
        last.private as f64 / 1e6,
        OBSERVE.as_secs(),
        peak.private as f64 / 1e6
    );
    if let Ok(metadata) = std::fs::metadata(&exe) {
        println!(
            "release binary on disk: {:.1} MB",
            metadata.len() as f64 / 1e6
        );
    }

    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&state_dir);
}

/// One `daemon.info`, to force the `PATH` probes an idle daemon defers.
fn warm_up(url: &str) -> bool {
    use std::sync::{Arc, Mutex};
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return false;
    };
    runtime.block_on(async {
        let client = cadre_transport::TransportClient::new(
            url.to_string(),
            cadre_transport::TransportClientOptions {
                connect_timeout_ms: 5_000,
            },
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        let tx = Arc::new(Mutex::new(Some(tx)));
        let _subscription = client.on_event(Arc::new(
            move |event: &cadre_protocol::generated::DaemonEvent| {
                if matches!(
                    event,
                    cadre_protocol::generated::DaemonEvent::DaemonInfoResult(_)
                ) {
                    if let Some(tx) = tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            },
        ));
        if client.connect().await.is_err() {
            return false;
        }
        client.send(&cadre_protocol::generated::ClientCommand::DaemonInfoCmd(
            cadre_protocol::generated::DaemonInfoCmd {
                r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
            },
        ));
        let answered = tokio::time::timeout(Duration::from_secs(20), rx)
            .await
            .is_ok();
        client.close().await;
        answered
    })
}

/// `session.list` over the daemon's own loopback socket.
///
/// A one-shot tokio runtime built *after* the samples are taken, so the client's own allocations
/// are in this process rather than anywhere near the number being reported.
fn count_sessions(url: &str, state_dir: &std::path::Path) -> Option<usize> {
    use std::sync::{Arc, Mutex};
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    runtime.block_on(async {
        let client = cadre_transport::TransportClient::new(
            url.to_string(),
            cadre_transport::TransportClientOptions {
                connect_timeout_ms: 5_000,
            },
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        let tx = Arc::new(Mutex::new(Some(tx)));
        let _subscription = client.on_event(Arc::new(
            move |event: &cadre_protocol::generated::DaemonEvent| {
                if let cadre_protocol::generated::DaemonEvent::SessionListResult(result) = event {
                    if let Some(tx) = tx.lock().unwrap().take() {
                        let _ = tx.send(result.sessions.len());
                    }
                }
            },
        ));
        client.connect().await.ok()?;
        // `session.list` needs the loopback token, which the daemon requires by default (#746), and
        // the token goes only to a listener that proves it is the daemon (#995 §1): this samples a
        // child daemon that can die between samples, leaving its port to whatever binds it next.
        let hello = cadre_protocol::generated::ClientHello {
            r#type: cadre_protocol::generated::ClientHello::TYPE.to_string(),
            user_id: "footprint".to_string(),
            name: "footprint".to_string(),
            protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                cadre_protocol::plugin_roster::all_contribution_kinds(),
            ),
            token: None,
        };
        let credentials = cadred::lock::read_lock_record(state_dir)
            .filter(|record| !record.token.is_empty())
            .map(|record| cadre_transport::LoopbackCredentials {
                token: record.token,
                boot_nonce: Some(record.nonce),
            });
        match credentials {
            Some(credentials) => {
                cadre_transport::present_loopback_token(
                    &client,
                    url,
                    &credentials,
                    hello,
                    cadre_transport::IDENTITY_TIMEOUT_MS,
                )
                .await
                .ok()?;
            }
            None => client.send(&cadre_protocol::generated::ClientCommand::ClientHello(
                hello,
            )),
        }
        client.send(&cadre_protocol::generated::ClientCommand::SessionList(
            cadre_protocol::generated::SessionList {
                r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
            },
        ));
        let count = tokio::time::timeout(Duration::from_secs(10), rx)
            .await
            .ok()?
            .ok();
        client.close().await;
        count
    })
}

#[derive(Clone, Copy, Default)]
struct Sample {
    private: u64,
    working_set: u64,
    pagefile: u64,
}

fn default_daemon_path() -> PathBuf {
    // This binary is built beside `cadre` in the same profile directory, so "the daemon next to
    // me" is the right default and keeps a release sampler from measuring a debug daemon. It is a
    // *sibling package*'s binary now rather than this one's, which cargo does not express as a
    // dependency — hence the existence check above, and the build line it prints.
    let mut path = std::env::current_exe().expect("current exe");
    path.pop();
    path.join(if cfg!(windows) { "cadre.exe" } else { "cadre" })
}

fn home_dir() -> PathBuf {
    if cfg!(windows) {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile);
            }
        }
    }
    std::env::var("HOME").map_or_else(|_| PathBuf::new(), PathBuf::from)
}

fn corpus(root: &std::path::Path) -> (usize, u64) {
    fn walk(dir: &std::path::Path, files: &mut usize, bytes: &mut u64) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                walk(&entry.path(), files, bytes);
            } else if entry.path().extension().is_some_and(|ext| ext == "jsonl") {
                *files += 1;
                *bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    let (mut files, mut bytes) = (0, 0);
    walk(root, &mut files, &mut bytes);
    (files, bytes)
}

#[cfg(windows)]
fn sample(pid: u32) -> Option<Sample> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
    };
    // SAFETY: `OpenProcess` takes scalars; the counters struct is zeroed and its size passed as the
    // API requires; the handle is closed on every path and never escapes. The `_EX` struct is cast
    // to the base one only for the call, which is what the API documents (`cb` selects the shape).
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut counters: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
        counters.cb = u32::try_from(std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>()).unwrap();
        let ok = GetProcessMemoryInfo(
            handle,
            (&raw mut counters).cast::<PROCESS_MEMORY_COUNTERS>(),
            counters.cb,
        );
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        Some(Sample {
            private: counters.PrivateUsage as u64,
            working_set: counters.WorkingSetSize as u64,
            pagefile: counters.PagefileUsage as u64,
        })
    }
}

#[cfg(not(windows))]
fn sample(pid: u32) -> Option<Sample> {
    // Linux's closest equivalents: `VmRSS` is the working set, and `VmData`+`VmStk` is the nearest
    // thing to committed private bytes. macOS has neither file and would need `task_info`; this
    // program says so rather than reporting a fabricated number.
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let field = |name: &str| -> u64 {
        status
            .lines()
            .find(|line| line.starts_with(name))
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|kb| kb.parse::<u64>().ok())
            .map_or(0, |kb| kb * 1024)
    };
    Some(Sample {
        private: field("VmData:") + field("VmStk:"),
        working_set: field("VmRSS:"),
        pagefile: field("VmSwap:"),
    })
}
