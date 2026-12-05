//! `startDaemon` — the order in which a daemon comes up, and why that order is not a preference.
//!
//! Four orderings here are load-bearing, and each is a bug that has already been paid for once:
//!
//! 1. **The lock is taken before the port is bound.** So the operator gets the lock's actionable
//!    error (holder pid, port) rather than a bare `EADDRINUSE`. The port stays the OS-enforced
//!    backstop underneath it (§7.6).
//! 2. **The lock's port is published after `start()` returns.** A client must never dial a port
//!    that is bound but not yet serving (§7.4) — and the staleness rule reads that port.
//! 3. **Discovery starts after the server is answering.** The TypeScript additionally stops the
//!    server again if `discovery.start()` throws; `MirrorDiscovery::start` here returns `()` and
//!    cannot fail (an unreadable root is a root with no transcripts, which is discovery's ordinary
//!    case), so there is no failure to unwind. Recorded rather than transcribed as dead code.
//! 4. **The relay uplinks start last.** They advertise this machine's sessions; advertising before
//!    the local surface can answer would publish a machine that cannot be reached. They are also the
//!    one subsystem that does not *finish* starting here: [`crate::bindings::BindingUplinks`] keeps
//!    reconciling `bindings/` for the life of the process, so a machine enrolled at 3pm gets its
//!    uplink at 3pm rather than at the next restart. The ordering rule still holds — the first
//!    reconcile runs at this line, after the server answers — and every later one inherits it,
//!    because by then the server has been answering for as long as the daemon has been up.
//!
//! Two more orderings, both of which arrived with `fs.*` and `shell.*`:
//!
//! 5. **`live_session` reconciliation and shell-orphan reaping both run before `server.start()`**,
//!    and for the same reason: the first is a *refusal* the manager must be able to make against the
//!    very first `session.spawn`, the second is a process a crashed daemon left behind that must be
//!    gone before this one starts handing out terminals.
//! 6. **The shell manager is stopped before the port closes, not after.** §5's contract is "all
//!    shells die with `cadred`", and a terminal outliving the socket that owned it is exactly the
//!    orphan reaping above, one boot early.

use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};

use cadre_daemon::{Deps, SessionManager};
use cadre_daemon_support::mirror::MirrorDiscovery;
use cadre_daemon_support::projects::{ProjectManager, ProjectManagerDeps};
use cadre_protocol::generated::{DaemonInfoResult, DaemonInfoResultStartedBy};
use cadre_shell::ShellManager;
use cadre_transport::{TransportServer, TransportServerOptions};

#[cfg(test)]
use crate::adapters::create_adapter_registry;
use crate::adapters::create_adapter_registry_with;
use crate::host::DaemonHost;
use crate::paths::Binding;

/// `cadre up`'s daemon half, as options.
#[derive(Clone, Debug)]
pub struct DaemonOptions {
    /// `0` asks the OS for a free port. `cadre up`'s default is 7878.
    pub port: u16,
    /// Discovery of conversations started outside CADRE. **On by default**, as in the TypeScript;
    /// `--no-mirror` wins over `config.json`, which wins over this.
    pub mirror: bool,
    /// Read `bindings/` and start a relay uplink per binding.
    pub relay: bool,
    /// `CADRE_CONFIG_DIR ?? ~/.cadre` when `None`.
    pub state_dir: Option<std::path::PathBuf>,
    /// Enforce one daemon per state directory (§7.6). `cadre up` sets it; tests do not.
    pub lock: bool,
    /// Require the loopback capability token in `client.hello` (§12.3). On by default (#746).
    pub require_token: bool,
    /// Which `Origin` the loopback upgrade accepts (#746). `cadre up` reads `CADRE_ALLOWED_ORIGINS`
    /// into it; the default is the desktop policy with no extras.
    pub origin_policy: cadre_transport::OriginPolicy,
    /// Where a refused upgrade is reported. See [`DaemonLogHook`].
    pub log: Option<DaemonLogHook>,
    pub started_by: DaemonInfoResultStartedBy,
    /// Where [`start_daemon`] records which step it is in, for `cadre up` to report a slow boot
    /// from outside the runtime (#1546). See [`crate::boot`].
    pub boot: Option<crate::boot::BootProgress>,
    /// Optional declarative plugin profile (`minimal`, `dev`, `game-studio`, `gear-zero`, or path
    /// to a `cadre.profile.toml`), overlaid with `<state_dir>/profile.patch.toml` when present.
    pub profile: Option<String>,
}

/// [`cadre_transport::OriginPolicy::from_env`], re-exported so `cadre up` can read the allowlist
/// without depending on `cadre-transport` itself.
#[must_use]
pub fn origin_policy_from_env() -> cadre_transport::OriginPolicy {
    cadre_transport::OriginPolicy::from_env()
}

/// Somewhere to put a line the daemon wants in its **own log file** rather than on stderr.
///
/// A detached daemon's stderr is `/dev/null` (`cadre daemon start` spawns it with no stdio), so a
/// diagnostic that only `eprintln!`s is invisible exactly when the daemon is the one the app
/// started. `cadre up` passes a hook onto its log sink; with none, the line goes to stderr.
#[derive(Clone)]
pub struct DaemonLogHook(pub Arc<dyn Fn(&str) + Send + Sync>);

impl std::fmt::Debug for DaemonLogHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DaemonLogHook")
    }
}

impl Default for DaemonOptions {
    fn default() -> Self {
        Self {
            port: 7878,
            mirror: true,
            relay: false,
            state_dir: None,
            lock: false,
            // On by default (#746): a daemon nobody configured must not be drivable by another
            // local user. Only a caller that says `false` — the tests, `CADRE_REQUIRE_TOKEN=0` —
            // opens it back up.
            require_token: true,
            origin_policy: cadre_transport::OriginPolicy::default(),
            log: None,
            started_by: DaemonInfoResultStartedBy::Foreground,
            boot: None,
            profile: None,
        }
    }
}

/// A running daemon.
pub struct DaemonHandle {
    pub port: u16,
    /// The loopback capability token, also written into `daemon.lock` (§12.3).
    pub token: String,
    /// Resolves when a client asks for a graceful exit with `daemon.shutdown` (§7.5).
    shutdown_rx: tokio::sync::Mutex<tokio::sync::oneshot::Receiver<()>>,
    info: crate::host::InfoFn,
    server: Arc<TransportServer>,
    manager: SessionManager,
    projects: Option<Arc<ProjectManager>>,
    shells: Arc<ShellManager>,
    discovery: Option<Arc<MirrorDiscovery<crate::mirror::Tail>>>,
    /// The relay uplinks, and the reconcile loop that keeps adding to them. `None` for a daemon
    /// started with `relay: false`, which is every test that does not want a relay.
    uplinks: Option<Arc<crate::bindings::BindingUplinks>>,
    watch: Option<crate::bindings::BindingWatch>,
    lock: Option<crate::lock::DaemonLock>,
    /// What the start-time hardening changed (#755), for the caller's log. See
    /// [`DaemonHandle::hardening_log`].
    hardening_log: Vec<crate::harden::HardenLogLine>,
    /// OS idle-sleep prevention monitor covering managed sessions and plugin work.
    power: Option<Arc<crate::power::Monitor>>,
}

impl std::fmt::Debug for DaemonHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DaemonHandle")
            .field("port", &self.port)
            .field("uplinks", &self.uplinks.as_ref().map_or(0, |u| u.len()))
            .finish_non_exhaustive()
    }
}

impl DaemonHandle {
    /// What the start-time state-dir hardening changed or could not do, one line each (#755).
    ///
    /// Handed back rather than printed because printing reaches nobody: a detached daemon's stderr
    /// is the null device, and `cadre up`'s log sink is the one thing that writes `daemon.log`.
    #[must_use]
    pub fn hardening_log(&self) -> &[crate::harden::HardenLogLine] {
        &self.hardening_log
    }

    /// What became of the daemon before this one, when it ended without shutting down (#1369).
    ///
    /// `Some` only when this daemon had to reap a lock that was still on disk — see
    /// [`crate::lock::Predecessor`]. Handed back for the same reason as [`Self::hardening_log`].
    #[must_use]
    pub fn predecessor_log(&self) -> Option<String> {
        self.lock
            .as_ref()
            .and_then(crate::lock::DaemonLock::predecessor)
            .map(crate::lock::Predecessor::log_line)
    }

    /// The `daemon.info` payload (§7.3), as a client would receive it.
    #[must_use]
    pub fn info(&self) -> DaemonInfoResult {
        (self.info)()
    }

    #[must_use]
    pub fn manager(&self) -> &SessionManager {
        &self.manager
    }

    /// The terminals this daemon is running, for diagnostics and for tests.
    #[must_use]
    pub fn shells(&self) -> &Arc<ShellManager> {
        &self.shells
    }

    /// Wait for a client's `daemon.shutdown`.
    pub async fn shutdown_requested(&self) {
        let mut rx = self.shutdown_rx.lock().await;
        let _ = (&mut *rx).await;
    }

