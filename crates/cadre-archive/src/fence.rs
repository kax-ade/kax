//! F1 — the daemon half of the cross-host writer lease (bundled-daemon design §15).
//!
//! Port of `archive/fence.ts`. The problem it solves: a state dir restored onto a second host
//! duplicates the machine keypair *and* the `machineId`, and nothing local can see across
//! hosts — the state-dir lock is per-file and the port mutex is per-host. The relay is the only
//! arbiter, so each daemon start presents a monotonically increasing token and the relay keeps
//! the highest.
//!
//! Two fields, and both are necessary:
//!
//! - `fenceEpoch` comes from a counter in the state dir, bumped once per process start.
//! - `writerId` is fresh random per start, because two hosts that copied the same counter file
//!   *will* produce colliding epochs. The writer id is what lets the relay tell "the holder
//!   reconnecting" from "a second host that happens to be at the same number", and it is
//!   unguessable, so a superseded host cannot pose as the holder.
//!
//! # Why this lives next to the archive code
//!
//! The lease is presented on every archive-mutating call, and losing it is *terminal* for the
//! archiver (see [`crate::archiver::ArchiverStatus::Fenced`]). Retrying a fence is what turns a
//! duplicated identity into a livelock between two hosts, each overwriting the other's chunks —
//! which is the same data-loss shape the key-epoch invariant guards, arriving by a different
//! route.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine as _;
use cadre_protocol::generated::WriterLease;
use rand_core::{OsRng, RngCore as _};
use tokio::io::AsyncWriteExt as _;

use crate::error::{ArchiveError, Result};

const COUNTER_FILE: &str = "fence.json";

/// The relay's `Machine.fenceEpoch` is an int4, and the protocol rejects anything above it.
pub const MAX_FENCE_EPOCH: i64 = 2_147_483_647;

/// Serializes counter read-modify-writes in this process.
///
/// Two forwarders (one per binding) call [`claim_writer_lease`] concurrently at startup, and an
/// unserialized read-then-write hands them the same epoch. `tokio`'s mutex rather than `std`'s
/// because the critical section is a file write; it is also FIFO-fair, which the TypeScript's
/// promise chain is too, so concurrent claimants come out in call order.
static COUNTER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Process-wide registry of the lease each machine identity is writing under.
///
/// Module state, deliberately — matching the TypeScript: the archive HTTP client is built in the
/// composition root and has no handle on the forwarder that claims the lease, and there is at
/// most one forwarder per `machineId` in a process (the state-dir lock admits one daemon, and
/// archiving is only wired up for a single binding). Threading it through every constructor
/// instead would put an `Option<WriterLease>` in a dozen signatures to serve one wiring.
static LEASES: Mutex<Option<HashMap<String, WriterLease>>> = Mutex::new(None);

/// Overrides for [`claim_writer_lease`]. Both exist for tests.
#[derive(Debug, Default, Clone)]
pub struct ClaimOptions {
    /// Counter file; defaults to [`fence_counter_path`].
    pub path: Option<PathBuf>,
    /// Writer id; defaults to 16 random bytes, base64url.
    pub writer_id: Option<String>,
}

/// Matches the CLI's state dir resolution (`CADRE_CONFIG_DIR` or `~/.cadre`).
#[must_use]
pub fn fence_counter_path() -> PathBuf {
    match std::env::var_os("CADRE_CONFIG_DIR") {
        Some(dir) if !dir.is_empty() => PathBuf::from(dir).join(COUNTER_FILE),
        _ => crate::paths::home_dir().join(".cadre").join(COUNTER_FILE),
    }
}

/// Bump the persisted counter and mint this process's lease.
///
/// Call once per daemon start, before the uplink connects. Fails only when the counter cannot be
/// persisted or is exhausted — a caller that swallows that runs unfenced, which is the pre-F1
/// behaviour and strictly better than having no uplink at all.
///
/// # Errors
/// If the counter file cannot be written, or the next epoch would exceed [`MAX_FENCE_EPOCH`].
pub async fn claim_writer_lease(options: &ClaimOptions) -> Result<WriterLease> {
    let path = options.path.clone().unwrap_or_else(fence_counter_path);
    let _guard = COUNTER_LOCK.lock().await;
    let fence_epoch = read_epoch(&path).await.saturating_add(1);
    // Refuse rather than mint an epoch the protocol would reject: an out-of-range field would
    // fail validation on the whole `uplink.hello`, taking the session registry with it.
    if fence_epoch > MAX_FENCE_EPOCH {
        return Err(ArchiveError::message(format!(
            "fence counter at {} is exhausted ({fence_epoch} > {MAX_FENCE_EPOCH}); reset it to re-enable fencing",
            path.display()
        )));
    }
    write_epoch(&path, fence_epoch).await?;
    Ok(WriterLease {
        fence_epoch,
        writer_id: options.writer_id.clone().unwrap_or_else(random_writer_id),
    })
}

/// Raise the persisted counter to at least `epoch`, so the *next* start is ordered ahead of a
/// writer the relay says holds the lease.
///
/// This is what keeps a single honest host recoverable. Restore a backup whose counter has
/// rolled back (or lose an increment to a power cut) and the relay's mark is already higher:
/// without catching up, every restart would be fenced again and archiving would be down for good
/// on the only host that exists. With it, one restart takes the lease back.
///
/// Out-of-range and non-positive values are ignored rather than rejected — this is fed by a
/// relay error body, and a caller that had to handle "the relay said something silly" would
/// mostly handle it by ignoring it anyway.
///
/// # Errors
/// If the counter file cannot be written.
pub async fn record_observed_epoch(epoch: i64, options: &ClaimOptions) -> Result<()> {
    let path = options.path.clone().unwrap_or_else(fence_counter_path);
    if epoch <= 0 || epoch >= MAX_FENCE_EPOCH {
        return Ok(());
    }
    let _guard = COUNTER_LOCK.lock().await;
    if read_epoch(&path).await >= epoch {
        return Ok(()); // monotonic: never roll the counter back
    }
    write_epoch(&path, epoch).await
}

