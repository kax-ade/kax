//! "Which build of the vendor CLI is this?" — the half of drift detection that dates the
//! assumption.
//!
//! # Why this exists
//!
//! CADRE makes compile-time assumptions about runtime binaries and, until this module, consulted
//! neither `claude --version` nor `codex --version` anywhere. The cost was measured rather than
//! imagined: `codex_app_server`'s correctness comments cite `codex-cli 0.133` while the machine
//! they were written on now runs `0.147`, and three shipped defects live in that gap
//! (`docs/superpowers/specs/2026-08-17-acp-alignment-and-adapter-strategy-design.md` §1).
//!
//! This is deliberately the *weaker* of the two mechanisms Spec A asks for, and saying so is the
//! point: **a version probe does not mitigate drift, it only dates the assumption.** The
//! conformance gate ([`crate::codex_app_server::contract`]) is what compares shapes. This module
//! answers "against what?" so a bug report carries the one fact that turns "codex is broken" into
//! "codex moved".
//!
//! # The five decisions, and why
//!
//! **When.** Lazily, on the first session that spawns a given executable, and memoised process-wide
//! from then on. Not at daemon start: a daemon that probes at boot pays for a vendor the user may
//! never spawn, and — worse — caches an answer from before the upgrade the user performed at lunch.
//! Not per spawn either; `--version` costs a process (measured: 83 ms for `codex`, 123 ms for
//! `claude` on the development machine) and a session start should not pay it twice.
//!
//! **What invalidates the memo.** The pair (path, [`Stamp`]) — size and mtime — not the path alone.
//! `claude` **updates itself in place**: the path does not change across an upgrade, so a
//! path-keyed memo would pin a long-lived daemon to a version string that stopped being true. This
//! is the one place this module deliberately does *more* than [`crate::availability::AvailabilityProbe`],
//! whose re-check is a bare "is it still there".
//!
//! **What happens when the binary is missing or the output is nonsense.** Never an error.
//! [`VendorVersion::Unavailable`] and [`VendorVersion::Unreadable`] are ordinary values, a probe
//! failure is not propagated to the caller, and the spawn proceeds. An unrecognised version is
//! *normal* the day after a vendor update; a probe that could refuse a session would convert a
//! cosmetic surprise into an outage. The probe also gets its own timeout, because "the binary
//! hangs" is a failure mode a `--version` call must not inherit.
//!
//! **How a version outside the recorded range is surfaced.** As one `status` event per session,
//! carrying the raw line, the parsed version, what the modelling was recorded against, and the
//! [`Drift`] verdict — see [`VersionReport::status_event`]. Three alternatives were considered and
//! rejected:
//!
//! - *A log line.* This crate takes no logging dependency, and a log line is invisible to the
//!   person filing the bug report from another machine — which is the whole audience for this fact.
//! - *A protocol field on `daemon.info`.* `@cadre/protocol` is a closed artifact shipped to every
//!   peer; adding a field there is Spec B's business, not a drift probe's. `status.data` is
//!   free-form by construction, so this needs no schema change and no client update to be readable.
//! - *Refusing to start.* Rejected under the rule above.
//!
//! **The runtime policy for an unrecognised version: continue.** Not "disable the driver". The
//! honest reason is that we cannot tell a breaking release from a patch release by its number —
//! `0.133` → `0.147` changed two reply shapes without changing a major, so a version-gated driver
//! would have been *equally* wrong and would additionally have refused to run. Version numbers date
//! the assumption; only the conformance gate can test it. So: continue, and say loudly what you are
//! running against.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};

/// How long a `--version` call may take before it is abandoned.
///
/// Generous, because the cost of being wrong is asymmetric: a slow answer merely delays one status
/// event, while a short timeout on a cold-cache Windows binary would report every machine as
/// unknown. A hang, meanwhile, must not hold a session start open forever.
pub const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// A `major.minor.patch`, which is all either vendor's `--version` actually offers.
///
/// Pre-release and build metadata are not modelled: neither vendor has emitted one here, and a
/// half-implemented semver comparison that silently mis-orders `1.0.0-rc1` is worse than an
/// [`VendorVersion::Unreadable`] that says it could not tell.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

impl Version {
    #[must_use]
    pub const fn new(major: u64, minor: u64, patch: u64) -> Self {
        Self {
            major,
            minor,
            patch,
        }
    }

