//! The relay uplinks, reconciled from `bindings/` **while the daemon runs** — never at boot only.
//!
//! # Why this module exists
//!
//! `read_bindings` used to be called exactly once, on the way up. So a binding written under a
//! running daemon — by `cadre machine add`, by `cadre enroll`, by the desktop app's one-click
//! enrolment (#51), or by a human with an editor — was inert until that daemon restarted, and every
//! caller had to arrange the restart. The desktop app's first attempt did: it stopped and started
//! the daemon when it judged it idle and put a banner up when it could not. That predicate was
//! careful and correct and beside the point, because the best case it could reach was still "we
//! stopped your daemon and you did not ask".
//!
//! **Picking a binding up is purely additive.** Uplinks are per binding: one more binding means one
//! more [`cadre_forwarder::RelayForwarder`], and it touches no existing uplink, no running session
//! and no PTY. A restart tore all of that down in order to add something that overlapped with none
//! of it. So the fix is a *reconcile* — re-read the directory, start what has no uplink, leave what
//! does alone — and the restart apparatus is gone from the client.
//!
//! # Three properties this file is built around
//!
//! 1. **Idempotent and additive.** [`BindingUplinks::reconcile`] may be called at any time, from any
//!    number of callers, and starts at most one forwarder per `binding_id`. The active map is the
//!    dedupe; without it the watch's own debounce plus the safety-net sweep would start a second
//!    uplink for a binding that already had one, which is two daemons' worth of grants and registry
//!    upserts for one machine.
//! 2. **Boot and runtime are the same code path**, because they are the same call. `start_daemon`
//!    does not build forwarders itself any more; it constructs one `BindingUplinks` holding the
//!    manager's own `SessionKeyStore`, the daemon's own `FsManager`, one `ShellManager` and one HTTP
//!    client, and then calls `reconcile()`. A binding added at runtime therefore *cannot* be wired
//!    differently from one present at boot — there is no second wiring to get wrong. (The old
//!    `start_forwarders` doc comments explained why those instances must be shared rather than
//!    rebuilt: a second `SessionKeyStore` "would compile, run, and lose transcripts", and a second
//!    `FsManager` would grant a remote collaborator a different set of roots. Both are held here
//!    once, for the life of the daemon.)
//! 3. **A failure is never fatal, and never contagious.** `read_bindings` already drops an
//!    unreadable or malformed file and keeps the rest (its
//!    `bindings_are_read_in_id_order_and_a_broken_one_does_not_hide_the_rest` test is the fence);
//!    this loop does the same with a forwarder whose `start()` fails, because `start()` is spawned
//!    rather than awaited and its error is reported on stderr.
//!
//! # Removing a binding is out of scope, deliberately
//!
//! Nothing here stops an uplink for a binding whose file was deleted. That is a separate concern
//! with its own hazards — a live forwarder owns sessions, holds a writer lease and has published
//! grants, so tearing it down mid-turn is not the mirror image of starting one — and #51 needs
//! *adding*. A deleted binding therefore keeps its uplink until the daemon next stops, which is the
//! behaviour that shipped before this file existed. Filed as a follow-up rather than smuggled in.
//!
//! # The trigger, and why there are two of them
//!
//! [`BindingUplinks::watch`] arms a `notify` watch on `bindings/` and reconciles on a debounced
//! wakeup, so nobody has to *ask*: whoever writes the file gets the uplink. Behind it runs a slow
//! periodic sweep, for the same reason mirror discovery keeps `rescanMs` behind its own watcher (see
//! `cadre_daemon_support::mirror::watch`, whose module docs measure the Windows case): a
//! `ReadDirectoryChangesW` buffer overflow is *silent* on this platform, so the watch can only ever
//! be an accelerator. The sweep also re-arms a watch that could not be armed, and covers a
//! `bindings/` directory deleted and recreated under the running daemon.
//!
//! And [`BindingUplinks::reconcile`] is callable directly, which is what the tests drive: a test
//! that waited on watcher latency would be a test of `notify`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_daemon::SessionManager;
use cadre_protocol::generated::DaemonBindingInfo;
use cadre_shell::ShellManager;

use crate::paths::Binding;

/// How long a burst of filesystem events is allowed to settle before a reconcile.
///
/// The same 200 ms `mirror-discovery.ts` uses, and for the same reason: one enrolment writes one
/// file, but a `write` + `rename` + directory mtime is three events, and reconciling on each would
/// read the directory three times to reach the same answer.
const WATCH_DEBOUNCE: Duration = Duration::from_millis(200);

