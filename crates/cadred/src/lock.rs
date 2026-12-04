//! `<stateDir>/daemon.lock` — one daemon per state directory (§7.6, D8).
//!
//! A data-integrity guard, not hygiene: two daemons on one state dir enrol as the same relay
//! `machineId`, which splits the session registry, flaps presence, and contends over archive key
//! epochs. It is therefore the **one** file this crate refuses to start over, where every other
//! config file falls back to a default (see [`crate::paths`]).
//!
//! # The staleness rule, and the half of it that is ported
//!
//! `lock.ts` counts a holder as live only if its pid is alive **and** it answers `daemon.info` on
//! its recorded port with the nonce in the lock. Both halves are here:
//!
//! - pid liveness comes from `cadre-daemon-support`'s `ProcessProbe`, which already ports libuv's
//!   `process.kill(pid, 0)` including the access-denied-means-alive branch. Reusing it is not
//!   convenience — a second spelling of "is this pid alive" is a second thing that can be wrong on
//!   one platform.
//! - the handshake is a real `daemon.info` over the loopback transport. The nonce is what makes the
//!   rule sound: a process that merely inherited a recycled pid cannot produce it, and a *different*
//!   program listening on that port cannot either.
//!
//! `STALE_GRACE_MS` covers the window in which a daemon holds the lock but has not yet bound its
//! port: alive-but-silent counts as live for ten seconds after `startedAt`, and as stale after.
//!
//! # Three residual holes, named so nothing downstream treats this as airtight
//!
//! 1. **A recycled pid *plus* another CADRE daemon answering on that exact port with that exact
//!    nonce** (§16 risk 3). Inherited from the TypeScript, and the nonce is what makes it require
//!    all three coincidences rather than one.
//! 2. **Reaping a stale record is a check-then-act.** Two daemons can both classify one record as
//!    stale, both unlink, and both create — the second `create_new` succeeding because the first
//!    daemon's file was just removed by the second daemon. The TypeScript has the identical race
//!    (read, classify, `unlinkSync`, retry once) and it is reproduced rather than fixed, because
//!    closing it properly needs an OS lock — which is the design's rejected alternative, since
//!    `flock` is not available to Node and a lock the two implementations cannot both take is worse
//!    than one race. What bounds it is that the window requires two daemons starting within
//!    milliseconds of each other against a dead third.
//! 3. **A daemon that is alive but silent for ten seconds is declared stale.** That is
//!    [`STALE_GRACE_MS`] working as designed — a wedged daemon has to be evictable — and it means a
//!    daemon whose event loop stalls past the window can have its lock taken. [`DaemonLock::release`]
//!    is where that stops being catastrophic; see there.
//!
//! # `open(path, "wx")` has no exact Rust spelling, and the one used is stronger
//!
//! Node's exclusive create is `O_CREAT|O_EXCL`. `std::fs::OpenOptions::create_new(true)` is the same
//! two flags. So the atomicity property is identical, and so is the consequence the TypeScript
//! documents: a crashed daemon leaves the file behind, which is why the staleness rule above exists
//! rather than being replaced by an OS lock.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_daemon_support::liveness::{DefaultProcessProbe, ProcessProbe};
use cadre_protocol::generated::DaemonInfoResultStartedBy;
use serde::{Deserialize, Serialize};

/// Bumped whenever the record's shape changes; an unparseable record is treated as absent.
pub const LOCK_SCHEMA: u32 = 1;

/// How long a lock holder that is alive but not yet answering is presumed to be starting up.
pub const STALE_GRACE_MS: i64 = 10_000;

/// How long the `daemon.info` handshake waits before calling a holder silent.
const PROBE_TIMEOUT_MS: u64 = 2_000;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct LockRecord {
    pub schema: u32,
    pub pid: u32,
    /// `0` until the server binds; [`DaemonLock::set_port`] rewrites it with the bound port.
    pub port: u16,
    pub nonce: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "startedBy")]
    pub started_by: DaemonInfoResultStartedBy,
    /// The loopback capability token (§12.3). In the lock file because that is how a local client
    /// that can read this user's files obtains it — which is exactly the boundary the token draws.
    pub token: String,
}