    /// The first `<digits>.<digits>.<digits>` in a line, or `None`.
    ///
    /// A scan rather than a format, because the two vendors do not agree on one: `codex` prints
    /// `codex-cli 0.147.0` and `claude` prints `2.1.218 (Claude Code)`. Requiring all three parts is
    /// deliberate — `0.147` would otherwise match the `0.147` inside `0.147.0` on one vendor and the
    /// year inside a date on another.
    #[must_use]
    pub fn find_in(line: &str) -> Option<Self> {
        let bytes: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < bytes.len() {
            if !bytes[i].is_ascii_digit() {
                i += 1;
                continue;
            }
            // A candidate starts here only if it is not the tail of a longer token.
            if i > 0 && (bytes[i - 1].is_ascii_digit() || bytes[i - 1] == '.') {
                i += 1;
                continue;
            }
            let start = i;
            let mut parts = Vec::new();
            let mut cursor = start;
            while parts.len() < 3 {
                let digits_from = cursor;
                while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
                    cursor += 1;
                }
                if cursor == digits_from {
                    break;
                }
                let text: String = bytes[digits_from..cursor].iter().collect();
                match text.parse::<u64>() {
                    Ok(n) => parts.push(n),
                    Err(_) => break,
                }
                if parts.len() < 3 {
                    if cursor < bytes.len() && bytes[cursor] == '.' {
                        cursor += 1;
                    } else {
                        break;
                    }
                }
            }
            if parts.len() == 3 {
                return Some(Self::new(parts[0], parts[1], parts[2]));
            }
            i = start + 1;
        }
        None
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// What the probe learned about one executable.
///
/// Three states, and none of them is an error: see the module header for why a probe that can
/// refuse a session is the wrong shape.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VendorVersion {
    /// `--version` answered and a version was read out of it. `raw` is kept verbatim because it
    /// carries more than the number — `claude` names the product in it, and a bug report wants the
    /// line the user would have seen.
    Known { raw: String, version: Version },
    /// `--version` answered with something no version could be read from. The output is kept: it is
    /// the evidence, and the next person needs it more than we need a tidy enum.
    Unreadable { raw: String },
    /// The binary could not be started, or exited non-zero. **Evidence against it**: every vendor
    /// CLI answers `--version` with success, so this is what the Providers page refuses on.
    Unavailable { reason: String },
    /// The run said nothing either way: a timeout, a transient spawn error, a signal, or an
    /// interpreter the shim could not find. Kept apart from [`Self::Unavailable`] because it is
    /// **not** evidence against the program — see [`RunFailure`] — and **never memoised**, because
    /// the next attempt may well succeed with nothing about the file having changed.
    Inconclusive { reason: String },
}

impl VendorVersion {
    #[must_use]
    pub fn version(&self) -> Option<Version> {
        match self {
            Self::Known { version, .. } => Some(*version),
            _ => None,
        }
    }
}

/// How a probed version relates to the build the modelling was recorded against.
///
/// The vocabulary is [`crate::claude::wire`]'s, on purpose: that module already calls the
/// recorded build `RECORDED_AGAINST` and already treats an unmodelled observation as drift rather
/// than as an error. A second vocabulary for the same idea is a second thing to keep true.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Drift {
    /// Exactly the build the shapes in this repo were measured against.
    Recorded,
    /// Newer than the recording. **The expected state most of the time** — vendors ship weekly and
    /// we do not. Not a problem in itself; a reason to believe the conformance gate over a comment.
    Ahead,
    /// Older than the recording. Rarer and more interesting: a shape we model may not exist yet.
    Behind,
    /// No version could be established. Not the same as "matches", and deliberately not rendered as
    /// a reassuring default.
    Unknown,
}

impl Drift {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Recorded => "recorded",
            Self::Ahead => "ahead",
            Self::Behind => "behind",
            Self::Unknown => "unknown",
        }
    }
}

/// A probe result together with what it was compared against — the whole fact, so no caller has to
/// re-derive half of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VersionReport {
    /// `"claude"` / `"codex"`. A plain string rather than [`cadre_protocol::generated::Vendor`]
    /// because this also names an executable, and the two need not stay the same word.
    pub vendor: &'static str,
    pub found: VendorVersion,
    /// The verbatim string from the recording — [`crate::claude::wire::RECORDED_AGAINST`] for
    /// Claude, [`crate::codex_app_server::contract::RECORDED_AGAINST`] for Codex.
    pub recorded_against: &'static str,
    pub drift: Drift,
}

impl VersionReport {
    #[must_use]
    pub fn new(vendor: &'static str, found: VendorVersion, recorded_against: &'static str) -> Self {
        let drift = match (found.version(), Version::find_in(recorded_against)) {
            (Some(found), Some(recorded)) if found == recorded => Drift::Recorded,
            (Some(found), Some(recorded)) if found > recorded => Drift::Ahead,
            (Some(_), Some(_)) => Drift::Behind,
            _ => Drift::Unknown,
        };
        Self {
            vendor,
            found,
            recorded_against,
            drift,
        }
    }