/// The safety-net sweep. Slow on purpose — the watch is what makes an enrolment feel instant, and
/// this only has to bound the damage when the watch missed something or was never armed.
const SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// Everything one uplink needs, held once for the life of the daemon.
///
/// Each field is documented at its construction site in [`crate::daemon::start_daemon`]; what
/// matters here is that they are *held*, not rebuilt. `session_keys` is the manager's own store
/// (two stores break the archive epoch invariant silently), `fs` is the manager the local socket
/// answers with (two would grant different roots), and `http` is one client and therefore one trust
/// policy.
pub struct UplinkDeps {
    pub manager: SessionManager,
    pub registry: Arc<cadre_daemon::AdapterRegistry>,
    pub session_keys: Arc<cadre_archive::SessionKeyStore>,
    pub shells: Arc<ShellManager>,
    /// The registry `fs`'s authorizer derives its roots from, so the two must be the same one.
    pub projects: Arc<cadre_daemon_support::projects::ProjectManager>,
    pub fs: cadre_fs::FsManager,
    /// The `models` section of `config.json`, shared with [`crate::host::DaemonHost`] so a machine
    /// advertises the same models locally and over every relay -- and so a `machine.models.write`
    /// arriving over one binding is visible to the next `daemon.info` without a restart.
    pub models: Arc<crate::models::ModelsStore>,
    /// What this machine calls itself, shared with [`crate::host::DaemonHost`] for the reason
    /// `models` is: a name written over one surface must be the one every binding advertises.
    pub machine_name: Arc<crate::machine_name::MachineNameStore>,
    pub http: Arc<dyn cadre_archive::HttpTransport>,
    /// Answers `session.search`, shared with [`crate::host::DaemonHost`] so a search over a binding
    /// enumerates the same history a local one does -- including the mirror index, which neither
    /// surface could publish for itself (see [`crate::search::MirrorIndex`]).
    pub search: Arc<crate::search::SearchService>,
    /// Answers `session.history`, shared with [`crate::host::DaemonHost`] for the reason `search`
    /// is: one mirror index, one set of ceilings, one answer per machine.
    pub history: Arc<crate::history::HistoryService>,
    /// The plugin system's shared half -- roster revision, studio, Node runtime -- shared with
    /// [`crate::host::DaemonHost`] so a plugin turned on over a binding is the same write the local
    /// window sees, numbered by the same counter, and a disable settles the one studio.
    pub plugins: Arc<crate::plugins::PluginsShared>,
    /// Which binding a session started over the **local socket** belongs to (issue #184), shared
    /// with [`crate::host::DaemonHost`] so a daemon that gains its *first* binding at runtime
    /// attributes later local spawns to it instead of to nothing.
    pub default_binding: crate::host::DefaultBinding,
    /// The machine's one prompt-enhancement service (#1001), shared with
    /// [`crate::host::DaemonHost`] so the in-flight cap and cancel cover every surface.
    pub prompt_enhancer: Option<Arc<crate::prompt_enhance::PromptEnhancer>>,
    /// Where a folder added over a binding is recorded as that binding's (#203 SD). See
    /// [`crate::attribution`].
    pub project_owners: Option<Arc<crate::attribution::ProjectOwners>>,
}

/// The uplinks this daemon is carrying, and the directory they come from.
pub struct BindingUplinks {
    config_dir: PathBuf,
    deps: UplinkDeps,
    /// Keyed by `binding_id`: the dedupe that makes [`Self::reconcile`] idempotent.
    ///
    /// Behind an `Arc` because the task that runs one uplink's `start()` has to be able to take its
    /// own entry back out when the relay refused the first connection — see [`Self::start_one`].
    active: Arc<Mutex<HashMap<String, Active>>>,
    /// How many uplinks have had a failed `start()` retried, for the tests and for diagnostics.
    retries: std::sync::atomic::AtomicU64,
    /// Set by [`Self::stop_accepting`] when the daemon is shutting down.
    ///
    /// A reconcile in flight cannot be interrupted — it is synchronous, so `JoinHandle::abort` on
    /// the watch task cannot preempt it — and `DaemonHandle::stop` snapshots the forwarders once.
    /// Without this an uplink started between the abort and the snapshot would never be stopped, and
    /// would outlive the daemon. Checked under the `active` lock, so a reconcile that has already
    /// inserted is in the snapshot and one that has not will not insert. (Raised by review.)
    stopping: std::sync::atomic::AtomicBool,
}

struct Active {
    binding: Binding,
    forwarder: Arc<cadre_forwarder::RelayForwarder>,
    /// How far this uplink's `start()` got. See [`start_state`].
    state: Arc<std::sync::atomic::AtomicU8>,
}

/// Where one uplink's `start()` got to, so the sweep can retry the ones that never connected.
///
/// # Why this exists rather than "started means carried"
///
/// `RelayForwarder::start` authenticates over HTTP and then opens a websocket, and
/// `RelayClient`'s reconnect policy only covers a connection that was **once established**. So a
/// binding whose *first* `start()` returned `Err` — the relay down, the laptop still on the wrong
/// network, a VPN not up yet — had no uplink and no retry, and nothing said so beyond one line on
/// stderr. Over the boot-only read that was survivable because the remedy was a restart; with the
/// restart gone it would be permanent for the life of the process. (Raised by review.)
///
/// The failed entry is **kept** in the active map rather than retracted, which is the other half of
/// the answer. `daemon.info`'s `bindings` is what a client uses to decide whether this box is already
/// enrolled, so it has to report what this daemon is *configured to carry* — a field that vanished
/// whenever the relay was briefly unreachable would put the "add this machine" offer back on screen
/// for a machine that already exists.
mod start_state {
    /// `start()` is in flight. Not retried: it may yet succeed.
    pub const STARTING: u8 = 0;
    /// `start()` returned `Ok`. From here `RelayClient`'s own reconnect owns the connection.
    pub const LIVE: u8 = 1;
    /// `start()` returned `Err` and nothing is retrying it. The next reconcile does.
    pub const FAILED: u8 = 2;
}

