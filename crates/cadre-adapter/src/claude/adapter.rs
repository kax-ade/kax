//! `claude/adapter.ts` — `sdk` mode, over [`cadre_claude_sdk`].
//!
//! This file is the **thin** half of the port. `cadre-claude-sdk` owns the control protocol (the
//! `can_use_tool` round trip, `set_model`, `interrupt`, teardown, the drift alarm); what is left
//! here is the mapping the TypeScript file actually is: `SpawnOptions` in, `ClaudeOptions` out,
//! and the vendor's messages normalized onto CADRE's event kinds.
//!
//! # Three properties of the TypeScript that are preserved and are easy to lose
//!
//! - **The caller's own executable path outranks the search, and the search then does not run.**
//!   A caller who already knows where `claude` is must not be denied a session because a `PATH`
//!   walk would have failed.
//! - **`env` is merged over the daemon's own, never substituted.** Handing a child a bare
//!   `{ANTHROPIC_BASE_URL}` strips `PATH` and the credentials. `ClaudeOptions::env` documents the
//!   same rule on the other side of the seam, and this is where it is honoured.
//! - **A pending permission is not held open by anything here.** The decision may arrive from
//!   another machine, minutes later; `respond_permission` is a plain call against a key.
//!
//! # One difference from the TypeScript, and it is the point of the port
//!
//! `permissionMode: "default"` and a `canUseTool` callback are what the SDK adapter passes. Here
//! the equivalent is [`cadre_claude_sdk::ClaudeOptions::gate_tools`], which additionally reports
//! [`cadre_claude_sdk::Event::PermissionGateDisabled`] when the CLI resolved a mode under which it
//! answers permissions itself. The TypeScript had no way to notice that: a `bypassPermissions`
//! resolved from a managed policy simply meant `canUseTool` was never called, and a session in
//! which the gate silently never fires looks exactly like a session in which no tool needed one.
//! It is surfaced as an `error` event rather than swallowed.

use cadre_protocol::lifecycle::InterruptOutcome;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, SlashCommand, Vendor};
use serde_json::json;
use tokio::sync::Mutex;

use super::ambient_mcp;
use super::executable::resolve_claude_executable;
use super::normalize::normalize_sdk_message;
use crate::availability::{AdapterAvailability, AvailabilityProbe};
use crate::path_search::{PathSearchDeps, SpawnVia};
use crate::queue::{self, EventSink, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    SpawnOptions,
};
use crate::version::VersionProbe;

/// How long `stop()` lets its courtesy interrupt run before closing the child anyway.
///
/// Deliberately unrelated to [`cadre_claude_sdk::DEFAULT_CONTROL_TIMEOUT`]: that bound is for a
/// caller who needs the answer, and `stop()` discards it. See `ClaudeSdkSession::stop`.
const STOP_INTERRUPT_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// The process-wide `claude` probe for one **spawn method**.
///
/// One probe per (executable, spawn method) rather than per executable: availability is a property
/// of the program *and* of how the asking adapter would start it, and those two answers genuinely
/// differ. On a Windows machine whose only Claude Code came from npm, `claude/sdk` is available and
/// `claude/pty` is not — see [`SpawnVia`] for the measurement. Keying the memo on the spawn method
/// is what stops one adapter's answer being reported for the other; within a method it is still one
/// `PATH` walk and one memo however many adapters share it.
#[must_use]
pub fn claude_availability(via: SpawnVia) -> &'static AvailabilityProbe {
    static STD_PROCESS: std::sync::OnceLock<AvailabilityProbe> = std::sync::OnceLock::new();
    static PORTABLE_PTY: std::sync::OnceLock<AvailabilityProbe> = std::sync::OnceLock::new();
    let cell = match via {
        SpawnVia::StdProcess => &STD_PROCESS,
        SpawnVia::PortablePty => &PORTABLE_PTY,
    };
    cell.get_or_init(|| {
        AvailabilityProbe::new(move || resolve_claude_executable(&PathSearchDeps::host(), via))
    })
}

/// How long the model harvest waits for the `initialize` answer before giving up.
///
/// Generous, and bounded for the reason [`crate::version::PROBE_TIMEOUT`] is: the wait runs in a
/// detached task, so a slow answer costs nothing at all, while a CLI that never answers must not
/// leave a task alive for the life of the daemon. Missing the deadline is not an error — the list
/// simply stays as whatever the previous session left, and the next session tries again.
const MODEL_HARVEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, Default)]
pub struct ClaudeAdapter {
    /// Test seam. `None` resolves the real `claude`; production leaves it unset.
    executable: Option<String>,
    /// Test seam. `None` uses the process-wide [`VersionProbe`].
    versions: Option<Arc<VersionProbe>>,
    /// Test seam. `None` uses the process-wide [`crate::models::model_catalog`].
    models: Option<Arc<crate::models::ModelCatalog>>,
}

impl ClaudeAdapter {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Pin the executable, for a caller (or a test) that already knows it.
    #[must_use]
    pub fn with_executable(executable: impl Into<String>) -> Self {
        Self {
            executable: Some(executable.into()),
            versions: None,
            models: None,
        }
    }

    /// Report versions through `probe` rather than through the process-wide one.
    #[must_use]
    pub fn with_versions(mut self, probe: Arc<VersionProbe>) -> Self {
        self.versions = Some(probe);
        self
    }

    /// Harvest models into `catalog` rather than into the process-wide one.
    #[must_use]
    pub fn with_models(mut self, catalog: Arc<crate::models::ModelCatalog>) -> Self {
        self.models = Some(catalog);
        self
    }

    fn catalog(&self) -> Arc<crate::models::ModelCatalog> {
        match &self.models {
            Some(catalog) => Arc::clone(catalog),
            None => crate::models::model_catalog(),
        }
    }

    /// The one channel the version fact travels on — see
    /// [`crate::codex_app_server::adapter::CodexAppServerAdapter::report_version`], which is the
    /// same three lines for the other vendor and carries the reasoning.
    async fn report_version(&self, sink: &EventSink, executable: &str) {
        let found = match &self.versions {
            Some(probe) => probe.of(executable).await,
            None => crate::version::version_probe().of(executable).await,
        };
        sink.emit(
            EventKind::Status,
            crate::version::VersionReport::new(
                "claude",
                found,
                crate::version::CLAUDE_RECORDED_AGAINST,
            )
            .status_event(),
        );
    }
}