#[derive(Debug, thiserror::Error)]
pub enum LockError {
    #[error("{0}")]
    Held(String),
    #[error("the daemon lock at {path} could not be written: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

/// A held lock. Releasing is idempotent and happens on drop.
pub struct DaemonLock {
    path: PathBuf,
    record: Mutex<LockRecord>,
    released: Arc<std::sync::atomic::AtomicBool>,
    /// The record this lock replaced, when taking it meant reaping one (#1369).
    predecessor: Option<Predecessor>,
}

/// A daemon whose lock was still on disk when this one started — so it did **not** shut down.
///
/// A clean stop removes the lock ([`DaemonLock::release`]); a panic does not (see `Drop`), and the
/// panic hook has already logged it. The rest are every way a daemon can end without running a
/// line of its own code: a hard kill (Task Manager, `taskkill /F`, an uninstaller), a Windows
/// logoff or shutdown reaching a detached process, or a native crash the panic hook never sees.
/// None of those can write to `daemon.log`, so the **next** daemon writes it for them (#1369).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Predecessor {
    /// The record that was reaped. `None` when the file could not be read.
    pub record: Option<LockRecord>,
    pub ending: PredecessorEnding,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PredecessorEnding {
    /// Its process is gone, and it never released the lock.
    Exited,
    /// Its process is still there but did not answer `daemon.info` past the grace window: a wedged
    /// daemon, whose lock this one took over (residual hole 3 above).
    Unresponsive,
    /// The lock file could not be parsed.
    Unreadable,
}

impl Predecessor {
    /// The `daemon.log` line that says what happened to the previous daemon.
    #[must_use]
    pub fn log_line(&self) -> String {
        let who = self.record.as_ref().map_or_else(
            || "the previous daemon".to_string(),
            |record| {
                format!(
                    "the previous daemon (pid {}, port {}, started {} by {})",
                    record.pid,
                    record.port,
                    record.started_at,
                    started_by_label(record.started_by)
                )
            },
        );
        match self.ending {
            PredecessorEnding::Exited => format!(
                "{who} exited without shutting down: it left its lock behind and logged no reason, \
                 so it was ended from outside (Task Manager, taskkill, a logoff or shutdown, an \
                 uninstaller) or crashed in a way no handler could record"
            ),
            PredecessorEnding::Unresponsive => format!(
                "{who} is still running but stopped answering, so its lock was taken over; it may \
                 still hold its port"
            ),
            PredecessorEnding::Unreadable => {
                "the previous daemon's lock could not be read, so it was replaced".to_string()
            }
        }
    }
}

fn started_by_label(started_by: DaemonInfoResultStartedBy) -> &'static str {
    match started_by {
        DaemonInfoResultStartedBy::App => "the desktop app",
        DaemonInfoResultStartedBy::Cli => "cadre daemon start",
        DaemonInfoResultStartedBy::Login => "login autostart",
        DaemonInfoResultStartedBy::Foreground => "cadre up",
    }
}