impl std::fmt::Debug for BindingUplinks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BindingUplinks")
            .field("config_dir", &self.config_dir)
            .field("active", &self.len())
            .finish_non_exhaustive()
    }
}

impl BindingUplinks {
    #[must_use]
    pub fn new(config_dir: PathBuf, deps: UplinkDeps) -> Self {
        Self {
            config_dir,
            deps,
            active: Arc::new(Mutex::new(HashMap::new())),
            retries: std::sync::atomic::AtomicU64::new(0),
            stopping: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Refuse to start any further uplink. Irreversible, and called on the way down.
    ///
    /// Aborting the watch task is not enough on its own: a `reconcile` already inside the lock would
    /// still insert after `stop()` took its snapshot, so the flag is what closes that window.
    pub fn stop_accepting(&self) {
        self.stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// `<config_dir>/bindings`.
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config_dir.join("bindings")
    }

    /// How many uplinks are up.
    #[must_use]
    pub fn len(&self) -> usize {
        self.active.lock().expect("uplinks mutex poisoned").len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Republish a rotated session key across every live relay uplink (#870 / #169 §A).
    pub async fn republish_session_key(&self, session_id: &str, key: Option<&str>) {
        let forwarders: Vec<Arc<cadre_forwarder::RelayForwarder>> = self
            .active
            .lock()
            .expect("uplinks mutex poisoned")
            .values()
            .map(|entry| Arc::clone(&entry.forwarder))
            .collect();
        for forwarder in forwarders {
            forwarder.republish_session_key(session_id, key).await;
        }
    }

    /// How many uplinks whose first connection failed have since been retried.
    ///
    /// Counted because `RelayClient` only reconnects a connection it once established, so a first
    /// `start()` that failed is the sweep's job rather than the client's.
    #[must_use]
    pub fn retry_count(&self) -> u64 {
        self.retries.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The relay archive grantee accepted by the active forwarder for `binding_id`, if any (#203 §E).
    #[must_use]
    pub fn relay_archive_grantee(
        &self,
        binding_id: &str,
    ) -> Option<cadre_archive::RelayArchiveGrantee> {
        let active = self.active.lock().expect("uplinks mutex poisoned");
        active.get(binding_id)?.forwarder.relay_archive_grantee()
    }

    /// The bindings this daemon is **carrying**, for `daemon.info` (§7.3: ids and URLs only, never
    /// key material).
    ///
    /// Read from the active map rather than from the directory, because the question a client asks
    /// of `daemon.info` is "what is this process doing", not "what is on its disk" — and the answer
    /// has to change without a restart, or the desktop app's pending "This machine" row never goes
    /// away after a successful enrolment.
    #[must_use]
    pub fn binding_infos(&self) -> Vec<DaemonBindingInfo> {
        let active = self.active.lock().expect("uplinks mutex poisoned");
        let mut infos: Vec<DaemonBindingInfo> = active
            .values()
            .map(|entry| DaemonBindingInfo {
                binding_id: entry.binding.binding_id.clone(),
                relay_url: entry.binding.relay_url.clone(),
                machine_id: entry.binding.machine_id.clone(),
                workspace_id: (!entry.binding.workspace_id.is_empty())
                    .then(|| entry.binding.workspace_id.clone()),
                trust_mode: (!entry.binding.trust_mode.is_empty())
                    .then(|| entry.binding.parsed_trust_mode()),
                // Owner-only by construction: `daemon.info` is answered over the loopback socket and
                // never to a relayed caller, which matters here because the relay is what these
                // lines are about.
                trust_alerts: Some(entry.forwarder.trust_alerts())
                    .filter(|lines| !lines.is_empty()),
                // The same owner-only channel, for the same reason: a relay that keeps refusing
                // this machine's owner and share reads is one the owner must hear about from here.
                relay_refresh_error: entry.forwarder.relay_refresh_error(),
                // A relay that forwards frames without stamping their sender (#1005): the owner is
                // told here why every remote command on this binding is being refused.
                relay_sender_warning: entry.forwarder.unstamped_sender_warning(),
            })
            .collect();
        // A `HashMap` has no order and `daemon.info` is compared by clients; sorted by id, which is
        // the order `read_bindings` already hands them over in.
        infos.sort_by(|a, b| a.binding_id.cmp(&b.binding_id));
        infos
    }

    /// Every uplink, for [`crate::DaemonHandle::stop`].
    #[must_use]
    pub fn forwarders(&self) -> Vec<Arc<cadre_forwarder::RelayForwarder>> {
        self.active
            .lock()
            .expect("uplinks mutex poisoned")
            .values()
            .map(|entry| Arc::clone(&entry.forwarder))
            .collect()
    }

    /// Re-read `bindings/` and start an uplink for every binding that has none.
    ///
    /// Returns the ids it started, which is what a caller logs and what the tests assert on. Safe to
    /// call at any time and as often as you like: a binding that already has a forwarder is left
    /// strictly alone — not restarted, not reconfigured, not touched.
    ///
    /// # Panics
    ///
    /// Must be called from **inside a Tokio runtime**: each uplink's `start()` is spawned, and
    /// `tokio::spawn` panics outside one. Every caller here is already on the daemon's runtime; said
    /// out loud because "safe to call from anywhere" is not the same claim.
    pub fn reconcile(&self) -> Vec<String> {
        let mut started = Vec::new();
        for binding in crate::paths::read_bindings(&self.config_dir) {
            let mut active = self.active.lock().expect("uplinks mutex poisoned");
            // Under the lock, so this cannot be read stale against an insert. See `stopping`.
            if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            if active.contains_key(&binding.binding_id) {
                continue;
            }
            // The one-machine invariant is enforced at the *mint* site (`cadre_cli`'s
            // `run_enroll_machine`, via `paths::binding_serves`), because that is the only place
            // that can refuse to create the second machine row. Here it can only be *reported*: a
            // config directory written before the invariant existed may hold two bindings for one
            // `(relay, workspace, account)`, and silently dropping one would take an uplink away
            // from a daemon that has been carrying it. Said once per binding, at the moment it
            // starts, so the operator can delete the file.
            if let Some(other) = active.values().find(|entry| {
                crate::paths::binding_serves(
                    &entry.binding,
                    &binding.relay_url,
                    &binding.workspace_id,
                    &binding.account_id,
                )
            }) {
                // Deleting a file does **not** stop the uplink already carrying it — withdrawal is
                // out of scope (see the module docs) — so the sentence says "next start" rather than
                // implying the delete takes effect now. (Raised by review: the earlier wording read
                // as an instruction that would appear to do nothing.)
                eprintln!(
                    "[cadre] bindings {} and {} both cover {} in workspace {:?} for the same \
                     account, so this box appears on that relay as two machines ({} and {}). \
                     Projects are daemon-scoped, so both advertise the same directories. Delete one \
                     of {}/bindings/<id>.json; this daemon keeps both uplinks until it next starts.",
                    other.binding.binding_id,
                    binding.binding_id,
                    binding.relay_url,
                    binding.workspace_id,
                    other.binding.machine_id,
                    binding.machine_id,
                    self.config_dir.display(),
                );
            }
            let (forwarder, state) = self.start_one(&binding);
            active.insert(
                binding.binding_id.clone(),
                Active {
                    binding: binding.clone(),
                    forwarder,
                    state,
                },
            );
            // Held while the map is locked so two concurrent reconciles cannot both decide they are
            // the first binding and disagree about which.
            self.deps
                .default_binding
                .claim_if_unset(&binding.binding_id);
            drop(active);
            started.push(binding.binding_id);
        }
        self.retry_failed();
        started
    }

    /// Re-run `start()` for every uplink whose first attempt failed.
    ///
    /// Retrying the **same** `RelayForwarder` rather than building a second one, because a failed
    /// `start()` leaves nothing behind that a fresh object would avoid: every mutation before the
    /// first fallible line is an idempotent overwrite (the lease claim, the token, the machine key,
    /// the grantee refresh), and everything that is *not* idempotent — the daemon event subscription
    /// and the announce — happens strictly after `RelayClient::connect`, which is the last thing
    /// that can fail. A second forwarder would also be a second `Arc` for one binding, which is the
    /// thing the active map exists to prevent.
    ///
    /// The `FAILED -> STARTING` compare-exchange is the whole of the concurrency control: whichever
    /// caller wins it owns this retry, so two reconciles landing together cannot both re-spawn one
    /// uplink.
    fn retry_failed(&self) {
        use std::sync::atomic::Ordering::SeqCst;
        let due: Vec<(
            String,
            Arc<cadre_forwarder::RelayForwarder>,
            Arc<std::sync::atomic::AtomicU8>,
        )> = {
            let active = self.active.lock().expect("uplinks mutex poisoned");
            if self.stopping.load(SeqCst) {
                return;
            }
            active
                .iter()
                .filter(|(_, entry)| {
                    entry
                        .state
                        .compare_exchange(
                            start_state::FAILED,
                            start_state::STARTING,
                            SeqCst,
                            SeqCst,
                        )
                        .is_ok()
                })
                .map(|(id, entry)| {
                    (
                        id.clone(),
                        Arc::clone(&entry.forwarder),
                        Arc::clone(&entry.state),
                    )
                })
                .collect()
        };
        for (binding_id, forwarder, state) in due {
            self.retries.fetch_add(1, SeqCst);
            spawn_start(forwarder, state, binding_id);
        }
    }

    /// Build and launch **one** uplink. The only place a `RelayForwarder` is constructed in this
    /// daemon, which is what makes "boot and runtime get identical wiring" a property of the code
    /// rather than a claim about it.
    fn start_one(
        &self,
        binding: &Binding,
    ) -> (
        Arc<cadre_forwarder::RelayForwarder>,
        Arc<std::sync::atomic::AtomicU8>,
    ) {
        // The whole chain, in one function, so a test can build the same one this line does --
        // including the wrappers that answer `fs.*` and the nine `project.*`/`worktree.*` commands.
        // A layer missing from it is not a refusal but silence: `SessionManager::handle` ends in
        // `_ => {}`. See [`crate::daemon::binding_host`].
        let project_scope = crate::projects::BindingProjectScope {
            binding_id: binding.binding_id.clone(),
            account_id: binding.account_id.clone(),
            relay_url: binding.relay_url.clone(),
            workspace_id: (!binding.workspace_id.is_empty()).then(|| binding.workspace_id.clone()),
            bindings: crate::attribution::bindings_on_disk(self.config_dir.clone()),
        };
        let host = crate::daemon::binding_host_with_scope(
            &binding.binding_id,
            &binding.machine_id,
            &binding.secret_key,
            &self.deps.manager,
            Arc::clone(&self.deps.registry),
            Arc::clone(&self.deps.shells),
            Arc::clone(&self.deps.projects),
            self.deps.fs.clone(),
            Arc::clone(&self.deps.models),
            Arc::clone(&self.deps.machine_name),
            Arc::clone(&self.deps.search),
            Arc::clone(&self.deps.history),
            Arc::clone(&self.deps.plugins),
            self.deps.prompt_enhancer.clone(),
            self.deps.project_owners.clone(),
            Some(project_scope),
        );
        let mut options = crate::daemon::forwarder_options(
            binding,
            host,
            Arc::clone(&self.deps.http),
            Arc::clone(&self.deps.session_keys),
        );
        // A file per binding, so an account root pinned on first use survives a restart (issue
        // #924). Held in memory only, a restart would re-pin whatever the relay reported next --
        // which is the moment a pin exists to make not matter.
        options.root_pins = Some(Arc::new(cadre_forwarder::FileRootPins::new(
            crate::paths::root_pins_path(&self.config_dir, &binding.binding_id),
        )));
        options.manifest_versions = Some(Arc::new(cadre_forwarder::FileManifestVersions::new(
            crate::paths::share_manifest_versions_path(&self.config_dir, &binding.binding_id),
        )));
        let forwarder = Arc::new(cadre_forwarder::RelayForwarder::new(options));
        let state = Arc::new(std::sync::atomic::AtomicU8::new(start_state::STARTING));
        spawn_start(
            Arc::clone(&forwarder),
            Arc::clone(&state),
            binding.binding_id.clone(),
        );
        (forwarder, state)
    }

    /// Watch `bindings/` and reconcile whenever it changes, with a periodic sweep behind it.
    ///
    /// **The watch is armed before the first reconcile, and that ordering is the point.** Arming
    /// second would leave a window — between reading the directory and asking the OS to report
    /// changes to it — in which a binding written by another process is in neither: not in the read,
    /// and not in any event. It is a small window and it is exactly the one an app that enrols
    /// immediately after starting the daemon would land in.
    ///
    /// A **missing directory** is the other hole this closes. `notify` returns `Err` for a path that
    /// does not exist, and `bindings/` legitimately does not until the first enrolment, so this
    /// creates it first. If it still cannot be armed — no permission, or a platform with no watch —
    /// the sweep carries the whole load and retries the arm on every tick, so the daemon degrades to
    /// "picked up within a minute" rather than to "not until a restart".
    #[must_use]
    pub fn watch(self: &Arc<Self>) -> BindingWatch {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let watcher = arm(&self.dir(), &tx);
        if watcher.is_none() {
            eprintln!(
                "[cadre] {} could not be watched; new bindings will be picked up within {}s instead \
                 of immediately",
                self.dir().display(),
                SWEEP_INTERVAL.as_secs(),
            );
        }
        let uplinks = Arc::clone(self);
        let dir = self.dir();
        // Moved into the task and kept there for the life of the loop, which is what makes the
        // `Ok(None)` arm below unreachable: a live sender means `recv` can never report that every
        // sender is gone. The re-arm path needs one to clone anyway.
        let task = tokio::spawn(async move {
            // Moved in so the watch dies with the task: dropping a `notify` watcher is what
            // `watcher.close()` is in the TypeScript.
            let mut watcher = watcher;
            loop {
                match tokio::time::timeout(SWEEP_INTERVAL, rx.recv()).await {
                    // The senders are all dropped, which cannot happen while `tx` is held below —
                    // guarded rather than relied on.
                    Ok(None) => return,
                    Ok(Some(())) => {
                        // Trailing-edge debounce: wait for it to stop happening, then act once. The
                        // loop ends on the timeout (quiet for `WATCH_DEBOUNCE`) or on the channel
                        // closing, which are the two `Err`/`None` cases `while let` collapses.
                        while let Ok(Some(())) =
                            tokio::time::timeout(WATCH_DEBOUNCE, rx.recv()).await
                        {
                        }
                    }
                    Err(_) => {
                        /*
                          The sweep. Re-arm first, in the two cases where the watch is not live: it
                          never armed at all, or the directory it was armed on no longer exists.

                          The second is not hypothetical and `watcher.is_none()` does not detect it:
                          `notify` hands back a live handle and reports nothing when the watched
                          directory is deleted, so a `bindings/` removed and recreated under the
                          daemon leaves a `Some(watcher)` watching something that is gone. Dropping
                          it and re-arming is what makes the comment true rather than aspirational.
                          (Raised by review, which was right that the old code only ever covered the
                          first case.)
                        */
                        if watcher.is_none() || !dir.is_dir() {
                            // `take`, not a plain reassignment: releasing the stale OS watch is the
                            // point, and it happens when the old handle drops.
                            drop(watcher.take());
                            watcher = arm(&dir, &tx);
                        }
                    }
                }
                for id in uplinks.reconcile() {
                    eprintln!("[cadre] relay uplink started for binding {id}");
                }
            }
        });
        BindingWatch { task }
    }
}

/// Put one uplink on the air, recording where it got to.
///
/// Spawned rather than awaited: `start()` reaches the relay, and a relay that is down must not hold
/// up the daemon — at boot it would delay the port, and at runtime it would block whoever asked for
/// the reconcile.
fn spawn_start(
    forwarder: Arc<cadre_forwarder::RelayForwarder>,
    state: Arc<std::sync::atomic::AtomicU8>,
    binding_id: String,
) {
    tokio::spawn(async move {
        match forwarder.start().await {
            Ok(()) => state.store(start_state::LIVE, std::sync::atomic::Ordering::SeqCst),
            Err(err) => {
                eprintln!(
                    "[cadred] relay forwarder {binding_id} could not connect ({err}); retrying \
                     within {}s",
                    SWEEP_INTERVAL.as_secs()
                );
                // Before the state flips, so a retry cannot begin against a half-armed uplink:
                // `start` may have claimed a lease before it failed.
                forwarder.stop().await;
                state.store(start_state::FAILED, std::sync::atomic::Ordering::SeqCst);
            }
        }
    });
}

/// Create `bindings/` if it is missing and ask the OS to report changes to it.
///
/// Non-recursive: bindings are one flat directory of `<id>.json` files, and a recursive watch here
/// would only add events this cannot act on. `None` on failure, which the sweep then covers.
fn arm(
    dir: &Path,
    tx: &tokio::sync::mpsc::UnboundedSender<()>,
) -> Option<notify::RecommendedWatcher> {
    use notify::Watcher as _;
    // Before the watch, not after: `notify` refuses a path that does not exist, and `bindings/` does
    // not exist until something enrols. `append_binding` creates it too, so this races nothing.
    if let Err(err) = std::fs::create_dir_all(dir) {
        eprintln!("[cadre] {} could not be created ({err})", dir.display());
    }
    let sink = tx.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        // An error is dropped for the reason mirror discovery drops its own: a directory that
        // disappears must not take the daemon down, and the sweep covers whatever it cost.
        if res.is_ok() {
            // No path filter. The receiving side re-reads the whole directory anyway, so filtering
            // on `.json` here would only be a second place for the extension rule to live — and a
            // binding published by `rename` reports the *scratch* name on some platforms.
            let _ = sink.send(());
        }
    })
    .ok()?;
    watcher
        .watch(dir, notify::RecursiveMode::NonRecursive)
        .ok()?;
    Some(watcher)
}

/// The live watch. Dropping or [`BindingWatch::stop`]ping it ends the reconcile loop and releases
/// the OS watch.
pub struct BindingWatch {
    task: tokio::task::JoinHandle<()>,
}

impl BindingWatch {
    /// Stop reconciling. Called before the forwarders are stopped, so a sweep cannot start a new
    /// uplink into a daemon that is shutting down.
    pub fn stop(&self) {
        self.task.abort();
    }
}

impl Drop for BindingWatch {
    /// Belt as well as braces. [`crate::DaemonHandle::stop`] calls [`Self::stop`] explicitly, and a
    /// handle dropped *without* stopping — a test that lets one fall out of scope, a `?` on some
    /// later line — would otherwise leave a task holding an `Arc<BindingUplinks>`, and therefore the
    /// manager and every uplink, alive for the life of the process.
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl std::fmt::Debug for BindingWatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BindingWatch").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-bindings-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn binding(id: &str, machine: &str) -> Binding {
        Binding {
            binding_id: id.to_string(),
            // `relay.invalid` is reserved and never resolves, so the spawned `start()` fails on the
            // first request instead of reaching a real relay. It is spawned rather than awaited, so
            // nothing here waits for that failure.
            relay_url: "http://relay.invalid".to_string(),
            machine_id: machine.to_string(),
            public_key: "pk".to_string(),
            secret_key: "sk".to_string(),
            workspace_id: "w-1".to_string(),
            account_id: "acct-1".to_string(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        }
    }

    fn write(dir: &Path, binding: &Binding) {
        crate::paths::append_binding(dir, binding).expect("binding");
    }

    fn uplinks(config_dir: &Path) -> Arc<BindingUplinks> {
        let deps = cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        let session_keys = Arc::clone(&deps.session_key_store);
        let registry = Arc::clone(&deps.registry);
        let manager = SessionManager::new(deps);
        let search = crate::search::SearchService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            crate::search::MirrorIndex::new(),
        );
        let history = crate::history::HistoryService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            crate::search::MirrorIndex::new(),
        );
        let shells = Arc::new(
            ShellManager::builder(
                Arc::new(|_| None),
                Arc::new(|_| unreachable!("no terminal is opened in these tests")),
            )
            .build(),
        );
        Arc::new(BindingUplinks::new(
            config_dir.to_path_buf(),
            UplinkDeps {
                // A private one per test: nothing here drives a plugin command, and a shared one
                // would leak a roster revision between tests.
                plugins: Arc::new(crate::plugins::PluginsShared::new(
                    config_dir,
                    manager.clone(),
                )),
                manager,
                registry,
                search,
                history,
                session_keys,
                prompt_enhancer: None,
                project_owners: None,
                shells,
                models: Arc::new(crate::models::ModelsStore::new(config_dir.to_path_buf())),
                // No name configured and nothing to broadcast to: these tests drive the uplink
                // set, not the setting, and a store that wrote into the shared temp dir would
                // leak between them.
                machine_name: Arc::new(crate::machine_name::MachineNameStore::new(
                    config_dir,
                    Arc::new(|_| {}),
                )),
                // A registry of its own per test, and empty: nothing here drives a project command,
                // and `fs`'s roots come from it.
                projects: Arc::new(cadre_daemon_support::projects::ProjectManager::new(
                    cadre_daemon_support::projects::ProjectManagerDeps {
                        vcs: Arc::new(cadre_vcs::VcsRegistry::new()),
                        store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                            config_dir.join("projects.json"),
                        )),
                        worktree_root: Some(config_dir.join("worktrees")),
                        new_id: cadre_daemon_support::projects::uuid_ids(),
                        create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                        shell_cwds: Arc::new(Vec::new),
                    },
                )),
                fs: cadre_fs::FsManager::builder().build(),
                http: Arc::new(crate::http::DaemonHttpTransport::new()),
                default_binding: crate::host::DefaultBinding::unset(),
            },
        ))
    }