    /// The one channel this fact travels on: a `status` event at session start.
    ///
    /// `phase` is `vendor_version`, the spelling `wire_drift` and `exited` already use on this
    /// event kind, so a transcript reader meets one convention. The payload always carries
    /// `recordedAgainst` — a version with nothing to compare it to answers the wrong question.
    #[must_use]
    pub fn status_event(&self) -> Value {
        let mut data = json!({
            "phase": "vendor_version",
            "vendor": self.vendor,
            "recordedAgainst": self.recorded_against,
            "drift": self.drift.as_str(),
        });
        let object = data.as_object_mut().expect("json! built an object");
        match &self.found {
            VendorVersion::Known { raw, version } => {
                object.insert("version".into(), json!(version.to_string()));
                object.insert("raw".into(), json!(raw));
                if let Some(sentence) = self.unsupported_sentence(*version) {
                    object.insert("reason".into(), json!(sentence));
                }
            }
            VendorVersion::Unreadable { raw } => {
                object.insert("raw".into(), json!(raw));
                object.insert(
                    "reason".into(),
                    json!("no major.minor.patch could be read from the version output"),
                );
            }
            VendorVersion::Unavailable { reason } | VendorVersion::Inconclusive { reason } => {
                object.insert("reason".into(), json!(reason));
            }
        }
        data
    }
}

impl VersionReport {
    /// The sentence a person reads when the installed build is **older than the supported range**.
    ///
    /// The supported range is stated in `docs/vendor-versions.md`: the build the contract was
    /// recorded against, or newer (issue #754). Newer is `Ahead`, which is normal and says nothing;
    /// older is `Behind`, and that is the one verdict that means "a shape CADRE relies on may not
    /// exist in this build yet". The session still starts - the module docs give the reasons a
    /// version number must never refuse one - but the transcript says, in words and at `warn`
    /// (`levels.ts` already ranks `behind` there), what is wrong and what to do. It rides as
    /// `reason`: the client draws `reason` inline on the row, while `detail` is a payload kept one
    /// click away (`convert.ts`, `statusProse`).
    fn unsupported_sentence(&self, found: Version) -> Option<String> {
        if self.drift != Drift::Behind {
            return None;
        }
        let minimum = Version::find_in(self.recorded_against)?;
        let product = match self.vendor {
            "claude" => "Claude Code",
            "codex" => "Codex CLI",
            other => other,
        };
        Some(format!(
            "{product} {found} is older than {minimum}, the oldest {product} build this version of \
             CADRE supports. The session will start, but features may be missing or misbehave. \
             Update {product} and start a new session; the supported range is in \
             docs/vendor-versions.md."
        ))
    }
}

/// Size and last-write time: the cheap identity of a file on disk.
///
/// Enough to notice an in-place upgrade, which is the case that matters, and cheap enough
/// (one `stat`) to re-take on every ask. A hash would be exact and would also read a 272 MiB binary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stamp {
    pub len: u64,
    pub modified_ms: i128,
}

fn host_stamp(path: &str) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i128);
    Some(Stamp {
        len: meta.len(),
        modified_ms: modified,
    })
}

/// Why a `--version` run produced no line, and whether that is evidence against the program.
///
/// `inconclusive` is the half that matters to the Providers page, whose rule is to **never refuse a
/// genuine CLI**. A failure is conclusive only when no correct build could have produced it: the OS
/// refusing the file as a program (`ENOEXEC`, `ERROR_BAD_EXE_FORMAT`), or the program running and
/// exiting non-zero on its own account. Everything else a genuine CLI can meet — a timeout, a
/// transient spawn error (`EAGAIN`, `EMFILE`, a Windows scanner holding the file, and `ETXTBSY`,
/// which is first retried: see [`retrying_busy`]), a signal, and the
/// shell's own 126/127 when an npm shim's `#!/usr/bin/env node` finds no `node` — is inconclusive.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunFailure {
    pub reason: String,
    pub inconclusive: bool,
}

impl RunFailure {
    fn failed(reason: String) -> Self {
        Self {
            reason,
            inconclusive: false,
        }
    }

    fn inconclusive(reason: String) -> Self {
        Self {
            reason,
            inconclusive: true,
        }
    }
}

/// Whether the file is a `#!` script, read from its first two bytes. Unreadable reads as "no".
fn starts_with_shebang(path: &str) -> bool {
    let mut head = [0u8; 2];
    std::fs::File::open(path)
        .and_then(|mut file| std::io::Read::read_exact(&mut file, &mut head))
        .is_ok_and(|()| &head == b"#!")
}

/// Whether a spawn error means *the OS will not run this file as a program* — the one spawn failure
/// no genuine CLI can produce.
fn not_a_program(err: &std::io::Error) -> bool {
    // ENOEXEC on every Unix this ships on; ERROR_BAD_EXE_FORMAT (193) on Windows.
    let code = err.raw_os_error();
    if cfg!(windows) {
        code == Some(193)
    } else {
        code == Some(8)
    }
}

