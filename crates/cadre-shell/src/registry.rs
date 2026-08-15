//! The crash case: shells whose daemon died without closing them. Port of
//! `packages/daemon/src/shell/registry.ts`.
//!
//! The contract is that **all shells die with `cadred`**, and [`crate::ShellManager::stop_all`]
//! keeps it on every ordinary exit. It cannot keep it on a `SIGKILL`, a power cut or a crash, and
//! the pty master going away does not kill the child on either platform — so without a record on
//! disk a crashed daemon leaves a `cmd.exe` or a `bash` running for every panel that was open, with
//! no one able to name them.
//!
//! This is that record, and it is deliberately the smallest one that can be acted on safely.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

/// One shell a previous daemon started.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellProcessRecord {
    #[serde(rename = "terminalId")]
    pub terminal_id: String,
    pub pid: u32,
    /// The program launched, checked against the live process before anything is killed.
    pub image: String,
    /// Epoch ms of the machine's boot when this was written. See [`ShellProcessRegistry::reconcile`].
    #[serde(rename = "bootedAt", default)]
    pub booted_at: i64,
    #[serde(rename = "startedAt")]
    pub started_at: String,
}

/// Read the record file. Aliased so the struct below reads as a list of probes rather than as a
/// list of function types.
pub type ReadFile = Arc<dyn Fn(&Path) -> std::io::Result<String> + Send + Sync>;
pub type WriteFile = Arc<dyn Fn(&Path, &str) -> std::io::Result<()> + Send + Sync>;
pub type ImageProbe = Arc<dyn Fn(u32, &str) -> bool + Send + Sync>;

/// The probes [`ShellProcessRegistry`] performs against the real machine, each injectable because
/// each of them is a place a test would otherwise have to create a process to exercise.
#[derive(Clone)]
pub struct ShellProcessRegistryDeps {
    pub read_file: ReadFile,
    pub write_file: WriteFile,
    pub is_alive: Arc<dyn Fn(u32) -> bool + Send + Sync>,
    /// Does the live process with this pid look like the shell we recorded? See [`image_matches`].
    pub matches_image: ImageProbe,
    pub kill: Arc<dyn Fn(u32) + Send + Sync>,
    pub booted_at: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl std::fmt::Debug for ShellProcessRegistryDeps {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShellProcessRegistryDeps").finish_non_exhaustive()
    }
}

impl Default for ShellProcessRegistryDeps {
    fn default() -> Self {
        Self {
            read_file: Arc::new(|path| std::fs::read_to_string(path)),
            write_file: Arc::new(|path, contents| {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(path, contents)
            }),
            is_alive: Arc::new(default_is_alive),
            matches_image: Arc::new(image_matches),
            // SIGKILL, forced. This runs at startup against a process from a *previous* boot of
            // this daemon: there is nobody left to be polite on behalf of, and the escalation timer
            // that makes a graceful kill honest belongs to a live `ShellHandle`.
            kill: Arc::new(|pid| cadre_adapter::pty::kill_process_tree(pid, true)),
            booted_at: Arc::new(default_booted_at),
        }
    }
}