#[async_trait]
impl AgentAdapter for ClaudeAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Claude
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            interactive_approvals: true,
            mode: None,
        }
    }

    fn probe(&self) -> Option<AdapterAvailability> {
        Some(claude_availability(SpawnVia::StdProcess).check())
    }

    /// The `claude` this adapter would start. **A caller's own override outranks the search**, for
    /// the reason `start` gives: a machine where resolution would fail can still run a session
    /// against a path somebody supplied, and reporting the searched-for path there would name a file
    /// no session of this adapter will ever launch.
    fn executable(&self) -> Option<Result<String, String>> {
        Some(match &self.executable {
            Some(path) => Ok(path.clone()),
            None => claude_availability(SpawnVia::StdProcess).resolved(),
        })
    }

    /// Whatever the last claude session on this machine learned. Never a probe — see
    /// [`crate::models`].
    ///
    /// `claude_executable_hint` rather than the resolver, and that is what keeps this method free
    /// of I/O: resolving would walk `PATH`, and this is called once per `daemon.info` and once per
    /// relay reconnect. Reading the catalog under every key a session could have filed under is the
    /// cheaper and more honest answer — the harvest knows which path it came from and this does not
    /// need to.
    fn models(&self) -> Vec<cadre_protocol::generated::MachineModel> {
        self.catalog().for_vendor(Vendor::Claude)
    }

    /// What became of the last harvest, so an empty [`Self::models`] can be read for what it is.
    ///
    /// The failure this reports used to be **completely silent**: `start` awaited
    /// `initialize_result_within(MODEL_HARVEST_TIMEOUT)` and, on `None`, recorded nothing and said
    /// nothing. A claude that never answered its own handshake was therefore indistinguishable from
    /// a claude that had never been launched — for the life of the daemon.
    fn harvest(&self) -> Option<cadre_protocol::generated::MachineModelHarvest> {
        self.catalog().harvest_of(Vendor::Claude)
    }

    /// Start a claude, read the list out of its handshake, and stop it again.
    ///
    /// **The one place this adapter runs a process for information**, and it is asked for: see
    /// `AgentAdapter::refresh_models` for why the memo's own correctness leaves a hole that only a
    /// deliberate harvest can fill.
    ///
    /// It is `start()`'s harvest with the session removed from around it. No `SpawnOptions`, no
    /// pump, no `Events`, no transcript — the handshake is fired by `Session::spawn` before anything
    /// else and carries `models[]`, so waiting for exactly that and dropping the session is the
    /// whole procedure. Bounded by the same `MODEL_HARVEST_TIMEOUT` a session's own harvest uses.
    ///
    /// The stamp is taken **before** the await, for the reason the detached harvest documents: a
    /// `claude` that upgrades itself between the spawn and the reply must not have the old build's
    /// list filed under the new build's identity, where it would read as current for ever.
    async fn refresh_models(&self) -> cadre_protocol::generated::ModelHarvestOutcome {
        use cadre_protocol::generated::ModelHarvestOutcome;
        let executable = match &self.executable {
            Some(path) => path.clone(),
            None => {
                match resolve_claude_executable(&PathSearchDeps::host(), SpawnVia::StdProcess) {
                    Ok(path) => path,
                    Err(err) => {
                        let detail = format!("CADRE cannot find claude on this machine: {err}");
                        self.catalog().record_outcome(
                            Vendor::Claude,
                            ModelHarvestOutcome::VendorError,
                            Some(detail),
                        );
                        return ModelHarvestOutcome::VendorError;
                    }
                }
            }
        };
        let catalog = self.catalog();
        let stamp = catalog.stamp_of(&executable);
        // A defaulted `SpawnOptions` but for the working directory, and both halves are deliberate.
        //
        // **Defaulted**, because a harvest must not inherit a caller's model, endpoint or mcp
        // servers: what is wanted is what *this binary* offers, and every one of those either
        // narrows the answer or spends credentials on a question that needs none — the `initialize`
        // handshake is answered before any of them apply.
        //
        // **And a real directory**, because `SpawnOptions::default().cwd` is `""` and this whole
        // method used to fail on it — `current_dir("")` is `os error 123` on Windows, reported to
        // the reader as "claude could not be started to read its model list", which made every
        // claude refresh a no-op. `ClaudeOptions::cwd` now reads an empty path as *inherit*, so
        // this line is belt as well as braces; the temp directory rather than the daemon's own cwd
        // is the braces, because a harvest must not stand in a project directory whose `.mcp.json`
        // or `settings.json` it might be handed.
        let options = claude_options(
            executable.clone(),
            &SpawnOptions::new(std::env::temp_dir().to_string_lossy().to_string()),
            &serde_json::Map::new(),
        );
        let (session, _events) = match cadre_claude_sdk::Session::spawn(options).await {
            Ok(started) => started,
            Err(err) => {
                let detail = format!("claude could not be started to read its model list: {err}");
                catalog.record_outcome(
                    Vendor::Claude,
                    ModelHarvestOutcome::VendorError,
                    Some(detail),
                );
                return ModelHarvestOutcome::VendorError;
            }
        };
        let outcome = match session
            .initialize_result_within(MODEL_HARVEST_TIMEOUT)
            .await
        {
            Some(response) => {
                catalog.record(
                    Vendor::Claude,
                    &executable,
                    stamp,
                    crate::models::claude_models_from_initialize(&response),
                );
                ModelHarvestOutcome::Ok
            }
            None => {
                catalog.record_outcome(
                    Vendor::Claude,
                    ModelHarvestOutcome::TimedOut,
                    Some(format!(
                        "claude did not answer control_request/initialize within {}s",
                        MODEL_HARVEST_TIMEOUT.as_secs()
                    )),
                );
                ModelHarvestOutcome::TimedOut
            }
        };
        // Stopped rather than dropped, and not conditional on the outcome: a claude that never
        // answered is exactly the one most likely to still be running, and a refresh that leaves a
        // child behind on every timeout is a process leak on the path a reader is most likely to
        // retry.
        let _ = session.close().await;
        outcome
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        // A caller who already knows the path outranks the search — **and the search does not run
        // in that case**, so a machine where it would have failed can still start a session.
        let executable = match opts.arg_str("pathToClaudeCodeExecutable") {
            Some(path) => path.to_string(),
            None => match &self.executable {
                Some(path) => path.clone(),
                None => resolve_claude_executable(&PathSearchDeps::host(), SpawnVia::StdProcess)
                    .map_err(AdapterError::Unavailable)?,
            },
        };

        // Kept before the move into `ClaudeOptions`: the version reported must be the binary this
        // session is driving, including when the caller pinned it past the search.
        let probe_executable = executable.clone();

        // The MCP servers the CLI would have loaded here on its own, read **now** — never cached —
        // so a `claude mcp add` between two spawns reaches the second. Read from the environment
        // the child will see (this process's, with the spawn's `env` over it), because that is the
        // environment the CLI would have expanded `${VAR}`s from. See `ambient_mcp`.
        let ambient = if inherits_vendor_mcp(&opts) {
            let mut child_env: BTreeMap<String, String> = std::env::vars().collect();
            child_env.extend(opts.env.iter().map(|(k, v)| (k.clone(), v.clone())));
            let home = ambient_mcp::ClaudeHome::from_env(&child_env);
            // Absolute, because the CLI's `projects` keys are: a relative `cwd` would match no
            // entry and read `.mcp.json` relative to the daemon rather than to the session.
            // Resolved against this process's directory, which is where the child's relative
            // `cwd` would resolve too. (Raised by an independent review.)
            let cwd = std::path::Path::new(&opts.cwd);
            let cwd = if cwd.is_absolute() {
                cwd.to_path_buf()
            } else {
                std::env::current_dir().map_or_else(|_| cwd.to_path_buf(), |dir| dir.join(cwd))
            };
            ambient_mcp::ambient_mcp_servers(
                &ambient_mcp::RealFiles,
                &home,
                &cwd,
                &child_env,
                cfg!(windows),
            )
        } else {
            ambient_mcp::AmbientMcp::default()
        };

        let options = claude_options(executable, &opts, &ambient.servers);

        let (session, sdk_events) = cadre_claude_sdk::Session::spawn(options).await?;
        let session = Arc::new(session);
        let (sink, events) = queue::channel();

        // Before any vendor frame is normalized, so the first line of a transcript says what
        // produced the rest of it. Never fatal — see `version`'s header.
        self.report_version(&sink, &probe_executable).await;
        // What the CLI's own files declared and this session did **not** load, said in the
        // transcript rather than in a log nobody reads: the roster that follows shows what did
        // load, and this is the only place the difference between the two is explained.
        if !ambient.skipped.is_empty() {
            sink.emit(
                EventKind::Status,
                json!({ "phase": MCP_CONFIG_SKIPPED_PHASE, "detail": ambient.skipped.join("\n") }),
            );
        }
        // Said before the first turn, like the resolved-mode report: a flag that lets the CLI
        // approve tool calls itself is the owner's to pass, but a session carrying one must not
        // look like a session whose every tool call CADRE gated (#893).
        if let Some(message) = self_approving_cli_args_message(&opts) {
            sink.emit(EventKind::Error, json!({ "message": message }));
        }

        // The model harvest, in a **detached** task and never awaited here.
        //
        // `Session::spawn` fires the `initialize` handshake without waiting for it, so the answer —
        // which carries `models[]` — lands some milliseconds later. Awaiting it here would put a
        // vendor round trip on the spawn path for information no spawn needs, which is exactly the
        // eager probing this design refuses (§5.1: "no probe process on any critical path"). So the
        // wait happens beside the session, bounded, and its failure is silence.
        //
        // The task holds an `Arc<Session>` clone, which is safe to do here in a way
        // `cadre_claude_sdk::Session::spawn` explains it is *not* for the handshake itself: that
        // one had to avoid pinning `Inner` for the life of a hung child, and this one is bounded by
        // `MODEL_HARVEST_TIMEOUT` rather than by the child answering.
        // Filled by the same task, from the same response. See `ClaudeSdkSession::commands`.
        let commands = Arc::new(crate::commands::VendorCommands::new());
        {
            let catalog = self.catalog();
            let session = Arc::clone(&session);
            let executable = probe_executable.clone();
            let commands = Arc::clone(&commands);
            // **Taken here, before the await**, so the answer is filed against the binary this
            // session started rather than against whatever is on disk when it replies. `claude`
            // upgrades itself in place, so the two can differ within one handshake -- and a list
            // stamped with the *new* build's identity would read as current forever. (Raised by an
            // independent review.)
            let stamp = catalog.stamp_of(&executable);
            // The transcript sink, so the landing is an event the daemon hears. See
            // `harvest_handshake` for why that is the fix and not decoration.
            let sink = sink.clone();
            tokio::spawn(async move {
                harvest_handshake(
                    session.initialize_result_within(MODEL_HARVEST_TIMEOUT),
                    |count| {
                        sink.emit(
                            EventKind::Status,
                            json!({ "phase": VENDOR_COMMANDS_PHASE, "count": count }),
                        )
                    },
                    &commands,
                    &catalog,
                    &executable,
                    stamp,
                )
                .await;
            });
        }

        // The pump. Owns the SDK event stream and the correlation table; the session object below
        // only ever *reads* the table, so there is one writer.
        let pending = Arc::new(Mutex::new(
            std::collections::HashMap::<String, String>::new(),
        ));
        let questions = Arc::new(Mutex::new(std::collections::HashMap::<
            String,
            AskedQuestions,
        >::new()));
        let session_mcp: Arc<BTreeSet<String>> =
            Arc::new(opts.mcp_servers.keys().cloned().collect());
        tokio::spawn(pump(
            sdk_events,
            sink.clone(),
            Arc::clone(&pending),
            Arc::clone(&questions),
            session_mcp,
        ));

        Ok((
            Box::new(ClaudeSdkSession {
                session,
                pending,
                questions,
                commands,
                _sink: sink,
            }),
            events,
        ))
    }
}

/// What the detached handshake task does once `initialize` answers, or does not.
///
/// A free function over a future rather than over a `Session`, so the one behaviour that matters
/// — **the list is filled, then the transcript is told** — is reachable from a test without a
/// child process. `handshake` is `Session::initialize_result_within(MODEL_HARVEST_TIMEOUT)` in
/// production.
///
/// The status event is the fix for a measured defect. `State::on_agent_event` is the only place
/// the daemon polls `commands_pending`, and a freshly spawned claude emits nothing between its
/// `vendor_version` status and the reader's first turn. The handshake used to land in that
/// silence, so a client attached at `created` was advertised CADRE's commands alone and never
/// told otherwise — 6 rows where a client attaching a minute later got 42. Riding the numbered
/// stream is deliberate: it is the mechanism the daemon already trusts, and `spawned` /
/// `vendor_version` set the precedent for a phase that describes the machinery rather than the
/// conversation. The client files it at `debug`.
async fn harvest_handshake(
    handshake: impl std::future::Future<Output = Option<serde_json::Value>>,
    announce: impl FnOnce(usize),
    commands: &crate::commands::VendorCommands,
    catalog: &crate::models::ModelCatalog,
    executable: &str,
    stamp: Option<crate::models::Stamp>,
) {
    match handshake.await {
        Some(response) => {
            /*
              The commands ride the same response, so they cost this task nothing extra — and
              taking them here rather than on demand is what lets the daemon poll for changes with
              an atomic load.

              Filled **before** the model list is recorded, so a client woken by the model
              advertisement cannot find the commands still missing. They are independent facts
              from one document; the order only decides which incomplete moment is reachable, and
              this is the one nobody can observe.
            */
            let list = crate::commands::claude_commands_from_initialize(&response);
            let count = list.len();
            commands.set(list);
            catalog.record(
                Vendor::Claude,
                executable,
                stamp,
                crate::models::claude_models_from_initialize(&response),
            );
            // After `set`, so the daemon's poll that this event triggers reads the new revision. A
            // callback rather than the sink itself, so a test can observe *when* it is called.
            announce(count);
        }
        /*
          **The `None` arm is deliberate.** It used to be an empty `if let`, so a handshake that
          never answered left the catalog exactly as a machine that had never launched claude
          leaves it — and the client said "nothing harvested yet" over a harvest that had run and
          timed out. Nothing about the *session* changes: the task is still detached, still
          bounded, still unable to fail a spawn. It just says what happened. And it says nothing
          to the transcript, because there is no list to announce.
        */
        None => catalog.record_outcome(
            Vendor::Claude,
            cadre_protocol::generated::ModelHarvestOutcome::TimedOut,
            Some(format!(
                "claude did not answer control_request/initialize within {}s",
                MODEL_HARVEST_TIMEOUT.as_secs()
            )),
        ),
    }
}

/// The status phase that says the vendor's command list has landed. See [`harvest_handshake`].
const VENDOR_COMMANDS_PHASE: &str = "vendor_commands";

/// Stamp each row of an `mcp_status` roster with where its server was declared.
///
/// The normalizer cannot do this: it sees the frame and not the spawn request. The rule is by name
/// — a server CADRE named in `SpawnArgs.mcpServers` is `session`, anything else the CLI reports is
/// `vendor`. Under this adapter's `--setting-sources=` the second set is *usually* empty (measured:
/// user-scope `~/.claude.json` servers and a project `.mcp.json` are both excluded by it), but not
/// always — claude.ai connectors load independently of setting sources, and `cliArgs` may carry a
/// second `--mcp-config` — so the stamp is decided per row rather than assumed for the frame.
///
/// Any event that is not a roster passes through untouched.
pub(crate) fn stamp_mcp_origin(
    mut event: crate::types::NormalizedEvent,
    session_mcp: &BTreeSet<String>,
) -> crate::types::NormalizedEvent {
    if event.kind != EventKind::McpStatus {
        return event;
    }
    if let Some(servers) = event
        .data
        .get_mut("servers")
        .and_then(serde_json::Value::as_array_mut)
    {
        for server in servers {
            let ours = server
                .get("name")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|name| session_mcp.contains(name));
            server["origin"] = json!(if ours { "session" } else { "vendor" });
        }
    }
    event
}