    /// **The load-bearing test.** A binding written while the daemon is running gets an uplink, with
    /// no restart — which is the whole of what this module changed. Before it, `read_bindings` was
    /// called once in `start_daemon` and there was no second call to make.
    #[tokio::test]
    async fn a_binding_written_after_boot_gets_an_uplink_without_a_restart() {
        let dir = temp_dir("after-boot");
        let uplinks = uplinks(&dir);

        // Boot: nothing configured, so nothing is carried.
        assert_eq!(uplinks.reconcile(), Vec::<String>::new());
        assert_eq!(uplinks.len(), 0);
        assert!(
            uplinks.binding_infos().is_empty(),
            "daemon.info reports no uplink"
        );

        // A `cadre machine add` lands.
        write(&dir, &binding("b1", "m-1"));

        assert_eq!(uplinks.reconcile(), vec!["b1".to_string()]);
        assert_eq!(uplinks.len(), 1);
        assert_eq!(
            uplinks
                .binding_infos()
                .first()
                .map(|info| info.machine_id.clone()),
            Some("m-1".to_string()),
            "daemon.info must report the new uplink, or the app's pending row never clears"
        );
    }

    /// Idempotence, which is what lets the watch, the sweep and an explicit caller all fire without
    /// coordinating. Drop the `contains_key` guard in `reconcile` and this goes red on the second
    /// `assert_eq!` — two forwarders for one `binding_id`, which is two sets of grants and registry
    /// upserts for one machine.
    #[tokio::test]
    async fn reconciling_twice_starts_one_uplink_per_binding() {
        let dir = temp_dir("idempotent");
        let uplinks = uplinks(&dir);
        write(&dir, &binding("b1", "m-1"));

        assert_eq!(uplinks.reconcile(), vec!["b1".to_string()]);
        let first = Arc::as_ptr(&uplinks.forwarders()[0]);

        assert_eq!(
            uplinks.reconcile(),
            Vec::<String>::new(),
            "nothing new to start"
        );
        assert_eq!(
            uplinks.len(),
            1,
            "one uplink per binding id, however often we reconcile"
        );
        assert_eq!(uplinks.binding_infos().len(), 1);
        assert_eq!(
            Arc::as_ptr(&uplinks.forwarders()[0]),
            first,
            "the running uplink was replaced rather than left alone"
        );

        // And a *second* binding is still additive.
        write(&dir, &binding("b2", "m-2"));
        assert_eq!(uplinks.reconcile(), vec!["b2".to_string()]);
        assert_eq!(uplinks.len(), 2);
    }