    /// Stop everything, in the reverse of the order it came up.
    pub async fn stop(&self) {
        // The watch first, and that ordering matters: a sweep or a filesystem event landing between
        // the two loops below would start a *new* uplink into a daemon that is shutting down, and
        // nothing after this point would stop it again.
        //
        // `abort()` alone is not enough, which is why `stop_accepting` exists: `reconcile` is
        // synchronous, so a watch task already inside one cannot be preempted and would run to
        // completion — possibly inserting an uplink after `forwarders()` had snapshotted. The flag
        // is checked under the same lock the snapshot takes, so every uplink is in exactly one of
        // "already in the snapshot" or "never started". (Raised by review.)
        if let Some(uplinks) = &self.uplinks {
            uplinks.stop_accepting();
        }
        if let Some(watch) = &self.watch {
            watch.stop();
        }
        if let Some(uplinks) = &self.uplinks {
            for forwarder in uplinks.forwarders() {
                forwarder.stop().await;
            }
        }
        if let Some(discovery) = &self.discovery {
            discovery.stop();
        }
        if let Some(projects) = &self.projects {
            projects.stop_all().await;
        }
        // §5: all shells die with `cadred`, and they die **before** the port closes. Synchronous by
        // design — `ShellManager::stop_all` issues the kills rather than waiting for them, because a
        // `Future` here would only add a way for a shutdown path to forget to poll it.
        self.shells.stop_all();
        self.manager.stop_all().await;
        if let Some(power) = self.power.clone() {
            let _ = tokio::task::spawn_blocking(move || power.stop()).await;
        }
        let _ = self.server.stop().await;
        if let Some(lock) = &self.lock {
            lock.release();
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error(transparent)]
    Lock(#[from] crate::lock::LockError),
    #[error("the daemon could not bind its port: {0}")]
    Bind(#[from] cadre_transport::ServerError),
    #[error("the state directory {path} could not be created: {source}")]
    StateDir {
        path: std::path::PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid plugin profile: {0}")]
    Profile(String),
}

/// Compose and start.
///
/// # Errors
///
/// The state dir cannot be created, the lock is held by a live daemon, or the port is taken.
pub async fn start_daemon(options: DaemonOptions) -> Result<DaemonHandle, StartError> {
    let config_dir = crate::paths::default_config_dir();
    let state_dir = options
        .state_dir
        .clone()
        .unwrap_or_else(|| config_dir.clone());
    let boot = options.boot.as_ref();
    crate::boot::enter(boot, "creating the state directory");
    crate::paths::ensure_state_dir(&state_dir).map_err(|source| StartError::StateDir {
        path: state_dir.clone(),
        source,
    })?;
    // Every start, not only the first: owner-only ACL on Windows, group/other bits stripped from
    // what is already there on Unix, and temp files from exited writers swept (#755). Before the
    // lock and before anything opens `cadre.db`, so nothing below is racing it. Never fatal.
    //
    // **Both directories, because they are not always the same one.** `--state-dir` moves the
    // daemon's own runtime state, but `accounts/`, `user.json`, `bindings/` and `fence.json` are
    // read and written through `config_dir`, which `--state-dir` does not move -- so a daemon
    // pointed at `/srv/cadre` leaves every key where it was, in `~/.cadre`, and hardening only the
    // former would tighten the directory holding nothing secret. Deduped for the ordinary case,
    // where both are `~/.cadre` and a second walk would double the log lines.
    crate::boot::enter(boot, "hardening the state directory");
    let mut hardening_log = Vec::new();
    if config_dir != state_dir {
        hardening_log.extend(crate::harden::harden_state_dir(&config_dir).log_lines(&config_dir));
    }
    hardening_log.extend(crate::harden::harden_state_dir(&state_dir).log_lines(&state_dir));
    // Older `accounts.bak-*` copies of the account store hold full plaintext root keys (#649), and
    // `accounts/` is read through `config_dir`, so this is where they are. Only now that
    // `cadre accounts export-recovery-key` exists is there a formal replacement for the copies #649
    // calls the best informal recovery route -- see the module for why the newest survives and why
    // an empty one is not a survivor. Never fatal, like the hardening above.
    crate::boot::enter(boot, "pruning old account backups");
    hardening_log.extend(crate::account_backups::log_lines(
        &crate::account_backups::prune_old_account_backups(&config_dir),
    ));

    // 16 random bytes per boot: the tie-breaker that tells a live lock holder from a recycled pid
    // (§7.6). 32 for the loopback token (§12.3). `uuid::Uuid::new_v4` is the workspace's only
    // pinned CSPRNG consumer, and two of them concatenated is 32 bytes of the same entropy source
    // `getrandom` gives — which is what `randomBytes` is. Recorded because "a uuid as a token"
    // looks like a shortcut and is not: what matters is the source, not the formatting.
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let started_at = crate::timestamps::now_utc_millis();

    // The bindings on disk **at this instant**, and it is no longer the uplink list: uplinks come
    // from `uplinks.reconcile()` at step (4), which re-reads. What this read is still for is the two
    // *attribution* decisions that have to be made before the server binds -- mirror discovery's
    // machine id, and seeding the default binding for local spawns -- because both are wired into
    // objects constructed below. Each is re-derivable at runtime to the extent it can be: the
    // default binding is a shared cell the reconcile fills in (see `crate::host::DefaultBinding`),
    // while mirror discovery's machine id is fixed for the life of the process, so a *discovered*
    // session on a daemon enrolled after boot is still attributed to `"local"`. Stated rather than
    // hidden: it is the pre-existing multi-binding limit (`DaemonHost::with_default_binding`),
    // reached by a second route. Sessions the app *spawns* are unaffected -- those come over the
    // local socket and read the cell. Making discovery's attribution dynamic too means an API change
    // in `cadre_daemon_support::mirror`, which is a separate change from this one. (Raised by
    // review, which was right that boot and runtime differ here even though the uplink wiring does
    // not.)
    let bindings = if options.relay {
        crate::paths::read_bindings(&config_dir)
    } else {
        Vec::new()
    };

    // The id this daemon stamps its own work with, resolved **once** and then used for both the
    // stamping and the advertising, because those two drifting apart is a bug we shipped.
    //
    // It is derived from `bindings` above, i.e. from the set as it was at startup, which is what
    // makes it different from the `bindings` field on `daemon.info.result`: that one is recomputed
    // live on every call, since the enrolment UI has to see a binding the moment it is created.
    // Mirror attribution cannot be live in the same way (see the note above `bindings`), so a
    // daemon enrolled while running advertises a binding whose machine id it is *not* stamping
    // with, for the rest of the process.
    //
    // The client used to reconstruct this by reading `bindings[0]` itself, which is right only when
    // the binding predates the daemon. In the ordinary onboarding order -- run the app, then enrol
    // -- it renamed the machine row to a cuid that no session on disk carried, and every one of
    // this daemon's conversations fell into a synthesized off-roster machine. So the daemon states
    // it instead: `DaemonInfoResult::machine_id`.
    let stamped_machine_id = bindings
        .first()
        .map_or_else(|| "local".to_string(), |b| b.machine_id.clone());

    // (1) Before the bind, so the operator gets the lock's error rather than EADDRINUSE.
    crate::boot::enter(boot, "taking the daemon lock");
    let lock = if options.lock {
        Some(
            crate::lock::acquire(&crate::lock::AcquireOptions {
                state_dir: state_dir.clone(),
                port: options.port,
                nonce: nonce.clone(),
                token: token.clone(),
                started_at: started_at.clone(),
                started_by: options.started_by,
            })
            .await?,
        )
    } else {
        None
    };

    // **The one construction that wires provider profiles into spawned sessions.** Every other
    // `create_adapter_registry` call in this workspace is a test with no state directory, so the
    // store is a parameter of the *daemon's* registry rather than of the constructor everything
    // shares. See `adapters::create_adapter_registry_with` and `providers::ProvidersStore::session_env`.
    crate::boot::enter(boot, "building the adapter registry");
    let providers = Arc::new(crate::providers::ProvidersStore::new(state_dir.clone()));
    // **Before any adapter resolves anything**: the owner's choice of executable is what every
    // resolver consults, and an availability probe that ran first would memoise a program the owner
    // told this machine not to launch. See `crate::executables`.
    crate::executables::apply(&state_dir);
    /*
      **The Node store is built here, ahead of the registry, because the Claude driver needs it.**
      It was built below, beside the plugin supervisor, and that ordering quietly made the driver's
      resolver unusable: `create_adapter_registry_with` ran first and had nothing to inject, so a
      machine whose only Node is a configured or downloaded one could not start Claude even though
      the Settings page offered it. Construction order is not visible in either function's signature,
      which is why this went unnoticed. (Raised by an independent review.)

      One store for the driver, the supervisor and the `machine.node.*` commands the Settings page
      asks, so what Settings shows is exactly what a spawn runs. And one HTTP client for both things
      this daemon downloads — a Node runtime and a plugin package — so there is one trust decision
      per process rather than two.
    */
    let http = Arc::new(crate::http::DaemonHttpTransport::new());
    let node_runtime = Arc::new(crate::node_runtime::NodeRuntimeStore::new(
        &state_dir,
        Arc::clone(&http),
    ));
    // Computer use (`crate::computer_use`): one store for the adapters, which give each session the
    // owner starts its `computer-use` server, and for the `machine.computerUse.*` commands, so what
    // Settings shows is what a session gets. Built here for the Node store's reason: the registry
    // needs it.
    let computer_use = Arc::new(crate::computer_use::ComputerUseStore::new(
        &state_dir,
        Arc::clone(&http) as Arc<dyn crate::node_runtime::Downloader>,
    ));
    // Built before the registry and the plugins both, because it joins them: the plugins decide
    // which providers are turned off and the registry's adapters refuse to run those.
    let provider_gate = Arc::new(crate::provider_gate::ProviderGate::new());
    // Plugin tools for agents (spec 2026-10-16), likewise built before both: the adapters give a
    // session its `cadre` server, and the plugins are what the server calls. Its endpoint is bound
    // here; a daemon that cannot bind it runs without plugin tools rather than not at all.
    let agent_tools = Arc::new(crate::agent_tools::AgentTools::new(
        stamped_machine_id.clone(),
    ));
    if let Err(err) = agent_tools.start().await {
        eprintln!("cadred: plugin tools for agents are unavailable: {err}");
    }
    // Plugin skills and prompts (spec 2026-10-16): prompts are the session manager's to list and
    // expand; skills are copied for a session as it starts (`AgentTools::skills_dir`). The copies no
    // session has used for a month are swept now, by age: an agent may outlive a crashed daemon.
    let agent_prompts = Arc::new(crate::agent_skills::AgentPrompts::default());
    crate::agent_skills::sweep(&state_dir, std::time::SystemTime::now());
    let registry = Arc::new(create_adapter_registry_with(
        Some(Arc::clone(&providers)),
        Some(Arc::clone(&node_runtime)),
        Some(Arc::clone(&provider_gate)),
        Some(Arc::clone(&agent_tools)),
        Some(Arc::clone(&computer_use)),
    ));
    // One registry, shared with `vcs.status` below so a root is detected the way a project is.
    let vcs_registry = Arc::new(create_vcs_registry());
    let projects = Arc::new(ProjectManager::new(ProjectManagerDeps {
        vcs: Arc::clone(&vcs_registry),
        store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
            state_dir.join("state.json"),
        )),
        worktree_root: Some(state_dir.join("worktrees")),
        new_id: cadre_daemon_support::projects::uuid_ids(),
        create_watcher: cadre_daemon_support::projects::default_create_watcher(),
        // Wired below, not here: the shell manager is built *from* this project manager, so the
        // probe cannot be a constructor argument. An empty closure is the state until then, and
        // `on_shell_cwds` replaces it before any command can be answered.
        shell_cwds: Arc::new(Vec::new),
    }));
    // **Immediately, and before anything asks which folders are registered.**
    //
    // `list_projects()` is synchronous and empty until the registry hydrates, and hydration used to
    // happen only inside a *command* handler. Everything this function does afterwards therefore ran
    // against an empty registry: the mirror-title purge below deleted the entire cache every boot,
    // and `MirrorDiscovery`'s publish scope handed `binding_id: None` to every conversation the boot
    // sweep adopted — permanently, because `list` decides it once. See
    // `ProjectManager::hydrate` for the full account.
    //
    // A failure is logged rather than fatal: an unhydrated registry is exactly the behaviour that
    // predates this call, and a daemon that refuses to start because it could not read `state.json`
    // would be a worse answer than one that starts with no projects and picks them up on the first
    // command.
    crate::boot::enter(boot, "reading the project registry");
    if let Err(err) = projects.hydrate().await {
        eprintln!("[cadred] the project registry could not be read at boot ({err})");
    }

    let mut deps = Deps::new(Arc::clone(&registry));
    let gear_zero_inputs = crate::gear_zero_input::Controller::new(&state_dir);
    deps.input_observer = Some(gear_zero_inputs.clone());
    deps.plugin_prompts = Some(Arc::clone(&agent_prompts) as Arc<dyn cadre_daemon::PluginPrompts>);
    /*
        A session's cwd becomes an `fs.*` grant, so one started in the state directory used to hand
        the UI everything in it. `create_fs_authorizer` refuses those reads above the grants; this
        pair refuses the *spawn*, so the mistake is reported when it is made rather than as a
        session whose files will not open. Same two paths as the authorizer's protected root, so
        the two cannot disagree about which directory is which.
    */
    deps.refuse_cwd_under = vec![state_dir.clone()];
    deps.refuse_cwd_except = vec![state_dir.join("worktrees")];
    // What tells `occupied` from `dead` for a conversation this daemon does not execute. Always
    // constructed, never conditional on mirroring being on: without it every discovered session
    // reads `occupied` forever, which is the cautious answer but also a permanently unusable one.
    let occupant_processes: Arc<dyn cadre_daemon_support::liveness::ProcessProbe> =
        Arc::new(crate::process_versions::VersionedProcessProbe::new());
    deps.liveness = Some(Arc::new(BridgedLiveness(Arc::new(
        cadre_daemon_support::liveness::VendorLiveness::new()
            .with(
                cadre_protocol::generated::Vendor::Claude,
                Arc::new(cadre_daemon_support::liveness::ClaudeLiveness::new(
                    cadre_daemon_support::liveness::ClaudeLivenessOptions {
                        processes: Some(Arc::clone(&occupant_processes)),
                        ..Default::default()
                    },
                )),
            )
            .with(
                cadre_protocol::generated::Vendor::Codex,
                Arc::new(cadre_daemon_support::liveness::CodexLiveness::new(
                    cadre_daemon_support::liveness::CodexLivenessOptions {
                        processes: Some(occupant_processes),
                        ..Default::default()
                    },
                )),
            ),
    ))));
    deps.resolve_target = Some(Arc::new(ProjectTargets(Arc::clone(&projects))));
    // **One store, shared by `Arc` with every forwarder.** Two stores are two epochs for one
    // archive, and the archive epoch invariant — the key that sealed a chunk must be the key
    // wrapped at `(archiveId, chunk.keyId, recipient)` — then breaks *silently*: the manifest looks
    // healthy and the loss surfaces when someone tries to recover a transcript months later.
    // `Deps::new` defaults to a fresh store, so a wrong wiring here compiles and is invisible at
    // build time; `the_manager_and_every_forwarder_share_one_session_key_store` is the fence.
    let session_keys = wire_session_keys(&mut deps);
    // §2.2's durable half. Both open lazily — the SQLite file is not created until something is
    // written, so a daemon started and stopped leaves no database behind.
    //
    // **Held concretely and shared twice**: the same handle backs `conversations` and
    // `session_meta_store` below, because `session_meta` is a table in this very database and a
    // second `SqliteConversationStore` would be a second connection — and therefore a second lock —
    // on one file.
    let conversations = Arc::new(
        cadre_daemon_support::conversation::SqliteConversationStore::new(
            state_dir.join("cadre.db"),
        ),
    );
    deps.conversations = Some(Arc::clone(&conversations) as Arc<_>);
    deps.vault = Some(Arc::new(
        cadre_daemon_support::conversation::TranscriptVault::new(state_dir.join("transcripts")),
    ));
    deps.locate_transcript = Some(Arc::new(crate::transcripts::VendorTranscripts::new(
        &state_dir,
    )));
    deps.vendor_transcript_path = Some(Arc::new(crate::transcripts::VendorTranscripts::new(
        &state_dir,
    )));
    // The portable CADRE transcript every archive seals beside the raw one at finalize. Wired
    // whether or not `archive` is (it is not, below): it is consulted only by an archiver, so it
    // costs nothing until archiving is turned on, and turning it on then needs no second plumbing.
    deps.portable_history = Some(Arc::new(crate::portable_history::PortableHistory));
    // `archive` stays `None`, which `cadre-daemon` documents as a *supported* configuration rather
    // than a degraded one: grants release at epoch 0 and everything else is unchanged. It is not
    // wired because `archiveDepsFor` needs a relay-authenticated `ArchiveClient` — a signed
    // challenge against `user.json` — and this crate has no relay credential flow (`cadre login` is
    // among the CLI commands deliberately not ported here). The key store above is shared anyway,
    // so turning archiving on later is one field, not a re-plumbing.
    let mirror_config = crate::paths::read_mirror_config(&state_dir);
    if let Some(max) = mirror_config.max_live_mirrors {
        deps.max_live_mirrors = max;
    }
    if let Some(ms) = turn_timeout_override() {
        deps.turn_timeout_ms = ms;
    }
    // Where `session.rename` and `session.setDone` are remembered: the `session_meta` table in the
    // database above, not a file of its own. `done` shipped with a `~/.cadre/done.json` and rename
    // with nothing at all; one class of per-session user data now has one home.
    deps.session_meta_store = Some(Arc::clone(&conversations) as Arc<_>);
    // The same `cadre.db`, a third facet of it. See `cadre_daemon_support::mirror_title` for why the
    // derived title is its own table rather than a column on `session_meta`.
    deps.mirror_title_store = Some(Arc::clone(&conversations) as Arc<_>);
    // The fourth facet of the same `cadre.db`: what `locate` read out of each transcript, so the boot
    // sweep stats the vendor roots instead of re-reading every file under them.
    deps.mirror_entry_store = Some(Arc::clone(&conversations) as Arc<_>);
    // The fifth: who composed each turn this daemon delivered, so a conversation rebuilt from the
    // vendor's transcript -- after a restart, or paged in past the replay ring -- still says (#1133).
    deps.turn_attribution_store = Some(Arc::clone(&conversations) as Arc<_>);
    let session_meta_cap = deps.session_meta_cap;
    // Taken **out of `Deps`** rather than constructed beside it, so a shell's coalescing window and
    // a session's terminal run on one clock. Two `TokioTimers` would work and would also be two
    // answers to "how long may a burst accumulate", discoverable only by watching two terminals
    // behave differently.
    let timers = Arc::clone(&deps.timers);
    let manager = SessionManager::new(deps);
    // The second half of the worktree/session join. Registered *after* the manager exists because
    // the wiring is circular -- `deps.resolve_target` above is built from `projects`, so `projects`
    // is necessarily older than `manager` -- and unwired this reports no activity at all rather than
    // the daemon's clock, which is the whole of #367.
    projects.on_session_activity(crate::projects::session_activity_probe(&manager));
    // Carry an existing `~/.cadre/done.json` into the table, once, **before** the hydrate below reads
    // it. The file merged only hours before the table did, so nobody can have much in it, but a
    // silent loss is still a silent loss and the read is cheap. The file itself is left on disk; a
    // marker row in `daemon_meta` is what stops this running twice. A failure here costs the carried
    // flags and not the boot, for the same reason a malformed store does.
    crate::boot::enter(boot, "reading cadre.db");
    if let Err(err) = cadre_daemon_support::session_meta::fold_legacy_done_file(
        &state_dir.join("done.json"),
        &conversations,
        session_meta_cap,
        &crate::timestamps::now_utc_millis(),
    )
    .await
    {
        eprintln!("[cadre] the old done.json could not be carried over ({err})");
    }
    // **Before anything can register a session**, and in particular before mirror discovery's first
    // sweep: the metadata is consulted synchronously while a summary is built, so a summary built
    // ahead of this read would come back un-named and un-filed and stay that way until the daemon
    // restarted. This is the one and only read of the table.
    manager.hydrate_session_meta().await;
    // Before discovery starts, for `hydrate_session_meta`'s reason: the set is read under the state
    // lock while the first summaries are built, and a title that arrives after them is a roster that
    // named every conversation after its folder first.
    manager.hydrate_mirror_titles().await;
    // Before discovery for a sharper version of the same reason: the first sweep consults this set to
    // decide which transcripts it has to open at all, so a hydrate landing after it would re-read the
    // whole corpus — the exact cost the table exists to remove.
    manager.hydrate_mirror_entries().await;
    // Before discovery too: a mirror attached the moment it is registered has its tail rebuild the
    // conversation from the transcript, and every turn it reads asks this set who composed it.
    manager.hydrate_turn_attributions().await;
    // **Nothing is purged from it.** Issue #485 used to delete every hydrated title whose folder was
    // not registered; that pass is gone, because the table is now written for every conversation on
    // the machine rather than only the publishable ones. See `MirrorDiscovery::derive_titles` for
    // why the trade was made, and note that the gate which keeps a title *off a relay* is a
    // different one — `binding_id`, decided in `MirrorDiscovery::list` from the same
    // `crate::mirror::publish_scope` — and is untouched.

    // The two subsystems `lib.rs` used to name as absent. Both are constructed unconditionally: an
    // `fs.*` or `shell.*` command reaching a daemon that has neither is not refused, it is
    // *unanswered*, and a client waits forever for a reply nothing will send.
    crate::boot::enter(boot, "loading plugins and wiring the services");
    let fs = crate::fs::create_fs_manager(&projects, &manager, &state_dir);
    // The Asset Studio's session -> workspace -> role chain is the filesystem's, shared rather than
    // rebuilt: `create_fs_authorizer` is the one policy object and the studio only puts the session
    // table in front of it. The service child is not started here: the supervisor spawns it on the
    // first call and stops it when idle. The credential store is the daemon's own, so a key pasted on
    // the Providers page is the one the next operation runs with.
    // Which Node runs that child. One store for the supervisor and for the `machine.node.*`
    // commands the Settings page asks, so what Settings shows is exactly what a spawn runs. And one
    // HTTP client for both things this daemon downloads -- a Node runtime and a plugin package
    // (`InstallDeps`, below) -- so there is one trust decision per process rather than two.
    let http = Arc::new(crate::http::DaemonHttpTransport::new());
    let node_runtime = Arc::new(crate::node_runtime::NodeRuntimeStore::new(
        &state_dir,
        Arc::clone(&http),
    ));
    // The plugin system's shared half, handed to the local host **and** every binding's relay host:
    // one roster revision, one settlement per service plugin, one Node runtime. Built here, before
    // either host, so neither builds a private one -- and before the routers, because every
    // Node-backed router locates its service child through its roster at every spawn. The
    // routers attach below, once built, so a `plugin.call` arriving over a relay reaches the same
    // service the local socket would.
    let plugins_shared = Arc::new(
        crate::plugins::PluginsShared::new(state_dir.clone(), manager.clone())
            .with_node_runtime(Arc::clone(&node_runtime))
            .with_provider_gate(Arc::clone(&provider_gate)),
    );
    plugins_shared.set_machine_id(stamped_machine_id.clone());
    plugins_shared.set_providers(Arc::clone(&providers));
    plugins_shared
        .apply_profile(options.profile.as_deref())
        .map_err(StartError::Profile)?;
    agent_tools.set_plugins(&plugins_shared);
    plugins_shared.set_computer_use(Arc::clone(&computer_use));
    agent_prompts.set_plugins(&plugins_shared);
    let asset_studio = crate::asset_studio::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        state_dir.clone(),
        Arc::clone(&node_runtime),
        // `Weak`, not `Arc`: the shared half holds this router (below), so a strong reference back
        // would be a cycle that kept the supervisor -- and a `kill_on_drop` child -- alive past the
        // daemon's teardown. The hosts hold it strongly for as long as a spawn can be asked for.
        {
            let shared = Arc::downgrade(&plugins_shared);
            Arc::new(move || {
                shared
                    .upgrade()?
                    .service_entry(crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID)
            })
        },
    )
    .with_credentials(crate::asset_studio::StudioCredentials::with_store(
        Arc::clone(&providers),
        Arc::new(crate::asset_studio::ProcessEnv),
    ));
    let godot_play = crate::godot_play::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        state_dir.clone(),
    );
    let scene_assets = crate::scene_assets::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        state_dir.clone(),
    );
    plugins_shared.set_service(
        crate::game_export::PLUGIN_ID,
        Arc::new(crate::game_export::Router::new(
            crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
            ),
        )),
    );
    let gear_zero_sync = crate::gear_zero_sync::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        state_dir.clone(),
    );
    // Unreal Farm. The one router whose work crosses machines, so it is the one handed the peer
    // bridge: `config_dir` rather than `state_dir`, because the account it signs peer calls as
    // lives in `accounts/`, which `--state-dir` deliberately does not move. Its own machine id is
    // passed so a call naming this machine is answered with "use the local tools" instead of being
    // sent over the relay to arrive back here.
    let peer_caller = Arc::new(crate::peer::PeerCaller::new(
        config_dir.clone(),
        Arc::clone(&http) as Arc<dyn cadre_archive::HttpTransport>,
    ));
    plugins_shared.set_peer(Arc::clone(&peer_caller) as Arc<dyn crate::peer::PeerCalls>);
    let unreal_farm = crate::unreal_farm::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        peer_caller,
        stamped_machine_id.clone(),
    );
    // Every daemon-runtime service's router, attached under its id. One router per plugin, attached
    // once; `set_service` keeps the first, so nothing below can swap one out from under a live call.
    plugins_shared.set_service(
        crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
        Arc::new(asset_studio.clone()),
    );
    plugins_shared.set_service(crate::godot_play::PLUGIN_ID, Arc::new(godot_play));
    #[cfg(any(target_os = "macos", windows))]
    let hidden_store = crate::web_preview::hidden_playtest::Store::new(&config_dir);
    #[cfg(any(target_os = "macos", windows))]
    let hidden_playtests = crate::web_preview::hidden_playtest::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        hidden_store.clone(),
        node_runtime.clone(),
        {
            let weak = Arc::downgrade(&plugins_shared);
            Arc::new(move || weak.upgrade()?.service_entry("cadre.phone-check"))
        },
        stamped_machine_id.clone(),
    );
    #[cfg(any(target_os = "macos", windows))]
    plugins_shared.set_service("cadre.phone-check", Arc::new(hidden_playtests.clone()));
    #[cfg(any(target_os = "macos", windows))]
    plugins_shared.set_service(
        crate::web_preview::PLUGIN_ID,
        Arc::new(
            crate::web_preview::Router::new(crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
            ))
            .with_writer_manager(manager.clone())
            .with_hidden_playtests(hidden_playtests.clone()),
        ),
    );
    #[cfg(any(unix, windows))]
    let builds = {
        let builds = crate::build_execution::router::Router::new(
            crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
            ),
            manager.clone(),
            config_dir.clone(),
        );
        #[cfg(any(target_os = "macos", windows))]
        let builds = builds.with_proofs(hidden_store.clone(), registry.clone(), providers.clone());
        plugins_shared.set_service(
            crate::build_execution::router::PLUGIN_ID,
            Arc::new(builds.clone()),
        );
        builds
    };
    plugins_shared.set_service(
        crate::coordinator::router::PLUGIN_ID,
        Arc::new(crate::coordinator::router::Router::new(
            crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
            ),
            manager.clone(),
            config_dir.clone(),
        )),
    );
    // Gear Zero Help and the Gear Zero asset library share Gear Zero Sync's credentials and
    // directory locks, so they are views of its router rather than routers of their own.
    let gear_zero_help = gear_zero_sync.help_router();
    let tripo = crate::tripo::Router::new(
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        ),
        &state_dir,
        http.clone(),
    );
    plugins_shared.set_service(crate::tripo::PLUGIN_ID, Arc::new(tripo.clone()));
    let gear_zero_assets = gear_zero_sync.assets_router().with_tripo(tripo);
    #[cfg(any(unix, windows))]
    let gear_zero_assets = gear_zero_assets.with_builds(builds);
    let gear_zero_assets = gear_zero_assets.with_inputs(gear_zero_inputs, manager.clone());
    plugins_shared.set_service(crate::gear_zero_sync::PLUGIN_ID, Arc::new(gear_zero_sync));
    plugins_shared.set_service(
        crate::gear_zero_sync::HELP_PLUGIN_ID,
        Arc::new(gear_zero_help),
    );
    plugins_shared.set_service(
        crate::gear_zero_assets::PLUGIN_ID,
        Arc::new(gear_zero_assets),
    );
    plugins_shared.set_service(crate::scene_assets::PLUGIN_ID, Arc::new(scene_assets));
    plugins_shared.set_service(crate::unreal_farm::PLUGIN_ID, Arc::new(unreal_farm));
    // The forge plugins (GitHub, GitLab) extend the Git panel through these routers. They read a
    // session's own record through the history service, which is built further down; the cell is
    // filled there, and a call that lands before it answers without session provenance.
    let forge_history: Arc<std::sync::OnceLock<Arc<crate::history::HistoryService>>> =
        Arc::new(std::sync::OnceLock::new());
    for forge in [crate::forges::Forge::GitHub, crate::forges::Forge::GitLab] {
        plugins_shared.set_service(
            forge.plugin_id(),
            Arc::new(crate::forges::Router::new(
                forge,
                crate::asset_studio::StudioAuthorizer::new(
                    Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                    crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
                ),
                Arc::clone(&forge_history),
                state_dir.clone(),
            )),
        );
    }
    // And a generic router for every `node` service the roster holds (UI Studio, today): the same
    // session -> workspace -> role chain in front of a supervised child whose method list is the
    // manifest's. After the daemon routers, so the first-wins rule above cannot be pre-empted by a
    // package that declared a `node` service under one of their ids.
    let node_services = plugins_shared.attach_node_services(
        || {
            crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
            )
        },
        Arc::clone(&node_runtime),
    );
    let native_services = plugins_shared.attach_native_services(|| {
        crate::asset_studio::StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
        )
    });
    // Said once at boot, because the symptom of a package that did not load is a plugin that is
    // simply absent -- from the Store, and from every `plugin.call` answer ("This machine has no
    // plugin") -- and a developer in a checkout without built `dist/` needs to be told why rather
    // than left to suspect the router.
    {
        let broken = plugins_shared.roster().broken;
        let attached = if node_services.is_empty() {
            "none".to_string()
        } else {
            node_services.join(", ")
        };
        let attached_native = if native_services.is_empty() {
            "none".to_string()
        } else {
            native_services.join(", ")
        };
        eprintln!(
            "[cadre] plugins: node services attached: {attached}; native services attached: {attached_native}; {} package(s) did not load",
            broken.len()
        );
        for entry in &broken {
            eprintln!(
                "[cadre] plugins: {} did not load: {}",
                entry.directory, entry.reason
            );
        }
    }
    // What an install needs from the daemon around it, attached **once** and shared by both surfaces:
    // the HTTP client above, the same session -> workspace -> role chain every service router is built
    // with (a factory, because each router owns its own authorizer), the one Node runtime store, and
    // this build's platform and archive cap. Built after the routers because a `daemon`-runtime service
    // is refused at install unless this build already has a router for it -- so the check an install
    // makes must run against the registry as it will be, not as it was mid-composition.
    plugins_shared.set_install_deps(Arc::new(crate::plugins::install::InstallDeps {
        downloader: http as Arc<dyn crate::node_runtime::Downloader>,
        authorizer: {
            let projects = Arc::clone(&projects);
            let manager = manager.clone();
            let state_dir = state_dir.clone();
            Arc::new(move || {
                crate::asset_studio::StudioAuthorizer::new(
                    Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                    crate::fs::create_fs_authorizer(&projects, &manager, &state_dir),
                )
            })
        },
        node_runtime: Arc::clone(&node_runtime),
        platform: crate::plugins::install::current_platform(),
        max_archive_bytes: crate::plugins::install::MAX_ARCHIVE_BYTES,
        max_unpacked_bytes: crate::plugins::unpack::MAX_UNPACKED_BYTES,
        write_index: Arc::new(crate::plugins::install::record_installed),
    }));

    let shells = Arc::new(crate::shell::create_shell_manager(
        &projects, &manager, &state_dir, timers,
    ));

    /*
      **The removal guard's second input** (#1138): where the live terminal panels are running.

      Wired here because this is the only place that holds both — the shell manager is built from the
      project manager, so it cannot be a constructor argument — and wired at all because an *unwired*
      probe answers "nothing is using any directory", which is the permissive answer. A checkout that
      is a running build's cwd must not be deletable, and only this probe can see it.

      A `Weak` rather than an `Arc`: the closure is installed into the manager and would otherwise
      keep the shell manager alive past `stop_all`, which is how a daemon that is shutting down keeps
      reporting terminals it has already killed.
    */
    {
        let shells = Arc::downgrade(&shells);
        projects.on_shell_cwds(Arc::new(move || {
            shells
                .upgrade()
                .map(|shells| shells.live_cwds())
                .unwrap_or_default()
        }));
    }

    // The relay uplinks, as an object rather than as a loop. Constructed here -- before
    // `daemon.info` and before the host -- because both read it: `info` must report what this daemon
    // is *carrying* rather than what it booted with, and the host shares the default-binding cell so
    // a binding that arrives later is attributed to. Nothing is started yet; that is step (4).
    let default_binding = crate::host::DefaultBinding::unset();
    if let Some(first) = bindings.first() {
        default_binding.claim_if_unset(&first.binding_id);
    }
    // Which binding a session belongs to, by the folder it runs in (#203 SD). The default binding
    // above is now only the answer when every enrolled binding is one account's; see
    // `crate::attribution`. Bindings are read from disk on each question, so a binding enrolled
    // while the daemon runs is routed to from then on. The owner index lives in the state dir,
    // beside `state.json`, which is the registry it annotates.
    let project_owners = Arc::new(crate::attribution::ProjectOwners::load(&state_dir));
    let attribution = Arc::new(crate::attribution::Attribution::new(
        Arc::clone(&project_owners),
        if options.relay {
            crate::attribution::bindings_on_disk(config_dir.clone())
        } else {
            Arc::new(Vec::new)
        },
        default_binding.clone(),
    ));
    // Folders registered before the owner index existed are recorded as the one account's, once
    // (decision 7). After `projects.hydrate()` above, so the registry is the real one.
    crate::attribution::migrate_legacy_owners(
        &attribution,
        &projects
            .list_projects()
            .into_iter()
            .map(|project| project.path)
            .collect::<Vec<_>>(),
    );
    // The user-added half of the model advertisement. Built here, shared by all three readers --
    // `daemon.info`, every binding's `uplink.hello`, and the `machine.models.*` commands -- because
    // a machine that described its models differently on two channels is the defect
    // `AdapterRegistry::advertisement` exists to prevent, one field over.
    let models = Arc::new(crate::models::ModelsStore::new(state_dir.clone()));

    /*
      What this box calls itself, and the way a change to it reaches every relay.

      The cell exists because the two halves need each other: the store's broadcast fans out over
      `BindingUplinks::forwarders`, and `BindingUplinks` is built below holding this store. A `Weak`
      rather than an `Arc` so that pair is not a cycle -- the uplinks own the store, never the other
      way round -- and an unset or dead cell simply drops the broadcast, which is the right answer
      for a daemon started with `--no-relay` and for one being torn down.

      Dropping it is not a lost write either: the value is in `config.json`, and the next connect
      carries it on the hello.
    */
    let uplinks_for_name: Arc<
        std::sync::OnceLock<std::sync::Weak<crate::bindings::BindingUplinks>>,
    > = Arc::default();
    // Pay for the hostname probe here, once, where blocking is ordinary -- rather than on the
    // request path, where on macOS it is a `hostname` process per `machine.name.read`.
    crate::machine_name::prime();
    let machine_name = Arc::new(crate::machine_name::MachineNameStore::new(&state_dir, {
        let cell = Arc::clone(&uplinks_for_name);
        Arc::new(move |name: Option<String>| {
            let Some(uplinks) = cell.get().and_then(std::sync::Weak::upgrade) else {
                return;
            };
            for forwarder in uplinks.forwarders() {
                forwarder.announce_machine_name(name.clone());
            }
        })
    }));

    // The transcript index and the one service that reads it, built **before** both surfaces so
    // they share it. The cell is empty until mirror discovery exists — which is after the server is
    // serving, several steps below — and that is precisely why it is a cell. See
    // [`crate::search::MirrorIndex`].
    let mirror_index = crate::search::MirrorIndex::new();
    let search = crate::search::SearchService::new(
        manager.clone(),
        Arc::new(crate::transcripts::VendorTranscripts::new(&state_dir)),
        Arc::clone(&mirror_index),
    );
    // The same index, and for the same reason it is shared with `search`: a scroll-up over a
    // binding must reach the transcripts a local one reaches. See [`crate::history`].
    let history = crate::history::HistoryService::new(
        manager.clone(),
        Arc::new(crate::transcripts::VendorTranscripts::new(&state_dir)),
        Arc::clone(&mirror_index),
    );
    // `session.branch` reads its source through the same lookup (#1027).
    manager.set_branch_source(Arc::clone(&history) as Arc<dyn cadre_daemon::branch::BranchSource>);

    /*
      Per-file VCS status comes from the VCS plugins (owner, 2026-10-21): every worktree watcher asks
      the plugin that claims its project's kind first, and `vcs.status` answers from the same source.
      The daemon's built-in providers answer only for a kind no enabled plugin claims.
    */
    projects.on_file_status(Arc::new(crate::plugins::vcs_status::PluginVcsStatus::new(
        Arc::clone(&plugins_shared),
        stamped_machine_id.clone(),
    )));
    history.set_vcs_status(Arc::new(crate::vcs_status::VcsStatusReader::new(
        Arc::clone(&vcs_registry),
        Arc::clone(&projects),
    )));
    let _ = forge_history.set(Arc::clone(&history));
    plugins_shared.set_history(Arc::clone(&history));

    // Prompt enhancement (#1001): **one** service for the machine, held by the local socket's host
    // and by every relay binding, so its in-flight cap and its cancel table see every enhancement
    // here whichever surface started it. The same registry and advertisement a spawn uses, so an
    // enhancement starts the vendor a spawn would.
    let prompt_enhancer = Arc::new(
        crate::prompt_enhance::PromptEnhancer::new(
            Arc::clone(&registry),
            {
                let registry = Arc::clone(&registry);
                let models = Arc::clone(&models);
                Arc::new(move || advertisement_with_custom(&registry, &models))
            },
            models.state_dir().to_path_buf(),
        )
        // A settings write is announced to every window: the local socket's subscribers, and -- through
        // the forwarder's machine-broadcast gate -- every relay viewer of this machine.
        .with_broadcast({
            let manager = manager.clone();
            Arc::new(move |event| manager.broadcast(event))
        }),
    );

    let uplinks = options.relay.then(|| {
        Arc::new(crate::bindings::BindingUplinks::new(
            config_dir.clone(),
            crate::bindings::UplinkDeps {
                manager: manager.clone(),
                registry: Arc::clone(&registry),
                // **The manager's store, by `Arc`.** A `SessionKeyStore::new()` here would compile,
                // run, and lose transcripts -- see where it is built above, and
                // `the_manager_and_every_forwarder_share_one_session_key_store`.
                session_keys: Arc::clone(&session_keys),
                shells: Arc::clone(&shells),
                // The same `ProjectManager` the local transport answers with, and doubly so for the
                // reason given for `fs` below: `fs`'s authorizer reads its roots out of *this*, so a
                // second registry here would hand a relay caller a different filesystem than the
                // local client sees.
                projects: Arc::clone(&projects),
                // The same `FsManager` the local transport answers with, not a second one. Its
                // authorizer is built from this daemon's projects, worktrees and session cwds, so a
                // second instance would grant a different set of roots to a remote collaborator --
                // and, like the key store, it would compile. Cheap to clone, and every clone shares
                // one pending-write table, so a clone is the same manager.
                fs: fs.clone(),
                // The same store `daemon.info` and the local socket read, so a
                // `machine.models.write` over one binding is visible everywhere at once. A second
                // instance would compile and would read the same file -- and would still be wrong
                // the moment anything here starts caching it.
                models: Arc::clone(&models),
                // The same store the local socket writes through, so a name set from either
                // surface is the one every binding advertises.
                machine_name: Arc::clone(&machine_name),
                // One client, one trust policy, shared by every binding: two would resolve the
                // platform trust store twice and could disagree about it.
                http: Arc::new(crate::http::DaemonHttpTransport::new()),
                // The same service the local socket answers with, so a search over a binding
                // enumerates the same history -- and, once discovery fills the cell, the same
                // mirror index. A second service would compile, and would silently answer from a
                // cell nothing ever published.
                search: Arc::clone(&search),
                history: Arc::clone(&history),
                plugins: Arc::clone(&plugins_shared),
                default_binding: default_binding.clone(),
                prompt_enhancer: Some(Arc::clone(&prompt_enhancer)),
                project_owners: Some(Arc::clone(&project_owners)),
            },
        ))
    });

    // Now that they exist, let a name change reach them. Before anything is started, so a write
    // that races the first connect still finds the forwarder it should tell.
    if let Some(uplinks) = uplinks.as_ref() {
        let _ = uplinks_for_name.set(Arc::downgrade(uplinks));
    }

    // The port is not known until `start()` returns, and `daemon.info` must report the bound one.
    let bound_port = Arc::new(AtomicU16::new(0));
    let info: crate::host::InfoFn = {
        let bound_port = Arc::clone(&bound_port);
        let registry = Arc::clone(&registry);
        let models_for_info = Arc::clone(&models);
        let state_dir = state_dir.clone();
        let uplinks = uplinks.clone();
        let nonce = nonce.clone();
        let started_at = started_at.clone();
        let info_machine_id = stamped_machine_id.clone();
        // Cheap to clone; every clone names the same daemon. Held here so `activeSessions` is
        // answered from the same manager the sessions actually live in.
        let manager_for_info = manager.clone();
        Arc::new(move || {
            // One probe pass for all three fields: `capabilities`, `adapters` and `unavailable` are
            // one statement about this machine, and asking three times would walk `PATH` three
            // times per call — and could answer differently within one message.
            let advertisement = advertisement_with_custom(&registry, &models_for_info);
            let port = bound_port.load(Ordering::SeqCst);
            DaemonInfoResult {
                r#type: DaemonInfoResult::TYPE.to_string(),
                pid: i64::from(std::process::id()),
                port: i64::from(port),
                url: format!("ws://127.0.0.1:{port}"),
                state_dir: state_dir.to_string_lossy().into_owned(),
                log_file: crate::paths::log_path(&state_dir)
                    .to_string_lossy()
                    .into_owned(),
                nonce: nonce.clone(),
                // Stated, never inferred — the same reason it is stated on the uplink hello: a
                // client reading this over a relay is not necessarily on this machine's OS.
                path_style: Some(cadre_protocol::host_path_style()),
                cadre_version: crate::CADRE_VERSION.to_string(),
                protocol_version: cadre_transport::PROTOCOL_VERSION.to_string(),
                // The one field here that differs between two builds (#451). The two versions above
                // are both a static `0.1.0` that has never been bumped, so without this a client
                // cannot tell a daemon built three weeks ago from one built a minute ago — and a
                // feature that had merged reads as a feature that does not exist.
                //
                // Local-only by construction: `daemon.info` is answered over the loopback socket
                // and is not answered for a relayed client at all, so nothing here reaches a remote
                // reader for whom a differing build would be normal rather than a mistake. Nothing
                // was added to `uplink.hello` below for that reason.
                build: crate::build_stamp(),
                // The Node this daemon spawns Node-based adapters with — and it spawns none: the
                // `claude` and `codex` executables are launched directly, so no interpreter is
                // resolved. The sentinel says that; readers omit the field rather than print it.
                //
                // This used to be `format!("none (rust cadred {CADRE_VERSION})")`, which put
                // cadred's version inside the *Node* field and made every reader render "node none
                // (rust cadred 0.0.0)". `cadre_version` above already carries that number, under
                // its own name, where a client can label it `cadred`.
                node_version: cadre_protocol::DAEMON_NODE_VERSION_NONE.to_string(),
                started_by: options.started_by,
                started_at: started_at.clone(),
                capabilities: advertisement.capabilities.clone(),
                // An empty list is the *absence* of an advertisement, not an advertisement of
                // absence — the same rule the relay hello uses, so a daemon cannot describe itself
                // one way locally and another way remotely.
                adapters: (!advertisement.adapters.is_empty())
                    .then(|| advertisement.adapters.clone()),
                unavailable: (!advertisement.unavailable.is_empty())
                    .then(|| advertisement.unavailable.clone()),
                // Omitted when empty for exactly `adapters`' reason, and the case is the *normal*
                // one at boot rather than an edge: the vendor lists are harvested from sessions, so
                // a daemon that has not run one has nothing to report. `[]` would tell the client
                // "no model can be run here", which would empty the picker on every restart.
                models: (!advertisement.models.is_empty()).then(|| advertisement.models.clone()),
                // Ids and URLs only -- never key material (§7.3). Read from the live uplink set
                // on every call, not captured at boot: this is the field a client uses to decide
                // whether *this* machine is already enrolled, so a stale answer leaves the desktop
                // app either offering an enrolment it already has (a second relay row for one box)
                // or showing a "This machine" row that never clears after one succeeded.
                bindings: uplinks
                    .as_ref()
                    .map(|u| u.binding_infos())
                    .unwrap_or_default(),
                // The identity above, stated rather than left to be inferred from `bindings`. The
                // same value the mirror stamps with, from the same binding, resolved at startup --
                // see `stamped_machine_id`. `Some` always: this daemon does know its own answer,
                // and the field is optional only so that an *older* daemon's omission still parses.
                machine_id: Some(info_machine_id.clone()),
                // What stopping this daemon would destroy. Read live on every call for the same
                // reason `bindings` is: it is the number a client puts in front of a user before a
                // destructive confirmation, and a value captured at boot would say `0` forever.
                //
                // `Some` always, and never saturating: `i64::try_from` cannot fail for a count this
                // machine is physically holding open, and a `usize` that did not fit would be a
                // corrupt state rather than a large one. Falling back to `None` there would report
                // "this daemon does not say" — which a reader renders as *unknown* and treats as
                // permission to keep going — so the failure would read as the absence of a problem.
                active_sessions: Some(
                    i64::try_from(manager_for_info.active_session_count()).unwrap_or(i64::MAX),
                ),
            }
        })
    };

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel();
    let shutdown_tx = Arc::new(Mutex::new(Some(shutdown_tx)));
    let host = Arc::new(
        DaemonHost::new(
            manager.clone(),
            Some(Arc::clone(&projects)),
            Arc::clone(&info),
            Arc::new(move || {
                if let Some(tx) = shutdown_tx.lock().expect("shutdown channel").take() {
                    let _ = tx.send(());
                }
            }),
        )
        // Before `with_models`, which would otherwise build a private one: the same shared plugin
        // state every relay binding answers from.
        .with_plugins(Arc::clone(&plugins_shared))
        // The same registry and the same store `daemon.info` reads, so `machine.models.read` and
        // `daemon.info.result.models` cannot answer differently.
        .with_models(Arc::clone(&models), {
            let registry = Arc::clone(&registry);
            let models = Arc::clone(&models);
            Arc::new(move || advertisement_with_custom(&registry, &models))
        })
        // The same store every binding advertises from, for the reason `models` is shared: a
        // machine that answered `machine.name.read` differently on two channels would be the defect
        // one field over.
        .with_machine_name(Arc::clone(&machine_name))
        // Which binary each vendor would be launched with, and which build of it — the Providers
        // page's own question, from the same registry the relay chain asks.
        .with_provider_executables(provider_executables(&registry))
        .with_provider_cli(provider_cli(&manager, &registry))
        // And whether each of those binaries can actually complete a turn, which is the one question
        // the executable report above cannot answer: it names the program, and a named program with
        // a revoked token is exactly the state that reads as ready everywhere and fails at the first
        // prompt. See `crate::provider_probe`.
        //
        // The **same registry** the executable report and `daemon.info` read, so the vendor this
        // probes is the vendor a spawn would start; and the same providers store, so the route it
        // verifies is the route a spawn would take.
        .with_provider_probe(provider_probe(
            &registry,
            {
                let registry = Arc::clone(&registry);
                let models = Arc::clone(&models);
                Arc::new(move || advertisement_with_custom(&registry, &models))
            },
            models.state_dir().to_path_buf(),
        ))
        // Prompt enhancement (#1001): one service for the machine, shared with every relay binding
        // through `UplinkDeps`, so its in-flight cap and cancel see every enhancement here.
        .with_prompt_enhancer(Arc::clone(&prompt_enhancer))
        // The Node the Asset Studio child runs on, read and chosen from Settings over this socket.
        .with_node_runtime(Arc::clone(&node_runtime))
        // And the way to *refill* what that advertisement reads. **Two sources per vendor**, which
        // `crate::models::harvest_with_endpoint` states in full: the provider endpoint (the only
        // party that will actually refuse an id — 39 of them against this machine's proxy, where
        // the CLI names six) and the vendor CLI (the only source of the `default` sentinel, the
        // aliases, the `[1m]` variants and the labels). Unioned, with one outcome filed for both.
        //
        // One adapter per vendor — `harvesters` explains why asking both of claude's would start
        // two processes to fill one memo — and vendors are awaited in sequence rather than joined,
        // because two of them harvesting at once means two vendor processes on a machine the reader
        // is also using.
        .with_model_refresh({
            let registry = Arc::clone(&registry);
            let providers = Arc::clone(&providers);
            Arc::new(move |vendor| {
                let registry = Arc::clone(&registry);
                let providers = Arc::clone(&providers);
                Box::pin(async move {
                    let asked = registry.harvesters(vendor);
                    // **The version probe is refreshed here too**, and this is the deterministic
                    // half of `read_executables`' lazy arrangement: the memo is keyed on the
                    // binary's size and mtime, so a `claude` that upgraded itself in place turns
                    // the next page read into a miss — and the button a reader presses after
                    // upgrading is exactly this one. Not awaited before the harvest, because
                    // `--version` is ~100ms and the harvest is up to 30s.
                    let warm = crate::providers::warm_executables(
                        &asked,
                        cadre_adapter::version::version_probe(),
                    );
                    let harvest = async {
                        for adapter in &asked {
                            let adapter = Arc::clone(adapter);
                            crate::models::harvest_with_endpoint(
                                &providers,
                                crate::discovery::shared_transport(),
                                &cadre_adapter::models::model_catalog(),
                                adapter.vendor(),
                                async move { Some(adapter.refresh_models().await) },
                            )
                            .await;
                        }
                    };
                    futures::future::join(warm, harvest).await;
                })
            })
        })
        // Cloned rather than moved: the relay uplinks get the same manager below, and an
        // `FsManager` clone shares one pending-write table -- so a chunked `fs.writeFile` that
        // starts on the local socket and is cancelled over the relay refers to the same entry.
        // Two managers would compile and would silently disagree about which writes are in flight.
        .with_fs(fs.clone())
        // Cloned for the reason `fs` is: one token table and one supervised service per machine.
        .with_asset_studio(asset_studio.clone())
        .with_shells(Arc::clone(&shells))
        // The same service the relay chain gets, for the reason `fs` above is cloned rather than
        // rebuilt: one instance means one mirror index and one set of ceilings.
        .with_search(Arc::clone(&search), stamped_machine_id.clone())
        .with_history(Arc::clone(&history))
        // The same binding mirror discovery below attributes a *discovered* session to, and for
        // the same reason: a session no uplink owns is a session no relay ever hears about (#184).
        // The **cell**, not a value: a daemon that gains its first binding at runtime has to start
        // attributing local spawns to it from the next command, and the reconcile is what fills it.
        .with_default_binding_cell(default_binding.clone())
        .with_attribution(Arc::clone(&attribution)),
    );

    // **Before `server.start()`**, and that ordering is the point: this reads §2.2's `live_session`
    // table, and what it populates is a *refusal* — the manager declines to launch a second CLI
    // against a transcript a surviving terminal still holds (invariant I1 across a restart). Run
    // after the port is answering, it would leave a window in which the very first `session.spawn`
    // is judged against an empty table, which is precisely the spawn most likely to be the resume
    // of whatever the dead daemon was running.
    //
    // Rows only survive a daemon that *died*, so each is either a PTY whose process went with it —
    // reaped inside — or one somehow still running, which this daemon cannot adopt (a PTY master is
    // not inheritable). Non-fatal by construction: `reconcile_live_sessions` never returns an error,
    // because a metadata read must not stop a daemon from serving.
    crate::boot::enter(
        boot,
        "reconciling the sessions and terminals an earlier daemon left",
    );
    for row in manager.reconcile_live_sessions().await {
        eprintln!(
            "[cadre] {} is still running as pid {} in {}, from a terminal an earlier daemon owned. \
             CADRE cannot drive it; resuming that conversation is refused until it exits.",
            row.native_session_id, row.pid, row.cwd
        );
    }
    // Shell-orphan reaping, at this same line and for the same reason: `stop_all` keeps "all shells
    // die with `cadred`" on every ordinary exit and cannot keep it on a crash — the PTY master going
    // away does not kill the child on either platform — so without this the machine accumulates one
    // live orphan per crash, each holding a terminal nobody can name.
    //
    // The safety argument is `ShellProcessRegistry`'s, not this line's: a recorded pid is killed only
    // when the live process's *image* still matches what was recorded and its boot time is
    // consistent, so a recycled pid belonging to something else is left alone.
    for orphan in shells.reconcile_orphans() {
        eprintln!(
            "[cadre] killed terminal {} (pid {}, {}) left running by an earlier daemon",
            orphan.terminal_id, orphan.pid, orphan.image
        );
    }

    /*
      **Date the vendor binaries, detached, so the Providers page can name a build.**

      `crate::providers::read_executables` answers that page synchronously and therefore reads the
      version probe's memo rather than running `--version` itself; this is what puts something in
      it. Detached and never awaited, so nothing about starting a daemon waits on it — measured at
      83ms for codex and 123ms for claude, run concurrently, once.

      **This is a boot probe, which `cadre_adapter::version`'s header argues against, and the
      argument does not reach this call.** Its two reasons are paying for a vendor the user may
      never spawn, and caching an answer from before an upgrade. The first is ~200ms in a task
      nobody waits for; the second is answered by the memo's own keying on *(path, size+mtime)*,
      which drops the entry when the binary changes — and the model refresh re-warms it deliberately
      for exactly that case. What the header refuses is a boot probe a *session start* depends on,
      and nothing here does.
    */
    {
        let registry = Arc::clone(&registry);
        tokio::spawn(async move {
            crate::providers::warm_executables(
                &registry.harvesters(None),
                cadre_adapter::version::version_probe(),
            )
            .await;
        });
    }
    /*
      **Every vendor's models, read when the daemon starts: the CLI's own list and the endpoint's.**

      CADRE keeps no model table, so the CLI is asked rather than waiting for the first session to
      be. It is the same refresh the Models page's button runs: claude answers its `initialize`
      handshake and codex its `model/list` locally — measured at 0.3s and 0.13s, with no network and
      no credential — and each provider endpoint is asked for `GET /v1/models`.

      The endpoint's persisted list goes in synchronously first, before the port answers, so the
      first client to connect already sees those ids even if the endpoint is down; a fresh answer
      replaces it, and a failed one leaves it standing. The reads are detached and run one vendor at
      a time, as the button does, so starting the daemon never waits on a vendor.
    */
    crate::boot::enter(boot, "restoring the providers' model lists");
    crate::models::restore_endpoint_models(&providers, &cadre_adapter::models::model_catalog());
    {
        let providers = Arc::clone(&providers);
        let registry = Arc::clone(&registry);
        tokio::spawn(async move {
            for adapter in registry.harvesters(None) {
                crate::models::harvest_with_endpoint(
                    &providers,
                    crate::discovery::shared_transport(),
                    &cadre_adapter::models::model_catalog(),
                    adapter.vendor(),
                    async move { Some(adapter.refresh_models().await) },
                )
                .await;
            }
        });
    }

    let server = Arc::new(TransportServer::new(
        Arc::clone(&host) as Arc<dyn cadre_transport::SessionHost>,
        TransportServerOptions {
            port: options.port,
            require_token: options.require_token.then(|| token.clone()),
            // Always: even with `CADRE_REQUIRE_TOKEN=0` a client must be able to tell this daemon
            // from an impostor before it sends the token (#995 §1).
            identity_key: Some(token.clone()),
            origin_policy: options.origin_policy.clone(),
            // Two refusals are worth a line: the Origin refusal, which means a web page tried to
            // reach this daemon and a user asking "why can't X connect" needs to see it (#746); and
            // a slow consumer dropped for letting its outbox grow past the bound (#874), which
            // otherwise reads as an unexplained disconnect. Into the daemon's own log when it has
            // one, because a detached daemon's stderr is nowhere; the log rotates, so a page
            // retrying in a loop cannot fill the disk.
            on_error: Some({
                let log = options.log.clone();
                Arc::new(move |err: &cadre_transport::ServerError| {
                    if matches!(
                        err,
                        cadre_transport::ServerError::OriginRefused { .. }
                            | cadre_transport::ServerError::SlowConsumer { .. }
                    ) {
                        match &log {
                            Some(DaemonLogHook(hook)) => hook(&err.to_string()),
                            None => eprintln!("[cadre] {err}"),
                        }
                    }
                })
            }),
            ..Default::default()
        },
    ));
    crate::boot::enter(boot, "binding the loopback port");
    server.start().await?;
    crate::boot::enter(boot, "starting mirror discovery and relay uplinks");
    bound_port.store(server.port(), Ordering::SeqCst);
    // (2) Only now: a client must never dial a bound-but-not-serving port (§7.4).
    if let Some(lock) = &lock {
        if let Err(err) = lock.set_port(server.port()) {
            eprintln!("[cadre] the daemon lock's port could not be published: {err}");
        }
    }

    // (3) `--no-mirror` wins over `config.json`, which wins over the default on.
    let discovery = if options.mirror && mirror_config.enabled != Some(false) {
        let discovery = crate::mirror::create_discovery(
            &manager,
            stamped_machine_id.clone(),
            bindings.first().map(|b| b.binding_id.clone()),
            // The publishing boundary: only conversations inside a registered folder are stamped
            // with the binding, so only those cross the relay. See `MirrorDiscoveryOptions::
            // publish_scope` — discovery still scans the whole vendor root, and the local list is
            // unchanged.
            Some(Arc::clone(&projects)),
            mirror_config.tuning(),
            // Per folder rather than `bindings.first()` for all (#203 SD). The static binding above
            // is still passed, and is what an embedder without a route would use.
            Some(attribution.mirror_route()),
        );
        discovery.start().await;
        // **Here rather than at construction**, because this is the first line at which the index
        // exists: the host was built two steps up and the uplinks one step down, and both already
        // hold the cell. A search issued before this point simply finds no mirrored sessions.
        {
            let discovery = Arc::clone(&discovery);
            mirror_index.set(Arc::new(move || discovery.tracked_transcripts()));
        }
        // **The live-tailer cap, enforced on a clock rather than only when the set grows.**
        //
        // `evict_live_mirrors` runs when a *new* mirror is materialised, which is the only moment
        // anything checks. But a mirror becomes evictable when its last reader closes the pane, and
        // that materialises nothing — so a tailer nobody is watching goes on opening and reading
        // its transcript four times a second until the daemon exits. Measured against this
        // machine's 485-conversation corpus: 1,160 CPU-seconds after two and a quarter hours,
        // against 3.8 seconds for the same binary freshly started. See
        // `SessionManager::sweep_live_mirrors`.
        //
        // 30s, which is twice the mirror sweep's own interval: this reclaims a background cost
        // rather than serving a reader, so it should be cheap and unhurried. An attach still
        // enforces the cap synchronously, so nothing waits on this to open a conversation.
        {
            let manager = manager.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
                // The first tick of a tokio interval fires immediately; skip it so a daemon that is
                // still registering its mirrors does not evict them before anyone can attach.
                tick.tick().await;
                loop {
                    tick.tick().await;
                    manager.sweep_live_mirrors().await;
                }
            });
        }
        Some(discovery)
    } else {
        None
    };

    // (4) Last: an uplink advertises a machine that must already be able to answer.
    //
    // **The watch is armed before the first reconcile**, so a binding written between the two is
    // caught by the reconcile and one written after it by the watch -- there is no instant that
    // belongs to neither. See `BindingUplinks::watch`.
    let watch = uplinks.as_ref().map(crate::bindings::BindingUplinks::watch);
    if let Some(uplinks) = &uplinks {
        for id in uplinks.reconcile() {
            eprintln!("[cadre] relay uplink started for binding {id}");
        }
    }

    let power = crate::power::Monitor::start(
        manager.clone(),
        Arc::clone(&plugins_shared),
        options.log.clone(),
    )
    .map(Arc::new);

    Ok(DaemonHandle {
        port: server.port(),
        token,
        shutdown_rx: tokio::sync::Mutex::new(shutdown_rx),
        info,
        server,
        manager,
        projects: Some(projects),
        shells,
        discovery,
        uplinks,
        watch,
        lock,
        hardening_log,
        power,
    })
}