/// Drain the SDK's event stream onto CADRE's, until the CLI closes.
///
/// A free function rather than an inline `async move` block so the translation it performs can be
/// driven by a test over [`cadre_claude_sdk::Session::over_streams`] — the payloads below are the
/// only thing a remote approver ever sees, and a payload asserted anywhere but here is a payload
/// asserted on a copy of the code that runs.
async fn pump(
    mut sdk_events: cadre_claude_sdk::Events,
    pump_sink: EventSink,
    pump_pending: Arc<Mutex<std::collections::HashMap<String, String>>>,
    pump_questions: Arc<Mutex<std::collections::HashMap<String, AskedQuestions>>>,
    session_mcp: Arc<BTreeSet<String>>,
) {
    // The session's subagents, from the `task_*` frames. See `super::subagents`.
    let mut subagents = super::subagents::SubagentTracker::default();
    while let Some(event) = sdk_events.next().await {
        match event {
            cadre_claude_sdk::Event::Message(msg) => {
                let mut events = match &msg {
                    cadre_claude_sdk::Message::System(system) => subagents
                        .observe(system)
                        .unwrap_or_else(|| normalize_sdk_message(&msg)),
                    _ => normalize_sdk_message(&msg),
                };
                subagents.tag(&msg, &mut events);
                for ev in events {
                    pump_sink.push(stamp_mcp_origin(ev, &session_mcp));
                }
            }
            cadre_claude_sdk::Event::PermissionRequest(ask) => {
                let tool_use_id = ask.tool_use_id().to_string();
                // Keyed on `tool_use_id`, which is what `canUseTool` gave the TypeScript
                // as `toolUseID` and what the daemon's `trackPendingRequest` already keys
                // on. The *control-frame* id is the second half of the answer key and is
                // remembered here so the caller never has to know there are two.
                pump_pending
                    .lock()
                    .await
                    .insert(tool_use_id.clone(), ask.request_id.clone());
                // **A question, or a permission?** The one tool the vendor answers through this
                // channel that is not asking for permission at all. Told apart by name rather
                // than by `requires_user_interaction`, which is set on the ask but is a *hint*
                // about the control rather than a statement of the payload's shape — a second
                // tool could set it tomorrow and carry something this translation cannot read.
                if ask.request.tool_name == ASK_USER_QUESTION {
                    match asked_questions(&ask.request.input) {
                        Ok(asked) => {
                            let mut data = agent_question_data(&tool_use_id, &asked);
                            if let Some(agent) =
                                ask.request.agent_id.as_deref().filter(|a| !a.is_empty())
                            {
                                data[cadre_protocol::lifecycle::SUBAGENT_ID_KEY] = json!(agent);
                            }
                            pump_questions.lock().await.insert(tool_use_id, asked);
                            pump_sink.emit(EventKind::AgentQuestion, data);
                        }
                        // **Says so, and still leaves something answerable.** An ask CADRE
                        // cannot render as a card must not become an ask nobody can answer at
                        // all: `pump` holds no session handle, so this arm cannot deny the CLI
                        // itself, and emitting only an `error` left the tool call open forever
                        // with no command in the protocol able to retire it — a wedged session
                        // (found by an outside review). So it degrades to the ordinary
                        // `permission_request` instead. The prompt carries
                        // `requiresUserInteraction`, which is the vendor already saying allow/deny
                        // is not the right control here, and **Deny** is the meaningful answer:
                        // it refuses the tool call and lets the turn continue.
                        Err(why) => {
                            pump_sink.emit(
                                EventKind::Error,
                                json!({ "message": format!(
                                    "this session asked a question CADRE cannot render ({why}), \
                                     so it is offered as an ordinary permission request — denying \
                                     it refuses the tool call"
                                ) }),
                            );
                            pump_sink
                                .emit(EventKind::PermissionRequest, permission_request_data(&ask));
                        }
                    }
                } else {
                    pump_sink.emit(EventKind::PermissionRequest, permission_request_data(&ask));
                }
            }
            cadre_claude_sdk::Event::PermissionCancelled {
                tool_use_id,
                reason,
                ..
            } => {
                pump_pending.lock().await.remove(&tool_use_id);
                pump_questions.lock().await.remove(&tool_use_id);
                // A `permission_withdrawn`, not a resolution: the audit log's value is that
                // every row names a real person who really decided, and a synthetic
                // approver spends it. Same reasoning as `pty::SessionApprovals`.
                pump_sink.emit(
                    EventKind::PermissionWithdrawn,
                    json!({
                        "requestId": tool_use_id,
                        "cause": "session_ended",
                        "reason": format!("the CLI withdrew this request ({reason:?})"),
                    }),
                );
            }
            cadre_claude_sdk::Event::PermissionGateDisabled { permission_mode } => {
                // Said out loud. A gate that never fires is indistinguishable from a
                // session that needed no approval, and that is the one thing a security
                // control may not be.
                pump_sink.emit(
                    EventKind::Error,
                    json!({ "message": format!(
                        "this Claude session resolved permission mode {permission_mode}, so \
                         the CLI answers tool permissions itself and CADRE cannot gate them"
                    ) }),
                );
            }
            cadre_claude_sdk::Event::WireDrift { reason, .. } => {
                pump_sink.emit(
                    EventKind::Status,
                    json!({ "phase": "wire_drift", "detail": reason }),
                );
            }
            cadre_claude_sdk::Event::Closed {
                status,
                stderr_tail,
            } => {
                let mut data = serde_json::Map::new();
                data.insert("phase".into(), json!("exited"));
                if let Some(status) = status {
                    data.insert("detail".into(), json!(status));
                }
                if !stderr_tail.is_empty() {
                    data.insert("stderr".into(), json!(stderr_tail));
                }
                pump_sink.push(crate::types::NormalizedEvent::new(
                    EventKind::Status,
                    serde_json::Value::Object(data),
                ));
                break;
            }
        }
    }
}

/// The vendor tool that asks a person something rather than asking to do something.
pub(crate) const ASK_USER_QUESTION: &str = "AskUserQuestion";

/// One question as the vendor asked it, kept so an answer can be translated back.
///
/// **The labels are why this is retained.** The vendor's `answers` map is keyed by question *text*
/// and valued by option *label*, and CADRE's wire carries synthetic ids for both — so without the
/// asked shape an answer is a list of ids with nothing to resolve them against. `permission_request`
/// needs no equivalent because `allow`/`deny` carries no reference to anything in the ask.
#[derive(Clone, Debug)]
pub(crate) struct AskedQuestion {
    /// CADRE's synthetic id, `q0`, `q1`, …
    id: String,
    /// The vendor's question text, which is the key its `answers` map uses.
    text: String,
    header: Option<String>,
    multi: bool,
    /// `(synthetic id, vendor label, description, preview)`.
    options: Vec<AskedOption>,
}

#[derive(Clone, Debug)]
struct AskedOption {
    id: String,
    label: String,
    description: Option<String>,
    preview: Option<String>,
}

/// One `AskUserQuestion` ask, parsed, **beside the input it was parsed from**.
///
/// The original is kept rather than reconstructed from the parsed form. An answer is delivered as
/// the whole input with `answers` added, and rebuilding it from what this translation understood
/// would silently drop any field the vendor adds that CADRE does not read yet — turning a forward-
/// compatible payload into a lossy one at exactly the boundary that must not be.
#[derive(Clone, Debug)]
pub(crate) struct AskedQuestions {
    pub(crate) input: serde_json::Value,
    pub(crate) questions: Vec<AskedQuestion>,
}

/// Read one `AskUserQuestion` input, or say why it cannot be rendered.
///
/// Every field the mapping depends on is required here rather than defaulted. A defaulted read
/// produces a card with an empty prompt or a question with no options — something a person is asked
/// to answer and cannot — and the vendor renaming a field would reach a user as a blank box rather
/// than as an error naming the field.
///
/// Measured shape (`crates/cadre-claude-sdk/tests/live_questions.rs`):
///
/// ```json
/// { "questions": [ { "question": "Which auth method should we use?",
///                    "header": "Auth method",
///                    "multiSelect": false,
///                    "options": [ { "label": "OAuth", "description": "…" } ] } ] }
/// ```
pub(crate) fn asked_questions(input: &serde_json::Value) -> Result<AskedQuestions, String> {
    let questions = input
        .get("questions")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "its input carries no `questions` array".to_string())?;
    if questions.is_empty() {
        return Err("its `questions` array is empty".into());
    }
    let mut out = Vec::with_capacity(questions.len());
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for (qi, question) in questions.iter().enumerate() {
        let text = question
            .get("question")
            .and_then(serde_json::Value::as_str)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| format!("question {qi} has no `question` text"))?;
        // **Two questions with the same text cannot both be answered.** The vendor's `answers` map
        // is keyed by that text, so one would silently overwrite the other and no encoding recovers
        // it. Refusing is the only honest outcome.
        if !seen.insert(text) {
            return Err(format!(
                "two of its questions have the same text ({text:?})"
            ));
        }
        let options = question
            .get("options")
            .and_then(serde_json::Value::as_array)
            .filter(|options| !options.is_empty())
            .ok_or_else(|| format!("question {qi} offers no options"))?;
        let mut parsed = Vec::with_capacity(options.len());
        for (oi, option) in options.iter().enumerate() {
            let label = option
                .get("label")
                .and_then(serde_json::Value::as_str)
                .filter(|l| !l.is_empty())
                .ok_or_else(|| format!("question {qi} option {oi} has no `label`"))?;
            parsed.push(AskedOption {
                id: format!("q{qi}o{oi}"),
                label: label.to_string(),
                description: string_field(option, "description"),
                // Optional, and measured *absent* on every option of a real ask even though the
                // tool schema carries it. A card must render an option that has none.
                preview: string_field(option, "preview"),
            });
        }
        out.push(AskedQuestion {
            id: format!("q{qi}"),
            text: text.to_string(),
            header: string_field(question, "header"),
            // Optional with a documented default of `false`, so absence is read rather than
            // refused — unlike the fields above, a missing `multiSelect` has an unambiguous
            // meaning.
            multi: question
                .get("multiSelect")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            options: parsed,
        });
    }
    Ok(AskedQuestions {
        input: input.clone(),
        questions: out,
    })
}

