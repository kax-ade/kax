//! What this box calls itself, and who is told when it changes.
//!
//! One setting, in `~/.cadre/config.json`'s `machine` section, answering `machine.name.read` and
//! `machine.name.write`. It is the *default* a machine advertises, not the name anybody necessarily
//! sees: a workspace that has renamed the machine keeps its own name and ignores this one. See
//! `services/api/migrations/00011_machine_name_override.sql` for the two-column rule this feeds.
//!
//! # Absence is a value, and it is not "unnamed"
//!
//! A daemon with nothing configured advertises **no** name, and a relay that hears none leaves every
//! stored name where it is. Clearing the setting therefore means "stop steering", not "put every
//! workspace back to my hostname" — which is what makes this safe to ship to a fleet that was
//! enrolled with `cadre login --name`.
//!
//! [`hostname_fallback`] is reported beside the value so an editor can render the fallback as a
//! placeholder, and so `cadre login` can default `--name` to it. It is never *advertised* on its
//! own.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::{ClientCommand, DaemonEvent, MachineNameResult};

/// Tell every live uplink that this machine's advertised name changed.
///
/// A callback rather than a handle to `BindingUplinks`, for the reason [`answer`] returns an event
/// rather than sending one: this module's semantics must be identical over the local socket and over
/// a relay, and the two have different machinery behind them. `cadred`'s `daemon.rs` supplies the
/// one that fans out to the forwarders; a test supplies one that records.
pub type NameBroadcast = Arc<dyn Fn(Option<String>) + Send + Sync>;

/// What this box would be called with nothing configured — `os.hostname()`, which Rust's standard
/// library does not have.
///
/// Three lookups, cheapest first, mirroring what `gethostname(2)` would answer on each platform:
/// Windows always sets `COMPUTERNAME`; Linux exposes the value as a file; everything else — macOS in
/// particular, where the answer is the `.local` name and no file carries it — gets one `hostname`
/// process. A machine that answers none of the three is `localhost`, which is what `gethostname`
/// returns on a box with no name configured.
///
/// **The one implementation**, called both by this daemon and by `cadre login`'s `--name` default,
/// so a machine enrolled today and a machine renamed tomorrow agree about what "the default" means.
/// It moved here from `cadre_cli` when the daemon needed it: `cadre-cli` depends on `cadred` and not
/// the other way round, and two hostname functions is two answers to one question.
///
/// **Answered once per process and cached**, which is not an optimisation. On macOS neither of the
/// cheap lookups applies, so every call would spawn `hostname` — and `machine.name.read` is answered
/// on the daemon's request path, where `Command::output()` blocks with no timeout. [`prime`] pays
/// that cost at startup so the request path only ever reads the cell. (Raised by an independent
/// review, which found the spawn on the request path.)
///
/// A box does not rename itself under a running daemon in any way this value needs to notice, and a
/// daemon restart re-reads it.
///
/// It is a *fallback* rather than a value this daemon advertises — see the module docs.
#[must_use]
pub fn hostname_fallback() -> String {
    static CACHED: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CACHED.get_or_init(probe_hostname).clone()
}

/// Fill [`hostname_fallback`]'s cache now, so no request path ever pays for the probe.
///
/// Called from `daemon.rs` during setup, where a blocking call is ordinary and expected. Idempotent,
/// and harmless to skip -- a caller that does not prime simply pays once on the first read.
pub fn prime() {
    let _ = hostname_fallback();
}

fn probe_hostname() -> String {
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(name) = std::fs::read_to_string("/proc/sys/kernel/hostname") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let mut command = std::process::Command::new("hostname");
    #[cfg(windows)]
    {
        /*
            CREATE_NO_WINDOW, for `cadre-vcs/src/run.rs`'s reason and one this call makes sharper:
            this runs in the **daemon**, which a GUI launch gives no console, so without the flag
            every read of the fallback flashes a window. It is also the reason this could not simply
            keep `cadre_cli`'s spawn -- that one is allowed to show a console because the CLI is
            already running in one, and the daemon is not.

            Unreachable on Windows in practice: `COMPUTERNAME` is always set, so the first lookup
            answers. Carried anyway, because "unreachable" is a claim about the environment.
        */
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(0x0800_0000);
    }
    if let Ok(output) = command.output() {
        if let Ok(name) = String::from_utf8(output.stdout) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "localhost".to_string()
}

/// The state directory's machine-name setting, as a store the two hosts share.
///
/// Thin on purpose: the file access is [`crate::paths`]'s, and this only pairs a directory with the
/// broadcast so a write cannot land without the uplinks hearing about it. That pairing is the whole
/// reason the type exists — a caller holding the directory alone could write the file and leave
/// every relay showing the old name until the next reconnect.
pub struct MachineNameStore {
    state_dir: PathBuf,
    broadcast: NameBroadcast,
    /// Serialises write-then-broadcast against itself, which `patch_config`'s lock cannot.
    ///
    /// That lock is released when the write returns, so two concurrent writers could interleave
    /// their *broadcasts* in the opposite order to their writes: A stores `alpha`, B stores `beta`
    /// and announces it, then A announces `alpha` -- leaving every relay advertising a name the disk
    /// does not hold, until the next reconnect quietly put it back. Raised by an independent review.
    ///
    /// A second mutex rather than re-taking `lock_config_writes`, which is private to `paths` and
    /// which `patch_config` already holds -- `std::sync::Mutex` is not reentrant, so taking it here
    /// would deadlock on the first write.
    announcing: std::sync::Mutex<()>,
}

impl std::fmt::Debug for MachineNameStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MachineNameStore")
            .field("state_dir", &self.state_dir)
            .finish_non_exhaustive()
    }
}