    /// One broken file must not hide the rest — `read_bindings`' own property, asserted here because
    /// this loop is what would lose it.
    #[tokio::test]
    async fn a_malformed_binding_does_not_wedge_the_others() {
        let dir = temp_dir("malformed");
        let uplinks = uplinks(&dir);
        std::fs::create_dir_all(dir.join("bindings")).expect("bindings dir");
        std::fs::write(dir.join("bindings").join("aaa.json"), "{ not json").expect("broken");
        write(&dir, &binding("bbb", "m-2"));

        assert_eq!(uplinks.reconcile(), vec!["bbb".to_string()]);
        assert_eq!(uplinks.len(), 1);
    }

    /// The first binding a daemon ever gets becomes the one local spawns are attributed to (#184),
    /// even when it arrives long after boot — otherwise a session started from the app on a
    /// just-enrolled machine belongs to no uplink and the relay never hears about it.
    #[tokio::test]
    async fn the_first_binding_to_arrive_becomes_the_default_for_local_spawns() {
        let dir = temp_dir("default-binding");
        let uplinks = uplinks(&dir);
        assert_eq!(
            uplinks.deps.default_binding.get(),
            None,
            "no relay, no attribution"
        );

        write(&dir, &binding("b1", "m-1"));
        uplinks.reconcile();
        assert_eq!(uplinks.deps.default_binding.get(), Some("b1".to_string()));

        // And a later one does **not** steal it: which relay a local spawn belongs to is a question
        // `cadre spawn` does not ask, and moving the answer under a running daemon would re-attribute
        // nothing already recorded while changing everything after it.
        write(&dir, &binding("b0", "m-0"));
        uplinks.reconcile();
        assert_eq!(uplinks.deps.default_binding.get(), Some("b1".to_string()));
    }