/// `CADRE_TURN_TIMEOUT_MS` — the idle turn lease, in milliseconds.
///
/// # Why an environment variable, and why this one is not the fake adapter
///
/// The GUI's end-to-end suites live in TypeScript and drive this daemon as a **process**. One of
/// them asserts the property `Deps::turn_timeout_ms` exists for: a turn nobody uses is released on
/// its own, and both clients converge on a free keyboard. At the shipped 60 s that claim is not
/// assertable from outside — a test may not wait a minute — and the alternative was to assert an
/// *explicit* `turn.release` instead, which passes whether or not the lease expires at all.
///
/// So the knob is here rather than the coverage being dropped. Unlike
/// [`crate::adapters::fake_adapter_registration`] this needs no compile-time gate and does not get
/// one: a lease duration is a number a deployment may legitimately want to change, it fabricates
/// nothing, and every value it can take leaves the daemon behaving exactly as it does at 60 s. The
/// gate on the fake adapter exists because that variable makes a daemon *invent agent output*; this
/// one only decides how long a keyboard is held.
///
/// A value that is not a positive integer is ignored rather than fatal, and the default stands:
/// this is a tuning override, and refusing to boot over a typo in it would be worse than running at
/// the documented default.
fn turn_timeout_override() -> Option<u64> {
    parse_turn_timeout(std::env::var("CADRE_TURN_TIMEOUT_MS").ok().as_deref())
}