/// Is a process with this pid running?
///
/// **`EPERM` means yes**, and that is the case that matters: a pid owned by somebody else exists,
/// which is exactly when killing it would be wrong and when [`image_matches`] is about to say so.
///
/// Windows has no `kill(pid, 0)`. `tasklist` is the same probe [`image_matches`] already runs, so
/// liveness there is folded into it: a pid with no `tasklist` row is not alive, and one with a row
/// whose image differs is alive but not ours. Splitting them would be two subprocesses to answer
/// one question.
///
/// # The measured trap in that, which this port fell into once
///
/// `tasklist` **exits 0 and writes to stdout** when nothing matches. Measured
/// (`examples/tasklist-probe.rs`, re-runnable):
///
/// | pid | exit | stdout |
/// |---|---|---|
/// | `4` (live) | 0 | `"System","4","Services","0","22,740 K"` |
/// | `999999` (dead) | 0 | `INFO: No tasks are running which match the specified criteria.` |
///
/// So neither the status nor "is stdout empty" distinguishes a hit from a miss, and a parser that
/// treats every non-blank line as an image name reports **every pid alive, forever** — which made
/// `reconcile` willing to kill an arbitrary reused pid and made two live tests assert nothing. That
/// is why [`csv_images`] requires the leading quote of a real CSV record rather than trimming and
/// hoping.
#[must_use]
pub fn default_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if cfg!(windows) {
        return !tasklist_images(pid).is_empty();
    }
    // `kill -0` rather than `libc::kill`: this crate links no libc, for the same reason
    // `cadre_adapter::kill_process_tree` shells out. One `fork` at startup per recorded shell.
    std::process::Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Epoch ms of the machine's last boot.