    /// The watch, including the case that would otherwise be a hole: `bindings/` does not exist yet.
    ///
    /// A first enrolment is what creates it, and `notify` refuses to watch a path that is not there,
    /// so a watch armed naively would be dead exactly on the machine #51 is about — one that has
    /// never enrolled anything.
    #[tokio::test]
    async fn the_watch_survives_a_bindings_directory_that_does_not_exist_yet() {
        let dir = temp_dir("watch-missing");
        assert!(!dir.join("bindings").exists(), "the hole under test");
        let uplinks = uplinks(&dir);
        let watch = uplinks.watch();

        write(&dir, &binding("b1", "m-1"));

        // Generously bounded: this asserts the watch *fires*, not how fast. The debounce is 200 ms
        // and `ReadDirectoryChangesW` reports within one poll of that.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while uplinks.is_empty() && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        watch.stop();
        assert_eq!(uplinks.len(), 1, "the filesystem watch never reconciled");
        assert_eq!(uplinks.binding_infos()[0].binding_id, "b1");
    }

    /// An uplink whose **first** connection failed is retried, and is not forgotten while it waits.
    ///
    /// `relay.invalid` never resolves, so every `start()` in these tests fails — which makes this
    /// the one case the fixture reproduces for free. Two claims, and they pull in opposite
    /// directions, which is why both are here:
    ///
    /// * the binding stays in `daemon.info`, because that field says what this daemon is
    ///   *configured* to carry and a client uses it to decide whether this box is already enrolled.
    ///   One that vanished on a brief network failure would put the "add this machine" offer back on
    ///   screen for a machine that already exists;
    /// * and the failed `start()` is re-run, on the *same* forwarder, because `RelayClient`'s
    ///   reconnect only covers a connection that was once established. Without this the uplink is
    ///   dead for the life of the process, which over a boot-only read was survivable (restart) and
    ///   with a reconcile would be permanent.
    ///
    /// Drop the `retry_failed()` call from `reconcile` and the `retry_count` assertion goes red.
    #[tokio::test]
    async fn an_uplink_whose_first_connection_failed_is_retried_and_still_reported() {
        let dir = temp_dir("retry");
        let uplinks = uplinks(&dir);
        write(&dir, &binding("b1", "m-1"));
        assert_eq!(uplinks.reconcile(), vec!["b1".to_string()]);
        let first = Arc::as_ptr(&uplinks.forwarders()[0]);

        // Wait for the DNS failure to land, which is what puts the uplink in `FAILED`.
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while uplinks.reconcile().is_empty()
            && uplinks.retry_count() == 0
            && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(
            uplinks.retry_count() >= 1,
            "a failed first connection was never retried"
        );
        assert_eq!(
            uplinks.len(),
            1,
            "and it is still the one uplink, not a second"
        );
        assert_eq!(
            Arc::as_ptr(&uplinks.forwarders()[0]),
            first,
            "the retry built a second forwarder for one binding"
        );
        assert_eq!(
            uplinks.binding_infos().len(),
            1,
            "daemon.info must keep reporting a binding whose relay is unreachable, or the app \
             offers to enrol a machine that already exists"
        );
    }

    /// Two bindings for one `(relay, workspace, account)` are reported rather than silently carried
    /// as two machines. The invariant is enforced where the machine row is *minted*; a config
    /// directory written before it existed can still hold both, and dropping one here would take an
    /// uplink away from a daemon that has been carrying it.
    #[tokio::test]
    async fn a_duplicate_binding_is_still_carried_and_is_reported() {
        let dir = temp_dir("duplicate");
        let uplinks = uplinks(&dir);
        write(&dir, &binding("b1", "m-1"));
        write(&dir, &binding("b2", "m-2"));

        assert_eq!(
            uplinks.reconcile(),
            vec!["b1".to_string(), "b2".to_string()]
        );
        assert_eq!(
            uplinks.len(),
            2,
            "an existing uplink is never withdrawn by a reconcile"
        );
    }
}