/// How many times a spawn refused with `ETXTBSY` is retried, and the first pause; each pause
/// doubles, so the whole allowance is 20 + 40 + 80 + 160 = 300 ms.
const BUSY_RETRIES: u32 = 4;
const BUSY_FIRST_PAUSE: std::time::Duration = std::time::Duration::from_millis(20);

/// Run `spawn` again while the OS refuses the file with `ETXTBSY` ("text file busy").
///
/// Linux refuses to `exec` a file that any process holds open for writing, and the holder is often
/// not the writer: a process that `fork`s while another thread has the file open inherits the
/// descriptor until its own `exec` closes it. So the refusal is **transient** by nature — a CLI
/// being rewritten by its own upgrade, or, in this crate's tests, a stand-in script written a moment
/// before a concurrently spawned child let go of it (which is how it failed on Linux CI, in
/// `cadred`'s `the_verdict_holds_for_real_programs`). Retried a few times, briefly, and then
/// reported as before — still inconclusive, never a verdict against the program.
async fn retrying_busy<F, Fut>(mut spawn: F) -> std::io::Result<std::process::Output>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::io::Result<std::process::Output>>,
{
    let mut pause = BUSY_FIRST_PAUSE;
    for _ in 0..BUSY_RETRIES {
        match spawn().await {
            Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                tokio::time::sleep(pause).await;
                pause *= 2;
            }
            done => return done,
        }
    }
    spawn().await
}

async fn host_run(path: &str) -> Result<String, RunFailure> {
    let run = retrying_busy(|| {
        let mut command = cadre_process::tokio_command(path);
        command.arg("--version").stdin(std::process::Stdio::null());
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: a GUI-launched daemon flashes a console window per spawn
            // without it, and this one runs once per vendor at startup, so a restart flashes several at once. `tokio::process::Command`
            // carries its own `creation_flags` on Windows, so no `CommandExt` import is
            // needed (it would warn as unused). See `cadre-vcs`'s git runner.
            command.creation_flags(0x0800_0000);
        }
        async move { command.output().await }
    });
    let output = match tokio::time::timeout(PROBE_TIMEOUT, run).await {
        Err(_) => {
            return Err(RunFailure::inconclusive(format!(
                "{path} --version did not answer within {PROBE_TIMEOUT:?}"
            )));
        }
        Ok(Err(err)) => {
            let retried = if err.kind() == std::io::ErrorKind::ExecutableFileBusy {
                format!(" (after {} attempts)", BUSY_RETRIES + 1)
            } else {
                String::new()
            };
            let reason = format!("{path} --version could not be run{retried}: {err}");
            return Err(if not_a_program(&err) {
                RunFailure::failed(reason)
            } else {
                RunFailure::inconclusive(reason)
            });
        }
        Ok(Ok(output)) => output,
    };
    if !output.status.success() {
        // The stderr is included rather than the exit code alone: a CLI that refuses `--version`
        // usually says why, and "exit 1" on its own sends the reader nowhere.
        let stderr = String::from_utf8_lossy(&output.stderr);
        let reason = format!(
            "{path} --version exited with {}: {}",
            output.status,
            stderr.trim().chars().take(200).collect::<String>()
        );
        /*
          126/127 are the *shell's* codes, and they mean two different things depending on the
          file, which is why the file is looked at rather than the code alone:

          - a `#!` script whose interpreter is missing or unrunnable — an npm shim when the daemon's
            PATH has no `node`. The program is fine; its runtime is not. Inconclusive.
          - anything else: `std::process` falls back to `/bin/sh` when the kernel refuses a file
            (ENOEXEC), and `sh` then reports 126 "cannot execute binary file" — measured on macOS.
            So for a file with no `#!`, 126/127 *is* "not a program". Conclusive.

          No exit code at all is a signal, which says nothing about the program.
        */
        return Err(match output.status.code() {
            Some(126 | 127) if starts_with_shebang(path) => RunFailure::inconclusive(reason),
            None => RunFailure::inconclusive(reason),
            Some(_) => RunFailure::failed(reason),
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string();
    Ok(line)
}

/// Run `<path> --version`. Boxed rather than generic so [`VersionProbe`] stays a concrete type a
/// `static` can hold.
type RunVersion = Box<
    dyn Fn(String) -> futures::future::BoxFuture<'static, Result<String, RunFailure>> + Send + Sync,
>;
/// Take the on-disk identity of a path.
type TakeStamp = Box<dyn Fn(&str) -> Option<Stamp> + Send + Sync>;

/// The process-wide memo. One entry per executable path.
pub struct VersionProbe {
    run: RunVersion,
    stamp: TakeStamp,
    memo: Mutex<HashMap<String, (Option<Stamp>, VendorVersion)>>,
}

impl std::fmt::Debug for VersionProbe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VersionProbe")
            .field("memoised", &self.memo.lock().map(|m| m.len()).unwrap_or(0))
            .finish_non_exhaustive()
    }
}