fn string_field(value: &serde_json::Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The `agent_question` payload for one parsed ask.
pub(crate) fn agent_question_data(request_id: &str, asked: &AskedQuestions) -> serde_json::Value {
    let questions: Vec<serde_json::Value> = asked
        .questions
        .iter()
        .map(|question| {
            let options: Vec<serde_json::Value> = question
                .options
                .iter()
                .map(|option| {
                    let mut out = serde_json::Map::new();
                    out.insert("id".into(), json!(option.id));
                    out.insert("label".into(), json!(option.label));
                    if let Some(description) = &option.description {
                        out.insert("description".into(), json!(description));
                    }
                    if let Some(preview) = &option.preview {
                        out.insert("preview".into(), json!(preview));
                    }
                    serde_json::Value::Object(out)
                })
                .collect();
            let mut out = serde_json::Map::new();
            out.insert("id".into(), json!(question.id));
            out.insert("prompt".into(), json!(question.text));
            if let Some(header) = &question.header {
                out.insert("header".into(), json!(header));
            }
            out.insert(
                "kind".into(),
                json!(if question.multi {
                    "multi_select"
                } else {
                    "select"
                }),
            );
            out.insert("options".into(), json!(options));
            // Always true for this vendor: the tool's own documentation states users can always
            // choose "Other" and supply custom text, so an adapter that reported otherwise would
            // remove a control the vendor guarantees.
            out.insert("allowOther".into(), json!(true));
            serde_json::Value::Object(out)
        })
        .collect();
    json!({
        "requestId": request_id,
        "vendorTool": ASK_USER_QUESTION,
        "questions": questions,
        // The vendor carries free text per question in `annotations`; CADRE's card has one box.
        "allowNotes": true,
    })
}

/// The `permission_request` payload for one `can_use_tool` ask.
///
/// `requiresUserInteraction` is carried because the vendor is saying, on that ask, that allow/deny
/// is *not* the control it needs: the tool's own card is the interaction surface. A remote approver
/// who is not told is being silently offered a button that means something else, and the daemon and
/// the client cannot tell them what the adapter dropped. Present exactly when the CLI stated it —
/// `false` is a statement and is carried, absent stays absent rather than becoming a `false` CADRE
/// invented on an older CLI's behalf.
fn permission_request_data(ask: &cadre_claude_sdk::PermissionRequest) -> serde_json::Value {
    let mut data = serde_json::Map::new();
    data.insert("requestId".into(), json!(ask.tool_use_id()));
    data.insert("tool".into(), json!(ask.request.tool_name));
    data.insert("input".into(), ask.request.input.clone());
    if let Some(required) = ask.request.requires_user_interaction {
        data.insert("requiresUserInteraction".into(), json!(required));
    }
    // A subagent asked. Still raised and answered here — the tag names the agent for the card and
    // tells the lifecycle whose question it is; the client never hides an approval for it.
    if let Some(agent) = ask.request.agent_id.as_deref().filter(|a| !a.is_empty()) {
        data.insert(
            cadre_protocol::lifecycle::SUBAGENT_ID_KEY.into(),
            json!(agent),
        );
    }
    serde_json::Value::Object(data)
}

/// Build the vendor's `updated_input` for an answered question.
///
/// Every value here was measured against a live CLI rather than read off the tool schema; see
/// `crates/cadre-claude-sdk/tests/live_questions.rs`.
///
/// - `answers` is keyed by question **text** and valued by option **label**. CADRE's synthetic ids
///   never leave this function.
/// - A `multi_select` answer is a JSON **array**. A pre-joined string also works and the CLI passes
///   it through verbatim, but the values are the vendor's own labels: one containing a comma —
///   `"OAuth, SAML"` is ordinary text for a model to write — is indistinguishable from two
///   selections once joined, and no delimiter CADRE picks is safe against text CADRE does not
///   author. The array has none to collide with, and the CLI joins it for display itself.
/// - `notes` land on the **first** question's annotation, and the model is shown them inline with
///   that question's answer, so this is a visible attribution rather than a neutral delivery
///   detail. With the overwhelmingly common single-question ask it is exactly right.
pub(crate) fn answered_input(
    original: &serde_json::Value,
    asked: &AskedQuestions,
    answer: &crate::contract::QuestionAnswer<'_>,
) -> serde_json::Value {
    let mut answers = serde_json::Map::new();
    for item in answer.answers {
        let Some(question) = asked.questions.iter().find(|q| q.id == item.question_id) else {
            continue;
        };
        let mut labels: Vec<String> = item
            .option_ids
            .iter()
            .filter_map(|id| question.options.iter().find(|o| o.id == *id))
            .map(|option| option.label.clone())
            .collect();
        // A custom answer travels as its literal text, beside any picks rather than instead of
        // them: "SSO, MFA and also SCIM-via-Okta" is a coherent thing to mean.
        if let Some(other) = item.other.filter(|other| !other.is_empty()) {
            labels.push(other.to_string());
        }
        if labels.is_empty() {
            continue;
        }
        let value = if question.multi {
            json!(labels)
        } else {
            // A single-select answered with several ids is not constructed here — the daemon
            // rejects it before this point — so taking the first is a fallback rather than a
            // silent narrowing.
            json!(labels.remove(0))
        };
        answers.insert(question.text.clone(), value);
    }

    let mut updated = original.clone();
    let Some(object) = updated.as_object_mut() else {
        // The input was an object when it was parsed into `asked`, so this is unreachable. Return
        // the original rather than inventing a shape: an answer that cannot be attached is better
        // sent as the unmodified input, which the CLI reads as "no option selected", than as a
        // structure the vendor has never seen.
        return updated;
    };
    object.insert("answers".into(), serde_json::Value::Object(answers));
    if let Some(notes) = answer.notes.filter(|notes| !notes.is_empty()) {
        if let Some(first) = asked.questions.first() {
            object.insert(
                "annotations".into(),
                json!({ first.text.clone(): { "notes": notes } }),
            );
        }
    }
    updated
}

#[derive(Debug)]
struct ClaudeSdkSession {
    session: Arc<cadre_claude_sdk::Session>,
    /// `tool_use_id` -> control-frame `request_id`, filled by the pump.
    pending: Arc<Mutex<std::collections::HashMap<String, String>>>,
    /// `tool_use_id` -> the questions as asked, filled by the pump.
    ///
    /// Separate from `pending` rather than a richer value in it: `pending` is the id correlation
    /// every ask needs, and questions are a minority of asks. Merging them would put an `Option`
    /// on every permission request to carry something only `AskUserQuestion` ever has.
    questions: Arc<Mutex<std::collections::HashMap<String, AskedQuestions>>>,
    /// This claude's own slash commands, filled by the detached harvest when the handshake lands.
    ///
    /// Written there rather than read on demand, and that is what keeps the daemon's per-event poll
    /// free: `Session::initialize_result` clones the whole handshake response, so asking it each
    /// time would clone a document carrying eighty-odd command descriptions on every chunk of every
    /// streaming turn — and would go on doing it forever against a claude that never answered.
    commands: Arc<crate::commands::VendorCommands>,
    /// Held so the event stream stays open for as long as the session object does, even after the
    /// pump exits. Without it a caller holding a live session could see its events end.
    _sink: EventSink,
}

#[async_trait]
impl AgentSession for ClaudeSdkSession {
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        self.session.send_user_message(text)?;
        Ok(())
    }

    /// This claude's own commands — its built-ins plus whatever the project, the user and the
    /// installed plugins add, which is why the list belongs to the *session* and not the machine.
    fn vendor_commands_snapshot(&self) -> (Vec<SlashCommand>, u64) {
        self.commands.snapshot()
    }

    /// `0` until the handshake lands, `1` thereafter. Claude advertises once and does not update.
    fn vendor_commands_revision(&self) -> u64 {
        self.commands.revision()
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        _scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        // Answered by the *control-frame* id when we have it, which is the id the CLI correlates
        // on. Falling back to the tool-use key rather than failing: `PermissionKey` exists in the
        // SDK crate precisely because the wire carries two ids, and a caller that answers a
        // request our pump never saw is better served by trying than by a refusal it cannot act on.
        let key = match self.pending.lock().await.remove(request_id) {
            Some(frame_id) => cadre_claude_sdk::PermissionKey::request(frame_id),
            None => cadre_claude_sdk::PermissionKey::tool_use(request_id),
        };
        let result = if allow {
            cadre_claude_sdk::PermissionResult::allow()
        } else {
            // The message the model reads. `describe_decider` clamps the name for the reason its
            // own docs give; the SDK adapter's deny text is not a channel anyone reads back, but
            // using one function for both keeps a hostile display name from having two paths.
            cadre_claude_sdk::PermissionResult::deny(format!(
                "{} denied this tool call in CADRE",
                crate::pty::describe_decider(by)
            ))
        };
        self.session.respond_permission(key, result)?;
        Ok(())
    }

    /// Answer an `AskUserQuestion` through the same control round trip a permission uses.
    ///
    /// **An answer is an `Allow` carrying `updated_input`** — the vendor's "allow, but with this
    /// changed" mechanism, which this crate has modelled and never used until now. A **skip** is a
    /// `Deny` with a stated reason rather than an `Allow` with nothing in it: allowing an
    /// unanswered `AskUserQuestion` is exactly what CADRE did before this existed, and the model is
    /// then told `"…?"=(no option selected)` — a claim that a person considered the question and
    /// chose nothing, which is false and unfalsifiable from the model's side.
    async fn answer_question(
        &self,
        request_id: &str,
        answer: &crate::contract::QuestionAnswer<'_>,
    ) -> Result<(), AdapterError> {
        // **Read, not removed — the entries are dropped only once the CLI has accepted the
        // answer.** Removing first lost the question's shape and the control-frame id whenever
        // `respond_permission` refused, so the daemon's own rollback had nothing left to retry
        // against and the request became permanently unanswerable (found by an outside review).
        let asked = self.questions.lock().await.get(request_id).cloned();
        let Some(asked) = asked else {
            return Err(AdapterError::Other(format!(
                "no question {request_id} is awaiting an answer in this session"
            )));
        };
        let key = match self.pending.lock().await.get(request_id).cloned() {
            Some(frame_id) => cadre_claude_sdk::PermissionKey::request(frame_id),
            None => cadre_claude_sdk::PermissionKey::tool_use(request_id),
        };
        let result = if answer.answered {
            cadre_claude_sdk::PermissionResult::Allow {
                updated_input: Some(answered_input(&asked.input, &asked, answer)),
                updated_permissions: None,
            }
        } else {
            // Phrased so the model proceeds rather than re-asking. A bare denial makes it try the
            // same question again, which is how a skip turns into a loop.
            cadre_claude_sdk::PermissionResult::deny(
                "The user chose not to answer this question. Proceed using your own judgement and \
                 do not ask it again."
                    .to_string(),
            )
        };
        self.session.respond_permission(key, result)?;
        // Only now: the CLI has the answer, so a second one for this id would build a payload
        // against an ask it has already closed.
        self.questions.lock().await.remove(request_id);
        self.pending.lock().await.remove(request_id);
        Ok(())
    }

    fn session_scoped_approvals(&self) -> bool {
        // **A policy choice, not a missing capability.** `can_use_tool` *does* have a
        // persistent-allow reply — `PermissionResult::allow`'s `updated_permissions` — and the CLI
        // even proposes what to put in it: `permission_suggestions` carries a measured
        // `{"type":"setMode","mode":"acceptEdits","destination":"session"}` on every recorded
        // `Write` ask (`cadre_claude_sdk::CanUseToolRequest`). What is unmeasured is whether
        // echoing it back persists anything, and a mode change is a blunter instrument than the
        // rule CADRE's `session` promises: `acceptEdits` is "stop asking about edits", not "stop
        // asking about this". Claiming the scope on that basis would record a standing rule from a
        // guess, so this stays `false` and the daemon refuses `scope: "session"` outright. Flipping
        // it is Spec B's, and it needs the round trip measured first.
        false
    }

    async fn set_model(&self, model: &str) -> Result<(), AdapterError> {
        self.session.set_model(Some(model)).await?;
        Ok(())
    }

    /// The vendor's spelling goes through untranslated, because for the one mode CADRE sends here
    /// the two vocabularies agree (`plan`). A mapping table would be a place for them to diverge
    /// silently; the daemon is what decides *whether* to call this, and
    /// `cadre_protocol::binding::permission_mode_supported` is what decides whether it may.
    async fn set_permission_mode(&self, mode: &str) -> Result<(), AdapterError> {
        self.session.set_permission_mode(mode).await?;
        Ok(())
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        // Best-effort, like the TypeScript's: a query with no turn under way rejects, and that is
        // not a failure to report.
        let _ = self.session.interrupt().await;
        Ok(InterruptOutcome::Confirmed)
    }

    async fn stop_all_subagents(&self) -> Result<usize, AdapterError> {
        // A task that ended between the snapshot and its `stop_task` is refused, and that refusal
        // is the outcome Stop wanted; the SDK files it apart from the failures that matter.
        let report = self.session.stop_all_tasks().await;
        if report.failed.is_empty() {
            return Ok(report.stopped.len());
        }
        let failed: Vec<String> = report
            .failed
            .iter()
            .map(|(id, why)| format!("{id} ({why})"))
            .collect();
        Err(AdapterError::Other(format!(
            "{} subagent(s) may still be running: {}",
            failed.len(),
            failed.join(", ")
        )))
    }

    async fn stop_subagent(&self, agent_id: &str) -> Result<(), AdapterError> {
        self.session.stop_task(agent_id).await?;
        Ok(())
    }

    async fn background_subagent(&self, tool_call_id: &str) -> Result<(), AdapterError> {
        if self.session.background_tasks(Some(tool_call_id)).await? {
            Ok(())
        } else {
            Err(AdapterError::Other(format!(
                "no foreground task was started by tool call {tool_call_id}"
            )))
        }
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        // **The courtesy interrupt gets its own, much shorter bound.** `interrupt()` is bounded by
        // the SDK now (`ClaudeOptions::control_timeout`, 120 s), which is sized for an operation
        // whose answer a caller actually needs — and this caller does not: the very next line closes
        // the child's stdin and then kills it. Inheriting 120 s here would make every stop of a
        // wedged session wait two minutes to discard a value it never reads, which is the shape of
        // #229 (a `stop()` that hangs) with a number attached instead of an infinity. Two seconds is
        // an interrupt the CLI answers in milliseconds when it is answering at all.
        let _ = tokio::time::timeout(STOP_INTERRUPT_GRACE, self.session.interrupt()).await;
        self.session.close().await?;
        Ok(())
    }
}

/// The `status.phase` under which the CLI-declared servers this session did *not* load are listed.
/// One event, one line per skip, emitted before the roster so a reader sees both.
pub const MCP_CONFIG_SKIPPED_PHASE: &str = "mcp_config_skipped";

/// Whether this spawn takes the CLI's own MCP servers as well as CADRE's — `args.inheritVendorMcp`,
/// **true unless said otherwise**, because the goal is that a CADRE session behaves as the CLI does
/// in the same directory. `false` is the pre-parity behaviour: `SpawnArgs.mcpServers` only. An
/// `args` key rather than a typed field, exactly as `cliArgs` is: it is this adapter's switch, not
/// a protocol concept, and the daemon forwards `args` untouched.
fn inherits_vendor_mcp(opts: &SpawnOptions) -> bool {
    opts.args
        .get(INHERIT_VENDOR_MCP_ARG)
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true)
}