impl std::fmt::Debug for DaemonLock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the token: this type reaches a debug log.
        f.debug_struct("DaemonLock")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl DaemonLock {
    /// Publish the actually-bound port, once `server.start()` has resolved (§7.4).
    ///
    /// # Errors
    ///
    /// Propagates the rewrite failure. Non-fatal for the caller — a lock whose port is stale makes
    /// the *next* daemon's staleness check fall back to the grace window — but not silent.
    pub fn set_port(&self, port: u16) -> std::io::Result<()> {
        let mut record = self.record.lock().expect("lock record");
        record.port = port;
        write_record(&self.path, &record)
    }

    pub fn record(&self) -> LockRecord {
        self.record.lock().expect("lock record").clone()
    }

    /// The daemon whose lock this one reaped, if it had to (#1369). See [`Predecessor`].
    #[must_use]
    pub fn predecessor(&self) -> Option<&Predecessor> {
        self.predecessor.as_ref()
    }

    /// Remove the file, **if it is still this daemon's**. Idempotent.
    ///
    /// The nonce check is not defensive tidiness. A daemon whose lock was reaped as stale — it was
    /// alive but silent past the grace window, which is a wedged daemon rather than a dead one — has
    /// had its file replaced by the successor's. An unconditional `remove_file` on its way out then
    /// deletes *the successor's* lock, and the state directory is unprotected while a daemon is
    /// running on it. That is the exact failure §7.6 exists to prevent, arrived at from the other
    /// direction. The TypeScript unlinks unconditionally; this is a deliberate divergence and one of
    /// the few in this crate.
    pub fn release(&self) {
        if self
            .released
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let mine = self.record.lock().expect("lock record").nonce.clone();
        match std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|raw| serde_json::from_str::<LockRecord>(&raw).ok())
        {
            // Ours, or unreadable/garbage (in which case removing it is the reaping the next
            // daemon would do anyway).
            Some(record) if record.nonce != mine => {}
            _ => {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

impl Drop for DaemonLock {
    fn drop(&mut self) {
        // **Kept while unwinding** (review of #1368). A lock dropped by a panic is a daemon that
        // died, and the lock left on disk is what tells the next start (`Predecessor`) and the app
        // (`uncleanExit`) so. Releasing it here made a crash look like a clean stop.
        if std::thread::panicking() {
            return;
        }
        self.release();
    }
}

fn write_record(path: &Path, record: &LockRecord) -> std::io::Result<()> {
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(record).expect("a struct of scalars")
    );
    std::fs::write(path, body)
}

#[must_use]
pub fn read_lock_record(state_dir: &Path) -> Option<LockRecord> {
    let raw = std::fs::read_to_string(crate::paths::lock_path(state_dir)).ok()?;
    serde_json::from_str::<LockRecord>(&raw)
        .ok()
        .filter(|record| record.schema == LOCK_SCHEMA)
}

/// `live` means refuse to start; `stale` means reap the lock.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HolderState {
    Live,
    Stale,
}

/// The §7.6 rule, with both halves.
pub async fn classify_holder(record: &LockRecord) -> HolderState {
    classify_holder_with(record, &DefaultProcessProbe::new(), probe_daemon_info).await
}

type Probe =
    fn(String, cadre_transport::LoopbackCredentials) -> futures::future::BoxFuture<'static, bool>;

async fn classify_holder_with(
    record: &LockRecord,
    processes: &dyn ProcessProbe,
    probe: Probe,
) -> HolderState {
    if !processes.is_alive(i64::from(record.pid)) {
        return HolderState::Stale;
    }
    if record.port > 0
        && probe(
            format!("ws://127.0.0.1:{}", record.port),
            cadre_transport::LoopbackCredentials {
                token: record.token.clone(),
                boot_nonce: Some(record.nonce.clone()),
            },
        )
        .await
    {
        return HolderState::Live;
    }
    // Alive but silent. Starting up, or wedged — the grace window is the only thing that tells
    // them apart, and it errs towards "live" for exactly as long as a boot can take.
    //
    // **An unparseable `startedAt` is `Live`, permanently.** That is `classifyLockHolder`'s
    // behaviour and it is reproduced deliberately: `LockRecordSchema` types the field as
    // `z.string().min(1)`, *not* a timestamp, so the record parses, `Date.parse` yields `NaN`, and
    // `!Number.isFinite(age)` returns `"live"` (`lock.ts:133-134`; measured in
    // `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md` §1). The consequence is real and
    // is the TypeScript's: a state directory whose lock carries a garbage timestamp is unstartable
    // until the file is deleted. Treating it as stale instead would be the *other* failure — a
    // Rust daemon that reaps a lock the Node daemon is still honouring, on a machine where both
    // exist, which is every machine until PR 7.
    //
    // One narrower divergence, in the safe direction and named rather than hidden: `Date.parse`
    // accepts formats RFC 3339 does not (`"2026-08-16"`, `"Aug 16 2026"`). Those are `Live` here
    // and datable there. Only a hand-edited lock can contain one — the daemon writes RFC 3339 —
    // and "refuse to steal" is the right answer to a file nobody can date.
    let Some(started_ms) = cadre_daemon_support::timestamps::parse_ms(&record.started_at) else {
        return HolderState::Live;
    };
    let age = cadre_daemon_support::timestamps::now_ms() - started_ms;
    if age > STALE_GRACE_MS {
        HolderState::Stale
    } else {
        HolderState::Live
    }
}

/// Is the daemon this lock names the one answering on its port?
///
/// The identity challenge (#995 §1), keyed by the token from the lock being judged: only the holder
/// that minted it can answer. A current daemon no longer reports its nonce before authentication, so
/// comparing nonces would call every live holder silent. A holder that predates the challenge is
/// still recognised by the nonce it does report (the legacy path in
/// [`cadre_transport::verify_daemon_identity`]). Nothing secret is sent either way.
fn probe_daemon_info(
    url: String,
    credentials: cadre_transport::LoopbackCredentials,
) -> futures::future::BoxFuture<'static, bool> {
    Box::pin(async move {
        let client = cadre_transport::TransportClient::new(
            url.clone(),
            cadre_transport::TransportClientOptions {
                connect_timeout_ms: PROBE_TIMEOUT_MS,
            },
        );
        if cadre_transport::SessionTransport::connect(&client)
            .await
            .is_err()
        {
            return false;
        }
        let proven =
            cadre_transport::verify_daemon_identity(&client, &url, &credentials, PROBE_TIMEOUT_MS)
                .await
                .is_ok();
        client.close().await;
        proven
    })
}