impl Default for VersionProbe {
    fn default() -> Self {
        Self::new()
    }
}

impl VersionProbe {
    #[must_use]
    pub fn new() -> Self {
        Self {
            run: Box::new(|path| Box::pin(async move { host_run(&path).await })),
            stamp: Box::new(host_stamp),
            memo: Mutex::new(HashMap::new()),
        }
    }

    /// Test seam: substitute the process spawn and the `stat`.
    #[must_use]
    pub fn scripted(
        run: impl Fn(String) -> Result<String, String> + Send + Sync + 'static,
        stamp: impl Fn(&str) -> Option<Stamp> + Send + Sync + 'static,
    ) -> Self {
        Self {
            run: Box::new(move |path| {
                let answer = run(path).map_err(RunFailure::failed);
                Box::pin(async move { answer })
            }),
            stamp: Box::new(stamp),
            memo: Mutex::new(HashMap::new()),
        }
    }

    /// Ask about one executable, running `--version` at most once per (path, [`Stamp`]).
    ///
    /// **A path with no stamp is never memoised.** The codex resolver's last resort is a *bare*
    /// `codex`, left for the OS to find (`codex::executable`, step 3), and `std::fs::metadata`
    /// does not search `PATH` — so its stamp is `None` for the process's whole life. Remembering
    /// an answer we can never invalidate would pin those machines to whatever version was
    /// installed when the first session started, which is the stale-assumption failure with extra
    /// steps. They pay one process per session instead; it was measured at 83 ms.
    /// **What is already known about `executable`, without starting anything** — or `None`.
    ///
    /// [`Self::of`]'s memo lookup on its own, and it exists because one caller cannot afford the
    /// process. `cadred::providers` answers `machine.providers.read` synchronously (every other part
    /// of that page is a sub-kilobyte file read), and the version belongs on it; awaiting a
    /// `--version` there would put a page load behind a process and would have to be spawned, which
    /// reorders a command pair whose writes are compare-and-swapped in arrival order.
    ///
    /// So that caller reads this and, on a miss, kicks a detached [`Self::of`] whose answer the
    /// *next* read finds — which is the "lazily, on the first ask, memoised" shape this module's
    /// header argues for, one caller further out.
    ///
    /// **A changed [`Stamp`] is a miss**, exactly as in [`Self::of`]: `claude` updates itself in
    /// place, so an entry filed under the pre-upgrade binary must not be reported as current. That
    /// is also what makes the arrangement self-healing — an upgrade turns the next read into a miss,
    /// which re-probes.
    ///
    /// An **unstampable** path is always a miss, because [`Self::of`] never files one. Those
    /// machines pay a process per ask rather than being pinned to a first answer; the reasoning is
    /// on `of` and this simply inherits it.
    #[must_use]
    pub fn memoised(&self, executable: &str) -> Option<VendorVersion> {
        let stamp = (self.stamp)(executable)?;
        let memo = self
            .memo
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (seen, answer) = memo.get(executable)?;
        (*seen == Some(stamp)).then(|| answer.clone())
    }

    /// [`Self::memoised`] for a resolver's answer: `None` for a path that did not resolve.
    #[must_use]
    pub fn memoised_ref(&self, resolved: &Result<String, String>) -> Option<VendorVersion> {
        resolved.as_ref().ok().and_then(|path| self.memoised(path))
    }

    pub async fn of(&self, executable: &str) -> VendorVersion {
        let stamp = (self.stamp)(executable);
        if let Some(stamp) = stamp {
            let memo = self
                .memo
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((seen, answer)) = memo.get(executable) {
                if *seen == Some(stamp) {
                    return answer.clone();
                }
            }
        }
        let answer = match (self.run)(executable.to_string()).await {
            Ok(raw) => match Version::find_in(&raw) {
                Some(version) => VendorVersion::Known { raw, version },
                None => VendorVersion::Unreadable { raw },
            },
            Err(RunFailure {
                reason,
                inconclusive: true,
            }) => VendorVersion::Inconclusive { reason },
            Err(RunFailure { reason, .. }) => VendorVersion::Unavailable { reason },
        };
        // A negative answer is memoised here, unlike in `AvailabilityProbe`, and the asymmetry is
        // deliberate: availability answers "can the user start a session", which must become true
        // the moment they install the CLI. This answers "what did we run against", which is only
        // asked *after* a spawn resolved the path — so a memoised failure costs a stale status
        // event, not a refused session, and it is dropped the moment the file changes.
        // An inconclusive answer is not remembered: it describes the moment, not the file.
        if stamp.is_some() && !matches!(answer, VendorVersion::Inconclusive { .. }) {
            self.memo
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(executable.to_string(), (stamp, answer.clone()));
        }
        answer
    }
}

