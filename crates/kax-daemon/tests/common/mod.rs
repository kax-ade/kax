//! Shared harness for the manager's integration tests.
//!
//! The TypeScript equivalents all begin with the same fifteen lines (a `FakeAdapter`, a registry, a
//! collected `out`, `seqIds`, a frozen clock) and then `await flush()` after every command. There is
//! no `flush` here: `SessionManager::handle` awaits everything it starts, so an assertion after it
//! observes a settled state. The one exception is an event pushed into a live agent's queue *after*
//! the spawn, which travels on the pump task — [`Harness::settle`] is for exactly that, and is used
//! nowhere else.

#![allow(dead_code)]

/// Doubles for the archive, durability and fork subsystems. Split out because they are a different
/// kind of double — recording relay/store/filesystem seams rather than a scripted agent — and
/// because only three of the eleven test binaries need them.
pub mod archive;

use std::sync::{Arc, Mutex};

use kax_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions, ManualTimers};
use kax_daemon::{AdapterRegistry, Deps, ReplyContext, SessionManager};
use kax_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, Presence, SessionEvent, SessionSpawn, Turn, Viewer,
};

pub const T: &str = "2026-06-09T00:00:00.000Z";

/// A mirror's agent: it tails, it never writes.
///
/// `readOnlyAgent()` in `manager.binding.test.ts`. `send` and `respond_permission` **fail** rather
/// than silently succeeding, because a mirror that quietly accepted a write would make a test pass
/// for a manager that had routed one to it.
pub struct ReadOnlyAgent {
    queue: kax_daemon::testing::EventQueue,
}

impl ReadOnlyAgent {
    #[must_use]
    pub fn new(queue: kax_daemon::testing::EventQueue) -> Self {
        Self { queue }
    }
}

#[async_trait::async_trait]
impl kax_daemon::AgentSession for ReadOnlyAgent {
    async fn send(&self, _text: &str) -> Result<(), kax_daemon::AgentError> {
        Err(kax_daemon::AgentError::new("read-only"))
    }

    async fn respond_permission(
        &self,
        _request_id: &str,
        _decision: kax_daemon::Decision,
        _scope: kax_daemon::ApprovalScope,
        _by: Option<kax_daemon::adapter::ApprovalDecider>,
    ) -> Result<(), kax_daemon::AgentError> {
        Err(kax_daemon::AgentError::new("read-only"))
    }

    async fn stop(&self) -> Result<(), kax_daemon::AgentError> {
        self.queue.close();
        Ok(())
    }
}

/// A collected event sink. Cloneable, so the same sink can back both `on_event` and a `ReplyContext`.
#[derive(Clone, Default)]
pub struct Sink(Arc<Mutex<Vec<DaemonEvent>>>);

impl Sink {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&self, event: DaemonEvent) {
        self.0.lock().unwrap().push(event);
    }

    #[must_use]
    pub fn events(&self) -> Vec<DaemonEvent> {
        self.0.lock().unwrap().clone()
    }

    pub fn clear(&self) {
        self.0.lock().unwrap().clear();
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    /// Events pushed after index `from`.
    #[must_use]
    pub fn since(&self, from: usize) -> Vec<DaemonEvent> {
        self.0.lock().unwrap().iter().skip(from).cloned().collect()
    }

    #[must_use]
    pub fn turns(&self) -> Vec<Turn> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::Turn(t) => Some(t),
                _ => None,
            })
            .collect()
    }

    #[must_use]
    pub fn presence(&self) -> Vec<Presence> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::Presence(p) => Some(p),
                _ => None,
            })
            .collect()
    }

    #[must_use]
    pub fn session_events(&self, kind: EventKind) -> Vec<SessionEvent> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionEvent(s) if s.event.kind == kind => Some(s),
                _ => None,
            })
            .collect()
    }

    #[must_use]
    pub fn errors(&self) -> Vec<String> {
        self.session_events(EventKind::Error)
            .into_iter()
            .filter_map(|e| {
                e.event
                    .data?
                    .get("message")
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
            })
            .collect()
    }

    #[must_use]
    pub fn error_text(&self) -> String {
        self.errors().join(" | ")
    }

    #[must_use]
    pub fn lifecycle_changes(&self) -> Vec<String> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionLifecycle(l) => Some(
                    serde_json::to_value(l.change)
                        .ok()?
                        .as_str()
                        .map(str::to_string)?,
                ),
                _ => None,
            })
            .collect()
    }
}