impl MachineNameStore {
    #[must_use]
    pub fn new(state_dir: &Path, broadcast: NameBroadcast) -> Self {
        Self {
            state_dir: state_dir.to_path_buf(),
            broadcast,
            announcing: std::sync::Mutex::new(()),
        }
    }

    /// The configured name, or `None` when this machine advertises none.
    #[must_use]
    pub fn read(&self) -> Option<String> {
        crate::paths::read_machine_name(&self.state_dir)
    }

    /// Write the setting and, **only if the write succeeded**, tell the uplinks.
    ///
    /// The order matters in one direction: broadcasting before the write would advertise a name that
    /// a full disk then failed to store, and the next reconnect would silently take it back.
    ///
    /// # Errors
    ///
    /// Whatever [`crate::paths::set_machine_name`] returns.
    pub fn write(&self, name: Option<&str>, expected: Option<&str>) -> std::io::Result<()> {
        // Held across the write, the re-read and the announcement, so the order the uplinks are told
        // in is the order the disk was written in. See the field.
        //
        // `unwrap_or_else` on the poison rather than a propagate, matching `lock_config_writes`: the
        // guarded region holds no invariant across a panic, and refusing every later write because
        // one panicked would be the worse outcome.
        let _ordered = self
            .announcing
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::paths::set_machine_name(&self.state_dir, name, expected)?;
        // Re-read rather than echo the argument: the file is what the uplinks must agree with, and
        // it is also what normalises a blank to `None`.
        (self.broadcast)(self.read());
        Ok(())
    }
}

/// The answer to one `machine.name.*` command, or `None` when it is not one of them.
///
/// Returns the event rather than sending it, for the reason `crate::models::answer` does: the local
/// `SessionHost` and the relay `ForwarderHost` have different reply channels and identical
/// semantics, and a second copy of the semantics is the thing worth avoiding.
///
/// **A refused or failed write is answered, never dropped.** A refusal the caller cannot see is
/// indistinguishable from a daemon that does not know the command.
#[must_use]
pub fn answer(
    store: &MachineNameStore,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    match command {
        ClientCommand::MachineNameReadCmd(cmd) => Some(result(store, cmd.request_id.clone())),
        ClientCommand::MachineNameWriteCmd(cmd) => {
            if !may_write {
                return Some(crate::models::refusal(
                    "only the machine's owner can change what it is called",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.write(cmd.name.as_deref(), cmd.expected_version.as_deref()) {
                // The state *after* the write, so a client never re-reads to learn what it now has
                // and two clients editing one machine converge on the daemon's answer.
                Ok(()) => Some(result(store, cmd.request_id.clone())),
                // Its own sentence, because it is the one failure the reader can act on: this is
                // "somebody else's edit succeeded", not "yours failed".
                Err(err) if crate::paths::is_stale_model_list(&err) => {
                    Some(crate::models::refusal(
                        "this machine's name changed while you were editing it, so nothing was \
                         saved; the value on screen has been refreshed, so try again",
                        cmd.request_id.clone(),
                        now,
                    ))
                }
                Err(err) => Some(crate::models::refusal(
                    &format!("this machine's name could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        _ => None,
    }
}

/// `machine.name.result` for whatever is on disk right now.
fn result(store: &MachineNameStore, request_id: Option<String>) -> DaemonEvent {
    let name = store.read();
    DaemonEvent::MachineNameResult(MachineNameResult {
        r#type: MachineNameResult::TYPE.to_string(),
        request_id,
        version: crate::paths::machine_name_version(name.as_deref()),
        // The machine's own, never the client's: a remote editor asking about this box must be told
        // what *this* box would fall back to, and its own hostname is somebody else's.
        hostname: hostname_fallback(),
        name,
    })
}