///
/// Same derivation as the TypeScript's `Date.now() - os.uptime() * 1000`, read from `/proc/uptime`
/// where it exists and from `GetTickCount64` — via `net statistics` — where it does not. Both drift
/// by about a second and every comparison against it has a far wider margin than that.
///
/// A failure answers *now*, which makes the reboot gate refuse rather than admit: a record from a
/// previous boot differs from "now" by far more than the tolerance, so an unreadable clock reaps
/// nothing instead of reaping something arbitrary.
#[must_use]
pub fn default_booted_at() -> i64 {
    let now = chrono::Utc::now().timestamp_millis();
    #[cfg(unix)]
    if let Ok(text) = std::fs::read_to_string("/proc/uptime") {
        if let Some(seconds) = text.split_whitespace().next().and_then(|s| s.parse::<f64>().ok()) {
            #[allow(clippy::cast_possible_truncation)]
            return now - (seconds * 1000.0) as i64;
        }
    }
    #[cfg(windows)]
    {
        // `wmic` is deprecated and absent on recent Windows 11 images, so the uptime comes from
        // the same place the OS reports it to a user: `net statistics workstation` prints
        // "Statistics since <local time>", which is the boot time of the Workstation service.
        if let Ok(out) = std::process::Command::new("net")
            .args(["statistics", "workstation"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
        {
            if let Some(at) = parse_net_statistics_since(&String::from_utf8_lossy(&out.stdout)) {
                return at;
            }
        }
    }
    now
}

/// Pull the boot instant out of `net statistics workstation`'s first informative line.
///
/// Separated from the command so it can be tested without a machine that has been up for a known
/// time. The locale problem is real and is answered by *not* parsing: on a machine whose date
/// format this does not recognise the answer is `None`, the caller falls back to "now", and the
/// reboot gate reaps nothing — the same fail-closed direction as an unreadable clock.
#[cfg(windows)]
fn parse_net_statistics_since(text: &str) -> Option<i64> {
    let line = text.lines().find(|l| l.trim_start().starts_with("Statistics since"))?;
    let stamp = line.trim_start().trim_start_matches("Statistics since").trim();
    for format in ["%m/%d/%Y %I:%M:%S %p", "%d/%m/%Y %H:%M:%S", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(stamp, format) {
            return Some(naive.and_utc().timestamp_millis());
        }
    }
    None
}

/// Does the process now holding this pid look like the shell that was recorded?
///
/// **The guard that makes startup cleanup safe to perform rather than merely to log.** Pids are
/// reused; a record naming pid 4242 may, after a crash, name somebody's editor. This drives a
/// **kill**, so a second cheap check is worth a subprocess at startup: the image name. It does not
/// make reuse impossible — two `cmd.exe` are indistinguishable this way — but it removes every
/// collision with a process that is not a shell at all, which is the population that matters.
///
/// Failure is "does not match": a probe that could not run must not authorize a kill.
///
/// **Compared exactly, never as a substring**, and that is not pedantry: a recorded `/bin/sh` is a
/// substring of `ssh`, of `zsh`, and of `bash`, so a substring test would authorize killing an SSH
/// session that happened to inherit the pid. The comparison is on the *basename* — the recorded
/// value may be an absolute path (`C:\Windows\System32\cmd.exe`) while the probe reports a bare
/// image name.
///
/// **What this still cannot rule out**, stated rather than implied: a pid reused *within one boot*
/// by a process with the same image — a second `cmd.exe` inheriting the number. Removing that needs
/// a durable OS-level ownership marker (a job object on Windows, a cgroup on Linux), which is a
/// larger mechanism than the leak it would close.
#[must_use]
pub fn image_matches(pid: u32, image: &str) -> bool {
    let wanted = basename_of(image).to_lowercase();
    if wanted.is_empty() {
        return false;
    }
    let reported = if cfg!(windows) { tasklist_images(pid) } else { ps_images(pid) };
    reported.contains(&wanted)
}

#[cfg(windows)]
fn tasklist_images(pid: u32) -> Vec<String> {
    // `/NH /FO CSV` answers `"cmd.exe","4242",…`, so the image is the first quoted field. Parsed
    // rather than searched: searching is what makes `sh` match `ssh`.
    let Ok(out) = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    csv_images(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(not(windows))]
fn tasklist_images(_pid: u32) -> Vec<String> {
    Vec::new()
}

#[cfg(not(windows))]
fn ps_images(pid: u32) -> Vec<String> {
    let Ok(out) = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    plain_images(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(windows)]
fn ps_images(_pid: u32) -> Vec<String> {
    Vec::new()
}

/// Image names from `tasklist /NH /FO CSV`: the first quoted field of each **CSV record**.
///
/// A line without a leading quote is not a record — it is `INFO: No tasks are running…`, or
/// `ERROR: …`, both of which `tasklist` writes to stdout and exits 0 for. Requiring the quote is
/// what makes "no rows" mean "no such process". See [`default_is_alive`] for the measurement.
fn csv_images(out: &str) -> Vec<String> {
    out.lines()
        .filter_map(|line| line.trim().strip_prefix('"'))
        .map(|rest| basename_of(rest.split('"').next().unwrap_or("")).to_lowercase())
        .filter(|name| !name.is_empty())
        .collect()
}

/// Image names from `ps -p <pid> -o comm=`: one bare name (or path) per line, and nothing at all
/// when the pid is gone. Parsed rather than searched, because searching is what makes `sh` match
/// `ssh`.
// Compiled on Windows too, where only its test calls it: the POSIX parser is what pins "an image
// name is compared exactly, never as a substring", and a `#[cfg(unix)]` would make that assertion
// unrunnable on the machine this suite is developed on.
#[cfg_attr(windows, allow(dead_code))]
fn plain_images(out: &str) -> Vec<String> {
    out.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| basename_of(line).to_lowercase())
        .collect()
}

fn basename_of(image: &str) -> &str {
    image.rsplit(['\\', '/']).next().unwrap_or("")
}

/// How far apart two `booted_at` readings may be and still describe the same boot.
///
/// A minute. Both readings are `now - uptime`, and the drift between two of them is the difference
/// in how the two runtimes round a clock — a second at most. A wider tolerance would start to admit
/// a *short* reboot; a narrower one would reject two honest readings.
pub const BOOT_TOLERANCE_MS: i64 = 60_000;

/// The on-disk record of which shells this daemon owns.
#[derive(Debug)]
pub struct ShellProcessRegistry {
    path: PathBuf,
    records: Mutex<BTreeMap<String, ShellProcessRecord>>,
    deps: ShellProcessRegistryDeps,
}

impl ShellProcessRegistry {
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self::with_deps(path, ShellProcessRegistryDeps::default())
    }

    #[must_use]
    pub fn with_deps(path: impl Into<PathBuf>, deps: ShellProcessRegistryDeps) -> Self {
        Self { path: path.into(), records: Mutex::new(BTreeMap::new()), deps }
    }

    /// Record a shell this daemon has just started.
    pub fn add(&self, terminal_id: &str, pid: u32, image: &str, started_at: &str) {
        let record = ShellProcessRecord {
            terminal_id: terminal_id.to_string(),
            pid,
            image: image.to_string(),
            booted_at: (self.deps.booted_at)(),
            started_at: started_at.to_string(),
        };
        self.records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(terminal_id.to_string(), record);
        self.persist();
    }

    pub fn remove(&self, terminal_id: &str) {
        let removed = self
            .records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(terminal_id)
            .is_some();
        if removed {
            self.persist();
        }
    }

    /// Kill whatever a previous daemon left running, and return what was killed.
    ///
    /// Three gates, each removing a different way this could kill the wrong thing:
    ///
    /// - **The machine must not have rebooted.** Nothing survives a reboot, so a record written
    ///   before one names a pid that is certainly somebody else's. [`BOOT_TOLERANCE_MS`] absorbs
    ///   the drift in both readings.
    /// - **The pid must be alive**, or there is nothing to do.
    /// - **The image must match**, which is what stops a reused pid being killed. See
    ///   [`image_matches`].
    ///
    /// Never fails: a metadata read must not stop a daemon from serving. The file is rewritten
    /// afterwards either way, so a record that could not be acted on is not retried forever.
    pub fn reconcile(&self) -> Vec<ShellProcessRecord> {
        let Ok(text) = (self.deps.read_file)(&self.path) else {
            return Vec::new();
        };
        let stored: Vec<ShellProcessRecord> =
            serde_json::from_str(&text).unwrap_or_else(|_| Vec::new());
        let booted_at = (self.deps.booted_at)();
        let mut killed = Vec::new();
        for record in stored {
            if (record.booted_at - booted_at).abs() > BOOT_TOLERANCE_MS {
                continue;
            }
            if !(self.deps.is_alive)(record.pid) {
                continue;
            }
            if !(self.deps.matches_image)(record.pid, &record.image) {
                continue;
            }
            (self.deps.kill)(record.pid);
            killed.push(record);
        }
        self.persist();
        killed
    }

    fn persist(&self) {
        let snapshot: Vec<ShellProcessRecord> = self
            .records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        let Ok(text) = serde_json::to_string(&snapshot) else { return };
        // A daemon that cannot write this still runs terminals correctly; what it loses is the
        // ability to clean up after a crash. Failing the open instead would trade a rare leak for a
        // common outage.
        let _ = (self.deps.write_file)(&self.path, &text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    struct Harness {
        registry: ShellProcessRegistry,
        file: Arc<Mutex<Option<String>>>,
        killed: Arc<Mutex<Vec<u32>>>,
    }

    fn harness(
        alive: bool,
        image_ok: bool,
        booted_at: Arc<AtomicI64>,
        seed: Option<&str>,
    ) -> Harness {
        let file = Arc::new(Mutex::new(seed.map(str::to_string)));
        let killed = Arc::new(Mutex::new(Vec::new()));
        let read = Arc::clone(&file);
        let write = Arc::clone(&file);
        let record_kill = Arc::clone(&killed);
        let deps = ShellProcessRegistryDeps {
            read_file: Arc::new(move |_| {
                read.lock()
                    .unwrap()
                    .clone()
                    .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))
            }),
            write_file: Arc::new(move |_, contents| {
                *write.lock().unwrap() = Some(contents.to_string());
                Ok(())
            }),
            is_alive: Arc::new(move |_| alive),
            matches_image: Arc::new(move |_, _| image_ok),
            kill: Arc::new(move |pid| record_kill.lock().unwrap().push(pid)),
            booted_at: Arc::new(move || booted_at.load(Ordering::SeqCst)),
        };
        Harness {
            registry: ShellProcessRegistry::with_deps(PathBuf::from("shells.json"), deps),
            file,
            killed,
        }
    }

    fn stored(booted_at: i64) -> String {
        serde_json::to_string(&vec![ShellProcessRecord {
            terminal_id: "t1".to_string(),
            pid: 4242,
            image: r"C:\Windows\System32\cmd.exe".to_string(),
            booted_at,
            started_at: "2026-08-15T00:00:00.000Z".to_string(),
        }])
        .unwrap()
    }

    #[test]
    fn an_orphan_from_this_boot_that_is_alive_and_matches_is_killed() {
        let boot = Arc::new(AtomicI64::new(1_000_000));
        let h = harness(true, true, Arc::clone(&boot), Some(&stored(1_000_000)));
        let killed = h.registry.reconcile();
        assert_eq!(killed.len(), 1);
        assert_eq!(*h.killed.lock().unwrap(), vec![4242]);
    }

    #[test]
    fn a_record_from_before_a_reboot_is_never_acted_on() {
        // Nothing survives a reboot, so the pid is certainly somebody else's now.
        let boot = Arc::new(AtomicI64::new(9_000_000));
        let h = harness(true, true, Arc::clone(&boot), Some(&stored(1_000_000)));
        assert!(h.registry.reconcile().is_empty());
        assert!(h.killed.lock().unwrap().is_empty(), "a pre-reboot pid was killed");
    }

    #[test]
    fn a_minute_of_clock_drift_is_still_the_same_boot() {
        // Two `now - uptime` readings differ by how each runtime rounds. Rejecting them would make
        // the reaper do nothing on every start, which is the failure that looks like success.
        let boot = Arc::new(AtomicI64::new(1_000_000 + BOOT_TOLERANCE_MS - 1));
        let h = harness(true, true, Arc::clone(&boot), Some(&stored(1_000_000)));
        assert_eq!(h.registry.reconcile().len(), 1);

        let past = Arc::new(AtomicI64::new(1_000_000 + BOOT_TOLERANCE_MS + 1));
        let h = harness(true, true, past, Some(&stored(1_000_000)));
        assert!(h.registry.reconcile().is_empty());
    }

    #[test]
    fn a_reused_pid_running_something_else_is_left_alone() {
        // The guard that makes this safe to perform rather than merely to log.
        let boot = Arc::new(AtomicI64::new(1_000_000));
        let h = harness(true, false, boot, Some(&stored(1_000_000)));
        assert!(h.registry.reconcile().is_empty());
        assert!(h.killed.lock().unwrap().is_empty(), "somebody else's process was killed");
    }

    #[test]
    fn a_dead_pid_is_not_killed_and_a_missing_or_corrupt_file_is_not_an_error() {
        let boot = Arc::new(AtomicI64::new(1_000_000));
        let h = harness(false, true, Arc::clone(&boot), Some(&stored(1_000_000)));
        assert!(h.registry.reconcile().is_empty());

        let missing = harness(true, true, Arc::clone(&boot), None);
        assert!(missing.registry.reconcile().is_empty());

        let corrupt = harness(true, true, boot, Some("{not json"));
        assert!(corrupt.registry.reconcile().is_empty());
    }

    #[test]
    fn reconcile_rewrites_the_file_so_a_record_it_could_not_act_on_is_not_retried_forever() {
        let boot = Arc::new(AtomicI64::new(9_000_000));
        let h = harness(true, true, boot, Some(&stored(1_000_000)));
        h.registry.reconcile();
        assert_eq!(h.file.lock().unwrap().as_deref(), Some("[]"));
    }

    #[test]
    fn add_and_remove_round_trip_through_the_file() {
        let boot = Arc::new(AtomicI64::new(1_000_000));
        let h = harness(true, true, boot, None);
        h.registry.add("t1", 4242, "cmd.exe", "2026-08-15T00:00:00.000Z");
        let written = h.file.lock().unwrap().clone().expect("add must persist");
        let parsed: Vec<ShellProcessRecord> = serde_json::from_str(&written).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].booted_at, 1_000_000, "the boot stamp is taken at add time");
        h.registry.remove("t1");
        assert_eq!(h.file.lock().unwrap().as_deref(), Some("[]"));
        // Removing what is not there must not rewrite the file — an idempotent close happens on
        // every ordinary path and a write per call would be a write per keystroke of panel churn.
        *h.file.lock().unwrap() = Some("sentinel".to_string());
        h.registry.remove("t1");
        assert_eq!(h.file.lock().unwrap().as_deref(), Some("sentinel"));
    }

    #[test]
    fn an_image_name_is_compared_exactly_and_never_as_a_substring() {
        // `/bin/sh` is a substring of `ssh`, `zsh` and `bash`. A substring test would authorize
        // killing an SSH session that inherited the pid.
        assert_eq!(plain_images("ssh\n"), vec!["ssh".to_string()]);
        assert_eq!(plain_images("/usr/bin/zsh\n"), vec!["zsh".to_string()]);
        assert_eq!(
            csv_images("\"cmd.exe\",\"4242\",\"Console\",\"1\",\"5,000 K\"\r\n"),
            vec!["cmd.exe".to_string()]
        );
        assert_eq!(basename_of(r"C:\Windows\System32\cmd.exe"), "cmd.exe");
        assert_eq!(basename_of("/bin/sh"), "sh");
    }

    #[test]
    fn a_tasklist_miss_yields_no_rows_at_all_because_liveness_is_read_from_emptiness() {
        // **This assertion replaces one that was a false green.** The first version only checked
        // that the INFO line did not end in `.exe`, which it does not — while `default_is_alive`
        // asks whether the list is *empty*. Under the weaker assertion every dead pid on Windows
        // read as alive, `reconcile` would kill whatever now holds the number, and two live tests
        // asserted nothing at all. Measured with `examples/tasklist-probe.rs`: exit 0, stdout as
        // below.
        assert!(
            csv_images("INFO: No tasks are running which match the specified criteria.\r\n")
                .is_empty(),
            "a miss must produce no rows, or every dead pid reads as alive"
        );
        assert!(csv_images("ERROR: The search filter cannot be recognized.\r\n").is_empty());
        assert!(csv_images("").is_empty());
        // …and a real row still parses, or the fix would have made every pid read as dead.
        assert_eq!(csv_images("\"System\",\"4\",\"Services\",\"0\",\"22,740 K\"\r\n").len(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn the_windows_liveness_probe_answers_yes_for_this_process_and_no_for_a_pid_that_cannot_exist() {
        // The end-to-end form of the assertion above, against the real `tasklist` on this machine.
        assert!(default_is_alive(std::process::id()), "this process is not running?");
        assert!(!default_is_alive(999_999), "a nonexistent pid read as alive");
        assert!(!default_is_alive(0));
    }

    #[test]
    fn an_empty_recorded_image_never_matches() {
        // A probe that cannot say must not authorize a kill.
        assert!(!image_matches(u32::MAX, ""));
    }

    #[cfg(windows)]
    #[test]
    fn the_boot_time_parser_reads_the_format_this_machine_actually_prints() {
        let sample = "Workstation Statistics for \\\\HOST\r\n\r\n\
                      Statistics since 8/14/2026 9:15:03 AM\r\n\r\n\
                      Bytes received                     0\r\n";
        let at = parse_net_statistics_since(sample).expect("the US format must parse");
        assert_eq!(
            chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc3339(),
            "2026-08-14T09:15:03+00:00"
        );
        // An unrecognised locale answers None, which makes the caller fall back to "now" and the
        // reboot gate reap nothing. Fail-closed, not fail-arbitrary.
        assert!(parse_net_statistics_since("Statistics since 14. August 2026 09:15").is_none());
        assert!(parse_net_statistics_since("no such line").is_none());
    }
}