/// A context whose replies land in `sink`, identified as `(user_id, name)`.
#[must_use]
pub fn ctx(connection_id: &str, user: Option<(&str, &str)>, sink: &Sink) -> ReplyContext {
    let sink = sink.clone();
    ReplyContext {
        connection_id: connection_id.to_string(),
        identity: user.map(|(user_id, name)| Viewer {
            user_id: user_id.to_string(),
            name: name.to_string(),
            // Daemon-local viewers have no relay account to hold a picture, which is the same thing
            // `state.rs` says when it builds a real one.
            avatar: None,
        }),
        binding_id: None,
        local: false,
        reply: Arc::new(move |event| sink.push(event)),
    }
}

/// A context that drops its replies — for a command whose broadcast is what is under test.
#[must_use]
pub fn quiet_ctx(connection_id: &str, user: Option<(&str, &str)>) -> ReplyContext {
    ctx(connection_id, user, &Sink::new())
}

pub struct Harness {
    pub manager: SessionManager,
    pub out: Sink,
    pub adapter: Arc<FakeAdapter>,
    pub timers: Arc<ManualTimers>,
    /// The empty home `vendor_home` defaults to, removed with the harness. See `build`.
    _vendor_home: Option<tempfile::TempDir>,
}

/// The knobs the ~20 TypeScript harnesses vary between them.
pub struct HarnessOptions {
    pub registered_folders: Option<kax_daemon::manager::RegisteredFolders>,
    pub input_observer: Option<Arc<dyn kax_daemon::input_provenance::InputObserver>>,
    pub scripted: Vec<(EventKind, serde_json::Value)>,
    pub keep_open: bool,
    pub session_ids: Vec<&'static str>,
    pub turn_timeout_ms: u64,
    pub now: Arc<dyn Fn() -> String + Send + Sync>,
    pub contact_channel: Option<Arc<dyn kax_daemon::ContactChannel>>,
    pub liveness: Option<Arc<dyn kax_daemon::LivenessProbe>>,
    pub session_scoped_approvals: bool,
    /// Answer the capability **per request**: only ids with this prefix can honour
    /// `scope: "session"`. `None` keeps the per-session boolean, which is every agent but an ACP
    /// one.
    pub session_scoped_request_prefix: Option<String>,
    pub respond_permission_error: Option<String>,
    pub send_error: Option<String>,
    pub stop_error: Option<String>,
    pub stall: Option<Arc<kax_daemon::testing::StallGate>>,
    pub max_live_mirrors: usize,
    /// Whether the sessions this adapter starts can change model in place — the T0/T1 difference.
    pub can_set_model: bool,
    /// Whether the sessions this adapter starts can be asked for their MCP roster again — codex
    /// can, claude cannot, and the difference is what `session.mcp.refresh` reports.
    pub can_refresh_mcp: bool,
    /// Whether the fake agent can steer a running turn (#1443).
    pub can_steer: bool,
    /// Every `set_permission_mode` fails with this message — a `claude` too old to know the control
    /// request, which the daemon has to report rather than leave a picker lying.
    pub permission_mode_error: Option<String>,
    /// Every `set_approvals_bypassed(false)` fails with this — a vendor that cannot leave its bypass.
    pub approvals_bypassed_error: Option<String>,
    /// Where `session.rename` and `session.setDone` are persisted. `None` keeps both in memory only,
    /// which is the default because most suites here never touch them.
    pub session_meta_store: Option<Arc<dyn kax_daemon_support::session_meta::SessionMetaStore>>,
    pub mirror_title_store: Option<Arc<dyn kax_daemon_support::mirror_title::MirrorTitleStore>>,
    /// How many sessions the metadata set keeps. `None` is the shipped cap.
    pub session_meta_cap: Option<usize>,
    /// How many remembered transcript titles the set keeps. `None` is the shipped cap.
    ///
    /// Exposed so a test can make the table longer than the set on purpose, which is the only way to
    /// reach the eviction branch in `MirrorTitleSet::from_records` — the shipped cap is 8,192 and
    /// writing that many rows to prove one branch is not a test anybody would run.
    pub mirror_title_cap: Option<usize>,
    /// The home directory the daemon reads a vendor's on-disk commands from. `None` is a fresh empty
    /// one, so a suite never sees the developer's `~/.claude`.
    pub vendor_home: Option<std::path::PathBuf>,
    /// Plugin prompts for every session. `None`, as in a daemon with no plugins wired.
    pub plugin_prompts: Option<Arc<dyn kax_daemon::PluginPrompts>>,
    /// Where delivered turns' attributions are remembered (#1133). `None` keeps them in memory.
    pub turn_attribution_store:
        Option<Arc<dyn kax_daemon_support::turn_attribution::TurnAttributionStore>>,
    /// The vendor's own id every started session reports — a Codex thread id that differs from
    /// KAX's session id. `None`, as for a Claude session whose id is the KAX one.
    pub vendor_session_id: Option<String>,
}