/// The rule [`turn_timeout_override`] applies, split out so it is testable without a process-global
/// — the same reason `classify_fake_adapter_request` is not `fake_adapter_registration`.
fn parse_turn_timeout(value: Option<&str>) -> Option<u64> {
    value?.trim().parse::<u64>().ok().filter(|ms| *ms > 0)
}

/// The VCS providers, in the order `host.ts` registers them.
fn create_vcs_registry() -> cadre_vcs::VcsRegistry {
    let mut registry = cadre_vcs::VcsRegistry::new();
    registry.register(Arc::new(cadre_vcs::GitProvider::default()));
    registry.register(Arc::new(cadre_vcs::NoneProvider));
    registry
}

/// Give the manager the key store the uplinks will read, and hand it back so they get *that* one.
///
/// A function rather than two lines inline, because a returned `Arc` is a thing a test can compare
/// against `deps.session_key_store`; two lines inline are a thing a reader has to notice. `Deps::new`
/// defaults to a fresh store, so the failure this exists to prevent compiles cleanly and shows no
/// symptom until a transcript cannot be recovered.
fn wire_session_keys(deps: &mut Deps) -> Arc<cadre_archive::SessionKeyStore> {
    let keys = Arc::new(cadre_archive::SessionKeyStore::new());
    deps.session_key_store = Arc::clone(&keys);
    keys
}