/// Publish the lease this process claimed for a machine identity.
pub fn publish_writer_lease(machine_id: &str, lease: WriterLease) {
    with_leases(|leases| {
        leases.insert(machine_id.to_owned(), lease);
    });
}

/// The lease this process is writing under for `machine_id`, if any.
#[must_use]
pub fn writer_lease_for(machine_id: &str) -> Option<WriterLease> {
    with_leases(|leases| leases.get(machine_id).cloned())
}

/// Called when the relay fences this uplink: stop presenting a lease we no longer hold.
pub fn revoke_writer_lease(machine_id: &str) {
    with_leases(|leases| {
        leases.remove(machine_id);
    });
}

fn with_leases<T>(f: impl FnOnce(&mut HashMap<String, WriterLease>) -> T) -> T {
    let mut guard = LEASES.lock().expect("writer lease registry mutex poisoned");
    f(guard.get_or_insert_with(HashMap::new))
}

/// 16 random bytes, base64url — `randomBytes(16).toString("base64url")`.
///
/// Unpadded, because Node's `base64url` encoding is unpadded; the relay compares writer ids as
/// opaque strings, so a `==` suffix from a padded encoder would make a reconnecting holder look
/// like a different writer.
fn random_writer_id() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// A missing, corrupt or non-positive counter reads as "never claimed" rather than failing: the
/// bump then hands out epoch 1, which is still ordered ahead of the relay's 0 sentinel.
///
/// `Number.isInteger` is reproduced against the parsed JSON *number*, not against an `i64`:
/// `{"fenceEpoch": 1.5}` must read as 0, and `serde_json` would hand `as_i64()` a `None` for it
/// — but also for `1e3`, which JavaScript *does* consider an integer. Both go through the same
/// fract-is-zero test the TypeScript applies.
///
/// Note what is deliberately **not** here: a ceiling. A counter already at
/// [`MAX_FENCE_EPOCH`] must read back as itself so that [`claim_writer_lease`] can refuse the
/// next epoch; clamping it to 0 here would silently re-issue epoch 1 to a host the relay has
/// long since moved past.
#[allow(
    clippy::cast_possible_truncation,
    reason = "float→int `as` saturates; the > 0 and fract checks above have already rejected everything but a positive whole number, and a value beyond i64 range saturates to i64::MAX, which `claim_writer_lease` then refuses as exhausted"
)]
async fn read_epoch(path: &Path) -> i64 {
    let Ok(text) = tokio::fs::read_to_string(path).await else {
        return 0;
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) else {
        return 0;
    };
    let Some(number) = parsed.get("fenceEpoch").and_then(serde_json::Value::as_f64) else {
        return 0;
    };
    if number.fract() != 0.0 || number <= 0.0 {
        return 0;
    }
    number as i64
}

/// Write-then-rename with an fsync, so a crash mid-write cannot leave a truncated counter that
/// reads as 0 and lets the next start re-issue an epoch the relay has already seen.
///
/// The containing directory is **not** fsynced. Node cannot portably fsync a directory on
/// Windows, and the TypeScript therefore does not; matching it keeps the two implementations'
/// crash behaviour identical rather than making the Rust daemon durable in a way an operator
/// would then assume of the Node one. It is survivable either way: a power cut that loses the
/// rename means the next start presents an epoch the relay already holds, is fenced once, and
/// [`record_observed_epoch`] puts the following start back ahead.
async fn write_epoch(path: &Path, fence_epoch: i64) -> Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    // `${path}.${pid}.tmp`, appended rather than `with_extension`ed: the latter would *replace*
    // `.json`, and two implementations leaving differently-named debris after the same crash is
    // a needless difference to explain to an operator.
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", std::process::id()));
    let tmp = PathBuf::from(tmp);
    // From here the temp file exists, and **every** exit path below has to deal with it: a write
    // that fails part-way (full disk), an fsync that fails, a rename that fails because the target
    // is read-only. The guard removes it on any of them, and is disarmed once the rename has made
    // the name disappear. This is the leak #755 counted eight of in a live `~/.cadre`.
    let mut guard = TempFileGuard::new(&tmp);
    let mut file = tokio::fs::File::create(&tmp).await?;
    file.write_all(format!("{{\"fenceEpoch\":{fence_epoch}}}\n").as_bytes())
        .await?;
    file.sync_all().await?;
    drop(file);
    tokio::fs::rename(&tmp, path).await?;
    guard.disarm();
    Ok(())
}

/// Removes `<path>.<pid>.tmp` unless the rename into place succeeded.
///
/// **A separate function from any daemon-start sweep** (`cadred::harden`), because the two cover
/// different windows and neither covers the other's: this one cannot help a process that is
/// `SIGKILL`ed mid-write, and a sweep cannot help a process that is still running.
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: &Path) -> Self {
        Self {
            path: path.to_path_buf(),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            // Best-effort, and synchronous on purpose: `Drop` runs on whichever thread unwinds,
            // and a `tokio::fs::remove_file` here would need a runtime the guard cannot assume.
            // A failed removal is exactly the crash-shaped case the start-time sweep exists for.
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