/// `claude` flags that let the CLI **approve tool calls itself**, so CADRE's `can_use_tool` gate is
/// never asked about them (#893).
///
/// Not reserved: DESIGN.md §10 leaves them to the binding owner, and refusing them would break a
/// deliberate choice. They are *reported* instead, because one of them is invisible otherwise:
/// `--allowedTools` self-approves the tools it names while the resolved mode still reads `default`,
/// so the `PermissionGateDisabled` report never fires for it. The mode flags are listed too, since a
/// report that names the flag is clearer than one that names only the mode it resolved to — and
/// `--inherit-permission-mode` (hidden in `--help`, present in 2.1.280) is one the resolved-mode
/// report would otherwise be the only witness to.
///
/// `--allow-dangerously-skip-permissions` is absent on purpose: it makes bypass *available* to a
/// later mode switch, and every mode switch on this path is CADRE's own.
const SELF_APPROVING_CLI_FLAGS: &[&str] = &[
    "--allowedTools",
    "--allowed-tools",
    "--dangerously-skip-permissions",
];

/// Flags naming a permission **mode**: self-approving only for some values.
const PERMISSION_MODE_CLI_FLAGS: &[&str] = &["--permission-mode", "--inherit-permission-mode"];

/// Modes under which the CLI still asks (or denies) rather than approving on its own. Anything
/// else — `acceptEdits`, `auto`, `bypassPermissions`, a mode newer than this list, or no value at
/// all — is reported, so an unfamiliar mode is loud rather than trusted.
const ASKING_PERMISSION_MODES: &[&str] = &["default", "manual", "plan", "dontAsk"];

/// The self-approving flags in this spawn's `cliArgs`, in order, each once. Matches a bare flag
/// and its `--flag=value` spelling; a mode flag counts only when its value is not an asking mode.
fn self_approving_cli_flags(opts: &SpawnOptions) -> Vec<&'static str> {
    let mut found = Vec::new();
    let Some(args) = opts.args.get("cliArgs").and_then(|v| v.as_array()) else {
        return found;
    };
    let args: Vec<&str> = args.iter().filter_map(|a| a.as_str()).collect();
    for (index, arg) in args.iter().enumerate() {
        let (name, attached) = match arg.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (*arg, None),
        };
        let flag = if let Some(flag) = SELF_APPROVING_CLI_FLAGS.iter().find(|f| **f == name) {
            Some(*flag)
        } else if let Some(flag) = PERMISSION_MODE_CLI_FLAGS.iter().find(|f| **f == name) {
            let value = attached.or_else(|| args.get(index + 1).copied());
            (!value.is_some_and(|v| ASKING_PERMISSION_MODES.contains(&v))).then_some(*flag)
        } else {
            None
        };
        if let Some(flag) = flag {
            if !found.contains(&flag) {
                found.push(flag);
            }
        }
    }
    found
}

/// The error event text for [`self_approving_cli_flags`], or `None` when there are none.
fn self_approving_cli_args_message(opts: &SpawnOptions) -> Option<String> {
    let flags = self_approving_cli_flags(opts);
    if flags.is_empty() {
        return None;
    }
    Some(format!(
        "this Claude session was started with {} in its CLI arguments, which lets the CLI approve \
         some tool calls itself; CADRE does not see or gate those",
        flags.join(", ")
    ))
}

/// The `SpawnArgs.args` key [`inherits_vendor_mcp`] reads.
pub const INHERIT_VENDOR_MCP_ARG: &str = "inheritVendorMcp";