/// One uplink's options. Extracted from [`crate::bindings::BindingUplinks`] so the key-store wiring is assertable
/// without a relay to connect to.
pub(crate) fn forwarder_options(
    binding: &Binding,
    host: Arc<dyn cadre_forwarder::ForwarderHost>,
    http: Arc<dyn cadre_archive::HttpTransport>,
    session_keys: Arc<cadre_archive::SessionKeyStore>,
) -> cadre_forwarder::RelayForwarderOptions {
    let mut options = cadre_forwarder::RelayForwarderOptions::new(
        binding.relay_url.clone(),
        binding.binding_id.clone(),
        cadre_forwarder::MachineIdentity {
            machine_id: binding.machine_id.clone(),
            public_key: binding.public_key.clone(),
            secret_key: binding.secret_key.clone(),
        },
        host,
        http,
        session_keys,
    );
    // Empty means *nothing pinned* — a binding written before the field, or an account with no
    // root — and the forwarder must read that as "cannot contradict the relay" rather than as a pin
    // no certificate could ever satisfy. Mapping it to `None` here keeps that distinction in one
    // place instead of at every reader.
    options.pinned_owner_root =
        Some(binding.owner_recovery_public_key.clone()).filter(|root| !root.is_empty());
    // The workspace the operator enrolled this machine into. The relay may hold this machine's
    // keys only for that workspace, and only when it is trusted (issue #980); empty means a binding
    // written before the field, which never seals to the relay.
    options.workspace_id = Some(binding.workspace_id.clone()).filter(|id| !id.is_empty());
    options
}