impl Default for HarnessOptions {
    fn default() -> Self {
        Self {
            input_observer: None,
            registered_folders: None,
            scripted: Vec::new(),
            keep_open: true,
            session_ids: vec!["s-1"],
            turn_timeout_ms: 60_000,
            now: Arc::new(|| T.to_string()),
            contact_channel: None,
            liveness: None,
            session_scoped_approvals: false,
            session_scoped_request_prefix: None,
            respond_permission_error: None,
            send_error: None,
            stop_error: None,
            stall: None,
            max_live_mirrors: 8,
            can_set_model: false,
            can_refresh_mcp: false,
            can_steer: false,
            permission_mode_error: None,
            approvals_bypassed_error: None,
            session_meta_store: None,
            mirror_title_store: None,
            session_meta_cap: None,
            mirror_title_cap: None,
            vendor_home: None,
            plugin_prompts: None,
            turn_attribution_store: None,
            vendor_session_id: None,
        }
    }
}

impl Harness {
    /// A manager with one `fake` adapter registered and nothing spawned.
    #[must_use]
    pub fn build(options: HarnessOptions) -> Self {
        let adapter = FakeAdapter::new(FakeAdapterOptions {
            id: "fake".to_string(),
            scripted: options
                .scripted
                .iter()
                .map(|(kind, data)| kax_daemon::NormalizedEvent::new(*kind, data.clone()))
                .collect(),
            keep_open: options.keep_open,
            session_scoped_approvals: options.session_scoped_approvals,
            session_scoped_request_prefix: options.session_scoped_request_prefix.clone(),
            respond_permission_error: options.respond_permission_error.clone(),
            send_error: options.send_error.clone(),
            stop_error: options.stop_error.clone(),
            stall: options.stall.clone(),
            can_set_model: options.can_set_model,
            can_refresh_mcp: options.can_refresh_mcp,
            can_steer: options.can_steer,
            permission_mode_error: options.permission_mode_error.clone(),
            approvals_bypassed_error: options.approvals_bypassed_error.clone(),
            vendor_session_id: options.vendor_session_id.clone(),
            ..FakeAdapterOptions::default()
        });
        let mut registry = AdapterRegistry::new();
        registry.register(adapter.clone());
        let timers = ManualTimers::new();
        let mut deps = Deps::new(Arc::new(registry));
        deps.registered_folders = options.registered_folders.clone();
        deps.input_observer = options.input_observer.clone();
        deps.new_id = seq_ids(&options.session_ids);
        deps.now = options.now.clone();
        deps.timers = timers.clone();
        deps.turn_timeout_ms = options.turn_timeout_ms;
        deps.contact_channel = options.contact_channel.clone();
        deps.liveness = options.liveness.clone();
        deps.max_live_mirrors = options.max_live_mirrors;
        deps.plugin_prompts = options.plugin_prompts.clone();
        deps.session_meta_store = options.session_meta_store.clone();
        deps.mirror_title_store = options.mirror_title_store.clone();
        deps.turn_attribution_store = options.turn_attribution_store.clone();
        if let Some(cap) = options.session_meta_cap {
            deps.session_meta_cap = cap;
        }
        if let Some(cap) = options.mirror_title_cap {
            deps.mirror_title_cap = cap;
        }
        // A fresh empty home unless the test seeds one: the default is the developer's own, and a
        // suite that read it would offer whatever happens to be in their `~/.claude/commands`.
        let default_home = options
            .vendor_home
            .is_none()
            .then(|| tempfile::tempdir().expect("temp home"));
        deps.vendor_home = options.vendor_home.clone().unwrap_or_else(|| {
            default_home
                .as_ref()
                .expect("minted above")
                .path()
                .to_path_buf()
        });
        let manager = SessionManager::new(deps);
        let out = Sink::new();
        let sink = out.clone();
        // Leaked deliberately: the unsubscribe is not what these tests are about, and holding it
        // would mean every test carrying a value it never uses.
        std::mem::forget(manager.on_event(move |event| sink.push(event)));
        Self {
            manager,
            out,
            adapter,
            timers,
            _vendor_home: default_home,
        }
    }