/// What a new daemon needs to write into the lock.
#[derive(Clone, Debug)]
pub struct AcquireOptions {
    pub state_dir: PathBuf,
    pub port: u16,
    pub nonce: String,
    pub token: String,
    pub started_at: String,
    pub started_by: DaemonInfoResultStartedBy,
}

/// Take the lock, reaping a stale holder once.
///
/// **One retry, not a loop.** A second daemon racing this one wins the `create_new` and its record
/// is fresh, so a loop would spin on a live holder; the TypeScript makes the same choice and for
/// the same reason.
///
/// # Errors
///
/// [`LockError::Held`] when another daemon holds it — with the holder's pid and port in the
/// message, because "already running" without them is an error a user cannot act on.
pub async fn acquire(options: &AcquireOptions) -> Result<DaemonLock, LockError> {
    crate::paths::ensure_state_dir(&options.state_dir).map_err(|source| LockError::Io {
        path: options.state_dir.clone(),
        source,
    })?;
    let path = crate::paths::lock_path(&options.state_dir);
    let record = LockRecord {
        schema: LOCK_SCHEMA,
        pid: std::process::id(),
        port: options.port,
        nonce: options.nonce.clone(),
        started_at: options.started_at.clone(),
        started_by: options.started_by,
        token: options.token.clone(),
    };
    if try_create(&path, &record)? {
        return Ok(held(path, record, None));
    }
    let holder = read_lock_record(&options.state_dir);
    match &holder {
        Some(holder) if classify_holder(holder).await == HolderState::Live => {
            return Err(LockError::Held(format!(
                "a cadre daemon is already running (pid {}, port {}) and holds the lock on {}",
                holder.pid,
                holder.port,
                options.state_dir.display()
            )));
        }
        _ => {}
    }
    // Stale, or unparseable — reap and try exactly once more.
    // Decided before the file is removed: a record that vanished on its own between the
    // `create_new` and the read is a holder that released it, and nothing to report.
    let ending = match &holder {
        None if path.exists() => Some(PredecessorEnding::Unreadable),
        None => None,
        Some(holder) if DefaultProcessProbe::new().is_alive(i64::from(holder.pid)) => {
            Some(PredecessorEnding::Unresponsive)
        }
        Some(_) => Some(PredecessorEnding::Exited),
    };
    let predecessor = ending.map(|ending| Predecessor {
        ending,
        record: holder,
    });
    let _ = std::fs::remove_file(&path);
    if try_create(&path, &record)? {
        return Ok(held(path, record, predecessor));
    }
    Err(LockError::Held(format!(
        "another cadre daemon took the lock on {} while this one was reaping a stale record",
        options.state_dir.display()
    )))
}

fn held(path: PathBuf, record: LockRecord, predecessor: Option<Predecessor>) -> DaemonLock {
    DaemonLock {
        path,
        record: Mutex::new(record),
        released: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        predecessor,
    }
}