/// A machine share also takes that principal's terminals — **and the output they retained**.
///
/// §7 requires a shell's ring cleared on revocation as well as on close: a ring cleared only on
/// close would hand back the pre-revocation screen the next time that principal regained access.
/// `ManagerHost` answers every other `ForwarderHost` method and this is the one it cannot, because
/// it holds a `SessionManager` and terminals are not the manager's.
///
/// Unconditional, because `ShareRole` is `collaborator | observer` and never `owner` — so a share
/// can only ever *lower* what `machine_role_for` reports, never raise it to what a terminal needs.
/// An `if role != owner` here would read as though `owner` were a share the relay can issue.
pub(crate) struct SharedMachineHost {
    /// `ManagerHost` in production. Held as a trait object, like every other wrapper's inner host,
    /// so the forwarding of each `ForwarderHost` method is testable with a recording host beneath.
    inner: Arc<dyn cadre_forwarder::ForwarderHost>,
    shells: Arc<ShellManager>,
}

impl SharedMachineHost {
    /// Built by [`crate::bindings::BindingUplinks`], the only place an uplink is composed.
    pub(crate) fn new(
        inner: Arc<dyn cadre_forwarder::ForwarderHost>,
        shells: Arc<ShellManager>,
    ) -> Self {
        Self { inner, shells }
    }
}