/// Everything a `claude` child is configured with, from one spawn request.
///
/// Lifted out of [`ClaudeAdapter::start`] so it can be **asserted without a process**. The argv is
/// as much a part of the vendor contract as the frames, and one flag in it —
/// [`cadre_claude_sdk::ClaudeOptions::setting_sources`] — is a security control: the empty list is
/// the only thing keeping a `"defaultMode": "bypassPermissions"` in `~/.claude/settings.json` out of
/// a session. `cadred`'s `settings-file` auth mode reads that same file and injects credentials out
/// of it, so "does supplying a credential from that file re-admit the rest of it?" became a question
/// with a wrong answer available. It is answered here, by
/// [`tests::an_injected_credential_never_re_admits_the_settings_file`], rather than by everybody
/// remembering.
///
/// `ambient` is what the CLI's own files declare for this directory ([`ambient_mcp`]), already
/// read; it is a parameter rather than read here so the merge can be asserted over fixtures. The
/// harvest passes an empty map — see `refresh_models`.
fn claude_options(
    executable: String,
    opts: &SpawnOptions,
    ambient: &serde_json::Map<String, serde_json::Value>,
) -> cadre_claude_sdk::ClaudeOptions {
    let mut options = cadre_claude_sdk::ClaudeOptions::new(executable).cwd(&opts.cwd);
    if opts.args.get("persistSession") == Some(&json!(false)) {
        options = options.extra_arg("--no-session-persistence");
    }
    // The machine owner's progress-summaries switch, which the daemon writes into every Claude
    // spawn from `config.json` (#1034). Anything but a literal `true` is off: it costs money.
    options.agent_progress_summaries =
        opts.args.get("agentProgressSummaries") == Some(&json!(true));
    // **Which conversation this is**, and the three daemon-owned args that say so. Read here rather
    // than left to `cliArgs`, because they are refused *in* `cliArgs`
    // (`cadre_protocol::binding::reserved_cli_flags`): the daemon mints the id and derives the
    // transcript path from it, so a caller-supplied identity flag would decouple the running process
    // from the conversation CADRE believes it is executing.
    //
    // The mapping is `crate::pty::adapter::claude_pty_argv`'s, deliberately identical — a resume
    // wins over a pin, and a fork is a resume that says so. Reading neither key (which is what this
    // function did) turned every awakening into a fresh session under the old session's id.
    if let Some(resume) = opts.arg_str("resume") {
        options = options.resume(resume);
        // §3.3: a rebind and an awakening must not fork, so the daemon never sets this for them.
        if opts.arg_true("forkSession") {
            options = options.fork_session(true);
            // "Branch in new chat" (#1027): a fork pinned to the daemon's new id, and cut at a
            // chain entry. Both daemon-owned; `build_args` drops the pin when it names the resumed
            // conversation itself, which is the archive fork's shape.
            if let Some(session_id) = opts.arg_str("sessionId") {
                options = options.session_id(session_id);
            }
            if let Some(at) = opts.arg_str("resumeSessionAt") {
                options = options.resume_session_at(at);
            }
        }
    } else if let Some(session_id) = opts.arg_str("sessionId") {
        options = options.session_id(session_id);
    }
    if let Some(model) = &opts.model {
        options = options.model(model);
    }
    // **The vendor's own permission mode, and only where CADRE has no way to produce it** — see
    // `SpawnOptions::permission_mode`. Absent leaves the flag off entirely rather than passing a
    // default: the CLI *renames* what it receives (`manual` came back as `default` on
    // `system/init`), so sending a mode we did not mean to change is a way to change it.
    //
    // `gate_tools` below is untouched by this. `plan` narrows what the agent will attempt; it is
    // not permission to do any of it, and CADRE still asks a person about every tool call.
    if let Some(mode) = &opts.permission_mode {
        options = options.permission_mode(mode);
    }
    // Merged over the daemon's own by the SDK crate, which documents the same rule. Note what is
    // *not* here: an entry of this map can never become a `--setting-sources` value, because the
    // only thing it is ever used as is an environment variable.
    for (key, value) in &opts.env {
        options = options.env(key, value);
    }
    // The CLI's own servers for this directory, with CADRE's laid over them — the session's entry
    // wins a name whole, which is where `--mcp-config` was measured to sit against the CLI's files.
    // `--setting-sources=` stays empty throughout: the servers arrive on this flag precisely so the
    // permissions in `~/.claude/settings.json` do not (see `ambient_mcp`'s header).
    //
    // The bare map: `build_args` adds the `{"mcpServers": …}` envelope itself, and adding it here
    // too registered one server named `mcpServers` and none of the real ones
    // (`tests::the_mcp_map_reaches_the_command_line_wrapped_exactly_once`).
    let session: serde_json::Map<String, serde_json::Value> = opts
        .mcp_servers
        .iter()
        .map(|(name, config)| (name.clone(), json!(config)))
        .collect();
    let merged = ambient_mcp::merge_session_over(ambient.clone(), session);
    if !merged.is_empty() {
        options.mcp_servers = Some(serde_json::Value::Object(merged));
    }
    // `cliArgs` is the untyped escape hatch, appended verbatim and last, exactly as the `pty`
    // adapter does — and refused upstream for the identity flags for the same reason.
    if let Some(extra) = opts.args.get("cliArgs").and_then(|v| v.as_array()) {
        for arg in extra.iter().filter_map(|a| a.as_str()) {
            options = options.extra_arg(arg);
        }
    }
    options
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #893: a self-approving flag in `cliArgs` is named in the session, including the
    /// `--allowedTools` the resolved-mode report cannot see; an ordinary spawn says nothing.
    /// Progress summaries are on only when the daemon says so, and anything but `true` is off.
    #[test]
    fn progress_summaries_follow_the_spawn_arg_and_default_off() {
        let ambient = serde_json::Map::new();
        let mut opts = SpawnOptions::new(".");
        assert!(!claude_options("claude".into(), &opts, &ambient).agent_progress_summaries);
        opts.args
            .insert("agentProgressSummaries".into(), json!("yes"));
        assert!(!claude_options("claude".into(), &opts, &ambient).agent_progress_summaries);
        opts.args
            .insert("agentProgressSummaries".into(), json!(true));
        assert!(claude_options("claude".into(), &opts, &ambient).agent_progress_summaries);
    }

    #[test]
    fn self_approving_cli_args_are_reported() {
        let with = |args: serde_json::Value| {
            let mut opts = SpawnOptions::new(".");
            opts.args.insert("cliArgs".into(), args);
            opts
        };
        assert_eq!(
            self_approving_cli_args_message(&SpawnOptions::new(".")),
            None
        );
        let opts = with(json!([
            "--verbose",
            "--allowedTools",
            "Bash(*)",
            "--permission-mode=acceptEdits",
            "--allowedTools",
            "Edit",
            "--inherit-permission-mode",
            "auto"
        ]));
        assert_eq!(
            self_approving_cli_flags(&opts),
            [
                "--allowedTools",
                "--permission-mode",
                "--inherit-permission-mode"
            ]
        );
        let message = self_approving_cli_args_message(&opts).expect("a report");
        assert!(
            message.contains("--allowedTools, --permission-mode"),
            "{message}"
        );
        // Modes that still ask are not reported; an unfamiliar or missing one is.
        for quiet in [
            json!(["--permission-mode", "default"]),
            json!(["--permission-mode=plan"]),
            json!(["--permission-mode", "dontAsk"]),
            json!(["--allow-dangerously-skip-permissions"]),
            json!(["--verbose", "--model", "opus"]),
        ] {
            assert_eq!(
                self_approving_cli_args_message(&with(quiet.clone())),
                None,
                "{quiet}"
            );
        }
        for loud in [
            json!(["--permission-mode", "some-future-mode"]),
            json!(["--permission-mode"]),
            json!(["--dangerously-skip-permissions"]),
        ] {
            assert!(
                self_approving_cli_args_message(&with(loud.clone())).is_some(),
                "{loud}"
            );
        }
    }

    #[test]
    fn provider_probes_disable_persistence_but_ordinary_sessions_keep_it() {
        for persist in [None, Some(true), Some(false)] {
            let mut opts = SpawnOptions::new(".");
            if let Some(value) = persist {
                opts.args.insert("persistSession".into(), json!(value));
            }
            let args = claude_options("claude".into(), &opts, &Default::default()).build_args();
            assert_eq!(
                args.iter().any(|arg| arg == "--no-session-persistence"),
                persist == Some(false)
            );
        }
    }

    /// `SpawnOptions` carrying exactly the daemon-supplied `args` under test. Same helper, same
    /// name, as `crate::pty::adapter`'s — the two argv builders are the two halves of one mapping
    /// and their tests read as a pair.
    /// `claude_options` with **no ambient servers** — the pre-parity shape, which is what every
    /// test below that is not about MCP inheritance means by "the argv".
    fn options_of(executable: String, opts: &SpawnOptions) -> cadre_claude_sdk::ClaudeOptions {
        claude_options(executable, opts, &serde_json::Map::new())
    }

    /// The `--mcp-config` payload of an argv, parsed back, or `None` when the flag is absent.
    fn mcp_config_of(args: &[String]) -> Option<serde_json::Map<String, serde_json::Value>> {
        let at = args.iter().position(|a| a == "--mcp-config")?;
        let config: serde_json::Value = serde_json::from_str(&args[at + 1]).unwrap();
        config["mcpServers"].as_object().cloned()
    }

    fn opts_with(args: serde_json::Value) -> SpawnOptions {
        let mut opts = SpawnOptions::new("/tmp");
        opts.args = args.as_object().unwrap().clone();
        opts
    }

    /// **The argv half of the `settings-file` fence.** Its other half is
    /// `cadred::providers::tests::a_settings_file_that_ungates_approvals_contributes_only_auth`,
    /// which proves only credential variables come *out* of `~/.claude/settings.json`; this proves
    /// that carrying them in does not hand the file itself back to the CLI.
    ///
    /// Both are needed, and neither implies the other: the daemon could filter the file perfectly
    /// and still spawn with `--setting-sources=user`, at which point the CLI would read the whole
    /// document — permissions included — for itself.
    #[test]
    fn an_injected_credential_never_re_admits_the_settings_file() {
        let mut opts = SpawnOptions::new(".");
        // Exactly what `settings-file` mode injects, as `BridgedAdapter::start` would hand it over.
        opts.env
            .insert("ANTHROPIC_BASE_URL".into(), "http://10.0.0.9:18789".into());
        opts.env
            .insert("ANTHROPIC_AUTH_TOKEN".into(), "sk-not-a-real-token".into());

        let args = options_of("/nonexistent/claude".to_string(), &opts).build_args();
        assert!(
            args.contains(&"--setting-sources=".to_string()),
            "the empty setting-sources list is gone, so ~/.claude/settings.json is loaded again: {args:?}"
        );
        assert!(
            args.iter()
                .filter(|a| a.starts_with("--setting-sources"))
                .count()
                == 1,
            "a second --setting-sources would win, and the CLI takes the last one: {args:?}"
        );
        // The approval gate is still asked for, so `can_use_tool` is still the path a tool takes.
        assert!(
            args.windows(2)
                .any(|w| w == ["--permission-prompt-tool", "stdio"]),
            "{args:?}"
        );
        // And nothing about a credential became an argument — a token on an argv is visible in
        // every process listing on the machine.
        assert!(
            args.iter().all(|a| !a.contains("sk-not-a-real-token")),
            "a credential reached the command line"
        );

        /*
          **The escape hatch is closed one layer up, and this asserts that it still is.**

          `cliArgs` is appended verbatim and *last*, and claude takes the last occurrence of a
          repeated flag, so `cliArgs: ["--setting-sources=user"]` would re-admit the whole settings
          file — permissions included. Nothing in this crate filters `cliArgs`, deliberately
          (`crate`'s own header says so): `cadre_daemon::ops::SessionManager::spawn` refuses a
          reserved flag before any adapter is reached, because *that* is where every caller arrives,
          and `--setting-sources` is on claude's reserved list.

          So the property this file depends on is owned by a table in another crate. Asserted here
          rather than trusted, because the two are only connected by this line. (Raised by an
          independent review, which was right about the mechanism and wrong that it was open.)
        */
        let reserved = cadre_protocol::binding::reserved_cli_flags(Vendor::Claude);
        assert!(
            reserved.contains(&"--setting-sources"),
            "--setting-sources left claude's reserved list, so cliArgs can now re-admit the settings file"
        );
        // …and the refusal matches the `=` spelling, which is the one a caller would reach for.
        let smuggled = std::collections::BTreeMap::from([(
            "cliArgs".to_string(),
            json!(["--setting-sources=user"]),
        )]);
        assert_eq!(
            cadre_protocol::binding::reserved_cli_flag(Vendor::Claude, &smuggled),
            Some("--setting-sources"),
        );
    }

    /*
        **The port regression that made every awakened Claude conversation a new one.**

        The daemon's `awaken` inserts `resume` (and a fork inserts `forkSession`), and `spawn`
        inserts `sessionId` — all three as spawn args, because the daemon owns the identity flags
        (`cadre_protocol::binding::reserved_cli_flags`). The TypeScript adapter this replaced spread
        `opts.args` wholesale into the vendor SDK's options, so `resume` reached it. This one reads
        the keys it models and drops the rest, and it modelled neither — so a resume started a fresh
        `claude` with none of the conversation, under the id of the one it was meant to continue, and
        said nothing about it. That is the state behind "this session is no longer running": the
        client refused to send rather than trigger it.

        `resume` wins over `sessionId` for the reason `claude_pty_argv` gives: a rebind carries both,
        and `--session-id` for a conversation that already exists is refused by the CLI.
    */
    #[test]
    fn a_branch_forks_to_the_pinned_id_and_cuts_at_the_chain_entry() {
        // #1027: resume the source, fork to the daemon's new id, keep only up to the entry.
        let branched = options_of(
            "/nonexistent/claude".to_string(),
            &opts_with(json!({
                "resume": "src-1",
                "forkSession": true,
                "sessionId": "new-2",
                "resumeSessionAt": "uuid-7",
            })),
        )
        .build_args();
        assert!(
            branched.windows(2).any(|w| w == ["--resume", "src-1"]),
            "{branched:?}"
        );
        assert!(
            branched.iter().any(|a| a == "--fork-session"),
            "{branched:?}"
        );
        assert!(
            branched.windows(2).any(|w| w == ["--session-id", "new-2"]),
            "the fork must write the transcript the daemon expects: {branched:?}"
        );
        assert!(
            branched
                .windows(2)
                .any(|w| w == ["--resume-session-at", "uuid-7"]),
            "the cut is what keeps later messages out of the branch: {branched:?}"
        );

        // A cut is a fork's alone: an awakening never truncates the conversation it continues.
        let awakened = options_of(
            "/nonexistent/claude".to_string(),
            &opts_with(json!({ "resume": "src-1", "resumeSessionAt": "uuid-7" })),
        )
        .build_args();
        assert!(
            !awakened.iter().any(|a| a == "--resume-session-at"),
            "{awakened:?}"
        );
        assert!(
            !awakened.iter().any(|a| a == "--session-id"),
            "{awakened:?}"
        );
    }

    #[test]
    fn the_identity_args_the_daemon_owns_reach_the_command_line() {
        let resumed = options_of(
            "/nonexistent/claude".to_string(),
            &opts_with(json!({ "resume": "abc-123" })),
        )
        .build_args();
        assert!(
            resumed.windows(2).any(|w| w == ["--resume", "abc-123"]),
            "an awakening must continue the conversation it names, not start a new one: {resumed:?}"
        );
        assert!(
            !resumed.iter().any(|a| a == "--fork-session"),
            "{resumed:?}"
        );

        let forked = options_of(
            "/nonexistent/claude".to_string(),
            &opts_with(json!({ "resume": "s-new", "forkSession": true, "sessionId": "s-new" })),
        )
        .build_args();
        assert!(
            forked.windows(2).any(|w| w == ["--resume", "s-new"]),
            "{forked:?}"
        );
        assert!(forked.iter().any(|a| a == "--fork-session"), "{forked:?}");

        let spawned = options_of(
            "/nonexistent/claude".to_string(),
            &opts_with(json!({ "sessionId": "11111111-2222-3333-4444-555555555555" })),
        )
        .build_args();
        assert!(
            spawned
                .windows(2)
                .any(|w| w == ["--session-id", "11111111-2222-3333-4444-555555555555"]),
            "the daemon derives the transcript path from the id it minted, so the CLI has to use \
             it: {spawned:?}"
        );

        // Both: the rebind shape. The resume decides, and the pin is dropped rather than refused.
        let both = options_of(
            "/nonexistent/claude".to_string(),
            &opts_with(json!({ "sessionId": "s-1", "resume": "s-1" })),
        )
        .build_args();
        assert_eq!(
            both.iter().filter(|a| *a == "--session-id").count(),
            0,
            "{both:?}"
        );
        assert!(
            both.windows(2).any(|w| w == ["--resume", "s-1"]),
            "{both:?}"
        );
    }

    /// Nothing is added when the daemon named nothing — the base argv is a vendor contract
    /// (`cadre-claude-sdk`'s `the_base_argv_matches_the_vendor_sdk`) and a stray identity flag on an
    /// ordinary spawn would be a session the CLI refuses to start.
    #[test]
    fn a_spawn_that_names_no_conversation_carries_no_identity_flag() {
        let args =
            options_of("/nonexistent/claude".to_string(), &SpawnOptions::new(".")).build_args();
        assert!(
            !args
                .iter()
                .any(|a| a == "--resume" || a == "--session-id" || a == "--fork-session"),
            "{args:?}"
        );
    }

    /*
        **The per-conversation MCP map reaches `--mcp-config` under the key the CLI reads.**

        Two layers each owned "wrap it in `mcpServers`": this function did, and
        `ClaudeOptions::build_args` does — its field is documented as *the map*, and it adds the
        envelope itself. The result was `{"mcpServers":{"mcpServers":{…}}}`: one server literally
        named `mcpServers`, with no `command` and no `url`, and none of the servers the caller
        actually asked for. Nothing asserted the argv, so a feature the protocol models in full
        (`SpawnArgs.mcpServers`, `BindingSpec.mcp`, a T1 rebind tier) shipped without ever having
        registered a server. Parsed back rather than string-compared so key order cannot fail it.
    */
    #[test]
    fn the_mcp_map_reaches_the_command_line_wrapped_exactly_once() {
        let mut opts = SpawnOptions::new(".");
        opts.mcp_servers.insert(
            "weather".into(),
            serde_json::from_value(json!({
                "command": "npx",
                "args": ["-y", "weather-mcp"],
                "env": { "API_KEY": "k" }
            }))
            .unwrap(),
        );
        let args = options_of("/nonexistent/claude".to_string(), &opts).build_args();
        let at = args
            .iter()
            .position(|a| a == "--mcp-config")
            .unwrap_or_else(|| panic!("no --mcp-config in {args:?}"));
        let config: serde_json::Value = serde_json::from_str(&args[at + 1]).unwrap();
        let servers = config["mcpServers"]
            .as_object()
            .unwrap_or_else(|| panic!("--mcp-config has no mcpServers object: {config}"));
        assert_eq!(
            servers.keys().collect::<Vec<_>>(),
            ["weather"],
            "the CLI registers one server per key of mcpServers, so a stray envelope is a bogus \
             server and a lost real one: {config}"
        );
        assert_eq!(servers["weather"]["command"], "npx", "{config}");
        assert_eq!(
            servers["weather"]["args"],
            json!(["-y", "weather-mcp"]),
            "{config}"
        );

        // And an empty map adds nothing: `--mcp-config` with no servers is noise on the argv.
        let bare =
            options_of("/nonexistent/claude".to_string(), &SpawnOptions::new(".")).build_args();
        assert!(!bare.iter().any(|a| a == "--mcp-config"), "{bare:?}");
    }

    /*
        **The CLI's own servers ride the same flag, under CADRE's.** This is the parity change: a
        session used to see only `SpawnArgs.mcpServers`, because `--setting-sources=` (kept, and
        asserted here) excludes everything the CLI would have read on its own. Now the ambient set
        `ambient_mcp` reads arrives merged on `--mcp-config`, and the session's entry wins a name
        whole — the position `--mcp-config` was measured to take against the CLI's files.
    */
    #[test]
    fn the_clis_own_servers_arrive_under_cadres_and_the_settings_fence_holds() {
        let ambient: serde_json::Map<String, serde_json::Value> = json!({
            "perforce": { "type": "stdio", "command": "p4-mcp-server.exe" },
            "shared": { "command": "the-machines-copy" },
            "plugin:playwright:playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
        })
        .as_object()
        .unwrap()
        .clone();
        let mut opts = SpawnOptions::new(".");
        opts.mcp_servers.insert(
            "shared".into(),
            serde_json::from_value(json!({ "command": "cadres-copy" })).unwrap(),
        );
        opts.mcp_servers.insert(
            "weather".into(),
            serde_json::from_value(json!({ "command": "weather-mcp" })).unwrap(),
        );
        let args = claude_options("/nonexistent/claude".to_string(), &opts, &ambient).build_args();
        let servers = mcp_config_of(&args).expect("--mcp-config");
        let mut names: Vec<&String> = servers.keys().collect();
        names.sort();
        assert_eq!(
            names,
            [
                "perforce",
                "plugin:playwright:playwright",
                "shared",
                "weather"
            ]
        );
        assert_eq!(
            servers["shared"]["command"],
            json!("cadres-copy"),
            "the session wins a name, whole"
        );
        assert_eq!(servers["perforce"]["command"], json!("p4-mcp-server.exe"));
        // The fence: inheriting the CLI's *servers* must not have re-admitted its *settings*.
        assert!(args.contains(&"--setting-sources=".to_string()), "{args:?}");
        assert!(
            !args.iter().any(|a| a == "--strict-mcp-config"),
            "connectors still load: {args:?}"
        );

        // Ambient alone, with nothing of CADRE's, is still a flag — the whole point.
        let alone = claude_options(
            "/nonexistent/claude".to_string(),
            &SpawnOptions::new("."),
            &ambient,
        )
        .build_args();
        assert_eq!(mcp_config_of(&alone).unwrap().len(), 3);
    }

    /// `args.inheritVendorMcp: false` is the pre-parity behaviour, read where `start()` reads it.
    #[test]
    fn inheritance_is_on_unless_the_spawn_says_otherwise() {
        assert!(inherits_vendor_mcp(&SpawnOptions::new(".")));
        assert!(inherits_vendor_mcp(&opts_with(
            json!({ "inheritVendorMcp": true })
        )));
        assert!(!inherits_vendor_mcp(&opts_with(
            json!({ "inheritVendorMcp": false })
        )));
        // Not a boolean: the default, rather than a guess at what "yes" was meant to spell.
        assert!(inherits_vendor_mcp(&opts_with(
            json!({ "inheritVendorMcp": "no" })
        )));
    }

    /// The plumbing between the catalog and the advertisement, which is what turns a filed outcome
    /// into something a client can read.
    ///
    /// **Not** the timeout itself: reaching that arm needs a `claude` that accepts a session and
    /// then never answers `control_request/initialize`, and this adapter has no scripted transport
    /// to fake one with (the codex driver does, which is why its two failure paths *are* covered end
    /// to end here). What that arm does once reached — file an outcome without disturbing the list —
    /// is `crate::models`'s
    /// `a_failure_is_recorded_without_touching_the_list_it_could_not_replace`.
    #[test]
    fn the_adapter_reports_whatever_the_catalog_last_recorded() {
        let catalog = Arc::new(crate::models::ModelCatalog::with_stamp(|_| None));
        let adapter =
            ClaudeAdapter::with_executable("/usr/bin/claude").with_models(Arc::clone(&catalog));
        assert!(
            adapter.harvest().is_none(),
            "nothing attempted is nothing to report"
        );

        catalog.record_outcome(
            Vendor::Claude,
            cadre_protocol::generated::ModelHarvestOutcome::TimedOut,
            Some("no initialize inside 30s".to_string()),
        );
        let harvest = adapter
            .harvest()
            .expect("a filed outcome must reach the advertisement");
        assert_eq!(harvest.vendor, Vendor::Claude);
        assert_eq!(
            harvest.outcome,
            cadre_protocol::generated::ModelHarvestOutcome::TimedOut
        );

        // And it does not bleed across vendors: one catalog serves both, keyed by vendor.
        catalog.record_outcome(
            Vendor::Codex,
            cadre_protocol::generated::ModelHarvestOutcome::Ok,
            None,
        );
        assert_eq!(
            adapter.harvest().expect("still claude's").outcome,
            cadre_protocol::generated::ModelHarvestOutcome::TimedOut
        );
    }

    /// **The daemon only re-reads the list on an agent event**, and a fresh session says nothing
    /// between its spawn and the reader's first turn — so the handshake landing has to *be* an
    /// event, or the menu offers CADRE's commands alone until somebody types. Measured on `main`
    /// against claude 2.1.251: an attach at `created` got 6 rows and never heard the 36 the
    /// handshake carried; an attach 40 s later got all 42.
    #[tokio::test]
    async fn the_handshake_landing_is_announced_as_a_status_event() {
        let commands = crate::commands::VendorCommands::new();
        let catalog = crate::models::ModelCatalog::with_stamp(|_| None);
        let response = json!({ "commands": [
            { "name": "compact", "description": "Free up context", "argumentHint": "" },
            { "name": "context", "description": "Show usage" },
        ]});
        /*
          What the daemon will see **at the moment the event reaches it**: the announcement is the
          trigger for its revision poll, so an announcement made before `set` would have it read
          the old revision and stay silent — the exact defect this closes. Recorded at call time
          rather than checked afterwards, because afterwards both orders look the same.
        */
        let announced = std::cell::Cell::new(None);
        harvest_handshake(
            async move { Some(response) },
            |count| announced.set(Some((count, commands.revision(), commands.get().len()))),
            &commands,
            &catalog,
            "/usr/bin/claude",
            None,
        )
        .await;

        assert_eq!(
            announced.get(),
            Some((2, 1, 2)),
            "announced (count, revision at announce, list length at announce)",
        );
        assert_eq!(commands.get()[0].name, "compact");
    }

    /// A handshake that never answers files its outcome and says nothing to the transcript: there
    /// is no list to announce, and a `vendor_commands` row with `count: 0` would read as a list.
    #[tokio::test]
    async fn a_missed_handshake_announces_nothing() {
        let commands = crate::commands::VendorCommands::new();
        let catalog = crate::models::ModelCatalog::with_stamp(|_| None);
        let announced = std::cell::Cell::new(false);
        harvest_handshake(
            async { None },
            |_| announced.set(true),
            &commands,
            &catalog,
            "/usr/bin/claude",
            None,
        )
        .await;
        assert_eq!(commands.revision(), 0);
        assert!(!announced.get());
        assert_eq!(
            catalog.harvest_of(Vendor::Claude).map(|h| h.outcome),
            Some(cadre_protocol::generated::ModelHarvestOutcome::TimedOut),
        );
    }

    /// #893, end to end: the report reaches the session's event stream at start, before any
    /// vendor frame. A stub stands in for `claude` — it answers `--version` and otherwise reads
    /// stdin until closed — so what is asserted is the adapter's own emission, not the CLI's.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_self_approving_cli_arg_is_reported_in_the_session_at_start() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().expect("tempdir");
        let stub = dir.path().join("claude");
        std::fs::write(
            &stub,
            "#!/bin/sh\ncase \"$1\" in --version) echo '2.1.218 (Claude Code)'; exit 0;; esac\ncat >/dev/null\n",
        )
        .expect("stub");
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let adapter = ClaudeAdapter::with_executable(stub.to_string_lossy().into_owned());
        let mut opts = SpawnOptions::new(dir.path().to_string_lossy().into_owned());
        opts.args
            .insert("cliArgs".into(), json!(["--allowedTools", "Bash(*)"]));
        let (session, mut events) = adapter.start(opts).await.expect("start");
        let reported = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(event) = events.recv().await {
                if event.kind == EventKind::Error
                    && event.data["message"]
                        .as_str()
                        .is_some_and(|m| m.contains("--allowedTools"))
                {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        let _ = session.stop().await;
        assert!(reported, "no error event named the self-approving flag");
    }

    #[tokio::test]
    async fn a_missing_executable_is_reported_as_unavailable_with_the_resolvers_message() {
        // Nothing is spawned: the failure has to name the fix before a process exists, because
        // after it there is no session to attach the message to.
        let adapter = ClaudeAdapter::with_executable("");
        let mut opts = SpawnOptions::new(".");
        opts.args.insert(
            "pathToClaudeCodeExecutable".into(),
            serde_json::Value::String("/definitely/not/here/claude".to_string()),
        );
        let err = adapter.start(opts).await.unwrap_err();
        assert!(
            matches!(err, AdapterError::Claude(_)),
            "a path that does not exist must fail at spawn, not silently: {err}"
        );
    }

    /// The CADRE event one `can_use_tool` frame produces, driven through the **production pump**
    /// over a scripted CLI.
    ///
    /// Asserting on `permission_request_data` directly would prove only that a helper the pump
    /// might not call does the right thing. The frame below is `05-permission-answered-70s-late`'s
    /// shape (see `cadre-claude-sdk/tests/fixtures`), with the field under test varied.
    async fn pump_over(
        ask: serde_json::Value,
    ) -> (cadre_claude_sdk::Session, crate::queue::Events) {
        let (session_stdin, cli_reader) = tokio::io::duplex(1 << 16);
        let (mut cli_writer, session_stdout) = tokio::io::duplex(1 << 16);
        drop(cli_reader);
        let (session, sdk_events) = cadre_claude_sdk::Session::over_streams(
            session_stdin,
            session_stdout,
            None,
            Arc::new(std::sync::Mutex::new(String::new())),
            std::time::Duration::from_millis(50),
        );
        let (sink, events) = queue::channel();
        tokio::spawn(pump(
            sdk_events,
            sink,
            Arc::new(Mutex::new(Default::default())),
            Arc::new(Mutex::new(Default::default())),
            Arc::default(),
        ));

        let mut body = json!({
            "subtype": "can_use_tool",
            "tool_name": "Write",
            "display_name": "Write",
            "input": { "file_path": "/repo/x", "content": "hi." },
            "tool_use_id": "toolu_1",
        });
        for (key, value) in ask.as_object().unwrap() {
            body[key] = value.clone();
        }
        let frame = json!({ "type": "control_request", "request_id": "req-1", "request": body });
        {
            use tokio::io::AsyncWriteExt as _;
            cli_writer
                .write_all(format!("{frame}\n").as_bytes())
                .await
                .unwrap();
            cli_writer.flush().await.unwrap();
        }
        (session, events)
    }

    /// The single event one ask raises. The common case; see [`pump_over`] when an ask produces
    /// more than one, which an unrenderable question deliberately does.
    async fn prompt_for(ask: serde_json::Value) -> crate::types::NormalizedEvent {
        let (session, mut events) = pump_over(ask).await;
        let raised = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("the pump never raised a prompt")
            .expect("the event stream closed");
        drop(session);
        raised
    }

    /// The measured `AskUserQuestion` input, as one ask.
    ///
    /// Field-for-field what a live CLI sent on 2026-09-04 (see
    /// `cadre-claude-sdk/tests/live_questions.rs`), including the absence of any `preview` — an
    /// invented one here would make the translation look proven against a shape the vendor does not
    /// actually send.
    fn measured_ask() -> serde_json::Value {
        json!({
            "tool_name": "AskUserQuestion",
            "requires_user_interaction": true,
            "input": { "questions": [
                {
                    "header": "Auth method",
                    "multiSelect": false,
                    "question": "Which auth method should we use?",
                    "options": [
                        { "label": "OAuth", "description": "Delegated authorization." },
                        { "label": "JWT", "description": "Self-issued signed tokens." },
                    ],
                },
                {
                    "header": "Features",
                    "multiSelect": true,
                    "question": "Which features should be enabled?",
                    "options": [
                        { "label": "SSO", "description": "Single sign-on." },
                        { "label": "MFA", "description": "Second factor." },
                        { "label": "SCIM", "description": "Provisioning." },
                    ],
                },
            ] },
        })
    }

    #[tokio::test]
    async fn a_question_is_its_own_event_and_never_a_permission_prompt() {
        let raised = prompt_for(measured_ask()).await;
        // The whole point of the kind: before it, this arrived as a `permission_request` and the
        // only controls on offer were Allow and Deny.
        assert_eq!(raised.kind, EventKind::AgentQuestion);
        assert_eq!(raised.data["requestId"], json!("toolu_1"));
        assert_eq!(raised.data["vendorTool"], json!("AskUserQuestion"));
        assert_eq!(raised.data["allowNotes"], json!(true));

        let questions = raised.data["questions"].as_array().expect("questions");
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0]["id"], json!("q0"));
        assert_eq!(
            questions[0]["prompt"],
            json!("Which auth method should we use?")
        );
        assert_eq!(questions[0]["header"], json!("Auth method"));
        assert_eq!(questions[0]["kind"], json!("select"));
        // Always offered by this vendor: the tool documents that a user may always answer "Other".
        assert_eq!(questions[0]["allowOther"], json!(true));
        assert_eq!(questions[0]["options"][0]["id"], json!("q0o0"));
        assert_eq!(questions[0]["options"][0]["label"], json!("OAuth"));
        assert_eq!(questions[0]["options"][1]["id"], json!("q0o1"));
        // Absent throughout the measured ask, so absent here — not defaulted to an empty string,
        // which a card would render as a blank preview box.
        assert!(questions[0]["options"][0].get("preview").is_none());

        // `multiSelect: true` is the one field a v1 could not have deferred.
        assert_eq!(questions[1]["kind"], json!("multi_select"));
        assert_eq!(questions[1]["options"].as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn an_ordinary_tool_still_produces_a_permission_prompt() {
        // The regression that matters most: every existing approval runs through the branch the
        // question mapping was added to.
        let raised = prompt_for(json!({ "tool_name": "Write" })).await;
        assert_eq!(raised.kind, EventKind::PermissionRequest);
        assert_eq!(raised.data["tool"], json!("Write"));
    }

    #[tokio::test]
    async fn a_question_that_cannot_be_rendered_is_refused_out_loud() {
        // Three shapes, each of which would otherwise reach a person as a card they cannot answer.
        for (input, expected) in [
            (json!({ "questions": [] }), "empty"),
            (json!({ "notquestions": 1 }), "no `questions` array"),
            (
                json!({ "questions": [
                    { "question": "Pick", "options": [{ "label": "a" }] },
                    { "question": "Pick", "options": [{ "label": "b" }] },
                ] }),
                "same text",
            ),
            (
                json!({ "questions": [{ "question": "Pick", "options": [] }] }),
                "offers no options",
            ),
        ] {
            let raised =
                prompt_for(json!({ "tool_name": "AskUserQuestion", "input": input })).await;
            assert_eq!(
                raised.kind,
                EventKind::Error,
                "an unrenderable ask must be reported, never emitted as a question: {raised:?}"
            );
            let message = raised.data["message"].as_str().unwrap_or_default();
            assert!(
                message.contains(expected),
                "the error must name what is wrong; got {message:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_unrenderable_question_still_leaves_something_to_answer() {
        // **The wedge this closes.** Reporting the problem and stopping left the tool call open
        // with nothing in the protocol able to retire it: `pump` holds no session handle, so it
        // cannot deny the CLI itself, and no `agent_question` means no `question.answer` and no
        // pending request for a human to refuse. The session hung until the CLI gave up.
        //
        // So it degrades to the ordinary permission prompt, where **Deny** refuses the tool call.
        let (sink, mut events) = pump_over(json!({
            "tool_name": "AskUserQuestion",
            "requires_user_interaction": true,
            "input": { "questions": [] },
        }))
        .await;
        let first = events.recv().await.expect("an error");
        assert_eq!(first.kind, EventKind::Error);
        let second = events.recv().await.expect("a prompt to fall back to");
        assert_eq!(second.kind, EventKind::PermissionRequest);
        assert_eq!(second.data["requestId"], json!("toolu_1"));
        // The vendor's own signal that allow/deny is not the right control travels with it, which
        // is what the prompt reads to say so.
        assert_eq!(second.data["requiresUserInteraction"], json!(true));
        drop(sink);
    }

    /// Duplicate question text is refused because the *answer* cannot be encoded, not because the
    /// card cannot draw it — so this documents the vendor constraint that forces it.
    #[test]
    fn an_answer_is_keyed_by_question_text_and_valued_by_label() {
        let asked = asked_questions(&measured_ask()["input"]).expect("parses");
        let items = [
            crate::contract::QuestionAnswerItem {
                question_id: "q0",
                option_ids: &["q0o0"],
                other: None,
            },
            crate::contract::QuestionAnswerItem {
                question_id: "q1",
                option_ids: &["q1o0", "q1o1"],
                other: None,
            },
        ];
        let answer = crate::contract::QuestionAnswer {
            answered: true,
            answers: &items,
            notes: Some("prefer PKCE"),
        };
        let out = answered_input(&asked.input, &asked, &answer);

        // Keyed by the vendor's question text. CADRE's synthetic ids never leave the adapter.
        assert_eq!(
            out["answers"]["Which auth method should we use?"],
            json!("OAuth")
        );
        // **An array, not a joined string.** Measured: both are accepted, and the array is chosen
        // because a label containing a comma — the vendor's text, not CADRE's — is
        // indistinguishable from two selections once joined.
        assert_eq!(
            out["answers"]["Which features should be enabled?"],
            json!(["SSO", "MFA"])
        );
        // Notes land on the first question, which is what the model is shown them beside.
        assert_eq!(
            out["annotations"]["Which auth method should we use?"]["notes"],
            json!("prefer PKCE")
        );
        // The original input survives: the questions the vendor sent are still there, so a field
        // this translation does not read is not dropped on the way back.
        assert_eq!(out["questions"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn a_label_containing_a_comma_survives_the_answer() {
        // The falsifying case for the array decision. Joined into a string this is indistinguishable
        // from two selections, and the model would be told the user picked something they did not.
        let input = json!({ "questions": [{
            "question": "Which?",
            "multiSelect": true,
            "options": [{ "label": "OAuth, SAML" }, { "label": "JWT" }],
        }] });
        let asked = asked_questions(&input).expect("parses");
        let items = [crate::contract::QuestionAnswerItem {
            question_id: "q0",
            option_ids: &["q0o0"],
            other: None,
        }];
        let answer = crate::contract::QuestionAnswer {
            answered: true,
            answers: &items,
            notes: None,
        };
        let out = answered_input(&asked.input, &asked, &answer);
        assert_eq!(out["answers"]["Which?"], json!(["OAuth, SAML"]));
    }

    #[test]
    fn a_custom_answer_travels_as_its_text_beside_any_picks() {
        let input = json!({ "questions": [{
            "question": "Which?",
            "multiSelect": true,
            "options": [{ "label": "SSO" }, { "label": "MFA" }],
        }] });
        let asked = asked_questions(&input).expect("parses");
        let items = [crate::contract::QuestionAnswerItem {
            question_id: "q0",
            option_ids: &["q0o0"],
            other: Some("and SCIM via Okta"),
        }];
        let answer = crate::contract::QuestionAnswer {
            answered: true,
            answers: &items,
            notes: None,
        };
        let out = answered_input(&asked.input, &asked, &answer);
        assert_eq!(
            out["answers"]["Which?"],
            json!(["SSO", "and SCIM via Okta"])
        );
    }

    #[tokio::test]
    async fn an_ask_the_tool_must_answer_itself_says_so_on_the_prompt() {
        // The CLI sets this when the tool's own card *is* the interaction surface, so allow/deny is
        // not the control the ask needs. A remote approver who is not told is being offered a
        // button that means something else.
        let raised = prompt_for(json!({ "requires_user_interaction": true })).await;
        assert_eq!(raised.kind, EventKind::PermissionRequest);
        assert_eq!(raised.data["requiresUserInteraction"], json!(true));
        assert_eq!(raised.data["requestId"], json!("toolu_1"));
        assert_eq!(raised.data["tool"], json!("Write"));

        // `false` is the CLI saying the opposite, not saying nothing, so it is carried too.
        let raised = prompt_for(json!({ "requires_user_interaction": false })).await;
        assert_eq!(raised.data["requiresUserInteraction"], json!(false));
    }

    #[tokio::test]
    async fn an_ask_that_names_no_interaction_requirement_omits_the_key() {
        // Absent stays absent rather than becoming a `false` CADRE invented: an older CLI that
        // never sets the field would otherwise have every ask asserting something it never said.
        let raised = prompt_for(json!({})).await;
        assert!(
            raised.data.get("requiresUserInteraction").is_none(),
            "{}",
            raised.data
        );
    }

    /*
        **Who declared each server is stamped on the roster, through the production pump.**

        The frame is `system/init` as the CLI emits it; the spawn request named `weather` and
        nothing else. `weather` is therefore `session`, and `connector`, which the CLI reports but
        CADRE never asked for — a claude.ai connector, say, which loads regardless of
        `--setting-sources` — is `vendor`. The distinction is what lets a client say *your* server
        failed versus *the machine's*, and the fix for each is in a different place.

        Driven through `pump` rather than by calling `stamp_mcp_origin` directly, for the reason
        `prompt_for` gives: a helper the pump might not call proves nothing about the events that
        reach the daemon.
    */
    #[tokio::test]
    async fn the_roster_reaching_the_daemon_says_which_servers_were_cadres() {
        let (session_stdin, cli_reader) = tokio::io::duplex(1 << 16);
        let (mut cli_writer, session_stdout) = tokio::io::duplex(1 << 16);
        drop(cli_reader);
        let (session, sdk_events) = cadre_claude_sdk::Session::over_streams(
            session_stdin,
            session_stdout,
            None,
            Arc::new(std::sync::Mutex::new(String::new())),
            std::time::Duration::from_millis(50),
        );
        let (sink, mut events) = queue::channel();
        let ours: BTreeSet<String> = ["weather".to_string()].into_iter().collect();
        tokio::spawn(pump(
            sdk_events,
            sink,
            Arc::new(Mutex::new(Default::default())),
            Arc::new(Mutex::new(Default::default())),
            Arc::new(ours),
        ));

        let frame = json!({
            "type": "system", "subtype": "init", "session_id": "s-1", "cwd": "/w",
            "mcp_servers": [
                { "name": "connector", "status": "connected" },
                { "name": "weather", "status": "failed" },
            ],
            "tools": ["mcp__connector__search"],
        });
        {
            use tokio::io::AsyncWriteExt as _;
            cli_writer
                .write_all(format!("{frame}\n").as_bytes())
                .await
                .unwrap();
            cli_writer.flush().await.unwrap();
        }
        let mut raised = Vec::new();
        for _ in 0..2 {
            raised.push(
                tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
                    .await
                    .expect("the pump never forwarded the init frame")
                    .expect("the event stream closed"),
            );
        }
        drop(session);

        assert_eq!(raised[0].kind, EventKind::Status, "{raised:?}");
        assert_eq!(raised[1].kind, EventKind::McpStatus, "{raised:?}");
        assert_eq!(
            raised[1].data,
            json!({ "servers": [
                { "name": "connector", "status": "connected", "tools": 1, "origin": "vendor" },
                { "name": "weather", "status": "failed", "origin": "session" },
            ] }),
        );
    }

    #[test]
    fn the_adapter_advertises_sdk_mode_by_absence() {
        // `mode: None` *is* `sdk`. Spelled as a test because a future edit that gave this adapter
        // `Some(SessionMode::Pty)` would make every `pty` rebind land on the wrong process.
        assert_eq!(ClaudeAdapter::new().capabilities().mode, None);
        assert!(ClaudeAdapter::new().capabilities().interactive_approvals);
    }
}