/// The process-wide probe. Shared, so two adapters driving the same binary spawn one `--version`.
#[must_use]
pub fn version_probe() -> &'static VersionProbe {
    static PROBE: std::sync::OnceLock<VersionProbe> = std::sync::OnceLock::new();
    PROBE.get_or_init(VersionProbe::new)
}

/// The build the Claude wire contract was recorded against, re-exported so the two vendors read the
/// same way at the call sites.
///
/// Points at [`crate::claude::wire`] directly: the vocabulary moved into this crate when the Rust
/// control-protocol driver's crate was deleted (#1182), and a re-export of a re-export is how a
/// constant ends up with two homes. Nothing re-measures the value any more; see its own docs.
pub const CLAUDE_RECORDED_AGAINST: &str = crate::claude::wire::RECORDED_AGAINST;
/// The build the Codex app-server wire contract was recorded against.
pub const CODEX_RECORDED_AGAINST: &str = "codex-cli 0.173.0";

/// `claude --version`, compared against the recording.
pub async fn claude_version(executable: &str) -> VersionReport {
    VersionReport::new(
        "claude",
        version_probe().of(executable).await,
        CLAUDE_RECORDED_AGAINST,
    )
}

/// `codex --version`, compared against the recording.
pub async fn codex_version(executable: &str) -> VersionReport {
    VersionReport::new(
        "codex",
        version_probe().of(executable).await,
        CODEX_RECORDED_AGAINST,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn stamped(len: u64) -> impl Fn(&str) -> Option<Stamp> + Send + Sync + 'static {
        move |_| {
            Some(Stamp {
                len,
                modified_ms: 0,
            })
        }
    }

    #[test]
    fn both_vendors_version_lines_are_read_by_the_same_scan() {
        // They do not agree on a format and never will: `codex-cli 0.147.0` versus
        // `2.1.218 (Claude Code)`. One scan for the first three-part number is the only rule that
        // covers both without a per-vendor regex to keep true.
        assert_eq!(
            Version::find_in("codex-cli 0.147.0"),
            Some(Version::new(0, 147, 0))
        );
        assert_eq!(
            Version::find_in("2.1.218 (Claude Code)"),
            Some(Version::new(2, 1, 218))
        );
    }

    #[test]
    fn a_two_part_number_is_not_accepted_as_a_version() {
        // `0.147` must not read as `0.147.0`: that would report a version the binary never claimed
        // and would compare equal to the recording it is drifting from.
        assert_eq!(Version::find_in("codex-cli 0.147"), None);
        assert_eq!(Version::find_in("no digits here"), None);
    }

    #[tokio::test]
    async fn the_recorded_build_reports_no_drift() {
        let probe = VersionProbe::scripted(|_| Ok("codex-cli 0.147.0".into()), stamped(1));
        let report = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        );
        assert_eq!(report.drift, Drift::Recorded);
    }

    #[tokio::test]
    async fn a_newer_build_is_drift_and_is_still_usable() {
        // The property the whole module rests on: an unrecognised version is *normal* after a
        // vendor update and must not break a working session. Asserted as a value, not a failure.
        let probe = VersionProbe::scripted(|_| Ok("codex-cli 0.150.1".into()), stamped(1));
        let report = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        );
        assert_eq!(report.drift, Drift::Ahead);
        assert_eq!(report.found.version(), Some(Version::new(0, 150, 1)));
    }

    #[tokio::test]
    async fn an_older_build_is_told_apart_from_a_newer_one() {
        // Not the same problem: behind means a shape we model may not exist yet, ahead means one we
        // model may have moved. Collapsing both to "mismatch" loses the half that says which.
        let probe = VersionProbe::scripted(|_| Ok("codex-cli 0.133.0".into()), stamped(1));
        let report = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        );
        assert_eq!(report.drift, Drift::Behind);
    }

    #[tokio::test]
    async fn an_older_build_says_in_words_that_it_is_below_the_supported_range() {
        // Issue #754: "check it at spawn with a clear message". `behind` alone is a verdict a person
        // has to decode; the sentence names both builds and the action.
        let probe = VersionProbe::scripted(|_| Ok("codex-cli 0.133.0".into()), stamped(1));
        let report = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        );
        // `reason`, not `detail`: only `reason` and `message` are drawn inline on the row.
        let detail = report.status_event()["reason"].as_str().map(str::to_owned);
        let detail = detail.expect("an unsupported build carries a sentence");
        assert!(detail.contains("0.133.0"), "{detail}");
        assert!(detail.contains("0.147.0"), "{detail}");
        assert!(detail.contains("docs/vendor-versions.md"), "{detail}");
    }

    #[tokio::test]
    async fn a_supported_build_carries_no_warning_sentence() {
        // `ahead` is the normal state after any vendor release; a sentence there would open every
        // session with a warning nobody can act on.
        for line in ["codex-cli 0.147.0", "codex-cli 0.150.1"] {
            let owned = line.to_owned();
            let probe = VersionProbe::scripted(move |_| Ok(owned.clone()), stamped(1));
            let report = VersionReport::new(
                "codex",
                probe.of("/usr/bin/codex").await,
                "codex-cli 0.147.0",
            );
            assert!(report.status_event().get("reason").is_none(), "{line}");
        }
    }

    /// The supported range is stated in prose for people, and here for the build. Both halves name
    /// the same builds or this fails - so re-recording a contract without updating the doc (or the
    /// reverse) cannot land quietly.
    #[test]
    fn the_documented_supported_range_is_the_recorded_one() {
        let doc = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/vendor-versions.md"),
        )
        .expect("docs/vendor-versions.md states the supported vendor range");
        for recorded in [CLAUDE_RECORDED_AGAINST, CODEX_RECORDED_AGAINST] {
            let minimum = Version::find_in(recorded).expect("a recording names a version");
            assert!(
                doc.contains(&format!("`{minimum}`")),
                "docs/vendor-versions.md does not state {minimum} (from `{recorded}`) as a minimum"
            );
        }
    }

    #[tokio::test]
    async fn unparsable_output_is_kept_verbatim_rather_than_discarded() {
        let probe = VersionProbe::scripted(|_| Ok("banana".into()), stamped(1));
        let report = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        );
        assert_eq!(report.drift, Drift::Unknown);
        assert_eq!(
            report.found,
            VendorVersion::Unreadable {
                raw: "banana".into()
            }
        );
        assert_eq!(report.status_event()["raw"], json!("banana"));
    }

    #[tokio::test]
    async fn a_binary_that_cannot_be_run_yields_a_reason_and_not_an_error() {
        let probe = VersionProbe::scripted(|_| Err("no such file".into()), stamped(1));
        let report = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        );
        assert_eq!(report.drift, Drift::Unknown);
        assert_eq!(report.status_event()["reason"], json!("no such file"));
        // No `version` key at all, rather than a reassuring empty string.
        assert!(report.status_event().get("version").is_none());
    }

    #[tokio::test]
    async fn the_answer_is_memoised_per_executable() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let probe = VersionProbe::scripted(
            move |_| {
                seen.fetch_add(1, Ordering::SeqCst);
                Ok("codex-cli 0.147.0".into())
            },
            stamped(1),
        );
        probe.of("/usr/bin/codex").await;
        probe.of("/usr/bin/codex").await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "the second ask must use the memo"
        );
        probe.of("/usr/bin/claude").await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "a different executable is a different fact"
        );
    }

    #[tokio::test]
    async fn an_in_place_upgrade_drops_the_memo() {
        // `claude` updates itself in place: the path is identical across the upgrade. A path-keyed
        // memo would report the pre-upgrade version for the rest of the daemon's life, which is
        // exactly the stale-assumption failure this module exists to end.
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let size = Arc::new(AtomicUsize::new(10));
        let on_disk = Arc::clone(&size);
        let probe = VersionProbe::scripted(
            move |_| {
                let n = seen.fetch_add(1, Ordering::SeqCst);
                Ok(if n == 0 {
                    "2.1.218 (Claude Code)".to_string()
                } else {
                    "2.2.0 (Claude Code)".to_string()
                })
            },
            move |_| {
                Some(Stamp {
                    len: on_disk.load(Ordering::SeqCst) as u64,
                    modified_ms: 0,
                })
            },
        );
        assert_eq!(
            probe.of("/usr/bin/claude").await.version(),
            Some(Version::new(2, 1, 218))
        );
        size.store(11, Ordering::SeqCst);
        assert_eq!(
            probe.of("/usr/bin/claude").await.version(),
            Some(Version::new(2, 2, 0))
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_path_with_no_stamp_is_re_probed_every_time() {
        // The codex resolver's last resort is a *bare* `codex`, left for the OS to find, and
        // `fs::metadata("codex")` does not search PATH — so there is no stamp and never will be.
        // Memoising there would pin the machine to the version installed when the daemon started,
        // with nothing that could ever invalidate it.
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let probe = VersionProbe::scripted(
            move |_| {
                seen.fetch_add(1, Ordering::SeqCst);
                Ok("codex-cli 0.147.0".into())
            },
            |_| None,
        );
        probe.of("codex").await;
        probe.of("codex").await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "an unstampable path must not be memoised"
        );
    }

    #[tokio::test]
    async fn the_status_event_carries_the_version_the_recording_and_the_verdict() {
        // All three or none: a version with nothing to compare it against answers the wrong
        // question, and a verdict without the numbers cannot be argued with.
        let probe = VersionProbe::scripted(|_| Ok("codex-cli 0.150.1".into()), stamped(1));
        let event = VersionReport::new(
            "codex",
            probe.of("/usr/bin/codex").await,
            "codex-cli 0.147.0",
        )
        .status_event();
        assert_eq!(event["phase"], json!("vendor_version"));
        assert_eq!(event["vendor"], json!("codex"));
        assert_eq!(event["version"], json!("0.150.1"));
        assert_eq!(event["recordedAgainst"], json!("codex-cli 0.147.0"));
        assert_eq!(event["drift"], json!("ahead"));
    }

    #[tokio::test]
    #[ignore = "spawns the real vendor CLI; run with --ignored on a machine that has one"]
    async fn the_real_binaries_answer_the_real_probe() {
        // The only test here that can notice the vendor changing its `--version` format.
        // `#[ignore]`d because it needs a real vendor binary; a vendor whose `CADRE_*_PATH` is
        // unset is skipped silently, so a green run without both set proves nothing about it.
        // `vendor-drift.yml` runs it weekly with both set.
        for (var, vendor) in [
            ("CADRE_CODEX_PATH", "codex"),
            ("CADRE_CLAUDE_PATH", "claude"),
        ] {
            let Ok(path) = std::env::var(var) else {
                continue;
            };
            let found = VersionProbe::new().of(&path).await;
            assert!(
                matches!(found, VendorVersion::Known { .. }),
                "{vendor} at {path} answered {found:?}"
            );
        }
    }

    fn exited() -> std::process::Output {
        std::process::Output {
            status: std::process::ExitStatus::default(),
            stdout: b"1.0.0".to_vec(),
            stderr: Vec::new(),
        }
    }

    fn busy() -> std::io::Error {
        std::io::Error::from(std::io::ErrorKind::ExecutableFileBusy)
    }

    #[tokio::test]
    async fn a_busy_file_is_retried_until_it_lets_go() {
        let attempts = std::sync::atomic::AtomicU32::new(0);
        let output = retrying_busy(|| {
            let n = attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move {
                if n < 2 {
                    Err(busy())
                } else {
                    Ok(exited())
                }
            }
        })
        .await
        .expect("the third attempt runs");
        assert_eq!(output.stdout, b"1.0.0");
        assert_eq!(attempts.into_inner(), 3);
    }

    #[tokio::test]
    async fn a_file_that_stays_busy_is_given_up_on_and_reported() {
        let attempts = std::sync::atomic::AtomicU32::new(0);
        let err = retrying_busy(|| {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { Err(busy()) }
        })
        .await
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::ExecutableFileBusy);
        assert_eq!(attempts.into_inner(), BUSY_RETRIES + 1);
    }

    #[tokio::test]
    async fn any_other_spawn_error_is_not_retried() {
        let attempts = std::sync::atomic::AtomicU32::new(0);
        let err = retrying_busy(|| {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { Err(std::io::Error::from(std::io::ErrorKind::NotFound)) }
        })
        .await
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(attempts.into_inner(), 1);
    }

    /// The real refusal, not a stand-in: Linux will not `exec` a file some process holds open for
    /// writing. macOS has no such rule, so there is nothing to observe there.
    ///
    /// The descriptor is let go *between* attempts rather than after a delay, so the test neither
    /// races the backoff nor passes without the kernel ever refusing: the first attempt has to come
    /// back busy, or the setup has not reproduced what this is for.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_script_still_held_open_for_writing_is_run_once_it_is_released() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude");
        std::fs::write(&path, "#!/bin/sh\necho '2.1.251 (Claude Code)'\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        // What a concurrently forked child holds between its `fork` and its `exec`.
        let held = std::sync::Mutex::new(Some(
            std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap(),
        ));
        let first = std::sync::Mutex::new(None);
        let attempts = std::sync::atomic::AtomicU32::new(0);
        let output = retrying_busy(|| {
            if attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                held.lock().unwrap().take();
            }
            let mut command = cadre_process::tokio_command(&path);
            command.arg("--version");
            let first = &first;
            async move {
                let result = command.output().await;
                first
                    .lock()
                    .unwrap()
                    .get_or_insert_with(|| result.as_ref().err().map(std::io::Error::kind));
                result
            }
        })
        .await
        .expect("runs once the descriptor is let go");
        assert_eq!(
            first.into_inner().unwrap(),
            Some(Some(std::io::ErrorKind::ExecutableFileBusy)),
            "the first attempt must be refused as busy, or this test reproduces nothing"
        );
        // At least two, but not exactly two: a child another test forks in this process inherits
        // the write descriptor too, until its own `exec`, so the second attempt may also be busy.
        let attempts = attempts.into_inner();
        assert!(
            (2..=BUSY_RETRIES + 1).contains(&attempts),
            "{attempts} attempts"
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            "2.1.251 (Claude Code)"
        );
    }
}