impl cadre_forwarder::ForwarderHost for SharedMachineHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    fn handle<'a>(
        &'a self,
        command: cadre_protocol::generated::ClientCommand,
        caller: &'a cadre_forwarder::Caller,
    ) -> cadre_forwarder::host::BoxFuture<'a, ()> {
        // Session commands only — see `host.rs`'s note on where the relay path stops.
        self.inner.handle(command, caller)
    }

    /// The manager's broadcast, passed through. Terminals have no broadcast of their own: a shell's
    /// output goes to the connection that opened it.
    fn subscribe_events(
        &self,
        handler: cadre_transport::host::EventHandler,
    ) -> cadre_transport::host::Subscription {
        self.inner.subscribe_events(handler)
    }

    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn set_default_role(&self, user_id: &str, role: cadre_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
        self.shells.revoke(user_id);
    }

    /// A withdrawn share takes the terminals too, for the reason a *changed* one does — more so:
    /// this principal holds no role here at all now, and a ring cleared only on close would hand
    /// back the pre-revocation screen if they ever regained access.
    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
        self.shells.revoke(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.inner.refresh_archive_relay_wraps(rotate);
    }

    // Every defaulted method below is **forwarded**, not inherited (issue #1530): the default body
    // is a no-op, so a wrapper that leaves one out compiles and drops that relay event in silence.
    // `crate::relay_forwarding`'s test fails for any method a wrapper in this crate does not pass down.
    fn handles_binary(&self) -> bool {
        self.inner.handles_binary()
    }

    fn handle_binary<'a>(
        &'a self,
        frame: cadre_transport::BinaryFrameMessage,
        caller: &'a cadre_forwarder::Caller,
    ) -> cadre_forwarder::host::BoxFuture<'a, ()> {
        self.inner.handle_binary(frame, caller)
    }

    fn default_machine_name(&self) -> Option<String> {
        self.inner.default_machine_name()
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

/// The host chain one binding's uplink is handed, as one function so a test can build **this** one.
///
/// `RelayFsHost(RelayProjectHost(SharedMachineHost(ManagerHost(SessionManager))))`, outermost first.
/// Each wrapper answers the commands the layer below cannot and passes everything else through, and
/// the order among the wrappers does not matter — their command sets are disjoint.
///
/// **Extracted so the chain is testable, not for tidiness.** Every wrapper here has been added by a
/// change whose tests built a chain of their own, which is a shape that cannot catch the mistake
/// that matters: a layer dropped from *this* function leaves every one of those tests green while
/// the product goes silent again. `SessionManager::handle` ends its `match` in `_ => {}`, so a
/// command with no handler in the chain is not refused — it is answered with nothing, and the caller
/// sees only its own deadline. That is how `project.add` over a relay came to be reported as
/// `project.add timeout: <path>` from the spawn dialog. (Raised by an independent review.)
///
/// Called from [`crate::bindings::BindingUplinks::start_one`], which is the only place an uplink is
/// composed — so boot and a binding that arrives at runtime get this same chain by construction.
/// The registry's advertisement with the user's own model ids folded in.
///
/// One function, called at **both** advertisement sites, because `daemon.info` and `uplink.hello`
/// are two spellings of one statement: a machine that offered a custom model locally and not over
/// the relay would be the same class of defect as one whose `capabilities` and `adapters` disagreed,
/// which is why `AdapterRegistry::advertisement` answers all three of its fields in one pass.
///
/// The registry contributes what the vendors reported; the store contributes what the user added and
/// drops anything for a vendor this machine cannot launch. See
/// [`crate::models::ModelsStore::merge_into`].
///
/// **Three sources, and the order is the contract.** The registry's harvest goes in first, the
/// user's `config.json` ids second, and the built-in floor
/// ([`crate::models::merge_default_rows`]) last — so the floor has the lowest precedence of the
/// three and can only ever fill a gap. Reordering these lines would let a shipped default shadow a
/// measurement from the installed binary or an id a user asked for by name, which is the one thing
/// a floor must not do; the ordering is asserted in `crate::models`'s tests rather than left to this
/// comment.
pub(crate) fn advertisement_with_custom(
    registry: &cadre_daemon::AdapterRegistry,
    models: &crate::models::ModelsStore,
) -> cadre_daemon::registry::AdapterAdvertisement {
    let mut advertisement = registry.advertisement();
    models.merge_into(&mut advertisement);
    crate::models::merge_default_rows(&mut advertisement);
    // **Last, after the floor**, because the row it rewrites may only exist because of the floor: a
    // machine whose harvest has never run has no vendor `default` entry to describe until the line
    // above puts one there. See `ModelsStore::describe_default`.
    models.describe_default(&mut advertisement);
    advertisement
}

/// The Providers page's "which binary, which build" question, as the closure both hosts hold.
///
/// A sibling of [`advertisement_with_custom`] and shared for the same reason: a machine that named
/// one `claude` to the person at its keyboard and another to a relay client would be the same defect
/// one field along. See `crate::providers::read_executables` for why this is synchronous.
pub(crate) fn provider_executables(
    registry: &Arc<cadre_daemon::AdapterRegistry>,
) -> crate::models::ProviderExecutables {
    let registry = Arc::clone(registry);
    Arc::new(move || {
        crate::providers::read_executables(
            &registry.harvesters(None),
            cadre_adapter::version::version_probe(),
        )
    })
}

/// The provider CLI updater over this manager and registry. Built per surface, but each instance
/// holds the same manager and resolves through the same registry, so the two answer identically.
pub(crate) fn provider_cli(
    manager: &SessionManager,
    registry: &Arc<cadre_daemon::AdapterRegistry>,
) -> Arc<crate::provider_cli::ProviderCliUpdater> {
    Arc::new(crate::provider_cli::ProviderCliUpdater::new(
        manager.clone(),
        provider_executables(registry),
        cadre_daemon_support::projects::iso_clock(),
    ))
}

/// Answer `machine.providers.probe` from this registry and this state directory.
///
/// **One builder for both surfaces**, for the reason [`provider_executables`] is one: the local
/// socket and every relay binding have to verify the *same* vendor through the *same* route, or a
/// machine would tell the person at its keyboard one thing and its owner over a relay another. The
/// permit is the half that legitimately differs, and it travels as an argument rather than being
/// captured — see [`crate::provider_probe::ProbeProviders`].
pub(crate) fn provider_probe(
    registry: &Arc<cadre_daemon::AdapterRegistry>,
    advertised: crate::models::AdvertisedModels,
    state_dir: std::path::PathBuf,
) -> crate::provider_probe::ProbeProviders {
    let registry = Arc::clone(registry);
    let executables = provider_executables(&registry);
    Arc::new(move |command, may_write| {
        let registry = Arc::clone(&registry);
        let advertised = Arc::clone(&advertised);
        let executables = Arc::clone(&executables);
        let providers = Arc::new(crate::providers::ProvidersStore::new(state_dir.clone()));
        Box::pin(async move {
            crate::provider_probe::answer_probe(
                &registry,
                &providers,
                &move || advertised(),
                // Read here rather than captured, matching `provider_executables`' own note: a
                // `claude` that upgraded itself since boot changes the key this verdict is filed
                // under, so a snapshot taken at construction would file it against the wrong build.
                &executables(),
                may_write,
                &crate::timestamps::now_utc_millis,
                &command,
            )
            .await
        }) as std::pin::Pin<Box<dyn std::future::Future<Output = _> + Send>>
    })
}

// One argument per subsystem the relay chain wraps, deliberately: a params struct here would
// only move the same list somewhere a caller can forget to fill in, and `UplinkDeps` — which is
// that struct — is already the one place that assembles them.
#[allow(clippy::too_many_arguments)]
pub(crate) fn binding_host(
    binding_id: &str,
    // The machine id **this binding** is known by on its relay, stamped on every search hit it
    // answers with. Per binding rather than per daemon: two bindings can carry different ids, which
    // `BindingUplinks` warns about in so many words. See `crate::search::SearchService`.
    machine_id: &str,
    // This binding's base64 ed25519 machine secret key -- the one its forwarder authenticates with.
    // A relay `session.fork`'s key grants are sealed to it (issue #1530).
    machine_secret_key: &str,
    manager: &SessionManager,
    registry: Arc<cadre_daemon::AdapterRegistry>,
    shells: Arc<ShellManager>,
    projects: Arc<ProjectManager>,
    fs: cadre_fs::FsManager,
    models: Arc<crate::models::ModelsStore>,
    machine_name: Arc<crate::machine_name::MachineNameStore>,
    search: Arc<crate::search::SearchService>,
    history: Arc<crate::history::HistoryService>,
    plugins: Arc<crate::plugins::PluginsShared>,
    // The machine's one prompt-enhancement service (#1001); `None` leaves its commands unanswered.
    prompt_enhancer: Option<Arc<crate::prompt_enhance::PromptEnhancer>>,
    // Records folders added over this binding as its own (#203 SD); `None` records nothing.
    project_owners: Option<Arc<crate::attribution::ProjectOwners>>,
) -> Arc<dyn cadre_forwarder::ForwarderHost> {
    let advertising_models = Arc::clone(&models);
    let advertising_store = Arc::clone(&models);
    let advertising_registry = Arc::clone(&registry);
    let host = SharedMachineHost::new(
        Arc::new(
            cadre_forwarder::ManagerHost::new(manager.clone(), binding_id.to_owned())
                .with_advertisement(move || {
                    advertisement_with_custom(&advertising_registry, &advertising_models)
                })
                // The pair this binding authenticates with, so a relay `session.fork` can open the
                // key grants sealed to this machine (issue #1530).
                .with_machine_identity(machine_id, machine_secret_key),
        ),
        shells,
    );
    // `RelayProjectHost` wraps rather than replaces, and answers the nine `project.*` and
    // `worktree.*` commands. Without it they reached `SessionManager::handle` and were dropped, and
    // the `project.lifecycle` that answers an add was bridged into the client's stream only by the
    // *local* socket's host — so an add over a binding produced no reply of any kind.
    let host = crate::projects::RelayProjectHost::new(
        Arc::new(host),
        projects,
        cadre_daemon_support::projects::iso_clock(),
    );
    let host = match project_owners {
        Some(owners) => host.with_owners(owners),
        None => host,
    };
    let project_host = Arc::new(host);
    let roles = Arc::clone(&project_host);
    // `RelayFsHost` the same, one subsystem over: it answers the eight `fs.*` commands,
    // `request.cancel` and `fs.writeFile.chunk` frames, and passes everything else through.
    // Without it a relay collaborator's `fs.readFile` reaches a host that cannot answer it,
    // which is what `cadre-forwarder`'s live relay test was written against.
    let host = crate::fs::RelayFsHost::new(project_host, fs);
    // `RelaySearchHost` for `session.search`, which the same catch-all would otherwise swallow —
    // and a swallowed search is worse than a refused one, because the client cannot tell "this
    // machine has no history" from "this machine never answered". See [`crate::search`].
    let host =
        crate::search::RelaySearchHost::new(Arc::new(host), search, manager, machine_id.to_owned());
    // And `RelayHistoryHost` beside it, for `session.history`. Same catch-all, same symptom: a
    // reader scrolling up on a shared machine would sit on a spinner that never resolves.
    let host = crate::history::RelayHistoryHost::with_role_resolver(
        Arc::new(host),
        history,
        Arc::new(move |caller| roles.role_for(caller)),
    );
    // And `RelayPluginsHost` for the plugin system: the roster and its settings, the Node runtime,
    // and a service plugin's `plugin.call` -- every one answered under the caller's share role from
    // the same shared state the local socket answers from. It replaced `RelayAssetStudioHost`, which
    // refused Asset Studio's and UI Studio's calls outright while the system was local-only.
    let host = crate::plugins::RelayPluginsHost::new(
        Arc::new(host),
        plugins,
        machine_id,
        crate::projects::machine_role_resolver(manager),
        cadre_daemon_support::projects::iso_clock(),
    );
    // And `RelayModelsHost` for the `machine.models.*` pair. Without it they would reach
    // `SessionManager::handle`, whose `match` ends in `_ => {}` — so a client configuring a remote
    // machine's models would see nothing at all but its own deadline, which is exactly how
    // `project.add` over a relay came to report itself as a timeout.
    let advertised: crate::models::AdvertisedModels = {
        let registry = Arc::clone(&registry);
        let advertising = Arc::clone(&advertising_store);
        Arc::new(move || advertisement_with_custom(&registry, &advertising))
    };
    let state_dir = models.state_dir().to_path_buf();
    let host = crate::models::RelayModelsHost::new(
        Arc::new(host),
        models,
        Arc::clone(&advertised),
        crate::projects::machine_role_resolver(manager),
        cadre_daemon_support::projects::iso_clock(),
    )
    // On the same decorator, under the same role rule, and it is also what makes this chain answer
    // `ForwarderHost::default_machine_name` -- so the hello this binding sends carries the
    // configured name rather than nothing.
    .with_machine_name(machine_name)
    // The same question the local socket answers, from the same registry.
    .with_provider_executables(provider_executables(&registry))
    .with_provider_cli(provider_cli(manager, &registry))
    // And the same *verification*, from the same builder — so a machine cannot verify a vendor for
    // the person at its keyboard and refuse to for its owner over a relay. The role rule is applied
    // by the host, not here; see `RelayModelsHost::with_provider_probe`.
    .with_provider_probe(provider_probe(&registry, advertised, state_dir));
    let host = match prompt_enhancer {
        // Under the same decorator's role rule: owner or collaborator may enhance, only the owner
        // may change the settings. See `RelayModelsHost::with_prompt_enhancer`.
        Some(enhancer) => host.with_prompt_enhancer(enhancer),
        None => host,
    };
    Arc::new(host)
}

/// `resolveSpawnTarget`, as the manager's injected resolver.
struct ProjectTargets(Arc<ProjectManager>);

#[async_trait::async_trait]
impl cadre_daemon::SpawnTargetResolver for ProjectTargets {
    async fn resolve(
        &self,
        target: &cadre_protocol::generated::SpawnTarget,
    ) -> Result<cadre_daemon::ResolvedTarget, String> {
        let resolved = self
            .0
            .resolve_spawn_target(target)
            .await
            .map_err(|e| e.to_string())?;
        Ok(cadre_daemon::ResolvedTarget {
            cwd: resolved.cwd,
            // `SpawnResolution.project_id` is not optional — a resolution always belongs to a
            // project — where the manager's is, because a spawn with no `target` belongs to none.
            project_id: Some(resolved.project_id),
            worktree_id: resolved.worktree_id,
            r#ref: resolved.git_ref,
        })
    }
}

/// The third trait this crate had to bridge: two identical `LivenessProbe`s.
///
/// `cadre_daemon::LivenessProbe` and `cadre_daemon_support::liveness::LivenessProbe` declare the
/// same three methods with the same signatures, for the same reason the two `AgentAdapter`s exist —
/// `cadre-daemon` takes only `ConversationStore` from the support crate and models everything else
/// as its own trait, so the arbitration core is testable without a filesystem. The bridge is
/// mechanical *because* the two agree; if they ever stop agreeing, this is where it fails to
/// compile, which is the point of writing it out rather than adding a dependency edge between them.
struct BridgedLiveness(Arc<dyn cadre_daemon_support::liveness::LivenessProbe>);

#[async_trait::async_trait]
impl cadre_daemon::LivenessProbe for BridgedLiveness {
    fn occupant_of(
        &self,
        vendor: cadre_protocol::generated::Vendor,
        native_id: &str,
    ) -> Option<cadre_protocol::generated::SessionOccupant> {
        self.0.occupant_of(vendor, native_id)
    }

    async fn refresh(&self) -> bool {
        self.0.refresh().await
    }

    async fn stop(
        &self,
        vendor: cadre_protocol::generated::Vendor,
        native_id: &str,
        occupant: cadre_protocol::generated::SessionOccupant,
        kill: bool,
    ) -> Option<cadre_daemon::StopRefusal> {
        // The one place the two traits are *not* identical: the support crate borrows the occupant
        // and the manager's trait takes it by value. Borrowing here is free; the reverse would have
        // needed a clone.
        self.0.stop(vendor, native_id, &occupant, kill).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn binding() -> Binding {
        Binding {
            relay_url: "http://relay.invalid".into(),
            machine_id: "m1".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            workspace_id: "w1".into(),
            binding_id: "b1".into(),
            account_id: String::new(),
            owner_recovery_public_key: String::new(),
        }
    }

    /// A throwaway project registry, for the wrappers that need one to be constructed at all.
    ///
    /// Empty to start with. Two of the tests below only need it to exist -- they are about whether
    /// each layer *forwards* what it does not own -- and one adds a project to it through the chain.
    fn test_projects() -> Arc<ProjectManager> {
        let dir = std::env::temp_dir().join(format!(
            "cadred-daemon-projects-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        Arc::new(ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                vcs: Arc::new(create_vcs_registry()),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    dir.join("state.json"),
                )),
                worktree_root: Some(dir.join("worktrees")),
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ))
    }

    /// The override is a *tuning* knob, so every way of getting it wrong lands on the default
    /// rather than on a daemon that will not boot — and `0` is one of those ways, because a lease
    /// that expires the instant it is taken is a keyboard nobody can hold.
    #[test]
    fn the_turn_lease_override_takes_only_a_positive_number_of_milliseconds() {
        assert_eq!(parse_turn_timeout(Some("80")), Some(80));
        assert_eq!(parse_turn_timeout(Some(" 80 ")), Some(80));
        assert_eq!(parse_turn_timeout(None), None);
        assert_eq!(parse_turn_timeout(Some("")), None);
        assert_eq!(parse_turn_timeout(Some("0")), None);
        assert_eq!(parse_turn_timeout(Some("-1")), None);
        assert_eq!(parse_turn_timeout(Some("soon")), None);
    }

    #[test]
    fn the_manager_and_every_forwarder_share_one_session_key_store() {
        // The archive epoch invariant, at the only place it can be broken: the key that sealed a
        // chunk must be the key wrapped at `(archiveId, chunk.keyId, recipient)`. Two stores means
        // the manager seals with one key and the forwarder publishes a grant for another, and
        // **nothing reports it** — the manifest looks healthy and the loss surfaces months later,
        // when somebody tries to recover the transcript. `Deps::new` hands out a fresh store, so
        // the wrong wiring is a *compiling* wrong wiring.
        let mut deps = Deps::new(Arc::new(create_adapter_registry()));
        let default_store = Arc::clone(&deps.session_key_store);
        let keys = wire_session_keys(&mut deps);
        assert!(
            Arc::ptr_eq(&keys, &deps.session_key_store),
            "the manager did not get the store this daemon hands its uplinks"
        );
        assert!(
            !Arc::ptr_eq(&default_store, &deps.session_key_store),
            "wire_session_keys left `Deps::new`'s default in place, which is the exact bug"
        );

        let manager = SessionManager::new(deps);
        let host = Arc::new(cadre_forwarder::ManagerHost::new(manager, "b1"))
            as Arc<dyn cadre_forwarder::ForwarderHost>;
        let options = forwarder_options(
            &binding(),
            host,
            Arc::new(crate::http::DaemonHttpTransport::new()),
            Arc::clone(&keys),
        );
        assert!(
            Arc::ptr_eq(&options.session_key_store, &keys),
            "the forwarder was given a different store from the manager's"
        );

        // Pointer equality is the mechanism; this is the consequence, asserted so the test fails
        // for a reason a reader recognises rather than for an identity comparison.
        keys.set_key_id("s1", 7);
        assert_eq!(options.session_key_store.key_id_of("s1"), 7);
    }

    /// The uplink learns the workspace its binding was enrolled into (issue #980): the forwarder
    /// seals to the relay only when the relay's offer names that workspace, so an uplink that is not
    /// told it can never take part, and one told the wrong thing would trust the relay's word.
    #[test]
    fn an_uplink_is_told_its_bindings_workspace_and_an_empty_one_is_none() {
        let deps = Deps::new(Arc::new(create_adapter_registry()));
        let keys = Arc::clone(&deps.session_key_store);
        let manager = SessionManager::new(deps);
        let host = Arc::new(cadre_forwarder::ManagerHost::new(manager, "b1"))
            as Arc<dyn cadre_forwarder::ForwarderHost>;
        let http = Arc::new(crate::http::DaemonHttpTransport::new());
        let options = forwarder_options(
            &binding(),
            Arc::clone(&host),
            http.clone(),
            Arc::clone(&keys),
        );
        assert_eq!(options.workspace_id.as_deref(), Some("w1"));

        let legacy = Binding {
            workspace_id: String::new(),
            ..binding()
        };
        let options = forwarder_options(&legacy, host, http, keys);
        assert_eq!(
            options.workspace_id, None,
            "an empty workspace must not read as a workspace"
        );
    }

    /// The host this daemon actually hands an uplink carries the manager's **broadcast**, through
    /// every wrapper.
    ///
    /// **Issue #177.** `BindingUplinks::start_one` builds
    /// `RelayFsHost(RelayProjectHost(SharedMachineHost(ManagerHost)))`, and
    /// nothing in this file ever connected the manager's event stream to the forwarder. The uplink
    /// answered every *request* — that path runs through the caller's own `ReplyContext` — so a
    /// remote `cadre attach` replayed a transcript and `cadre ps` listed machines, while every
    /// broadcast the daemon made (`status: spawned` first among them) went nowhere. A cross-machine
    /// `cadre spawn` exited 0, printed nothing, and left no session behind.
    ///
    /// It is asserted here, at the composition root, and not only in `cadre-forwarder`: the trait
    /// method makes forgetting it a compile error, but a wrapper answering `Subscription::noop()`
    /// would compile and would restore the bug exactly. Both wrappers in this daemon must pass it
    /// down, and this is the test that says so.
    #[test]
    fn the_host_this_daemon_hands_an_uplink_carries_the_managers_broadcast() {
        let mut deps = Deps::new(Arc::new(create_adapter_registry()));
        let keys = wire_session_keys(&mut deps);
        let _ = keys;
        let manager = SessionManager::new(deps);

        // The exact chain `BindingUplinks::start_one` builds, from the same function it builds it with. The
        // shell and filesystem managers are the bare ones — neither is consulted on this path, and
        // the point of the test is the wrappers around `ManagerHost`, not what they hold.
        let host = binding_host(
            "b1",
            "m1",
            "machine-secret",
            &manager,
            Arc::new(create_adapter_registry()),
            test_shells(),
            test_projects(),
            cadre_fs::FsManager::builder().build(),
            Arc::new(crate::models::ModelsStore::new(std::env::temp_dir())),
            test_machine_name(),
            test_search(&manager),
            test_history(&manager),
            Arc::new(crate::plugins::PluginsShared::new(
                std::env::temp_dir(),
                manager.clone(),
            )),
            None,
            None,
        );

        let heard = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&heard);
        let subscription = host.subscribe_events(Arc::new(
            move |event: &cadre_protocol::generated::DaemonEvent| {
                if let cadre_protocol::generated::DaemonEvent::Presence(presence) = event {
                    sink.lock()
                        .expect("heard")
                        .push(presence.session_id.clone());
                }
            },
        ));

        let presence = cadre_protocol::generated::Presence {
            session_id: "s-1".to_owned(),
            r#type: cadre_protocol::generated::Presence::TYPE.to_owned(),
            viewers: Vec::new(),
        };
        let local = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = Arc::clone(&local);
        let _unlisten = manager.on_event(move |event| {
            if matches!(event, cadre_protocol::generated::DaemonEvent::Presence(_)) {
                seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        });
        manager.emit_external_presence(presence.clone());
        assert!(
            heard.lock().unwrap().is_empty(),
            "relay presence must not echo upstream"
        );
        assert_eq!(local.load(std::sync::atomic::Ordering::Relaxed), 1);
        manager.broadcast(cadre_protocol::generated::DaemonEvent::Presence(presence));
        assert_eq!(
            heard.lock().expect("heard").clone(),
            vec!["s-1".to_owned()],
            "a manager broadcast did not reach the uplink's handler: some layer of the host chain \
             swallowed the subscription"
        );

        // And it really unsubscribes, so `RelayForwarder::stop` releases the manager.
        drop(subscription);
        manager.broadcast(cadre_protocol::generated::DaemonEvent::Presence(
            cadre_protocol::generated::Presence {
                session_id: "s-2".to_owned(),
                r#type: cadre_protocol::generated::Presence::TYPE.to_owned(),
                viewers: Vec::new(),
            },
        ));
        assert_eq!(
            heard.lock().expect("heard").len(),
            1,
            "the subscription outlived its handle"
        );
    }

    /// The relay's answer to "who owns this machine" reaches the manager through **both** wrappers.
    ///
    /// The same hazard as the test above, and a worse one: `set_machine_owner` has a default no-op
    /// body on `ForwarderHost` — it must, so hosts with no manager behind them are unaffected — so a
    /// wrapper that forgets to forward it compiles, warns about nothing, and leaves the owner of this
    /// machine holding no filesystem role at all when they arrive over the relay. That is an empty
    /// Browse dialog on your own disk, which is how the defect was found. Asserted on the chain
    /// `BindingUplinks::start_one` really builds rather than on `ManagerHost` alone, because `ManagerHost` was
    /// never the layer that dropped it.
    #[test]
    fn the_relays_machine_owner_reaches_the_manager_through_both_wrappers() {
        let manager = SessionManager::new(Deps::new(Arc::new(create_adapter_registry())));
        let host = binding_host(
            "b1",
            "m1",
            "machine-secret",
            &manager,
            Arc::new(create_adapter_registry()),
            test_shells(),
            test_projects(),
            cadre_fs::FsManager::builder().build(),
            Arc::new(crate::models::ModelsStore::new(std::env::temp_dir())),
            test_machine_name(),
            test_search(&manager),
            test_history(&manager),
            Arc::new(crate::plugins::PluginsShared::new(
                std::env::temp_dir(),
                manager.clone(),
            )),
            None,
            None,
        );

        assert_eq!(
            manager.machine_role_for("u-owner"),
            None,
            "nobody holds a role yet"
        );

        host.set_machine_owner("u-owner");

        assert_eq!(
            manager.machine_role_for("u-owner"),
            Some(cadre_protocol::generated::Role::Owner),
            "some layer of the host chain swallowed the machine owner"
        );
        // Naming an owner grants nothing to anyone else.
        assert_eq!(manager.machine_role_for("u-other"), None);
    }
    /// A bare shell manager, for the layers that need one and are not what a test is about.
    /// A search service with no mirror index published — every target then comes from the roster
    /// through `LocateTranscript`, which is what these tests want: none of them has a transcript on
    /// disk, and the point here is the chain, not the scan.
    /// A machine-name store over a scratch directory with nothing configured and nobody to tell.
    ///
    /// The chain tests are about which commands the wrappers answer, not about the setting, so this
    /// deliberately reads no real `config.json`: pointing it at the developer's own state directory
    /// would make the suite's answers depend on whether they had named their box.
    fn test_machine_name() -> Arc<crate::machine_name::MachineNameStore> {
        Arc::new(crate::machine_name::MachineNameStore::new(
            &std::env::temp_dir().join("cadre-binding-host-tests"),
            Arc::new(|_| {}),
        ))
    }

    fn test_search(manager: &SessionManager) -> Arc<crate::search::SearchService> {
        crate::search::SearchService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            crate::search::MirrorIndex::new(),
        )
    }

    /// The history reader's twin of [`test_search`], and empty for the same reason.
    fn test_history(manager: &SessionManager) -> Arc<crate::history::HistoryService> {
        crate::history::HistoryService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            crate::search::MirrorIndex::new(),
        )
    }

    fn test_shells() -> Arc<ShellManager> {
        Arc::new(
            ShellManager::builder(
                Arc::new(|_| None),
                Arc::new(|_| unreachable!("no terminal is opened in this test")),
            )
            .build(),
        )
    }

    /// **`project.add` is answered, on the chain this daemon really builds.**
    ///
    /// The two tests above assert that each wrapper *forwards* what it does not own. This one
    /// asserts the opposite direction — that a command some wrapper does own is actually answered —
    /// and it goes through `binding_host` rather than a chain assembled here, which is the only
    /// shape that can fail when a layer is dropped from the production builder. Delete the
    /// `RelayProjectHost` line in `binding_host` and this goes red while every test in
    /// `crate::projects` stays green, because those build their own chain.
    ///
    /// The assertion is the *lifecycle broadcast* rather than the registry, because that is what the
    /// desktop client's pending `addDaemonProject` waits on: it settles on
    /// `project.lifecycle{change: "added", requestId}` and on nothing else, and its absence is the
    /// `project.add timeout: <path>` the spawn dialog reported.
    #[tokio::test]
    async fn a_project_add_reaches_the_registry_through_the_chain_this_daemon_builds() {
        let manager = SessionManager::new(Deps::new(Arc::new(create_adapter_registry())));
        let host = binding_host(
            "b1",
            "m1",
            "machine-secret",
            &manager,
            Arc::new(create_adapter_registry()),
            test_shells(),
            test_projects(),
            cadre_fs::FsManager::builder().build(),
            Arc::new(crate::models::ModelsStore::new(std::env::temp_dir())),
            test_machine_name(),
            test_search(&manager),
            test_history(&manager),
            Arc::new(crate::plugins::PluginsShared::new(
                std::env::temp_dir(),
                manager.clone(),
            )),
            None,
            None,
        );

        let heard = Arc::new(std::sync::Mutex::new(Vec::<
            cadre_protocol::generated::DaemonEvent,
        >::new()));
        let sink = Arc::clone(&heard);
        let _subscription = host.subscribe_events(Arc::new(
            move |event: &cadre_protocol::generated::DaemonEvent| {
                sink.lock().expect("heard").push(event.clone());
            },
        ));

        // A directory with no repository in it: `none` is a registered provider, so this is a
        // project the registry accepts without a `git init` in the test.
        let project_dir = std::env::temp_dir().join(format!(
            "cadred-chain-project-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&project_dir).expect("temp project dir");

        let replies = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&replies);
        let caller = cadre_forwarder::Caller::new(
            cadre_daemon::ReplyContext {
                connection_id: "local-1".to_string(),
                identity: None,
                binding_id: None,
                local: false,
                reply: Arc::new(move |event| sink.lock().expect("replies").push(event)),
            },
            Arc::new(
                |_: &cadre_protocol::generated::BinaryFrameHeader, _: &[u8]| {
                    unreachable!("no bulk payload on this path")
                },
            ),
        );

        host.handle(
            cadre_protocol::generated::ClientCommand::ProjectAddCmd(
                cadre_protocol::generated::ProjectAddCmd {
                    parent_project_id: None,
                    r#type: cadre_protocol::generated::ProjectAddCmd::TYPE.to_string(),
                    machine_id: "m1".to_string(),
                    path: project_dir.display().to_string(),
                    request_id: Some("req-chain".to_string()),
                },
            ),
            &caller,
        )
        .await;

        let added: Vec<_> = heard
            .lock()
            .expect("heard")
            .iter()
            .filter_map(|event| match event {
                cadre_protocol::generated::DaemonEvent::ProjectLifecycle(e)
                    if e.change == cadre_protocol::generated::ProjectLifecycleChange::Added =>
                {
                    Some(e.clone())
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            added.len(),
            1,
            "project.add was answered with nothing: {:?}",
            replies.lock().expect("replies")
        );
        assert_eq!(
            added[0].request_id.as_deref(),
            Some("req-chain"),
            "the client's correlation"
        );
    }

    /// **What a machine advertises is the vendor's list, a person's ids, and `default` — nothing else.**
    ///
    /// Pinned at the call site, because the rule lives in the *order of three lines* in
    /// [`advertisement_with_custom`]: CADRE keeps no model table, so the only row it adds is
    /// `default`, and it must neither shadow what the vendor or a person named nor bring any other
    /// row with it.
    #[test]
    fn the_advertisement_is_the_vendors_list_a_persons_ids_and_default() {
        use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
        use cadre_protocol::generated::{MachineModel, ModelSource, Vendor};

        // What the "vendor" reports, with its own label.
        let harvested: Arc<std::sync::Mutex<Vec<MachineModel>>> =
            Arc::new(std::sync::Mutex::new(vec![MachineModel {
                vendor: Vendor::Claude,
                id: "claude-sonnet-5".to_string(),
                label: "Sonnet 5 (from the running claude)".to_string(),
                description: None,
                source: ModelSource::Vendor,
                origin: None,
                efforts: None,
                default_effort: None,
                resolved_model: None,
            }]));
        let adapter = FakeAdapter::new(FakeAdapterOptions {
            id: "claude".to_string(),
            vendor: Some(Vendor::Claude),
            // `None` is "known good" — the registry treats an adapter that cannot probe as
            // available, which is what puts claude in `capabilities` without one installed here.
            probe: None,
            models: Arc::clone(&harvested),
            ..FakeAdapterOptions::default()
        });
        let mut registry = cadre_daemon::AdapterRegistry::new();
        registry.register(adapter);

        // And an id the user asked for by name.
        let dir = std::env::temp_dir().join(format!("cadred-floor-order-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let store = crate::models::ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["claude-haiku-4-5".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");

        let advertised = advertisement_with_custom(&registry, &store);
        let by_id = |id: &str| {
            advertised
                .models
                .iter()
                .filter(|m| m.id == id)
                .cloned()
                .collect::<Vec<MachineModel>>()
        };

        let sonnet = by_id("claude-sonnet-5");
        assert_eq!(sonnet.len(), 1, "a harvested id was duplicated: {sonnet:?}");
        assert_eq!(
            sonnet[0].label, "Sonnet 5 (from the running claude)",
            "the vendor's own row was replaced"
        );

        let haiku = by_id("claude-haiku-4-5");
        assert_eq!(haiku.len(), 1, "a custom id was duplicated: {haiku:?}");
        assert_eq!(
            haiku[0].source,
            ModelSource::Custom,
            "a user's own id lost its source"
        );

        // And nothing CADRE made up: `default` leads, and no model the vendor did not name appears.
        let ids: Vec<&str> = advertised.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["default", "claude-sonnet-5", "claude-haiku-4-5"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn start_daemon_runs_keep_awake_monitor_and_stops_it_on_shutdown() {
        let dir = tempfile::tempdir().expect("temp dir");
        let handle = start_daemon(DaemonOptions {
            port: 0,
            mirror: false,
            relay: false,
            state_dir: Some(dir.path().to_path_buf()),
            lock: false,
            require_token: false,
            ..DaemonOptions::default()
        })
        .await
        .expect("daemon starts");
        let opted_out = std::env::var("CADRE_KEEP_AWAKE").as_deref() == Ok("0");
        assert_eq!(
            handle
                .power
                .as_deref()
                .is_some_and(crate::power::Monitor::is_running),
            !opted_out
        );
        handle.stop().await;
        assert!(
            !handle
                .power
                .as_deref()
                .is_some_and(crate::power::Monitor::is_running),
            "keep-awake monitor must stop and join on daemon shutdown"
        );
    }
}