    /// Spawn one session as `owner`, then clear the collected events.
    pub async fn spawn(&self, owner: &ReplyContext) {
        self.manager.handle(spawn_command(), owner).await;
        self.settle().await;
    }

    /// A spawn in a named directory, for the cases where what is *on disk there* is under test.
    pub async fn spawn_in(&self, cwd: &std::path::Path, owner: &ReplyContext) {
        let mut command = spawn_command();
        if let ClientCommand::SessionSpawn(spawn) = &mut command {
            spawn.cwd = Some(cwd.to_string_lossy().into_owned());
        }
        self.manager.handle(command, owner).await;
        self.settle().await;
    }

    /// A spawn of a named vendor, for the cases where the *vendor* is what is under test — a mode
    /// only one of them has, a refusal that must name the right product.
    pub async fn spawn_vendor(
        &self,
        vendor: kax_protocol::generated::Vendor,
        owner: &ReplyContext,
    ) {
        let mut command = spawn_command();
        if let ClientCommand::SessionSpawn(spawn) = &mut command {
            spawn.vendor = vendor;
        }
        self.manager.handle(command, owner).await;
        self.settle().await;
    }

    /// Let the pump task drain events that were pushed into a live agent's queue.
    ///
    /// Only needed for events produced *after* a command returns — an agent talking on its own. A
    /// yield rather than a sleep: the pump is a task on this runtime, so one scheduling round is
    /// enough, and a sleep would hide a real deadlock as a slow test.
    pub async fn settle(&self) {
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
    }
}

#[must_use]
pub fn spawn_command() -> ClientCommand {
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: "m".to_string(),
        vendor: kax_protocol::generated::Vendor::Claude,
        cwd: Some("/x".to_string()),
        args: spawn_args(),
        conversation_id: None,
        request_id: None,
        target: None,
    })
}

/// `SpawnArgs` is generated from the schema and derives no `Default` (the artifact gives it none),
/// so the harness spells out the one the tests use.
#[must_use]
pub fn spawn_args() -> kax_protocol::generated::SpawnArgs {
    kax_protocol::generated::SpawnArgs {
        adapter_id: Some("fake".to_string()),
        cols: None,
        endpoint: None,
        env: None,
        mcp_servers: None,
        mode: None,
        model: None,
        // The harness spawns with the gate on, which is the shipped default and the state every
        // suite but `permission_mode` means by "a session".
        permission_mode: None,
        profile_id: None,
        rows: None,
        extra: std::collections::BTreeMap::new(),
    }
}