fn try_create(path: &Path, record: &LockRecord) -> Result<bool, LockError> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // 0600: the record carries the loopback token.
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(mut file) => {
            let body = format!(
                "{}\n",
                serde_json::to_string_pretty(record).expect("a struct of scalars")
            );
            file.write_all(body.as_bytes())
                .map_err(|source| LockError::Io {
                    path: path.to_path_buf(),
                    source,
                })?;
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(source) => Err(LockError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-lock-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn record(pid: u32, port: u16, started_at: String) -> LockRecord {
        LockRecord {
            schema: LOCK_SCHEMA,
            pid,
            port,
            nonce: "nonce-1".into(),
            started_at,
            started_by: DaemonInfoResultStartedBy::Foreground,
            token: "t".into(),
        }
    }

    struct FixedProbe(bool);
    #[async_trait::async_trait]
    impl ProcessProbe for FixedProbe {
        fn is_alive(&self, _pid: i64) -> bool {
            self.0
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
    }

    fn never_answers(
        _url: String,
        _credentials: cadre_transport::LoopbackCredentials,
    ) -> futures::future::BoxFuture<'static, bool> {
        Box::pin(async { false })
    }

    fn always_answers(
        _url: String,
        _credentials: cadre_transport::LoopbackCredentials,
    ) -> futures::future::BoxFuture<'static, bool> {
        Box::pin(async { true })
    }

    #[tokio::test]
    async fn a_dead_pid_is_stale_however_recently_it_started() {
        let now = crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now());
        let state =
            classify_holder_with(&record(1, 7878, now), &FixedProbe(false), always_answers).await;
        assert_eq!(state, HolderState::Stale);
    }

    #[tokio::test]
    async fn an_alive_pid_that_answers_with_the_nonce_is_live() {
        // Old enough that the grace window has expired: the *only* thing keeping it live is the
        // handshake, which is the half a pid check alone cannot give.
        let old = crate::timestamps::format_utc_rfc3339(
            time::UtcDateTime::now() - time::Duration::hours(1),
        );
        let state =
            classify_holder_with(&record(1, 7878, old), &FixedProbe(true), always_answers).await;
        assert_eq!(state, HolderState::Live);
    }

    #[tokio::test]
    async fn an_alive_but_silent_pid_is_live_inside_the_grace_window_and_stale_after() {
        let now = crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now());
        assert_eq!(
            classify_holder_with(&record(1, 7878, now), &FixedProbe(true), never_answers).await,
            HolderState::Live
        );
        let old = crate::timestamps::format_utc_rfc3339(
            time::UtcDateTime::now() - time::Duration::seconds(30),
        );
        assert_eq!(
            classify_holder_with(&record(1, 7878, old), &FixedProbe(true), never_answers).await,
            HolderState::Stale
        );
    }

    #[tokio::test]
    async fn a_record_whose_started_at_cannot_be_dated_parses_and_counts_as_live() {
        // `startedAt` is `z.string().min(1)`, not a timestamp, so the record itself must survive —
        // a decode stricter than the original would return `None`, which `acquire` treats as stale
        // and **reaps**, silently stealing a lock the Node daemon is still honouring.
        let planted = r#"{"schema":1,"pid":1,"port":7878,"nonce":"n","startedAt":"not-a-date","startedBy":"foreground","token":"t"}"#;
        let record: LockRecord =
            serde_json::from_str(planted).expect("the record must still parse");
        assert_eq!(record.started_at, "not-a-date");

        // …and the branch it feeds is the TypeScript's: undatable means live, not stale, however
        // long ago it was written.
        let state = classify_holder_with(&record, &FixedProbe(true), never_answers).await;
        assert_eq!(
            state,
            HolderState::Live,
            "an unparseable startedAt is permanently live, as `classifyLockHolder` is"
        );
    }

    #[tokio::test]
    async fn a_second_acquire_against_a_live_holder_is_refused_with_its_pid_and_port() {
        let dir = temp_dir("held");
        let options = AcquireOptions {
            state_dir: dir.clone(),
            port: 7878,
            nonce: "n".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        };
        // This process is the holder, so `is_alive` is true for real and the grace window applies.
        let first = acquire(&options).await.expect("first acquire");
        let err = acquire(&options)
            .await
            .expect_err("second acquire must be refused");
        let message = err.to_string();
        assert!(
            message.contains(&std::process::id().to_string()),
            "{message}"
        );
        assert!(message.contains("7878"), "{message}");
        drop(first);
        // …and once released, the directory is free again.
        acquire(&options)
            .await
            .expect("third acquire after release");
    }

    #[tokio::test]
    async fn a_stale_record_is_reaped_rather_than_refused() {
        let dir = temp_dir("stale");
        // pid 0 is never a live user process on either platform, and the record is old enough to
        // be outside the grace window.
        let stale = record(
            0,
            7878,
            crate::timestamps::format_utc_rfc3339(
                time::UtcDateTime::now() - time::Duration::hours(1),
            ),
        );
        write_record(&crate::paths::lock_path(&dir), &stale).expect("plant");
        let lock = acquire(&AcquireOptions {
            state_dir: dir.clone(),
            port: 7878,
            nonce: "fresh".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        })
        .await
        .expect("stale lock must be reaped");
        assert_eq!(lock.record().nonce, "fresh");
        assert_eq!(
            read_lock_record(&dir).expect("record").pid,
            std::process::id()
        );
    }

    /// #1369: a daemon that ended without shutting down left its lock, and the next one says so.
    #[tokio::test]
    async fn reaping_a_dead_daemons_lock_reports_that_it_exited_without_shutting_down() {
        let dir = temp_dir("predecessor-dead");
        let mut stale = record(
            0,
            7878,
            crate::timestamps::format_utc_rfc3339(
                time::UtcDateTime::now() - time::Duration::hours(1),
            ),
        );
        stale.started_by = DaemonInfoResultStartedBy::App;
        write_record(&crate::paths::lock_path(&dir), &stale).expect("plant");
        let options = AcquireOptions {
            state_dir: dir.clone(),
            port: 7878,
            nonce: "fresh".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        };
        let lock = acquire(&options).await.expect("reaped");
        let predecessor = lock.predecessor().expect("the reaped record is reported");
        assert_eq!(predecessor.ending, PredecessorEnding::Exited);
        assert_eq!(predecessor.record.as_ref().map(|r| r.pid), Some(0));
        let line = predecessor.log_line();
        assert!(line.contains("pid 0"), "{line}");
        assert!(line.contains("the desktop app"), "{line}");
        assert!(line.contains("without shutting down"), "{line}");

        // A clean stop removes the lock, so the daemon after it has nothing to report.
        lock.release();
        let next = acquire(&options).await.expect("clean acquire");
        assert_eq!(next.predecessor(), None);
    }

    #[test]
    fn a_lock_dropped_by_a_panic_is_left_on_disk() {
        let dir = temp_dir("panic-keeps");
        let options = AcquireOptions {
            state_dir: dir.clone(),
            port: 7878,
            nonce: "n".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("rt");
        let lock = runtime.block_on(acquire(&options)).expect("acquire");
        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _held = lock;
            panic!("deliberate");
        }));
        assert!(unwound.is_err());
        assert!(
            crate::paths::lock_path(&dir).exists(),
            "a crash must leave its lock behind"
        );
    }

    #[tokio::test]
    async fn an_unreadable_lock_is_reported_as_replaced() {
        let dir = temp_dir("predecessor-garbage");
        std::fs::write(crate::paths::lock_path(&dir), "not json").expect("plant");
        let lock = acquire(&AcquireOptions {
            state_dir: dir.clone(),
            port: 7878,
            nonce: "fresh".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        })
        .await
        .expect("reaped");
        assert_eq!(
            lock.predecessor().map(|p| p.ending),
            Some(PredecessorEnding::Unreadable)
        );
    }

    #[tokio::test]
    async fn a_reaped_daemon_does_not_delete_its_successors_lock_on_the_way_out() {
        // The window: this daemon was declared stale (alive but silent past the grace period), a
        // successor took the directory, and now the first one shuts down. An unconditional unlink
        // here leaves a running daemon with no lock — §7.6's failure, reached from the other side.
        let dir = temp_dir("succession");
        let path = crate::paths::lock_path(&dir);
        let first = acquire(&AcquireOptions {
            state_dir: dir.clone(),
            port: 0,
            nonce: "first".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        })
        .await
        .expect("first acquire");

        // The successor, planted directly: acquiring it for real would need the first one to be
        // classified stale, which needs a dead pid, which this process is not.
        let successor = record(
            std::process::id(),
            4242,
            crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
        );
        let successor = LockRecord {
            nonce: "second".into(),
            ..successor
        };
        write_record(&path, &successor).expect("plant successor");

        first.release();
        assert_eq!(
            read_lock_record(&dir)
                .expect("the successor's lock must survive")
                .nonce,
            "second"
        );
    }

    #[tokio::test]
    async fn the_bound_port_is_published_into_the_record() {
        let dir = temp_dir("port");
        let lock = acquire(&AcquireOptions {
            state_dir: dir.clone(),
            port: 0,
            nonce: "n".into(),
            token: "t".into(),
            started_at: crate::timestamps::format_utc_rfc3339(time::UtcDateTime::now()),
            started_by: DaemonInfoResultStartedBy::Foreground,
        })
        .await
        .expect("acquire");
        assert_eq!(read_lock_record(&dir).expect("record").port, 0);
        lock.set_port(51234).expect("publish port");
        assert_eq!(read_lock_record(&dir).expect("record").port, 51234);
    }

    /// A host that answers only `daemon.info`, as a real daemon does; the identity challenge is
    /// the transport's own and never reaches it.
    struct SilentHost;
    impl cadre_transport::SessionHost for SilentHost {
        fn handle(
            &self,
            command: cadre_protocol::generated::ClientCommand,
            ctx: &Arc<cadre_transport::ReplyContext>,
        ) {
            if matches!(
                command,
                cadre_protocol::generated::ClientCommand::DaemonInfoCmd(_)
            ) {
                let info = serde_json::from_value(serde_json::json!({
                    "type": "daemon.info.result",
                    "pid": 1, "port": 1, "url": "ws://127.0.0.1:1",
                    "stateDir": "/s", "logFile": "/s/l", "nonce": "nonce-1",
                    "cadreVersion": "0.0.0", "protocolVersion": "0.1.1",
                    "nodeVersion": "none", "startedBy": "foreground",
                    "startedAt": "2026-08-16T00:00:00.000Z", "capabilities": [], "bindings": []
                }))
                .expect("a valid daemon.info.result");
                ctx.reply(&cadre_protocol::generated::DaemonEvent::DaemonInfoResult(
                    info,
                ));
            }
        }
        fn on_event(
            &self,
            _handler: cadre_transport::EventHandler,
        ) -> cadre_transport::Subscription {
            cadre_transport::Subscription::noop()
        }
        fn on_disconnect(&self, _connection_id: &str) {}
    }

    async fn serving(key: &str) -> (cadre_transport::TransportServer, u16) {
        let server = cadre_transport::TransportServer::new(
            Arc::new(SilentHost),
            cadre_transport::TransportServerOptions {
                require_token: Some(key.to_owned()),
                ..Default::default()
            },
        );
        server.start().await.expect("binds");
        let port = server.port();
        (server, port)
    }

    /// #995 §1: a live current daemon no longer reports its nonce before authentication, so the
    /// holder probe must recognise it by the challenge -- or a second daemon would reap its lock
    /// after the grace window.
    #[tokio::test]
    async fn the_holder_probe_recognises_a_current_daemon_by_its_token() {
        let (server, port) = serving("t").await;
        let old = crate::timestamps::format_utc_rfc3339(
            time::UtcDateTime::now() - time::Duration::hours(1),
        );
        let state =
            classify_holder_with(&record(1, port, old), &FixedProbe(true), probe_daemon_info).await;
        assert_eq!(state, HolderState::Live);
        server.stop().await;
    }

    /// …and a listener keyed with another token is not the holder.
    #[tokio::test]
    async fn the_holder_probe_refuses_a_listener_with_another_token() {
        let (server, port) = serving("not-the-locks-token").await;
        let old = crate::timestamps::format_utc_rfc3339(
            time::UtcDateTime::now() - time::Duration::hours(1),
        );
        let state =
            classify_holder_with(&record(1, port, old), &FixedProbe(true), probe_daemon_info).await;
        assert_eq!(state, HolderState::Stale);
        server.stop().await;
    }
}
