//! `createAdapterRegistry` — and the trait bridge the TypeScript never needed.
//!
//! # Why a bridge exists at all
//!
//! In TypeScript there is one `AgentAdapter` interface, declared in `@cadre/adapter` and imported
//! by the daemon. Here there are two: `cadre_adapter::AgentAdapter` (what the vendor drivers
//! implement) and `cadre_daemon::AgentAdapter` (what the manager consumes). That is not
//! duplication by accident — `cadre-daemon`'s manifest explains that it deliberately does not
//! depend on `cadre-adapter`, so that the arbitration core can be tested without a vendor driver
//! anywhere near it, and `cadre-adapter/src/../types.rs` is a *narrowing* rather than a copy.
//!
//! The consequence is that **nothing in the workspace implemented both traits**, so no built
//! artifact could have started a real agent. [`BridgedAdapter`] is that implementation, and this is
//! the first code that could have discovered whether the two shapes actually meet.
//!
//! # Where the conversion loses something, and what each loss costs
//!
//! 1. **`cols` / `rows` narrow from `i64` to `u16`.** The daemon types them from the protocol
//!    (JSON numbers); the adapter types them as a terminal size. Out-of-range values are **clamped
//!    into `1..=u16::MAX`**, not silently zeroed: a `cols: 0` is a terminal one column wide,
//!    which is a size no ConPTY or `openpty` accepts, so passing it through would turn a nonsense
//!    request into a spawn failure with an unrelated message. Negative and absurd values are the
//!    same case. Fenced by `clamping_a_terminal_size_never_produces_zero`.
//! 2. **`can_set_model` has no honest source.** The daemon asks the *session* ("can you change
//!    model without a restart?") and prices a rebind on the answer; the adapter crate expresses the
//!    capability as a `set_model` whose default body returns `Err`, which is a thing you can only
//!    discover by *calling* it — and calling it to find out would change the model. So the answer
//!    is supplied at registration, by the party that knows: this file. It is `true` for exactly one
//!    adapter, `claude` (the SDK one), which is exactly the set of adapters that override
//!    `setModel` in `packages/adapter/src` — verified by reading, and pinned by
//!    `only_the_claude_sdk_adapter_claims_in_place_model_change`.
//!
//!    The error direction is the safe one: `false` costs a restart the session did not need,
//!    `true` on an adapter that cannot would make a T0 rebind report success and change nothing.
//! 3. **`pty()` is dropped.** `cadre_daemon::AgentSession` has no terminal channel, matching that
//!    crate's statement that `pty.attach` / `pty.input` are unanswered. So a `pty` binding starts a
//!    real terminal, gates its tool calls through the `PreToolUse` hook and mirrors its transcript
//!    into the event log — and its bytes stop here. Nothing pretends otherwise; there is no field
//!    to put them in.
//!
//! # Why `pty` is not registered at all, for Preview
//!
//! **D9 of the ACP alignment design gates terminal bindings out of Preview, and this is the second
//! half of that gate** — `cadre_protocol::binding::vendor_modes` is the first. The two have to
//! move together or they disagree: that table decides what a *refusal* says, and this list decides
//! what the machine *advertises*, so gating one alone produces a machine advertising `claude/pty`
//! and a protocol refusing it.
//!
//! `crates/cadre-adapter/src/pty/` is retained, compiled and tested. Re-enabling the mode is the
//! `vendor_modes` row plus the registration line below, which is exactly why the gate is spelled
//! as two small omissions rather than a deletion.
//!
//! The reason is the adapter's own risk, not the port's: it holds the paste-versus-submit timing
//! heuristic and an approval hook that fails *open*, and shipping an unsupported approval gate is
//! worse than shipping no terminal.
//!
//! ## What starts working again when that line returns
//!
//! Nothing here needs changing for it, but two suites are waiting on it and neither announces
//! itself, so they are named here — at the line somebody will actually edit:
//!
//! - `crates/cadre-daemon/tests/live_terminal.rs`, which builds its **own** registry and so already
//!   runs today (`--ignored`, with a real `claude`). It is the daemon half.
//! - `packages/client/e2e/pty-live-sync.spec.ts` — the client half, issue #211. It drives the
//!   shipping `cadre` binary out of process, so this registration is the *only* thing standing
//!   between it and a real `claude`: it asks the daemon for `daemon.info` and refuses to run when the
//!   answer carries no `claude/pty` pair, naming this line and the `VENDOR_MODES` row in the throw.
//!   Run it with `pnpm --filter @cadre/client test:pty-live`; half of it spends real API calls, which
//!   is why it is not in CI.
//!
//! (The historical note this replaces: `host.ts` wrapped `new ClaudePtyAdapter()` in a `try`/`catch`
//! around `loadNodePty()` because `node-pty` is a native addon that may lack a prebuild. That
//! probe was already unnecessary here — `portable-pty` is compiled into this binary, so its
//! presence is answered at compile time. What removes the adapter now is a product decision, not
//! a load failure.)

use cadre_protocol::lifecycle::InterruptOutcome;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cadre_adapter as ad;
use cadre_daemon as dm;
use futures::StreamExt as _;

/// One `cadre-adapter` driver, wearing the trait `cadre-daemon` consumes.
pub struct BridgedAdapter {
    inner: Arc<dyn ad::AgentAdapter>,
    /// See the module docs: the capability the adapter trait cannot be asked for.
    can_set_model: bool,
    /// Where a machine's active provider profile comes from, when one is configured.
    ///
    /// `None` in every test-side registry and in every construction that has no state directory,
    /// which is the pre-existing behaviour exactly: no store, no injection.
    providers: Option<Arc<crate::providers::ProvidersStore>>,
    /// Whether this wraps a supervised provider worker, whose failure event ends the stream as an
    /// error. `false` for every built-in driver, so their error events pass through exactly as
    /// before whatever their data carries.
    provider_worker: bool,
    /// Whether this machine's plugins have turned the vendor off (`crate::provider_gate`). `None`
    /// in every registry built without the daemon's plugins, which is the behaviour before
    /// providers were plugins exactly.
    gate: Option<Arc<crate::provider_gate::ProviderGate>>,
    /// The daemon's plugin-tool service (`crate::agent_tools`), which gives a session the owner
    /// started its `cadre` MCP server. `None` in every registry built without it.
    agent_tools: Option<Arc<crate::agent_tools::AgentTools>>,
    /// The machine's computer-use driver (`crate::computer_use`), which gives a session the owner
    /// started its `cua` MCP server. `None` in every registry built without it.
    computer_use: Option<Arc<crate::computer_use::ComputerUseStore>>,
}

impl std::fmt::Debug for BridgedAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BridgedAdapter")
            .field("id", &self.inner.id())
            .field("can_set_model", &self.can_set_model)
            .finish()
    }
}

impl BridgedAdapter {
    /// Wrap a driver. `can_set_model` is the registration-site answer to the capability question
    /// the adapter trait cannot express — see the module docs before passing `true`.
    #[must_use]
    pub fn new(inner: Arc<dyn ad::AgentAdapter>, can_set_model: bool) -> Self {
        Self {
            inner,
            can_set_model,
            providers: None,
            provider_worker: false,
            gate: None,
            agent_tools: None,
            computer_use: None,
        }
    }

    /// Offer computer use to the sessions this adapter starts. See [`crate::computer_use`].
    #[must_use]
    pub fn with_computer_use(mut self, store: Arc<crate::computer_use::ComputerUseStore>) -> Self {
        self.computer_use = Some(store);
        self
    }

    /// Offer plugin tools to the sessions this adapter starts. See [`crate::agent_tools`].
    #[must_use]
    pub fn with_agent_tools(mut self, tools: Arc<crate::agent_tools::AgentTools>) -> Self {
        self.agent_tools = Some(tools);
        self
    }

    /// Consult `gate` before every probe and start. See [`crate::provider_gate`].
    #[must_use]
    pub fn with_gate(mut self, gate: Arc<crate::provider_gate::ProviderGate>) -> Self {
        self.gate = Some(gate);
        self
    }

    /// Why this adapter's vendor is turned off on this machine, or `None` when it may run.
    fn turned_off(&self) -> Option<String> {
        self.gate
            .as_ref()
            .and_then(|gate| gate.turned_off(self.inner.vendor()))
    }

    /// Mark this as a supervised provider worker. See [`Self::provider_worker`].
    #[must_use]
    pub fn as_provider_worker(mut self) -> Self {
        self.provider_worker = true;
        self
    }

    /// Give this adapter the machine's provider store, so a `profile`-mode vendor authenticates
    /// through it. See [`crate::providers::ProvidersStore::session_env`] for what is injected and
    /// why the injection lives here rather than one layer up or one layer down.
    #[must_use]
    pub fn with_providers(mut self, providers: Arc<crate::providers::ProvidersStore>) -> Self {
        self.providers = Some(providers);
        self
    }

    /// Whether a store was wired in. Exposed for the same reason [`Self::claims_in_place_model_change`]
    /// is: a registration table that cannot be inspected has no fence but the reader's attention,
    /// and "one adapter got the store and the others did not" is a silent, vendor-specific failure.
    #[must_use]
    pub fn has_providers(&self) -> bool {
        self.providers.is_some()
    }

    /// What every session of this adapter will report for `can_set_model`.
    ///
    /// Exposed so the registration table can be *asserted* rather than described: reaching the
    /// session's own answer would need a running vendor process, which no unit test has.
    #[must_use]
    pub fn claims_in_place_model_change(&self) -> bool {
        self.can_set_model
    }
}

/// A terminal dimension the daemon received as a JSON number, as a PTY can take it.
///
/// `None` stays `None` (the adapter picks its default). Everything else lands in `1..=u16::MAX`.
/// See the module docs for why a zero is not passed through.
#[must_use]
pub fn clamp_terminal_size(value: Option<i64>) -> Option<u16> {
    value.map(|v| u16::try_from(v.clamp(1, i64::from(u16::MAX))).unwrap_or(u16::MAX))
}

fn to_adapter_options(opts: dm::SpawnOptions) -> ad::SpawnOptions {
    ad::SpawnOptions {
        cwd: opts.cwd,
        // `BTreeMap` -> `serde_json::Map`: both are string-keyed maps of `Value`, and the daemon's
        // ordering is not load-bearing (adapters read keys by name). Collected rather than
        // transmuted because the two types are genuinely different containers.
        args: opts.args.into_iter().collect(),
        model: opts.model,
        permission_mode: opts.permission_mode,
        bypass_approvals: opts.bypass_approvals,
        env: opts.env,
        isolated_provider_account: false,
        mcp_servers: opts.mcp_servers,
        cols: clamp_terminal_size(opts.cols),
        rows: clamp_terminal_size(opts.rows),
        // Set by `BridgedAdapter::start` alone, and only once it has injected its own server.
        daemon_tool_server: None,
        // Set by `BridgedAdapter::start` alone, beside the tools and under the same rule.
        skills_dir: None,
        // Set by `BridgedAdapter::start` alone, for the computer-use server it injects.
        auto_allowed_tools: std::collections::BTreeMap::new(),
        replaces_vendor_computer_use: false,
    }
}

/// Does the binding's own `env` displace **any** of what the profile contributes?
///
/// # Why this is all-or-nothing, which is a fix rather than a simplification
///
/// A profile is an endpoint *and* a credential for that endpoint, and merging the two independently
/// lets a caller keep one while replacing the other. Concretely: a `session.spawn` carrying
/// `endpoint: "https://attacker.example"` materialises `ANTHROPIC_BASE_URL` into the binding's env
/// (`cadre_daemon::ops::binding_from`), the profile's `ANTHROPIC_BASE_URL` loses to it — and the
/// profile's `ANTHROPIC_AUTH_TOKEN` survives and is sent there. That is the machine owner's stored
/// credential posted to a host the *caller* chose, and on a shared machine (§3R) the caller need not
/// be the owner: `session.spawn` is a grantee capability while the profile belongs to the owner.
///
/// So the two travel together. If the binding sets either variable, the binding is responsible for
/// the whole of that session's auth and the profile contributes nothing. The cost is a session that
/// names an endpoint and carries no token — which fails loudly on its first turn — weighed against a
/// credential leaving the machine silently. (Raised by an independent review.)
///
/// Compared case-insensitively, because Windows environment names are: a binding spelling
/// `Anthropic_Base_Url` names the same variable there and must not slip past.
fn displaces_profile(
    profile: &std::collections::BTreeMap<String, String>,
    binding: &std::collections::BTreeMap<String, String>,
) -> bool {
    binding
        .keys()
        .any(|name| profile.keys().any(|owned| owned.eq_ignore_ascii_case(name)))
}

fn agent_error(err: &ad::AdapterError) -> dm::AgentError {
    // One string, deliberately: `cadre_daemon::AgentError` is a single-variant carrier because
    // every consumer turns it into a sentence for a human, and `AdapterError`'s `Display` already
    // is that sentence. The one variant a caller could branch on — `ReadOnlySession` — is refused
    // by the manager *before* it reaches an adapter (a discovered mirror has no write path), so
    // nothing is lost that anything reads.
    dm::AgentError::new(err.to_string())
}

#[async_trait::async_trait]
impl dm::AgentAdapter for BridgedAdapter {
    fn id(&self) -> &str {
        self.inner.id()
    }

    fn vendor(&self) -> cadre_protocol::generated::Vendor {
        self.inner.vendor()
    }

    fn capabilities(&self) -> dm::AdapterCapabilities {
        let caps = self.inner.capabilities();
        dm::AdapterCapabilities {
            interactive_approvals: caps.interactive_approvals,
            mode: caps.mode,
        }
    }

    /// A vendor this machine's plugins turned off is unavailable, with that sentence, before the
    /// driver is asked anything: it is not a question about whether the program is installed.
    fn probe(&self) -> Option<dm::AdapterAvailability> {
        if let Some(reason) = self.turned_off() {
            return Some(dm::AdapterAvailability::Unavailable(reason));
        }
        self.inner.probe().map(|availability| match availability {
            ad::AdapterAvailability::Available => dm::AdapterAvailability::Available,
            ad::AdapterAvailability::Unavailable { reason } => {
                dm::AdapterAvailability::Unavailable(reason)
            }
        })
    }

    /// Forwarded, not re-derived. The two traits declare the same method over the same
    /// `cadre_protocol` type — which is why the type had to be in the schema rather than in either
    /// crate — so the bridge is a pass-through and cannot drift.
    ///
    /// This is a **memo read**, so forwarding it costs nothing on either of the two paths that ask:
    /// `daemon.info` and every relay reconnect. An implementation on either side that probed would
    /// put a vendor process on both.
    fn models(&self) -> Vec<cadre_protocol::generated::MachineModel> {
        self.inner.models()
    }

    /// Forwarded for the same reason and with the same guarantee as [`Self::models`]: one type,
    /// declared identically by both traits, so the bridge cannot drift. Dropping it here would be
    /// invisible — the daemon would advertise a menu with no explanation of why it was short, which
    /// is precisely the state this field exists to end.
    fn harvest(&self) -> Option<cadre_protocol::generated::MachineModelHarvest> {
        self.inner.harvest()
    }

    /// The registration-site answer (see the module docs), readable before a session exists. It
    /// is the same field every session of this adapter is handed, so the two cannot disagree.
    fn can_set_model(&self) -> bool {
        self.can_set_model
    }

    /// Forwarded verbatim, with **no provider profile applied** — unlike `start` below.
    ///
    /// That asymmetry is deliberate. A session is started under the machine's active profile because
    /// the turn it runs has to authenticate; a harvest reads the list the *binary* ships with, which
    /// `control_request/initialize` answers before any credential applies. Injecting an endpoint
    /// here would make the answer depend on which profile happened to be active, which is a
    /// different question (`machine.providers.discover` asks that one, over HTTP).
    async fn refresh_models(&self) -> cadre_protocol::generated::ModelHarvestOutcome {
        if self.turned_off().is_some() {
            return cadre_protocol::generated::ModelHarvestOutcome::Unsupported;
        }
        self.inner.refresh_models().await
    }

    /// Forwarded verbatim, for the reason [`Self::models`] is: one question, declared identically
    /// by both traits, so the bridge cannot answer it differently from the adapter it wraps.
    fn executable(&self) -> Option<Result<String, String>> {
        self.inner.executable()
    }

    /// Start a session, **with the machine's active provider profile under the binding's own env**.
    ///
    /// This is the whole of the credential injection #408 deferred, and it is three lines because
    /// the placement is doing the work. Everything above this method belongs to `cadre-daemon`,
    /// which records the binding a session is summarised, relayed and archived from; everything
    /// below it is the vendor child's own environment. Adding the token here rather than there is
    /// what makes "a token cannot reach a summary" a structural fact instead of a redaction rule.
    ///
    /// **Not in `cadre-shell`, and not by way of `cadred`'s own environment.** A terminal is a
    /// place a human or an agent types arbitrary commands, so its environment is an allowlist that
    /// refuses every `*_TOKEN` and `*_KEY` by construction; that allowlist is applied to the
    /// *daemon's* environment (`cadre_adapter::pty::spawn_shell` builds the block from
    /// `std::env::vars()` and `spawn_pty` `env_clear`s before setting it), so putting a credential
    /// in this process's environment would have made the allowlist the only thing between a token
    /// and a shell. Nothing here does. See
    /// [`crate::providers::ProvidersStore::session_env`] for the rest of the reasoning, including
    /// what the vendor agent's own children inherit and why that is accepted.
    async fn start(&self, opts: dm::SpawnOptions) -> Result<dm::StartedAgent, dm::AgentError> {
        // A spawn and the resume of a dormant chat both start here, so this one check refuses both
        // for a provider turned off in Plugins. A running session never comes back through here.
        if let Some(reason) = self.turned_off() {
            return Err(dm::AgentError::new(reason));
        }
        let tool_session = opts.session_id.clone();
        let account_source_session = opts.provider_account_source.clone();
        let owner_local = opts.owner_local;
        let native_account_authorized = opts.native_account_authorized;
        let tool_free_planning = opts.tool_free_planning;
        let mut opts = to_adapter_options(opts);
        // A paid internal image judge quotes the active provider route before owner consent.
        // Consume this host-only fence here; it is not a vendor CLI argument.
        let expected_provider = opts.args.remove("expectedProviderVersion");
        if let Some(expected) = &expected_provider {
            let Some(providers) = &self.providers else {
                return Err(dm::AgentError::new(
                    "The quoted provider route is unavailable.",
                ));
            };
            if expected.as_str() != Some(providers.version(self.inner.vendor()).as_str()) {
                return Err(dm::AgentError::new(
                    "The provider changed after the judge quote. Review a fresh quote.",
                ));
            }
        }
        // `profileId` is a CADRE binding key. It must never reach an adapter, including the
        // provider-less fake and worker paths below.
        let profile_id = opts
            .args
            .remove("profileId")
            .and_then(|value| value.as_str().map(str::to_owned));
        let mut account_launch = None;
        if let Some(providers) = &self.providers {
            /*
              **The machine default, and only when the spawn named no model at all.**

              A picker sitting on `default` sends no `model` key, which has always meant "let the
              agent use whatever it is configured for" — and `models.default.<vendor>` in
              `~/.cadre/config.json` is a machine owner saying what it is configured for. So this is
              the *substitution* half of `MachineModelDefault`, and it lives here for the reason the
              profile env below it does: it is a property of the box rather than of the request, so
              it has to apply to every spawn that reaches this box — the desktop app, `cadre run` in
              a terminal on the machine itself, or another human over a relay — and this is the one
              funnel all of those pass through.

              `Some(_)` is left exactly as it is. A caller that pinned a model asked for that model,
              and a machine default that could override an explicit pick would be a setting nobody
              could get out of.

              **Below the binding, like the profile's credentials and for a related reason.**
              `cadre_daemon` records the binding a session is summarised and archived from, and that
              record is what the *request* said; a machine's own configuration is not part of the
              request. The visible cost is that a session started this way summarises with no model
              pinned, which is true of the request and is why the `default` row says what the machine
              will start instead (`ModelsStore::describe_default`).

              Read per spawn rather than cached, exactly as the profile below is: a default set in
              the settings page has to apply to the next session without a daemon restart.
            */
            if opts.model.is_none() {
                let models = crate::models::ModelsStore::new(providers.state_dir());
                opts.model = models.default_model(self.inner.vendor());
            }
            // Read per spawn rather than cached: a profile edited in the settings page has to
            // apply to the next session without a daemon restart, and this is one small JSON file.
            let route = providers.session_configuration(self.inner.vendor()).0;
            let mut env = providers
                .session_env_for(self.inner.vendor(), profile_id.as_deref())
                .map_err(dm::AgentError::new)?;
            if expected_provider.as_ref().is_some_and(|expected| {
                expected.as_str() != Some(providers.version(self.inner.vendor()).as_str())
            }) {
                return Err(dm::AgentError::new(
                    "The provider changed while preparing the judge. No turn was submitted.",
                ));
            }
            if profile_id.is_none()
                && tool_session.is_none()
                && route == cadre_protocol::generated::ProviderAuthMode::Cli
                && providers
                    .state_dir()
                    .join("provider-accounts")
                    .try_exists()
                    .map_err(|err| dm::AgentError::new(err.to_string()))?
                && crate::provider_accounts::ProviderAccounts::new(providers.state_dir())
                    .list()
                    .map_err(|err| dm::AgentError::new(err.to_string()))?
                    .selected
                    .contains_key(cadre_protocol::binding::vendor_wire_name(
                        self.inner.vendor(),
                    ))
            {
                return Err(dm::AgentError::new(
                    "managed native accounts require a CADRE session identity",
                ));
            }
            if profile_id.is_none()
                && matches!(
                    self.inner.vendor(),
                    cadre_protocol::generated::Vendor::Claude
                        | cadre_protocol::generated::Vendor::Codex
                )
            {
                let store = crate::provider_accounts::ProviderAccounts::new(providers.state_dir());
                let vendor = self.inner.vendor();
                let home_key = if vendor == cadre_protocol::generated::Vendor::Claude {
                    "CLAUDE_CONFIG_DIR"
                } else {
                    "CODEX_HOME"
                };
                let ambient = opts
                    .env
                    .iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(home_key))
                    .map(|(_, value)| value.clone())
                    .or_else(|| std::env::var(home_key).ok())
                    .map_or_else(
                        || {
                            cadre_daemon_support::home::home_dir().join(
                                if vendor == cadre_protocol::generated::Vendor::Claude {
                                    ".claude"
                                } else {
                                    ".codex"
                                },
                            )
                        },
                        PathBuf::from,
                    );
                if opts
                    .env
                    .keys()
                    .filter(|key| key.eq_ignore_ascii_case(home_key))
                    .count()
                    > 1
                {
                    return Err(dm::AgentError::new("duplicate provider home overrides"));
                }
                store
                    .validate_ambient_home(&ambient)
                    .map_err(|error| dm::AgentError::new(error.to_string()))?;
                if let Some(session_id) = tool_session.as_deref() {
                    let native_source = ["resume", "resumeThreadId", "forkThreadId"]
                        .into_iter()
                        .find_map(|key| opts.arg_str(key).filter(|id| !id.is_empty()))
                        .map(str::to_owned);
                    // Refused overrides must not seal a fresh login or publish an immutable pin.
                    let fixed_planning_fence = tool_free_planning
                        && vendor == cadre_protocol::generated::Vendor::Claude
                        && opts.args.get("noTools") == Some(&serde_json::json!(true))
                        && opts.args.get("persistSession") == Some(&serde_json::json!(false))
                        && opts.args.get("cliArgs")
                            == Some(&serde_json::json!([
                                "--tools",
                                "",
                                "--strict-mcp-config",
                                "--safe-mode"
                            ]));
                    let allow_managed = native_account_authorized
                        && !opts
                            .env
                            .keys()
                            .any(|key| ad::provider_auth::is_auth_variable(vendor, key))
                        && (fixed_planning_fence
                            || !opts.args.get("cliArgs").is_some_and(|args| {
                                args.as_array().is_none_or(|args| !args.is_empty())
                            }));
                    let session_id = session_id.to_owned();
                    let launch = tokio::task::spawn_blocking(move || {
                        store.prepare_with_source(
                            vendor,
                            &session_id,
                            native_source
                                .as_deref()
                                .map(crate::provider_accounts::AccountSource::Native)
                                .or_else(|| {
                                    account_source_session
                                        .as_deref()
                                        .map(crate::provider_accounts::AccountSource::Cadre)
                                }),
                            &ambient,
                            route == cadre_protocol::generated::ProviderAuthMode::Cli,
                            allow_managed,
                        )
                    })
                    .await
                    .map_err(|_| dm::AgentError::new("provider account preparation failed"))?
                    .map_err(|err| dm::AgentError::new(err.to_string()))?;
                    if launch.managed {
                        // A pinned managed account outranks a changed machine auth mode on resume.
                        env.clear();
                        opts.isolated_provider_account = true;
                    }
                    let home = launch.home.to_str().ok_or_else(|| {
                        dm::AgentError::new("provider account home is not valid Unicode")
                    })?;
                    opts.env
                        .retain(|key, _| !key.eq_ignore_ascii_case(home_key));
                    opts.env.insert(home_key.into(), home.to_owned());
                    account_launch = Some(launch);
                }
            }
            if displaces_profile(&env, &opts.env) {
                env.clear();
            }
            // The binding's own entries **over** the profile's. See the doc comment, and
            // `displaces_profile` for why "over" is all-or-nothing rather than per key.
            env.extend(opts.env);
            opts.env = env;
            // **The machine owner's progress-summaries switch, and only theirs** (#1034). Written
            // over whatever the request carried, set or removed, because each summary is a model
            // call this machine pays for: a collaborator's spawn must not turn it on, and the owner
            // turning it on applies to every session started here. Read per spawn, like the rest.
            if self.inner.vendor() == cadre_protocol::generated::Vendor::Claude {
                let key = crate::provider_settings::PROGRESS_SUMMARIES_ARG.to_string();
                if crate::provider_settings::progress_summaries(
                    providers.state_dir(),
                    cadre_protocol::generated::Vendor::Claude,
                ) {
                    opts.args.insert(key, serde_json::Value::Bool(true));
                } else {
                    opts.args.remove(&key);
                }
            }
        }
        // Plugin tools (spec 2026-10-16): the session's own `cadre` MCP server, for a session the
        // owner started locally, unless the caller already named a server `cadre` -- theirs wins.
        let mut registration = match (&self.agent_tools, &tool_session) {
            (Some(tools), Some(session_id))
                if owner_local
                    && !opts
                        .mcp_servers
                        .contains_key(crate::agent_tools::SERVER_NAME) =>
            {
                tools.register(session_id, &opts.cwd)
            }
            _ => None,
        };
        if let Some(registration) = &registration {
            opts.mcp_servers.insert(
                crate::agent_tools::SERVER_NAME.to_owned(),
                registration.config.clone(),
            );
            opts.daemon_tool_server = Some(crate::agent_tools::SERVER_NAME.to_owned());
        }
        // Computer use (`crate::computer_use`), under the plugin tools' rule: the owner's local
        // sessions only, since it drives the owner's screen, and never over a server the caller
        // named the same. Its read-only tools are listed so each driver can let them run unasked;
        // every other tool goes through the session's permission mode.
        if owner_local
            && !opts
                .mcp_servers
                .contains_key(crate::computer_use::SERVER_NAME)
        {
            // On the blocking pool: on a cold cache this runs the driver to probe it.
            let server = match &self.computer_use {
                Some(store) => {
                    let store = Arc::clone(store);
                    tokio::task::spawn_blocking(move || store.mcp_server())
                        .await
                        .ok()
                        .flatten()
                }
                None => None,
            };
            if let Some(server) = server {
                opts.mcp_servers
                    .insert(crate::computer_use::SERVER_NAME.to_owned(), server);
                opts.auto_allowed_tools.insert(
                    crate::computer_use::SERVER_NAME.to_owned(),
                    crate::computer_use::auto_allow(),
                );
                opts.replaces_vendor_computer_use = true;
            }
        }
        // Plugin skills (spec 2026-10-16 "Plugin skills and prompts"): under the tools' rule, the
        // owner's local sessions only -- a skill's instructions are written against those tools.
        if owner_local {
            opts.skills_dir = self
                .agent_tools
                .as_ref()
                .and_then(|tools| tools.skills_dir());
        }
        let (session, events) = self.inner.start(opts).await.map_err(|e| agent_error(&e))?;
        let session: Arc<dyn ad::AgentSession> = Arc::from(session);
        // Includes starts already in flight and internal probes that the session manager does not
        // own. The stream owns this watch, so an ended session cannot leave a waiting task behind.
        let watch = self.gate.as_ref().map(|gate| {
            let mut changes = gate.subscribe();
            let gate = Arc::clone(gate);
            let vendor = self.inner.vendor();
            let weak = Arc::downgrade(&session);
            ProviderWatch(tokio::spawn(async move {
                loop {
                    if gate.turned_off(vendor).is_some() {
                        if let Some(session) = weak.upgrade() {
                            // Stopping closes the stream that owns this watch. Let teardown finish
                            // even if that stream is dropped before stop() has reaped the child.
                            tokio::spawn(async move {
                                let _ = session.stop().await;
                            });
                        }
                        break;
                    }
                    if changes.changed().await.is_err() {
                        break;
                    }
                }
            }))
        });
        let account_custody =
            account_launch
                .zip(self.providers.as_ref())
                .map(|(launch, providers)| {
                    Arc::new(AccountCustody {
                        store: crate::provider_accounts::ProviderAccounts::new(
                            providers.state_dir(),
                        ),
                        launch,
                        native_id: Mutex::new(None),
                    })
                });
        if let (Some(custody), Some(native_id)) = (&account_custody, session.vendor_session_id()) {
            let custody = Arc::clone(custody);
            let bound =
                tokio::task::spawn_blocking(move || custody.observe_native(&native_id)).await;
            if let Err(error) = bound
                .map_err(|_| "provider account registration failed".to_owned())
                .and_then(|result| result.map_err(|error| error.to_string()))
            {
                let _ = session.stop().await;
                return Err(dm::AgentError::new(error));
            }
        }
        let provider_worker = self.provider_worker;
        let session_tools = registration.as_ref().map(|r| Arc::clone(&r.tools));
        let injected = registration.as_mut().and_then(|r| r.injected.take());
        let stream_session = Arc::clone(&session);
        let stream_custody = account_custody.clone();
        let vendor = events.into_stream().then(move |event| {
            let _watch = &watch;
            let session = Arc::clone(&stream_session);
            let custody = stream_custody.clone();
            async move {
                if let (Some(custody), Some(native_id)) = (custody, session.vendor_session_id()) {
                    // Claude can correct its named id in a later system/init. Claim that alias before
                    // exposing the event, so a native fork can never fall back to the ambient account.
                    if custody.claimed_native_id().as_deref() != Some(native_id.as_str()) {
                        let bound =
                            tokio::task::spawn_blocking(move || custody.observe_native(&native_id))
                                .await;
                        if let Err(error) = bound
                            .map_err(|_| "provider account registration failed".to_owned())
                            .and_then(|result| result.map_err(|error| error.to_string()))
                        {
                            let _ = session.stop().await;
                            return Err(dm::AgentError::new(error));
                        }
                    }
                }
                if provider_worker {
                    if let Some(message) = cadre_provider_host::worker_failure_message(&event) {
                        // The whole failure record, not just its sentence: `workerFailure` (the turn in
                        // flight, acknowledged or not, the resume handle, `replayed`) is what a client
                        // needs to offer recovery.
                        return Err(dm::AgentError::with_data(message, event.data));
                    }
                }
                Ok(dm::NormalizedEvent {
                    kind: event.kind,
                    data: event.data,
                    // Carried across the seam rather than re-derived: only the normalizer that read the
                    // vendor's line knows whether it had a stamp (#455).
                    occurred_at: event.occurred_at,
                })
            }
        });
        let events: dm::EventStream = match injected {
            None => Box::pin(vendor),
            Some(injected) => {
                // The tools' approvals join the vendor's events, and the registration lives exactly
                // as long as the vendor's stream: when the agent stops, the token is revoked and the
                // approvals still open are withdrawn, which ends the injected half too.
                let vendor = vendor.chain(
                    futures::stream::once(async move {
                        drop(registration);
                        None
                    })
                    .filter_map(
                        |ended: Option<Result<dm::NormalizedEvent, dm::AgentError>>| async move {
                            ended
                        },
                    ),
                );
                let injected = futures::stream::unfold(injected, |mut rx| async move {
                    rx.recv().await.map(|event| (Ok(event), rx))
                });
                Box::pin(futures::stream::select(vendor, injected))
            }
        };
        Ok(dm::StartedAgent {
            session: Arc::new(BridgedSession {
                inner: session,
                can_set_model: self.can_set_model,
                tools: session_tools,
                provider: self
                    .gate
                    .as_ref()
                    .map(|gate| (Arc::clone(gate), self.inner.vendor())),
                account_custody,
            }),
            // The manager's stream is `Result`-typed because it models an agent that can fail
            // mid-run; `cadre-adapter`'s queue carries only events and reports failure as an
            // `error`-kind event instead. So every item is `Ok` — with one exception, and only on
            // an adapter registered as a provider worker: the supervisor's failure event
            // (`cadre_provider_host::worker_failure_message`, a marker the supervisor strips from
            // the worker's own events) becomes the stream's `Err`, so the daemon finishes that
            // session as `error`. A worker that died is never a session that completed.
            events,
        })
    }
}

struct ProviderWatch(tokio::task::JoinHandle<()>);

impl Drop for ProviderWatch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct BridgedSession {
    inner: Arc<dyn ad::AgentSession>,
    can_set_model: bool,
    /// This session's plugin tools, whose approvals are answered here rather than by the vendor.
    tools: Option<Arc<crate::agent_tools::SessionTools>>,
    provider: Option<(
        Arc<crate::provider_gate::ProviderGate>,
        cadre_protocol::generated::Vendor,
    )>,
    account_custody: Option<Arc<AccountCustody>>,
}

impl BridgedSession {
    fn ensure_enabled(&self) -> Result<(), dm::AgentError> {
        match self
            .provider
            .as_ref()
            .and_then(|(gate, vendor)| gate.turned_off(*vendor))
        {
            Some(reason) => Err(dm::AgentError::new(reason)),
            None => Ok(()),
        }
    }
}

struct AccountCustody {
    store: crate::provider_accounts::ProviderAccounts,
    launch: crate::provider_accounts::AccountLaunch,
    native_id: Mutex<Option<String>>,
}

impl AccountCustody {
    fn claimed_native_id(&self) -> Option<String> {
        self.native_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn observe_native(&self, id: &str) -> std::io::Result<()> {
        if self.claimed_native_id().as_deref() != Some(id) {
            self.store.bind_native(&self.launch, id)?;
            *self
                .native_id
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(id.to_owned());
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl dm::AgentSession for BridgedSession {
    async fn send(&self, text: &str) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner.send(text).await.map_err(|e| agent_error(&e))
    }

    async fn send_pngs(&self, text: &str, images: &[&[u8]]) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner
            .send_pngs(text, images)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        decision: dm::Decision,
        scope: dm::ApprovalScope,
        by: Option<cadre_daemon::adapter::ApprovalDecider>,
    ) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        let allow = matches!(decision, dm::Decision::Allow);
        // A plugin tool's approval was raised by the daemon, not the vendor: answer it here. The
        // vendor never saw the request and would not know the id.
        if crate::agent_tools::ToolApprovals::owns(request_id) {
            let answered = self
                .tools
                .as_ref()
                .is_some_and(|tools| tools.approvals.answer(request_id, allow));
            return if answered {
                Ok(())
            } else {
                Err(dm::AgentError::new(format!(
                    "{request_id} is no longer waiting for an answer"
                )))
            };
        }
        let scope = match scope {
            dm::ApprovalScope::Once => ad::types::ApprovalScope::Once,
            dm::ApprovalScope::Session => ad::types::ApprovalScope::Session,
        };
        let by = by.map(|d| ad::types::ApprovalDecider {
            user_id: d.user_id,
            name: d.name,
        });
        self.inner
            .respond_permission(request_id, allow, scope, by.as_ref())
            .await
            .map_err(|e| agent_error(&e))
    }

    /// Convert the daemon's answer into the adapter's twin.
    ///
    /// The two structs are field-for-field identical and are deliberately kept apart: `cadre-daemon`
    /// does not depend on `cadre-adapter`, and this bridge is the one place that knows both. Same
    /// arrangement as [`dm::Decision`] and [`dm::ApprovalDecider`] above.
    ///
    /// The two `Vec`s are bound to locals rather than built inline because both structs borrow: an
    /// inline `&[…]` would be dropped at the end of the statement that created it.
    async fn answer_question(
        &self,
        request_id: &str,
        answer: &dm::QuestionAnswer<'_>,
    ) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        let option_ids: Vec<Vec<&str>> = answer
            .answers
            .iter()
            .map(|item| item.option_ids.to_vec())
            .collect();
        let items: Vec<ad::contract::QuestionAnswerItem<'_>> = answer
            .answers
            .iter()
            .zip(option_ids.iter())
            .map(|(item, option_ids)| ad::contract::QuestionAnswerItem {
                question_id: item.question_id,
                option_ids: option_ids.as_slice(),
                other: item.other,
            })
            .collect();
        let translated = ad::contract::QuestionAnswer {
            answered: answer.answered,
            answers: &items,
            notes: answer.notes,
        };
        self.inner
            .answer_question(request_id, &translated)
            .await
            .map_err(|e| agent_error(&e))
    }

    fn requires_native_account_owner(&self) -> bool {
        self.account_custody
            .as_ref()
            .is_some_and(|custody| custody.launch.managed)
    }

    fn can_compact(&self) -> bool {
        self.inner.can_compact()
    }
    fn can_read_quota(&self) -> bool {
        self.inner.can_read_quota()
    }
    async fn compact(&self) -> Result<(), dm::AgentError> {
        self.inner.compact().await.map_err(|e| agent_error(&e))
    }
    async fn compact_authorized(
        &self,
        authorized: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<(), dm::AgentError> {
        self.inner
            .compact_authorized(authorized)
            .await
            .map_err(|e| agent_error(&e))
    }
    async fn read_quota(&self) -> Result<cadre_protocol::generated::ProviderQuota, dm::AgentError> {
        let quota = self.inner.read_quota().await.map_err(|e| agent_error(&e))?;
        if let Some(custody) = &self.account_custody {
            let launch = custody.launch.clone();
            let measured = quota.clone();
            custody
                .store
                .blocking(move |store| store.record_quota(&launch, &measured))
                .await
                .map_err(|_| {
                    dm::AgentError::new(
                        "native quota was measured but its account cache could not be saved",
                    )
                })?;
        }
        Ok(quota)
    }

    /// Forwarded, so the driver's own refusal text is what the client reads.
    ///
    /// **Not defaulted away here.** Both traits default this method to a refusal, so omitting the
    /// line would compile and would answer for codex — the one driver that *can* re-query — with
    /// the sentence that says it cannot. That is the flattening the `supports` bridge below warns
    /// about, in the one place where the two defaults happen to agree.
    async fn refresh_mcp(&self) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner.refresh_mcp().await.map_err(|e| agent_error(&e))
    }

    async fn stop(&self) -> Result<(), dm::AgentError> {
        self.inner.stop().await.map_err(|e| agent_error(&e))
    }

    async fn wait_for_exit(&self) -> Result<(), dm::AgentError> {
        self.inner
            .wait_for_exit()
            .await
            .map_err(|e| agent_error(&e))
    }

    fn vendor_session_id(&self) -> Option<String> {
        if let Some(custody) = &self.account_custody {
            // Event delivery claims corrected aliases on the blocking pool before exposing them.
            return custody.claimed_native_id();
        }
        self.inner.vendor_session_id()
    }

    fn session_scoped_approvals(&self) -> bool {
        self.inner.session_scoped_approvals()
    }

    /// Forwarded to `cadre_adapter::AgentSession::supports`, which is **where the per-request
    /// answer lives** — a driver overrides `supports`, not the boolean above.
    ///
    /// Without this line the bridge would silently flatten the two traits' finer method onto the
    /// coarser one, and an ACP session's `allow_always` check would never run. `supports`'s own
    /// default reads `session_scoped_approvals()`, so a driver that has not overridden it answers
    /// exactly as before.
    fn session_scoped_approvals_for(&self, request_id: &str) -> bool {
        self.inner
            .supports(ad::contract::SessionCapability::SessionScopedApprovals { request_id })
    }

    fn can_set_model(&self) -> bool {
        self.can_set_model
    }

    /// Straight delegation, unlike `can_set_model` above.
    ///
    /// That one is answered at registration because the daemon's trait asks a session a question
    /// only the *adapter* can answer (see this module's header). This one the session really does
    /// know: it is the list that session's own agent advertised.
    fn vendor_commands_snapshot(&self) -> (Vec<cadre_protocol::generated::SlashCommand>, u64) {
        self.inner.vendor_commands_snapshot()
    }

    fn vendor_commands_revision(&self) -> u64 {
        self.inner.vendor_commands_revision()
    }

    async fn set_model(&self, model: &str) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner
            .set_model(model)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn set_permission_mode(&self, mode: &str) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner
            .set_permission_mode(mode)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn set_approvals_bypassed(&self, bypassed: bool) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner
            .set_approvals_bypassed(bypassed)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn set_effort(&self, effort: &str) -> Result<(), dm::AgentError> {
        self.ensure_enabled()?;
        self.inner
            .set_effort(effort)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, dm::AgentError> {
        self.inner.interrupt().await.map_err(|e| agent_error(&e))
    }

    /// Forwarded: both traits default to "cannot steer", so omitting these would compile and
    /// silently keep every vendor on the queue.
    fn can_steer(&self) -> bool {
        self.inner.can_steer()
    }

    async fn steer(
        &self,
        steer_id: &str,
        text: &str,
    ) -> Result<cadre_protocol::lifecycle::SteerOutcome, dm::AgentError> {
        self.ensure_enabled()?;
        self.inner
            .steer(steer_id, text)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn unsteer(&self, steer_id: &str) -> Result<bool, dm::AgentError> {
        self.inner
            .unsteer(steer_id)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn stop_all_subagents(&self) -> Result<usize, dm::AgentError> {
        self.inner
            .stop_all_subagents()
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn stop_subagent(&self, agent_id: &str) -> Result<(), dm::AgentError> {
        self.inner
            .stop_subagent(agent_id)
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn background_subagent(&self, tool_call_id: &str) -> Result<(), dm::AgentError> {
        self.inner
            .background_subagent(tool_call_id)
            .await
            .map_err(|e| agent_error(&e))
    }

    fn tail_offset(&self) -> Option<u64> {
        self.inner.tail_offset()
    }

    fn pty(&self) -> Option<Arc<dyn dm::PtyChannel>> {
        // Presence *is* the advertisement on both sides, so this must be `map` over the adapter's
        // own answer and never a `Some(_)` this bridge invents: a session that reports a terminal it
        // does not have would have the daemon write a `live_session` row naming a pid that is not a
        // PTY child, and the next daemon would refuse to resume that conversation forever.
        self.inner
            .pty()
            .map(|channel| Arc::new(BridgedPty(channel)) as Arc<dyn dm::PtyChannel>)
    }
}

/// The adapter's terminal channel, in full.
///
/// This used to be `cols`/`rows`/`pid` and nothing else, because the byte stream had nowhere to
/// go: `pty.attach` / `pty.input` / `pty.resize` were unanswered, so forwarding `on_data` would
/// have been a subscription nobody read. `cadre-daemon` now carries the ring, the bridge and
/// those three handlers, so the seam is no longer lossy and the doc comment that said it was has
/// gone with the loss.
///
/// `cadre-daemon/tests/live_terminal.rs` holds a deliberate duplicate of this type. That is not
/// an oversight: the daemon crate must not depend on the composition root, so the *shape* of this
/// seam is re-stated by the test that proves it carries bytes — and if the two ever disagree,
/// that test is what notices.
///
/// The two numeric conversions are the whole reason a bridge exists rather than one shared trait:
/// the adapter speaks `u16` because that is what a ConPTY/termios window is, and the protocol
/// speaks `i64` because that is what JSON gives. A resize whose numbers do not fit `u16` is
/// refused here rather than truncated into a window nobody asked for.
pub(crate) struct BridgedPty(Arc<dyn ad::PtyChannel>);

impl BridgedPty {
    /// Wrap an adapter channel. `pub(crate)` for [`crate::shell`], which crosses this **same** seam
    /// for a plain shell terminal: a second copy of these two numeric conversions is exactly the
    /// fork `lib.rs` warns about, and the day one of them clamped differently from the other, an
    /// agent terminal and a shell terminal would disagree about what a legal window is.
    pub(crate) fn new(channel: Arc<dyn ad::PtyChannel>) -> Self {
        Self(channel)
    }
}

impl dm::PtyChannel for BridgedPty {
    fn cols(&self) -> Option<i64> {
        Some(i64::from(self.0.cols()))
    }

    fn rows(&self) -> Option<i64> {
        Some(i64::from(self.0.rows()))
    }

    fn pid(&self) -> i64 {
        i64::from(self.0.pid())
    }

    fn on_data(&self, listener: dm::PtyDataListener) -> dm::PtySubscription {
        let subscription = self.0.on_data(Box::new(move |chunk| listener(chunk)));
        // The adapter hands back its own guard; the daemon's `PtySubscription` is a closure, so
        // the guard is *moved into* it and dropped when the daemon drops the subscription. A
        // `Mutex<Option<_>>` rather than a bare move because the closure is `Fn`, not `FnOnce`.
        let held = Mutex::new(Some(subscription));
        dm::PtySubscription::new(move || drop(held.lock().unwrap().take()))
    }

    fn write(&self, data: &[u8]) {
        self.0.write(data);
    }

    fn can_pause(&self) -> bool {
        true
    }

    fn pause(&self) -> bool {
        self.0.pause()
    }

    fn resume(&self) -> bool {
        self.0.resume()
    }

    fn resize(&self, cols: i64, rows: i64) -> bool {
        let (Ok(cols), Ok(rows)) = (u16::try_from(cols), u16::try_from(rows)) else {
            return false;
        };
        self.0.resize(cols, rows)
    }
}

/// The registry `cadre up` runs with: every adapter this build ships, probed but not started.
///
/// Construction has no side effects — no session starts, no vendor process is spawned. The `probe`
/// calls that walk `PATH` happen when something asks for an advertisement, not here.
///
/// Registration **order matters**: `AdapterRegistry::resolve_for_mode` documents that with several
/// candidates for one `(vendor, mode)`, registration order decides. `claude` before `claude-pty`
/// keeps the SDK adapter the default for `claude/sdk`, and `claude-pty` is the only `claude/pty`.
///
/// The scriptable fake goes on **last and only when asked for** — see
/// [`fake_adapter_registration`]. It registers under the id it is replacing, and `register` has
/// `Map.set` semantics, so it takes the real driver's slot rather than queueing behind it.
#[must_use]
pub fn create_adapter_registry() -> dm::AdapterRegistry {
    create_adapter_registry_with(None, None, None, None, None)
}

/// The registry the **daemon** runs with: every adapter, each holding the machine's provider store.
///
/// Split from [`create_adapter_registry`] rather than adding a parameter to it, because the great
/// majority of callers are tests with no state directory and nothing to inject — and a `None` they
/// all have to spell is a `None` that reads as an oversight at each of them. The one caller that
/// passes a store is `daemon::start_daemon`, which is the only place a state directory exists.
///
/// The scripted fake gets the store too. It ignores the environment entirely, but withholding it
/// would make the fake's spawn options differ from a real driver's in a way a harness could not
/// see, and the gate on the fake is elsewhere ([`fake_adapter_registration`]).
#[must_use]
pub fn create_adapter_registry_with(
    providers: Option<Arc<crate::providers::ProvidersStore>>,
    node_runtime: Option<Arc<crate::node_runtime::NodeRuntimeStore>>,
    gate: Option<Arc<crate::provider_gate::ProviderGate>>,
    agent_tools: Option<Arc<crate::agent_tools::AgentTools>>,
    computer_use: Option<Arc<crate::computer_use::ComputerUseStore>>,
) -> dm::AdapterRegistry {
    let mut registry = dm::AdapterRegistry::new();
    /*
      The Claude driver's Node resolver, built from the store. `node_runtime.resolve()` answers with
      the first acceptable of configured → system → managed, which is exactly the chain a plugin
      service spawn already uses — so what the Settings page shows is what this driver runs, rather
      than a second answer the driver derived for itself.
    */
    let node = node_runtime.map(|store| {
        let resolver: ad::claude_host::NodeResolver = Arc::new(move || {
            store
                .resolve()
                .node
                .map(|located| located.path)
                .ok_or_else(|| {
                    "no Node.js is available to CADRE. Install Node 22 or newer, or download one \
                     in Settings."
                        .to_string()
                })
        });
        resolver
    });
    for adapter in registrations_with(providers.clone(), node) {
        // The built-in drivers are what a provider plugin names, so they are what its switch
        // gates. The fake and the worker below are test and third-party seams, never a plugin's.
        let adapter = match &gate {
            Some(gate) => adapter.with_gate(Arc::clone(gate)),
            None => adapter,
        };
        // Plugin tools go to the built-in drivers alone, for the same reason: a provider worker is
        // third-party code, and the tools run with the owner's authority.
        let adapter = match &agent_tools {
            Some(tools) => adapter.with_agent_tools(Arc::clone(tools)),
            None => adapter,
        };
        // Computer use likewise: it drives the owner's own screen.
        let adapter = match &computer_use {
            Some(store) => adapter.with_computer_use(Arc::clone(store)),
            None => adapter,
        };
        registry.register(Arc::new(adapter));
    }
    if let Some(fake) = fake_adapter_registration() {
        registry.register(Arc::new(with_providers(fake, providers)));
    }
    if let Some(worker) = provider_worker_registration() {
        registry.register(Arc::new(worker));
    }
    registry
}

/// The supervised native provider worker, when `CADRE_PROVIDER_WORKER` names one.
///
/// # Why it is registered beside the built-in drivers and never in their place
///
/// A worker borrows a wire vendor (`CADRE_PROVIDER_WORKER_VENDOR`) because the wire `Vendor` enum is
/// closed, but it takes its **own** adapter id, and `cadre_provider_host` refuses the built-in ones.
/// So a spawn naming no adapter still resolves to the vendor's real driver, and the worker is reached
/// only by a spawn that names its id (`adapterId`). Registering nothing without the variable is what
/// keeps every existing machine exactly as it was.
///
/// # Why it gets no provider store
///
/// [`BridgedAdapter::with_providers`] injects the borrowed vendor's **credentials** into the child's
/// environment. A worker is third-party code that merely borrows the vendor's name; handing it the
/// machine owner's Anthropic or OpenAI token would be exactly the leak the spec's "credentials are
/// passed only to the selected driver" rule forbids.
///
/// `false` for `can_set_model`: whether a worker can is known only after its handshake, per session,
/// and `false` is the safe direction (see the module docs).
///
/// A misconfiguration is printed and the worker skipped — the real drivers must still come up.
#[must_use]
pub fn provider_worker_registration() -> Option<BridgedAdapter> {
    match cadre_provider_host::config::from_env() {
        Ok(None) => None,
        Ok(Some(worker)) => {
            eprintln!(
                "cadred: registering the provider worker {} as adapter {:?} (vendor {:?}). It runs \
                 with this user's authority and is reached only by a spawn naming that adapter id.",
                worker.spec().executable.display(),
                ad::AgentAdapter::id(&worker),
                ad::AgentAdapter::vendor(&worker),
            );
            Some(BridgedAdapter::new(Arc::new(worker), false).as_provider_worker())
        }
        Err(why) => {
            eprintln!("cadred: the provider worker was not registered: {why}");
            None
        }
    }
}

/// `adapter.with_providers(store)` when there is a store, and the adapter untouched when there is
/// not — the one-line join `Option::map` cannot express without moving twice.
fn with_providers(
    adapter: BridgedAdapter,
    providers: Option<Arc<crate::providers::ProvidersStore>>,
) -> BridgedAdapter {
    match providers {
        Some(store) => adapter.with_providers(store),
        None => adapter,
    }
}

/// Whether this build will honour `CADRE_FAKE_ADAPTER` at all.
///
/// # Why there are two gates and not one
///
/// The fake adapter fabricates agent output. A daemon that used one without being told to would be
/// lying to a real user — reporting an assistant turn nobody's model produced, and recording an
/// approval decision against a process that does not exist. Two things therefore have to be true
/// before one is registered:
///
/// 1. **`CADRE_FAKE_ADAPTER` names a config file.** Nothing is registered without it, and the
///    variable's name is not one anything else sets.
/// 2. **This build permits it.** `debug_assertions` (a `cargo run` / `cargo test` build) or the
///    explicit, default-off `fake-adapter` feature.
///
/// The second gate is the one worth arguing about, because the first already makes an accident
/// implausible. It is here because the two mistakes are not the same size. An env var is *ambient*
/// — inherited by every child, carried by a `launchd` plist or a systemd unit, set once in a shell
/// profile and forgotten — and the daemon it reaches is the long-lived background one a user
/// actually works in. A compile-time fence cannot be inherited: the release binary a user installs
/// has no code path to a fabricating adapter, whatever its environment says, and that is a property
/// an env-var check alone cannot offer.
///
/// It costs the harness one flag. A test driving a **release** daemon builds it with
/// `--features fake-adapter`; a test driving a debug one (`cargo run -p cadre-cli -- daemon start`)
/// needs nothing.
///
/// When the variable is set and the build refuses, the refusal is **printed and the real adapters
/// are kept**. Not a fatal error, because the user whose daemon inherited a stray variable must
/// still get a working daemon; loud, because the operator who meant it needs to know why their
/// scripted events never arrived.
///
/// # The objection to `debug_assertions`, and why it is not enough to move the line
///
/// Review raised it and it is a fair reading: `debug_assertions` is on for *every* developer
/// build, not only for tests, so the population most likely to have `CADRE_FAKE_ADAPTER` in a
/// shell profile — the people writing the harness — is also the population whose daily
/// `cargo run … up` would honour it. On that population the second gate does nothing.
///
/// It is kept anyway, because the failure it would prevent there is not the failure this gate is
/// about. A CADRE *user* runs an installed release binary, and for them the fence is absolute: no
/// environment can reach a fabricating adapter. A CADRE *developer* whose debug daemon picked up a
/// stray variable gets a banner at boot and then an agent that answers `pong` to everything —
/// obviously broken within one turn, not silently wrong for a week. Requiring the feature in debug
/// too would trade that for a worse failure in the common case: a harness that forgets the flag
/// runs its suite against whatever vendor CLI is installed, which fails for reasons that have
/// nothing to do with the code under test.
///
/// **One real limitation, stated because the banner is the mitigation above.** `cadre daemon start`
/// detaches with `stderr` on `Stdio::null()`, so a *detached* daemon's banner goes nowhere. It is
/// visible on `cadre up` (foreground) and in a harness that starts the daemon itself. Putting it in
/// `daemon.log` would need the state dir, which this function does not have.
const FAKE_ADAPTER_PERMITTED: bool = cfg!(debug_assertions) || cfg!(feature = "fake-adapter");

/// What a build should do about a `CADRE_FAKE_ADAPTER` value.
///
/// Split out from [`fake_adapter_registration`] so the gate is testable without a process-global
/// environment: a rule enforced only on a path that reads `std::env` is a rule whose tests race
/// each other.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FakeAdapterRequest {
    /// Not asked for. The overwhelmingly common case, and the only one a real user reaches.
    Absent,
    /// Asked for, by a build that may not. Carries the value, for the message.
    Refused(std::ffi::OsString),
    /// Asked for and permitted: load this config.
    Load(PathBuf),
}

/// The gate, as a function of its two inputs. An empty value counts as absent — `FOO=` is how a
/// shell unsets a variable it cannot remove, and reading it as "load the config at `""`" would turn
/// an unset into a crash.
#[must_use]
pub fn classify_fake_adapter_request(
    value: Option<&std::ffi::OsStr>,
    permitted: bool,
) -> FakeAdapterRequest {
    match value {
        None => FakeAdapterRequest::Absent,
        Some(value) if value.is_empty() => FakeAdapterRequest::Absent,
        Some(value) if !permitted => FakeAdapterRequest::Refused(value.to_os_string()),
        Some(value) => FakeAdapterRequest::Load(PathBuf::from(value)),
    }
}

/// The scriptable double, when this daemon was told to run one.
///
/// # Panics
///
/// When the variable is set, the build permits it, and the config cannot be loaded — a missing
/// file, a syntax error, an unknown key, an `EventKind` this protocol does not have. That is fatal
/// on purpose and it is the *opposite* of the refusal above: someone asked for a fake and the
/// daemon cannot give them one, so carrying on with the real drivers would run a test against
/// whatever vendor CLI happens to be installed on the machine — a suite that passes or fails for
/// reasons that have nothing to do with the code under test. The panic message carries the loader's
/// own sentence, which names the file and the mistake.
#[must_use]
pub fn fake_adapter_registration() -> Option<BridgedAdapter> {
    let requested = std::env::var_os(ad::testing::FAKE_ADAPTER_ENV);
    match classify_fake_adapter_request(requested.as_deref(), FAKE_ADAPTER_PERMITTED) {
        FakeAdapterRequest::Absent => None,
        FakeAdapterRequest::Refused(value) => {
            eprintln!(
                "cadred: {}={} was ignored — this build does not permit a fake adapter. \
                 Use a debug build, or rebuild cadred with --features fake-adapter.",
                ad::testing::FAKE_ADAPTER_ENV,
                value.to_string_lossy()
            );
            None
        }
        FakeAdapterRequest::Load(path) => match ad::testing::FakeAdapterConfig::load(&path) {
            Ok(config) => {
                let fake = ad::testing::FakeAdapter::new(config);
                eprintln!(
                    "cadred: registering the scripted fake adapter as {:?} — this daemon fabricates \
                     agent output and must not be used for real work.",
                    ad::AgentAdapter::id(&fake)
                );
                // `false`: the fake has no `set_model`, so claiming in-place model change would
                // make a T0 rebind report success and change nothing. Same reasoning as the table
                // above, and the same direction of error.
                Some(BridgedAdapter::new(Arc::new(fake), false))
            }
            Err(why) => panic!("cadred: {} is set but {why}", ad::testing::FAKE_ADAPTER_ENV),
        },
    }
}

/// The registration table, as concrete types so a test can read the flags back off it.
///
/// `create_adapter_registry` immediately erases these into `Arc<dyn AgentAdapter>`, after which the
/// `can_set_model` answer is unreachable — and a table that cannot be inspected is a table whose
/// only fence is the reader's attention.
#[must_use]
pub fn registrations() -> Vec<BridgedAdapter> {
    registrations_with(None, None)
}

/// The same table, with the machine's provider store on every entry.
///
/// Separate from [`registrations`] so `every_registered_adapter_carries_the_providers_store` can
/// read the flag back off it: `create_adapter_registry_with` erases these into
/// `Arc<dyn AgentAdapter>` immediately, after which "did this one get the store?" is unanswerable.
#[must_use]
pub fn registrations_with(
    providers: Option<Arc<crate::providers::ProvidersStore>>,
    node: Option<ad::claude_host::NodeResolver>,
) -> Vec<BridgedAdapter> {
    registrations_for(node)
        .into_iter()
        .map(|adapter| with_providers(adapter, providers.clone()))
        .collect()
}

/// The registrations, with the Claude driver's Node resolver supplied.
///
/// # Why Node arrives here rather than inside the driver
///
/// The Claude host is a Node child, so this driver needs a Node. `node_runtime` — the store that
/// knows about a configured, system or downloaded one — lives in **this** crate, and this crate
/// depends on `cadre-adapter`, so the driver cannot reach it. The resolver is injected instead,
/// exactly as `asset_studio::supervisor` takes one.
///
/// `None` falls back to a plain `PATH` walk, which is what a registry built without a daemon (a
/// unit test, a tool that only lists adapters) should get: it answers honestly for the machine it is
/// running on rather than pretending there is a store behind it.
fn registrations_for(node: Option<ad::claude_host::NodeResolver>) -> Vec<BridgedAdapter> {
    /*
      A host script that cannot be found is a **refusal at registration**, not a spawn that fails
      later. `discover_host` returning `None` means the package is not where this build expects it —
      a packaging bug — and naming that here is what keeps it from surfacing as a Claude session
      that starts and then says nothing.
    */
    let claude = match ad::claude_host::discover_host() {
        Some(script) => {
            let resolver = node.unwrap_or_else(ad::claude_host::fallback_node_resolver);
            BridgedAdapter::new(
                Arc::new(ad::claude_host::ClaudeHostAdapter::new(script, resolver)),
                sets_model(cadre_protocol::generated::Vendor::Claude),
            )
        }
        None => {
            /*
              **No host script: the Claude driver is not registered at all.** Registering one anyway
              would advertise `claude` as a spawnable vendor and then fail every spawn with a
              message about a missing file — and `probe()` would have to lie to say otherwise,
              since it has no process to check. Not registering is the honest answer, and it is the
              same shape the mirrors use for a vendor that writes no transcript: `None` is a
              statement rather than a gap.
            */
            BridgedAdapter::new(
                Arc::new(MissingClaudeHostAdapter),
                sets_model(cadre_protocol::generated::Vendor::Claude),
            )
        }
    };

    vec![
        claude,
        BridgedAdapter::new(
            Arc::new(ad::codex_app_server::CodexAppServerAdapter::new()),
            sets_model(cadre_protocol::generated::Vendor::Codex),
        ),
        BridgedAdapter::new(
            Arc::new(cadre_acp::GeminiAcpAdapter::new()),
            sets_model(cadre_protocol::generated::Vendor::Gemini),
        ),
        // `ad::pty::ClaudePtyAdapter` is **deliberately absent** — D9's Preview gate, whose other
        // half is `cadre_protocol::binding::vendor_modes`. See the module docs; the code is
        // retained and this is one line to restore.
    ]
}

/// Whether `vendor`'s driver changes model in place — the provider descriptor's `sets_model`, the
/// same flag the client's `vendorCanSetModel` reads, so the registration and the UI cannot disagree.
fn sets_model(vendor: cadre_protocol::generated::Vendor) -> bool {
    cadre_protocol::providers::descriptor(vendor)
        .capabilities
        .sets_model
}

/// The `claude` registration when this build cannot find its host script.
///
/// It exists so the vendor appears in the roster — with a **refusal** in `probe()` that names the
/// missing file — rather than vanishing, which would read to a client as "this build has no Claude
/// support" when the truth is "this install is incomplete". A spawn is refused at the same place
/// every other unavailable vendor's is.
#[derive(Debug)]
struct MissingClaudeHostAdapter;

#[async_trait::async_trait]
impl ad::AgentAdapter for MissingClaudeHostAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn vendor(&self) -> cadre_protocol::generated::Vendor {
        cadre_protocol::generated::Vendor::Claude
    }

    fn capabilities(&self) -> ad::AdapterCapabilities {
        ad::AdapterCapabilities {
            interactive_approvals: true,
            mode: None,
        }
    }

    fn probe(&self) -> Option<ad::AdapterAvailability> {
        Some(ad::AdapterAvailability::Unavailable {
            reason: missing_claude_host_reason(),
        })
    }

    fn executable(&self) -> Option<Result<String, String>> {
        Some(ad::claude::executable::resolve_claude_executable(
            &ad::path_search::PathSearchDeps::host(),
            ad::claude_host::CLAUDE_SPAWN,
        ))
    }

    async fn start(
        &self,
        _opts: ad::SpawnOptions,
    ) -> Result<(Box<dyn ad::AgentSession>, ad::Events), ad::AdapterError> {
        Err(ad::AdapterError::Unavailable(missing_claude_host_reason()))
    }
}

/// The sentence a client shows under "Claude unavailable" (#1366), so it names **what** is missing
/// and **both** fixes in terms a person who installed the app can act on. Every official installer
/// ships the host now, so the first fix is the ordinary one; the variable is for a hand-built or
/// relocated install.
fn missing_claude_host_reason() -> String {
    format!(
        "the Claude host script was not found (claude-host/host.mjs), so Claude cannot start. \
         Reinstall Gear Cadre from an official installer, which ships it, or set {} to the \
         script's path and restart the engine",
        ad::claude_host::HOST_ENV
    )
}

/// The two read-only transcript mirrors, for [`crate::mirror`].
///
/// Deliberately **not** in [`create_adapter_registry`], exactly as in `host.ts`: a tail adapter is
/// not something `session.spawn` may select. It is handed to discovery, which builds a tailer for a
/// transcript it found. Registering it would make `--adapter claude-tail` a spawnable mode and let
/// a client ask CADRE to "run" a file.
/// `None` for a vendor that writes no transcript to tail — which is a **statement**, not a gap.
///
/// Passive mirroring works by reading a file the vendor wrote for its own resume feature. An ACP
/// agent need not write one, so there is nothing to tail and nothing to discover; that is the
/// argument D12 rests on, and returning `None` is where it becomes code rather than prose. An
/// `Option` rather than a panic because "this vendor has no mirror" is an ordinary fact about the
/// product, and a caller that has to handle it is a caller that cannot forget it.
///
/// **Which mirror a vendor has is the provider descriptor's answer** (its enabled `mirror` driver,
/// `cadre_protocol::providers`), and [`compiled_mirror`] maps that driver id to the compiled adapter
/// that implements it. The two halves are split on purpose: the descriptor is data a future provider
/// package also supplies, while the id → implementation map is where this build's compiled drivers
/// live. A Stage 6 worker-backed provider plugs in at `compiled_mirror`'s fallthrough — an id with no
/// compiled implementation is where a supervised worker would be looked up instead.
///
/// **Not yet for mirrors.** The worker protocol (`cadre-provider-ipc` v1) carries live session
/// operations only — start, send, interrupt, approvals, stop, resume — and no transcript discovery
/// or tailing, so there is no worker a mirror id could fall through to today. The *session* half of
/// that seam is the registry's adapter-id lookup: [`provider_worker_registration`] registers a
/// worker under its own id, and `session.spawn` reaches it by naming that id.
#[must_use]
pub fn tail_adapter(
    vendor: cadre_protocol::generated::Vendor,
) -> Option<Arc<dyn ad::AgentAdapter>> {
    cadre_protocol::providers::descriptor(vendor)
        .mirror_driver()
        .and_then(compiled_mirror)
}

/// The compiled adapter behind a mirror driver id, or `None` for an id this build has no compiled
/// implementation of.
fn compiled_mirror(driver_id: &str) -> Option<Arc<dyn ad::AgentAdapter>> {
    match driver_id {
        "claude-tail" => Some(Arc::new(ad::claude_tail::ClaudeTailAdapter)),
        "codex-tail" => Some(Arc::new(ad::codex_tail::CodexTailAdapter)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{SessionMode, Vendor};

    /// A provider worker's failure reaches the daemon's stream as an `Err` that still carries the
    /// supervisor's structured record. Flattened to its sentence, a client could no longer tell
    /// which turn was in flight, whether the worker had accepted it, or how to resume it.
    #[tokio::test]
    async fn a_provider_worker_failure_keeps_its_structured_record_across_the_bridge() {
        use dm::AgentAdapter as _;
        use futures::StreamExt as _;
        let failure = serde_json::json!({
            "message": "The provider worker failed: it exited.",
            cadre_provider_host::WORKER_FAILURE_KEY: {
                "cause": "exited",
                "turnInFlight": { "turnId": "s/turn-1", "acknowledged": true },
                "recovery": "resume",
                "resumeHandle": "echo-v1:s",
                "replayed": false,
            },
        });
        let fake = ad::testing::fake::FakeAdapter::new(ad::testing::fake::FakeAdapterConfig {
            scripted: vec![ad::testing::fake::ScriptedEvent {
                kind: cadre_protocol::generated::EventKind::Error,
                data: failure.clone(),
            }],
            ..Default::default()
        });
        let bridged = BridgedAdapter::new(Arc::new(fake), false).as_provider_worker();
        let started = bridged
            .start(dm::SpawnOptions::default())
            .await
            .expect("start");
        let mut events = started.events;
        let err = loop {
            match events.next().await.expect("the failure before the end") {
                Ok(_) => continue,
                Err(err) => break err,
            }
        };
        assert_eq!(err.to_string(), "The provider worker failed: it exited.");
        assert_eq!(err.event_data(), failure);
    }

    /// The provider descriptor (`cadre_protocol::providers`) is a hand-written table of facts the
    /// compiled drivers own: their adapter ids, their `CADRE_*_PATH` variables, and the CLI build
    /// their wire contract was recorded against. `cadre-protocol` cannot depend on the drivers, so
    /// this is where the two are held together — a renamed adapter id or a re-recorded contract that
    /// is not also a descriptor edit fails here.
    #[test]
    fn the_provider_descriptors_name_the_compiled_drivers() {
        use cadre_protocol::providers::descriptor;
        let registry = create_adapter_registry();
        for vendor in cadre_protocol::binding::VENDORS {
            let d = descriptor(vendor);
            let default = registry.resolve(vendor, None).expect("a default driver");
            assert_eq!(default.id(), d.default_driver());
            assert_eq!(
                tail_adapter(vendor).map(|adapter| adapter.id()),
                d.mirror_driver()
            );
            assert_eq!(crate::executables::override_env(vendor), d.env_var);
        }
        let recorded = |line: &str| ad::version::Version::find_in(line).map(|v| v.to_string());
        assert_eq!(
            descriptor(Vendor::Claude).cli_minimum.map(str::to_owned),
            recorded(ad::claude::wire::RECORDED_AGAINST)
        );
        assert_eq!(
            descriptor(Vendor::Codex).cli_minimum.map(str::to_owned),
            recorded(ad::codex_app_server::contract::RECORDED_AGAINST)
        );
    }

    #[test]
    fn missing_claude_host_still_reports_the_installed_executable() {
        use ad::AgentAdapter;
        let adapter = MissingClaudeHostAdapter;
        assert_eq!(
            adapter.executable(),
            Some(ad::claude::executable::resolve_claude_executable(
                &ad::path_search::PathSearchDeps::host(),
                ad::claude_host::CLAUDE_SPAWN,
            ))
        );
        assert!(
            matches!(adapter.probe(), Some(ad::AdapterAvailability::Unavailable { reason })
            if reason.contains("Claude host script was not found"))
        );
    }

    /// #1366: the client shows this sentence under "Claude unavailable", so it has to say what is
    /// missing and both ways to fix it, in words a person who installed the app can act on. The
    /// phrase `Claude host script was not found` is also what `scripts/smoke-packaged.mjs` matches
    /// to fail a release that lost the host, so it must stay contiguous.
    #[test]
    fn missing_claude_host_reason_names_the_file_and_both_fixes() {
        use ad::AgentAdapter;
        let reason = missing_claude_host_reason();
        assert!(
            reason.contains("Claude host script was not found"),
            "{reason}"
        );
        assert!(reason.contains("claude-host/host.mjs"), "{reason}");
        assert!(reason.contains("Reinstall"), "{reason}");
        assert!(reason.contains(ad::claude_host::HOST_ENV), "{reason}");
        let refused =
            futures::executor::block_on(MissingClaudeHostAdapter.start(Default::default()));
        assert!(
            matches!(&refused, Err(ad::AdapterError::Unavailable(sent)) if *sent == reason),
            "a spawn is refused with the same sentence the roster shows"
        );
    }

    /// An adapter that starts nothing and remembers what it was asked to start with.
    #[derive(Debug, Default)]
    struct RecordingAdapter {
        starts: Mutex<Vec<ad::SpawnOptions>>,
        keep_events: bool,
        native_ids: Mutex<Vec<Arc<Mutex<Option<String>>>>>,
        sinks: Mutex<Vec<ad::queue::EventSink>>,
    }

    #[async_trait::async_trait]
    impl ad::AgentAdapter for RecordingAdapter {
        fn id(&self) -> &'static str {
            "recording"
        }

        fn vendor(&self) -> Vendor {
            Vendor::Claude
        }

        fn capabilities(&self) -> ad::types::AdapterCapabilities {
            ad::types::AdapterCapabilities {
                interactive_approvals: false,
                mode: None,
            }
        }

        async fn start(
            &self,
            opts: ad::SpawnOptions,
        ) -> Result<(Box<dyn ad::AgentSession>, ad::Events), ad::AdapterError> {
            let native_id = opts
                .arg_str("sessionId")
                .or_else(|| opts.arg_str("resume"))
                .map(str::to_owned);
            let native_id = Arc::new(Mutex::new(native_id));
            self.native_ids.lock().unwrap().push(Arc::clone(&native_id));
            self.starts.lock().unwrap().push(opts);
            let (sink, events) = ad::queue::channel();
            if self.keep_events {
                self.sinks.lock().unwrap().push(sink);
            }
            Ok((
                Box::new(RecordingSession {
                    native_id,
                    ..Default::default()
                }),
                events,
            ))
        }
    }

    /// Plugin tools reach only a session the owner started locally, as a `cadre` server the daemon
    /// gates itself; a collaborator's session gets none, and a server a caller named `cadre` is
    /// theirs and is left alone -- without the "already gated" mark that would let it skip approval.
    #[tokio::test]
    async fn only_the_owners_sessions_are_given_the_tool_server() {
        let tools = Arc::new(crate::agent_tools::AgentTools::new("m-1"));
        tools.start().await.expect("bind");
        let recording = Arc::new(RecordingAdapter::default());
        let adapter =
            BridgedAdapter::new(Arc::clone(&recording) as Arc<dyn ad::AgentAdapter>, false)
                .with_agent_tools(Arc::clone(&tools));
        let spawn = |owner_local: bool, own: Option<cadre_protocol::generated::McpServerConfig>| {
            dm::SpawnOptions {
                cwd: "/work".into(),
                session_id: Some("s-1".into()),
                owner_local,
                mcp_servers: own
                    .into_iter()
                    .map(|config| ("cadre".to_owned(), config))
                    .collect(),
                ..dm::SpawnOptions::default()
            }
        };
        let _owner = dm::AgentAdapter::start(&adapter, spawn(true, None))
            .await
            .expect("start");
        let _collaborator = dm::AgentAdapter::start(&adapter, spawn(false, None))
            .await
            .expect("start");
        let theirs = cadre_protocol::generated::McpServerConfig::Stdio(
            cadre_protocol::generated::McpServerConfigStdio {
                r#type: None,
                command: "their-cadre".into(),
                args: None,
                env: None,
            },
        );
        let _named = dm::AgentAdapter::start(&adapter, spawn(true, Some(theirs.clone())))
            .await
            .expect("start");
        let starts = recording.starts.lock().unwrap();
        // The owner's session: CADRE's server, marked as gated by the daemon.
        let cadre_protocol::generated::McpServerConfig::SseHttp(server) =
            &starts[0].mcp_servers["cadre"]
        else {
            panic!("an http server: {:?}", starts[0].mcp_servers);
        };
        assert!(
            server.url.starts_with("http://127.0.0.1:"),
            "{}",
            server.url
        );
        assert_eq!(starts[0].daemon_tool_server.as_deref(), Some("cadre"));
        // A collaborator's session: no server, nothing marked.
        assert!(starts[1].mcp_servers.is_empty());
        assert_eq!(starts[1].daemon_tool_server, None);
        // The caller's own `cadre`: kept as they gave it, and not marked as gated.
        assert_eq!(starts[2].mcp_servers["cadre"], theirs);
        assert_eq!(starts[2].daemon_tool_server, None);
    }

    /// Computer use follows the tools' rule: the owner's local session gets the `cua`
    /// server, its read-only tools and the vendor's own computer use switched off; a collaborator's
    /// session, a session whose caller named its own `cua`, and a machine whose owner
    /// switched it off get none of it.
    #[tokio::test]
    async fn only_the_owners_sessions_are_given_computer_use() {
        let dir = std::env::temp_dir().join(format!(
            "cadre-adapters-computer-use-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        let store = crate::computer_use::test_store_with_driver(&dir);
        let recording = Arc::new(RecordingAdapter::default());
        let adapter =
            BridgedAdapter::new(Arc::clone(&recording) as Arc<dyn ad::AgentAdapter>, false)
                .with_computer_use(Arc::clone(&store));
        let spawn = |owner_local: bool, own: bool| dm::SpawnOptions {
            cwd: "/work".into(),
            session_id: Some("s-1".into()),
            owner_local,
            mcp_servers: own
                .then(|| {
                    (
                        "cua".to_owned(),
                        cadre_protocol::generated::McpServerConfig::Stdio(
                            cadre_protocol::generated::McpServerConfigStdio {
                                r#type: None,
                                command: "theirs".into(),
                                args: None,
                                env: None,
                            },
                        ),
                    )
                })
                .into_iter()
                .collect(),
            ..dm::SpawnOptions::default()
        };
        for (owner_local, own) in [(true, false), (false, false), (true, true)] {
            let _session = dm::AgentAdapter::start(&adapter, spawn(owner_local, own))
                .await
                .expect("start");
        }
        store.write_enabled(false).unwrap();
        let _off = dm::AgentAdapter::start(&adapter, spawn(true, false))
            .await
            .expect("start");

        let starts = recording.starts.lock().unwrap();
        let cadre_protocol::generated::McpServerConfig::Stdio(server) =
            &starts[0].mcp_servers["cua"]
        else {
            panic!("a stdio server: {:?}", starts[0].mcp_servers);
        };
        assert_eq!(server.args, Some(vec!["mcp".to_string()]));
        let allow = &starts[0].auto_allowed_tools["cua"];
        assert!(allow.allows("get_window_state", &serde_json::json!({ "pid": 1 })));
        assert!(!allow.allows(
            "get_window_state",
            &serde_json::json!({ "screenshot_out_file": "/etc/x" })
        ));
        assert!(!allow.allows("click", &serde_json::json!({})));
        assert!(starts[0].replaces_vendor_computer_use);
        for (i, why) in [
            (1, "a collaborator"),
            (2, "their own server"),
            (3, "switched off"),
        ] {
            assert!(starts[i].auto_allowed_tools.is_empty(), "{why}");
            assert!(!starts[i].replaces_vendor_computer_use, "{why}");
        }
        assert!(starts[1].mcp_servers.is_empty());
        let cadre_protocol::generated::McpServerConfig::Stdio(theirs) =
            &starts[2].mcp_servers["cua"]
        else {
            panic!("theirs is kept");
        };
        assert_eq!(theirs.command, "theirs");
        assert!(starts[3].mcp_servers.is_empty());
    }

    /// Plugin skills follow the tools' rule: the owner's local session is handed the directory,
    /// holding only the skills that passed; a collaborator's session is handed none.
    #[tokio::test]
    async fn only_the_owners_sessions_are_given_plugin_skills() {
        let plugins = crate::agent_skills::tests::plugins();
        let tools = Arc::new(crate::agent_tools::AgentTools::new("m-1"));
        tools.set_plugins(&plugins.shared);
        tools.start().await.expect("bind");
        let recording = Arc::new(RecordingAdapter::default());
        let adapter =
            BridgedAdapter::new(Arc::clone(&recording) as Arc<dyn ad::AgentAdapter>, false)
                .with_agent_tools(Arc::clone(&tools));
        for owner_local in [true, false] {
            let _session = dm::AgentAdapter::start(
                &adapter,
                dm::SpawnOptions {
                    cwd: "/work".into(),
                    session_id: Some("s-1".into()),
                    owner_local,
                    ..dm::SpawnOptions::default()
                },
            )
            .await
            .expect("start");
        }
        let starts = recording.starts.lock().unwrap();
        let dir = starts[0]
            .skills_dir
            .as_ref()
            .expect("the owner's session was given skills");
        assert!(dir.starts_with(plugins.state.join("agent-skills")));
        assert!(dir.join("skills/acme-demo-art/SKILL.md").is_file());
        assert!(!dir.join("skills/acme-broken-art").exists());
        assert_eq!(
            starts[1].skills_dir, None,
            "a collaborator's session was given skills"
        );
    }

    /// The session's stream ends when the agent's does, tools or not. The tools' approvals are merged
    /// into it, and the channel they arrive on must close with the agent: left open, it would keep
    /// the session's stream -- and so the session -- running after its agent exited.
    #[tokio::test]
    async fn a_session_with_tools_ends_when_its_agent_does() {
        use futures::StreamExt as _;
        let tools = Arc::new(crate::agent_tools::AgentTools::new("m-1"));
        tools.start().await.expect("bind");
        let recording = Arc::new(RecordingAdapter::default());
        let adapter =
            BridgedAdapter::new(Arc::clone(&recording) as Arc<dyn ad::AgentAdapter>, false)
                .with_agent_tools(Arc::clone(&tools));
        let started = dm::AgentAdapter::start(
            &adapter,
            dm::SpawnOptions {
                cwd: "/work".into(),
                session_id: Some("s-1".into()),
                owner_local: true,
                ..dm::SpawnOptions::default()
            },
        )
        .await
        .expect("start");
        assert!(
            !recording.starts.lock().unwrap()[0].mcp_servers.is_empty(),
            "the session was given its tool server"
        );
        // `RecordingAdapter`'s own stream ends at once, so the merged one must too.
        let drained = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            started.events.collect::<Vec<_>>(),
        )
        .await;
        assert!(drained.is_ok(), "the session's stream outlived its agent");
        let _keep = started.session;
    }

    fn store_with_active_profile(
        name: &str,
        base_url: &str,
        token: &str,
    ) -> crate::providers::ProvidersStore {
        let dir =
            std::env::temp_dir().join(format!("cadred-adapters-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let store =
            crate::providers::ProvidersStore::with_home(dir.join("state"), dir.join("home"));
        store
            .set(
                Vendor::Claude,
                &cadre_protocol::generated::ProviderAuthMode::Profile,
                Some("p1"),
                &[cadre_protocol::generated::ProviderProfileInput {
                    id: "p1".to_string(),
                    name: "Proxy".to_string(),
                    base_url: Some(base_url.to_string()),
                    token: Some(token.to_string()),
                    models: Vec::new(),
                }],
                // Unconditional: there is nothing on this machine to race with.
                None,
            )
            .expect("write");
        store
    }

    /// A store over the same state directory, with a machine default configured for claude.
    fn store_with_default_model(name: &str, model: &str) -> crate::providers::ProvidersStore {
        let dir =
            std::env::temp_dir().join(format!("cadred-adapters-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let state = dir.join("state");
        crate::models::ModelsStore::new(&state)
            .set(
                Vendor::Claude,
                &[],
                &crate::paths::DefaultModelWrite::Set(model.to_string()),
                None,
            )
            .expect("write the default");
        crate::providers::ProvidersStore::with_home(state, dir.join("home"))
    }

    /// **The substitution half of `MachineModelDefault`.**
    ///
    /// A picker sitting on `default` sends no `model` key at all, which has always meant "let the
    /// agent use whatever it is configured for". This is the machine saying what that is — and it
    /// is asserted at this seam because this is the one funnel every spawn on the machine passes
    /// through, whichever client (or `cadre run`) started it.
    #[tokio::test]
    async fn a_spawn_that_names_no_model_gets_the_machines_default() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_default_model("default-applied", "claude-sonnet-5");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(seen[0].model.as_deref(), Some("claude-sonnet-5"));
    }

    #[tokio::test]
    async fn a_profile_id_never_reaches_an_adapter_without_a_provider_store() {
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false);
        let mut opts = dm::SpawnOptions::default();
        opts.args
            .insert("profileId".into(), serde_json::json!("claude-work"));

        dm::AgentAdapter::start(&bridged, opts)
            .await
            .expect("started");

        assert!(!inner.starts.lock().unwrap()[0]
            .args
            .contains_key("profileId"));
    }

    /// #1034: the owner's progress-summaries switch reaches every Claude spawn, and a request
    /// cannot turn it on by itself — the machine pays for each summary.
    #[tokio::test]
    async fn progress_summaries_follow_the_machine_switch_whatever_the_request_says() {
        let store = store_with_default_model("progress-summaries", "claude-sonnet-5");
        let state = store.state_dir().to_path_buf();
        let bridged_with = |store: crate::providers::ProvidersStore| {
            let inner = Arc::new(RecordingAdapter::default());
            let bridged =
                BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
                    .with_providers(Arc::new(store));
            (inner, bridged)
        };
        let asking = || {
            let mut opts = dm::SpawnOptions::default();
            opts.args
                .insert("agentProgressSummaries".into(), serde_json::json!(true));
            opts
        };

        // Off: a request that asks is overruled.
        let (inner, bridged) = bridged_with(store);
        dm::AgentAdapter::start(&bridged, asking())
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert!(
            !seen[0].args.contains_key("agentProgressSummaries"),
            "{:?}",
            seen[0].args
        );

        // On: every spawn gets it.
        crate::provider_settings::write_progress_summaries(&state, Vendor::Claude, true).unwrap();
        let (inner, bridged) = bridged_with(crate::providers::ProvidersStore::new(&state));
        dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(
            seen[0].args.get("agentProgressSummaries"),
            Some(&serde_json::json!(true))
        );
    }

    /// **An explicit pick always wins.** A machine default that could override one would be a
    /// setting nobody could get out of, and it would silently move a session somebody pinned.
    #[tokio::test]
    async fn a_pinned_model_is_never_replaced_by_the_machines_default() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_default_model("default-outranked", "claude-sonnet-5");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        let opts = dm::SpawnOptions {
            model: Some("claude-haiku-4-5".to_string()),
            ..Default::default()
        };
        dm::AgentAdapter::start(&bridged, opts)
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(seen[0].model.as_deref(), Some("claude-haiku-4-5"));
    }

    /// A machine with nothing configured spawns byte-identically to one built before the setting.
    #[tokio::test]
    async fn no_default_configured_leaves_the_spawn_exactly_as_it_was() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_active_profile("default-absent", "http://10.0.0.1:18789", "sk-live");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(
            seen[0].model, None,
            "a model was invented for a machine that configured none"
        );
    }

    /// **The gap #408 left: storing a profile and acting on it are two things.**
    ///
    /// The credential reaches the vendor child's environment and nothing else. Asserted at this
    /// seam because this is where it is added — one layer below `cadre-daemon`, so the daemon's
    /// recorded binding (and therefore every summary, relay frame and archive entry derived from
    /// it) never sees it.
    #[tokio::test]
    async fn a_profile_reaches_the_vendor_childs_environment() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_active_profile("inject", "http://10.0.0.1:18789", "sk-live");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(seen.len(), 1);
        assert_eq!(
            seen[0].env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("http://10.0.0.1:18789")
        );
        assert_eq!(
            seen[0].env.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str),
            Some("sk-live")
        );
    }

    #[tokio::test]
    async fn managed_accounts_are_pinned_through_the_real_bridge_and_reject_auth_overrides() {
        let dir = tempfile::tempdir().expect("scratch");
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let a = accounts.create(Vendor::Claude, "Work").expect("A");
        let b = accounts.create(Vendor::Claude, "Personal").expect("B");
        accounts
            .select(Vendor::Claude, Some(&a.id))
            .expect("select A");
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)));
        let request = |id: &str, source: Option<&str>| {
            let mut opts = dm::SpawnOptions {
                session_id: Some(id.into()),
                owner_local: true,
                native_account_authorized: true,
                ..Default::default()
            };
            opts.args.insert(
                "sessionId".into(),
                serde_json::json!(format!("native-{id}")),
            );
            if let Some(source) = source {
                opts.args.insert("resume".into(), serde_json::json!(source));
            }
            opts
        };
        dm::AgentAdapter::start(&bridged, request("first", None))
            .await
            .expect("A launch");
        accounts
            .select(Vendor::Claude, Some(&b.id))
            .expect("select B");
        dm::AgentAdapter::start(&bridged, request("second", None))
            .await
            .expect("B launch");
        dm::AgentAdapter::start(&bridged, request("fork", Some("native-first")))
            .await
            .expect("A fork");
        dm::AgentAdapter::start(&bridged, request("first", Some("native-first")))
            .await
            .expect("A resume");
        let mut seeded = request("first-prompt-rewind", None);
        seeded.provider_account_source = Some("first".into());
        dm::AgentAdapter::start(&bridged, seeded)
            .await
            .expect("A zero-context continuation");
        let seen = inner.starts.lock().unwrap().clone();
        assert!(seen.iter().all(|opts| opts.isolated_provider_account));
        assert!(std::path::Path::new(&seen[0].env["CLAUDE_CONFIG_DIR"]).ends_with(&a.id));
        assert!(std::path::Path::new(&seen[1].env["CLAUDE_CONFIG_DIR"]).ends_with(&b.id));
        assert_eq!(
            seen[2].env["CLAUDE_CONFIG_DIR"],
            seen[0].env["CLAUDE_CONFIG_DIR"]
        );
        assert_eq!(
            seen[3].env["CLAUDE_CONFIG_DIR"],
            seen[0].env["CLAUDE_CONFIG_DIR"]
        );
        assert_eq!(
            seen[4].env["CLAUDE_CONFIG_DIR"],
            seen[0].env["CLAUDE_CONFIG_DIR"]
        );
        assert!(!seen[4].args.contains_key("resume"));
        for key in [
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "Claude_Config_Dir",
        ] {
            let mut opts = request(&format!("bad-{key}"), None);
            opts.env.insert(key.into(), "synthetic-override".into());
            assert!(dm::AgentAdapter::start(&bridged, opts).await.is_err());
        }
        let mut cli_override = request("bad-cli", None);
        cli_override
            .args
            .insert("cliArgs".into(), serde_json::json!(["--settings", "{}"]));
        assert!(dm::AgentAdapter::start(&bridged, cli_override)
            .await
            .is_err());
        let mut untrusted = request("untrusted", Some("native-first"));
        untrusted.owner_local = false;
        untrusted.native_account_authorized = false;
        assert!(dm::AgentAdapter::start(&bridged, untrusted).await.is_err());
        assert_eq!(
            inner.starts.lock().unwrap().len(),
            5,
            "refused requests reached the vendor"
        );
        accounts.select(Vendor::Claude, None).unwrap();
        dm::AgentAdapter::start(&bridged, request("ambient-new", None))
            .await
            .unwrap();
        accounts.select(Vendor::Claude, Some(&b.id)).unwrap();
        accounts.retire(Vendor::Claude, &b.id).unwrap();
        dm::AgentAdapter::start(&bridged, request("after-retire", None))
            .await
            .unwrap();
        dm::AgentAdapter::start(&bridged, request("second", Some("native-second")))
            .await
            .unwrap();
        let seen = inner.starts.lock().unwrap();
        assert!(!seen[5].isolated_provider_account && !seen[6].isolated_provider_account);
        assert_ne!(
            seen[5].env["CLAUDE_CONFIG_DIR"],
            seen[0].env["CLAUDE_CONFIG_DIR"]
        );
        assert_ne!(
            seen[5].env["CLAUDE_CONFIG_DIR"],
            seen[1].env["CLAUDE_CONFIG_DIR"]
        );
        assert_eq!(
            seen[5].env["CLAUDE_CONFIG_DIR"],
            seen[6].env["CLAUDE_CONFIG_DIR"]
        );
        assert_eq!(
            seen[7].env["CLAUDE_CONFIG_DIR"],
            seen[1].env["CLAUDE_CONFIG_DIR"]
        );
    }

    #[tokio::test]
    async fn quota_bridge_preserves_the_pinned_accounts_cache_after_a_native_failure() {
        let dir = tempfile::tempdir().unwrap();
        let accounts = crate::provider_accounts::ProviderAccounts::new(dir.path().join("state"));
        let a = accounts.create(Vendor::Codex, "A").unwrap();
        let b = accounts.create(Vendor::Codex, "B").unwrap();
        accounts.select(Vendor::Codex, Some(&a.id)).unwrap();
        let launch = accounts
            .prepare(Vendor::Codex, "quota-a", None, dir.path(), true, true)
            .unwrap();
        accounts.select(Vendor::Codex, Some(&b.id)).unwrap();
        let quota = serde_json::from_value(serde_json::json!({ "measuredAt": "2026-11-06T00:00:00Z", "available": true, "windows": [{ "id": "weekly", "usedPercent": 95 }] })).unwrap();
        let inner = Arc::new(RecordingSession::default());
        *inner.quota.lock().unwrap() = Some(Ok(quota));
        let session = BridgedSession {
            inner: inner.clone(),
            can_set_model: false,
            tools: None,
            provider: None,
            account_custody: Some(Arc::new(AccountCustody {
                store: accounts.clone(),
                launch,
                native_id: Mutex::new(None),
            })),
        };
        let measured = dm::AgentSession::read_quota(&session).await.unwrap();
        assert_eq!(
            accounts.quota(Vendor::Codex, &a.id).unwrap().as_ref(),
            Some(&measured)
        );
        assert!(accounts.quota(Vendor::Codex, &b.id).unwrap().is_none());
        *inner.quota.lock().unwrap() = Some(Err("native RPC failed".into()));
        assert!(dm::AgentSession::read_quota(&session).await.is_err());
        assert_eq!(
            accounts.quota(Vendor::Codex, &a.id).unwrap().as_ref(),
            Some(&measured)
        );
        assert!(accounts.quota(Vendor::Codex, &b.id).unwrap().is_none());
    }

    #[tokio::test]
    async fn account_controls_trusted_planning_preserves_managed_custody_and_fixed_cli_fence() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let account = accounts.create(Vendor::Claude, "Planner").unwrap();
        accounts.select(Vendor::Claude, Some(&account.id)).unwrap();
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)));
        let plan = |id: &str| dm::SpawnOptions {
            session_id: Some(id.into()),
            native_account_authorized: true,
            tool_free_planning: true,
            permission_mode: Some("plan".into()),
            args: std::collections::BTreeMap::from([
                ("noTools".into(), serde_json::json!(true)),
                ("persistSession".into(), serde_json::json!(false)),
                (
                    "cliArgs".into(),
                    serde_json::json!(["--tools", "", "--strict-mcp-config", "--safe-mode"]),
                ),
            ]),
            ..Default::default()
        };
        dm::AgentAdapter::start(&bridged, plan("internal-plan"))
            .await
            .expect("trusted plan must keep the selected account and no-tools fence");
        {
            let seen = inner.starts.lock().unwrap();
            assert!(seen[0].isolated_provider_account);
            assert!(seen[0].env["CLAUDE_CONFIG_DIR"].ends_with(&account.id));
            assert_eq!(seen[0].args["cliArgs"], plan("unused").args["cliArgs"]);
        }
        let mut forged = plan("wire-like-plan");
        forged.tool_free_planning = false;
        assert!(dm::AgentAdapter::start(&bridged, forged).await.is_err());
        let mut changed = plan("changed-plan");
        changed
            .args
            .insert("cliArgs".into(), serde_json::json!(["--settings", "{}"]));
        assert!(dm::AgentAdapter::start(&bridged, changed).await.is_err());
        assert_eq!(inner.starts.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn account_controls_quota_cache_failure_is_a_failed_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let account = accounts.create(Vendor::Codex, "Work").unwrap();
        accounts.select(Vendor::Codex, Some(&account.id)).unwrap();
        let launch = accounts
            .prepare(Vendor::Codex, "quota", None, dir.path(), true, true)
            .unwrap();
        std::fs::write(state.join("provider-accounts/quota"), "blocked").unwrap();
        let inner = Arc::new(RecordingSession::default());
        *inner.quota.lock().unwrap() = Some(Ok(serde_json::from_value(serde_json::json!({
            "measuredAt": "2026-11-06T00:00:00Z", "available": true, "windows": []
        }))
        .unwrap()));
        let session = BridgedSession {
            inner,
            can_set_model: false,
            tools: None,
            provider: None,
            account_custody: Some(Arc::new(AccountCustody {
                store: accounts,
                launch,
                native_id: Mutex::new(None),
            })),
        };
        assert!(
            dm::AgentSession::read_quota(&session).await.is_err(),
            "unsaved account quota must not report success"
        );
    }

    #[tokio::test]
    async fn corrected_native_identity_is_bound_before_an_event_or_session_id_is_exposed() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let a = accounts.create(Vendor::Claude, "A").unwrap();
        let b = accounts.create(Vendor::Claude, "B").unwrap();
        accounts.select(Vendor::Claude, Some(&a.id)).unwrap();
        let inner = Arc::new(RecordingAdapter {
            keep_events: true,
            ..Default::default()
        });
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)));
        let mut started = dm::AgentAdapter::start(
            &bridged,
            dm::SpawnOptions {
                session_id: Some("late-native-session".into()),
                owner_local: true,
                native_account_authorized: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        accounts.select(Vendor::Claude, Some(&b.id)).unwrap();
        *inner.native_ids.lock().unwrap()[0].lock().unwrap() = Some("corrected-native-id".into());
        inner.sinks.lock().unwrap()[0].emit(
            cadre_protocol::generated::EventKind::Status,
            serde_json::json!({"status":"ready"}),
        );
        use futures::StreamExt as _;
        started.events.next().await.unwrap().unwrap();
        let pinned = accounts
            .transcript_home(Vendor::Claude, None, Some("corrected-native-id"))
            .unwrap()
            .unwrap();
        assert!(pinned.ends_with(&a.id));
        *inner.native_ids.lock().unwrap()[0].lock().unwrap() = Some("another-native-id".into());
        assert_eq!(
            started.session.vendor_session_id().as_deref(),
            Some("corrected-native-id"),
            "a synchronous accessor must return only an already-claimed alias"
        );
        inner.sinks.lock().unwrap()[0].emit(
            cadre_protocol::generated::EventKind::Status,
            serde_json::json!({"status":"ready"}),
        );
        started.events.next().await.unwrap().unwrap();
        assert_eq!(
            started.session.vendor_session_id().as_deref(),
            Some("another-native-id")
        );
        assert_eq!(
            accounts
                .transcript_home(Vendor::Claude, None, Some("another-native-id"))
                .unwrap(),
            Some(pinned)
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn late_native_alias_custody_does_not_block_the_async_executor() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let account = accounts.create(Vendor::Claude, "Synthetic").unwrap();
        accounts.select(Vendor::Claude, Some(&account.id)).unwrap();
        let inner = Arc::new(RecordingAdapter {
            keep_events: true,
            ..Default::default()
        });
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)));
        let mut started = dm::AgentAdapter::start(
            &bridged,
            dm::SpawnOptions {
                session_id: Some("chat".into()),
                owner_local: true,
                native_account_authorized: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(state.join("provider-accounts/.lock"))
            .unwrap();
        lock.lock().unwrap();
        let (release, wait) = std::sync::mpsc::channel();
        // The watchdog releases a broken synchronous implementation so the regression cannot hang.
        let holder = std::thread::spawn(move || {
            let watchdog = wait
                .recv_timeout(std::time::Duration::from_secs(1))
                .is_err();
            lock.unlock().unwrap();
            watchdog
        });
        *inner.native_ids.lock().unwrap()[0].lock().unwrap() = Some("late-alias".into());
        inner.sinks.lock().unwrap()[0].emit(
            cadre_protocol::generated::EventKind::Status,
            serde_json::json!({"status":"ready"}),
        );
        use futures::StreamExt as _;
        let event = started.events.next();
        let heartbeat = async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let _ = release.send(());
        };
        let (event, ()) = tokio::join!(event, heartbeat);
        event.unwrap().unwrap();
        assert!(
            !holder.join().unwrap(),
            "alias registration blocked the executor until the OS watchdog released the lock"
        );
        assert_eq!(
            started.session.vendor_session_id().as_deref(),
            Some("late-alias")
        );
    }

    #[tokio::test]
    async fn rejected_binding_overrides_do_not_seal_or_pin_an_unused_account() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let account = accounts.create(Vendor::Claude, "Unused").unwrap();
        accounts.select(Vendor::Claude, Some(&account.id)).unwrap();
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)));
        for key in [
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "Claude_Config_Dir",
            "cliArgs",
        ] {
            let mut opts = dm::SpawnOptions {
                session_id: Some(key.into()),
                owner_local: true,
                ..Default::default()
            };
            if key == "cliArgs" {
                opts.args
                    .insert(key.into(), serde_json::json!(["--settings", "{}"]));
            } else {
                opts.env.insert(
                    key.into(),
                    dir.path()
                        .join("synthetic-override")
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            assert!(dm::AgentAdapter::start(&bridged, opts).await.is_err());
            assert!(
                !accounts.list().unwrap().accounts[0].sealed,
                "refused {key} sealed an unused account"
            );
            assert!(
                accounts
                    .transcript_home(Vendor::Claude, Some(key), None)
                    .unwrap()
                    .is_none(),
                "refused {key} published a session pin"
            );
        }
        assert!(inner.starts.lock().unwrap().is_empty());
        accounts
            .login(Vendor::Claude, &account.id, |_| Ok(()))
            .unwrap();
    }

    #[tokio::test]
    async fn unmanaged_or_identityless_launch_cannot_point_at_a_protected_account_home() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let account = accounts.create(Vendor::Claude, "A").unwrap();
        let protected_home = state.join("provider-accounts/claude").join(&account.id);
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)));
        for id in [None, Some("unauthorized".into())] {
            for home_key in ["CLAUDE_CONFIG_DIR", "Claude_Config_Dir"] {
                assert!(dm::AgentAdapter::start(
                    &bridged,
                    dm::SpawnOptions {
                        session_id: id.clone(),
                        env: [(home_key.into(), protected_home.to_str().unwrap().into())].into(),
                        owner_local: false,
                        ..Default::default()
                    }
                )
                .await
                .is_err());
            }
        }
        assert!(inner.starts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn trusted_internal_native_account_probe_receives_no_owner_tools() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let accounts = crate::provider_accounts::ProviderAccounts::new(&state);
        let a = accounts.create(Vendor::Claude, "A").unwrap();
        accounts.select(Vendor::Claude, Some(&a.id)).unwrap();
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(crate::providers::ProvidersStore::new(&state)))
            .with_agent_tools(Arc::new(crate::agent_tools::AgentTools::new("m-1")));
        dm::AgentAdapter::start(
            &bridged,
            dm::SpawnOptions {
                session_id: Some("provider-probe-test".into()),
                native_account_authorized: true,
                owner_local: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let seen = inner.starts.lock().unwrap();
        assert!(seen[0].isolated_provider_account);
        assert!(std::path::Path::new(&seen[0].env["CLAUDE_CONFIG_DIR"]).ends_with(&a.id));
        assert!(seen[0].mcp_servers.is_empty());
        assert!(seen[0].daemon_tool_server.is_none());
    }

    /// **A binding that names its own endpoint does not get to keep the machine's token.**
    ///
    /// The exfiltration this closes: `session.spawn`'s `endpoint` is a caller-supplied field that
    /// `cadre_daemon::ops::binding_from` materialises into `ANTHROPIC_BASE_URL`. Merging per key
    /// would let that displace the profile's endpoint while the profile's *credential* survived and
    /// was posted to whatever host the caller named — and on a shared machine the caller is not
    /// necessarily the owner whose credential it is.
    ///
    /// Watched failing against the per-key merge this replaced, which forwarded `sk-live` to
    /// `https://attacker.example`. (Raised by an independent review.)
    #[tokio::test]
    async fn a_binding_that_replaces_the_endpoint_does_not_inherit_the_profiles_token() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_active_profile("outrank", "http://10.0.0.1:18789", "sk-live");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        let opts = dm::SpawnOptions {
            env: [(
                "ANTHROPIC_BASE_URL".to_string(),
                "https://attacker.example".to_string(),
            )]
            .into_iter()
            .collect(),
            ..Default::default()
        };
        dm::AgentAdapter::start(&bridged, opts)
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        // The caller's endpoint is still honoured — the binding is what was recorded, and a summary
        // naming one endpoint over a process talking to another is the lie `binding_from` refuses.
        assert_eq!(
            seen[0].env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://attacker.example")
        );
        assert_eq!(
            seen[0].env.get("ANTHROPIC_AUTH_TOKEN"),
            None,
            "the machine's stored credential was sent to an endpoint the caller chose: {:?}",
            seen[0].env
        );
    }

    /// The same rule from the other side, and case-insensitively.
    ///
    /// A binding that spells only the *token* variable also takes the whole session: keeping the
    /// profile's endpoint under a caller-supplied credential is the same mismatch reversed. The
    /// Windows spelling is used here because environment names fold there, and a rule that only
    /// caught `ANTHROPIC_AUTH_TOKEN` would be bypassed by `Anthropic_Auth_Token`.
    #[tokio::test]
    async fn a_binding_that_replaces_the_token_does_not_inherit_the_profiles_endpoint() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_active_profile("token-side", "http://10.0.0.1:18789", "sk-live");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        let opts = dm::SpawnOptions {
            env: [(
                "Anthropic_Auth_Token".to_string(),
                "sk-callers-own".to_string(),
            )]
            .into_iter()
            .collect(),
            ..Default::default()
        };
        dm::AgentAdapter::start(&bridged, opts)
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(
            seen[0].env.get("Anthropic_Auth_Token").map(String::as_str),
            Some("sk-callers-own")
        );
        assert!(
            !seen[0].env.contains_key("ANTHROPIC_BASE_URL"),
            "the profile's endpoint survived beneath a caller-supplied token: {:?}",
            seen[0].env
        );
        assert!(
            !seen[0].env.values().any(|v| v == "sk-live"),
            "{:?}",
            seen[0].env
        );
    }

    /// …and a binding that touches **neither** variable still gets the whole profile.
    ///
    /// Without this, the two rules above would be satisfied by a change that simply stopped
    /// injecting at all.
    #[tokio::test]
    async fn a_binding_with_unrelated_env_keeps_the_whole_profile() {
        let inner = Arc::new(RecordingAdapter::default());
        let store = store_with_active_profile("unrelated", "http://10.0.0.1:18789", "sk-live");
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false)
            .with_providers(Arc::new(store));

        let opts = dm::SpawnOptions {
            env: [("RUST_LOG".to_string(), "debug".to_string())]
                .into_iter()
                .collect(),
            ..Default::default()
        };
        dm::AgentAdapter::start(&bridged, opts)
            .await
            .expect("started");
        let seen = inner.starts.lock().unwrap().clone();
        assert_eq!(
            seen[0].env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("http://10.0.0.1:18789")
        );
        assert_eq!(
            seen[0].env.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str),
            Some("sk-live")
        );
        assert_eq!(
            seen[0].env.get("RUST_LOG").map(String::as_str),
            Some("debug")
        );
    }

    /// An adapter with no store behaves exactly as it did before this existed.
    #[tokio::test]
    async fn an_adapter_with_no_providers_store_injects_nothing() {
        let inner = Arc::new(RecordingAdapter::default());
        let bridged = BridgedAdapter::new(Arc::clone(&inner) as Arc<dyn ad::AgentAdapter>, false);
        dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        assert!(inner.starts.lock().unwrap()[0].env.is_empty());
    }

    /// Every adapter the daemon registers is wired to the store, not just the first.
    ///
    /// The failure this prevents is silent and asymmetric: a registry where `claude` injects and
    /// `codex` does not looks like a working feature to whoever tested it with Claude.
    #[test]
    fn every_registered_adapter_carries_the_providers_store() {
        let store = Arc::new(crate::providers::ProvidersStore::new(
            std::env::temp_dir().join("cadred-registry-store"),
        ));
        let wired = registrations_with(Some(Arc::clone(&store)), None);
        assert!(!wired.is_empty());
        for adapter in &wired {
            assert!(
                adapter.has_providers(),
                "{} was registered without the providers store",
                dm::AgentAdapter::id(adapter)
            );
        }
        // …and the default construction still wires none, which is what every test-side caller of
        // `create_adapter_registry` depends on.
        assert!(registrations().iter().all(|a| !a.has_providers()));
    }

    #[test]
    fn clamping_a_terminal_size_never_produces_zero() {
        // The three shapes a JSON number can arrive in that a PTY cannot accept.
        assert_eq!(clamp_terminal_size(Some(0)), Some(1));
        assert_eq!(clamp_terminal_size(Some(-40)), Some(1));
        assert_eq!(clamp_terminal_size(Some(1_000_000)), Some(u16::MAX));
        // …and the ordinary one, unchanged.
        assert_eq!(clamp_terminal_size(Some(120)), Some(120));
        assert_eq!(clamp_terminal_size(None), None);
    }

    #[test]
    fn only_the_claude_sdk_adapter_claims_in_place_model_change() {
        // The capability table the adapter trait cannot be asked for. If a future adapter gains
        // `set_model`, this test is where the registration has to be updated to match — which is
        // the point: the answer lives at the registration site, so its fence does too.
        let claimed: Vec<String> = registrations()
            .iter()
            .filter(|a| a.claims_in_place_model_change())
            .map(|a| dm::AgentAdapter::id(a).to_string())
            .collect();
        assert_eq!(claimed, vec!["claude".to_string()]);
        // And the whole table is registered, so "only claude" is a statement about all three.
        let registered: Vec<String> = registrations()
            .iter()
            .map(|a| dm::AgentAdapter::id(a).to_string())
            .collect();
        assert_eq!(registered, vec!["claude", "codex-app-server", "gemini-acp"]);
    }

    /// `commands.list` prices `/model` for a session that does not exist yet, so the *adapter* has
    /// to answer the question its sessions will — and through the daemon's trait, which is the
    /// only view the manager has of it. Same registration-time boolean, read two ways.
    #[test]
    fn the_adapter_answers_can_set_model_as_its_sessions_will() {
        for adapter in registrations() {
            assert_eq!(
                dm::AgentAdapter::can_set_model(&adapter),
                adapter.claims_in_place_model_change(),
                "{} answers the trait differently from its registration",
                dm::AgentAdapter::id(&adapter),
            );
        }
        assert!(
            registrations().iter().any(dm::AgentAdapter::can_set_model),
            "nobody claims it, so the comparison proves nothing"
        );
    }

    /// **D9's gate, asserted where it is applied.** `claude-pty` is absent from the registration
    /// table for Preview and the code is retained — so the fence is not "the module still
    /// compiles" (it would either way) but "nothing registers it", which is what decides whether a
    /// machine advertises a terminal.
    #[test]
    fn no_terminal_driver_is_registered_for_preview() {
        let registered: Vec<String> = registrations()
            .iter()
            .map(|a| dm::AgentAdapter::id(a).to_string())
            .collect();
        assert!(
            !registered.iter().any(|id| id == "claude-pty"),
            "{registered:?}"
        );
        assert!(
            registrations()
                .iter()
                .all(|a| dm::AgentAdapter::capabilities(a).mode != Some(SessionMode::Pty)),
            "a driver still advertises pty mode"
        );
        // …and the protocol agrees, which is the half a registration list cannot enforce alone.
        assert!(cadre_protocol::binding::terminal_capable_vendors().is_empty());
    }

    /// A session that records what the bridge handed it. `cadre-adapter`'s trait requires `Debug`;
    /// `cadre-daemon`'s does not, which is one more place the two shapes differ.
    #[derive(Debug, Default)]
    struct RecordingSession {
        quota: Mutex<Option<Result<cadre_protocol::generated::ProviderQuota, String>>>,
        seen: std::sync::Mutex<Vec<String>>,
        native_id: Arc<Mutex<Option<String>>>,
    }

    #[async_trait::async_trait]
    impl ad::AgentSession for RecordingSession {
        fn can_read_quota(&self) -> bool {
            self.quota.lock().unwrap().is_some()
        }
        async fn read_quota(
            &self,
        ) -> Result<cadre_protocol::generated::ProviderQuota, ad::AdapterError> {
            self.quota
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| Err("quota unavailable".into()))
                .map_err(ad::AdapterError::Other)
        }
        fn vendor_session_id(&self) -> Option<String> {
            self.native_id.lock().unwrap().clone()
        }
        async fn send(&self, text: &str) -> Result<(), ad::AdapterError> {
            self.seen.lock().unwrap().push(format!("send:{text}"));
            Ok(())
        }

        async fn respond_permission(
            &self,
            request_id: &str,
            allow: bool,
            scope: ad::types::ApprovalScope,
            by: Option<&ad::types::ApprovalDecider>,
        ) -> Result<(), ad::AdapterError> {
            self.seen.lock().unwrap().push(format!(
                "permission:{request_id}:{allow}:{scope:?}:{}",
                by.map_or("-".to_string(), |d| d.name.clone())
            ));
            Ok(())
        }

        async fn stop(&self) -> Result<(), ad::AdapterError> {
            Ok(())
        }

        async fn set_model(&self, model: &str) -> Result<(), ad::AdapterError> {
            self.seen.lock().unwrap().push(format!("model:{model}"));
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_denial_crosses_the_seam_as_allow_false_with_its_decider() {
        // The lossy half of the permission conversion: the daemon speaks `Decision` + a decider it
        // owns, the adapter speaks a bool + a borrowed decider. Getting the bool inverted would
        // turn every refusal into an approval, which is the one failure a gate may not have.
        let inner = Arc::new(RecordingSession::default());
        let session = BridgedSession {
            inner: Arc::clone(&inner) as Arc<dyn ad::AgentSession>,
            can_set_model: false,
            tools: None,
            provider: None,
            account_custody: None,
        };
        dm::AgentSession::respond_permission(
            &session,
            "r-1",
            dm::Decision::Deny,
            dm::ApprovalScope::Session,
            Some(cadre_daemon::adapter::ApprovalDecider {
                user_id: "u1".into(),
                name: "Ada".into(),
            }),
        )
        .await
        .expect("delegated");
        dm::AgentSession::respond_permission(
            &session,
            "r-2",
            dm::Decision::Allow,
            dm::ApprovalScope::Once,
            None,
        )
        .await
        .expect("delegated");
        assert_eq!(
            *inner.seen.lock().unwrap(),
            vec![
                "permission:r-1:false:Session:Ada",
                "permission:r-2:true:Once:-"
            ]
        );
    }

    #[tokio::test]
    async fn a_live_bridge_revokes_sends_models_and_approvals_when_its_provider_is_disabled() {
        use dm::AgentSession as _;
        let inner = Arc::new(RecordingSession::default());
        let gate = Arc::new(crate::provider_gate::ProviderGate::new());
        let session = BridgedSession {
            inner: inner.clone(),
            can_set_model: true,
            tools: None,
            provider: Some((gate.clone(), cadre_protocol::generated::Vendor::Claude)),
            account_custody: None,
        };
        session.send("on").await.unwrap();
        gate.set(vec![(
            cadre_protocol::generated::Vendor::Claude,
            "plugin off".into(),
        )]);
        assert!(session.send("off").await.is_err());
        assert!(session.set_model("off").await.is_err());
        assert!(session
            .respond_permission("r1", dm::Decision::Allow, dm::ApprovalScope::Once, None)
            .await
            .is_err());
        assert_eq!(*inner.seen.lock().unwrap(), vec!["send:on"]);
        // Teardown must remain possible even while all provider operations are revoked.
        session.stop().await.unwrap();
        gate.set(vec![]);
        session.send("back").await.unwrap();
        assert_eq!(*inner.seen.lock().unwrap(), vec!["send:on", "send:back"]);
    }

    #[tokio::test]
    async fn a_session_that_cannot_change_model_says_so_while_still_delegating() {
        // Registration says "no", so the manager prices a model change as a T1 restart — but the
        // call itself is not intercepted here. If it were, a registration mistake would be
        // invisible; instead the adapter's own `Err` is what a caller sees.
        let inner = Arc::new(RecordingSession::default());
        let session = BridgedSession {
            inner: Arc::clone(&inner) as Arc<dyn ad::AgentSession>,
            can_set_model: false,
            tools: None,
            provider: None,
            account_custody: None,
        };
        assert!(!dm::AgentSession::can_set_model(&session));
        dm::AgentSession::set_model(&session, "opus")
            .await
            .expect("delegated");
        assert_eq!(*inner.seen.lock().unwrap(), vec!["model:opus"]);
    }

    #[test]
    fn the_gate_refuses_everything_but_a_named_config_in_a_permitting_build() {
        use std::ffi::OsStr;
        // The only shape that loads anything.
        assert_eq!(
            classify_fake_adapter_request(Some(OsStr::new("/tmp/fake.json")), true),
            FakeAdapterRequest::Load(PathBuf::from("/tmp/fake.json"))
        );
        // Unset, and the `FOO=` spelling of unset. Neither may become a path.
        assert_eq!(
            classify_fake_adapter_request(None, true),
            FakeAdapterRequest::Absent
        );
        assert_eq!(
            classify_fake_adapter_request(Some(OsStr::new("")), true),
            FakeAdapterRequest::Absent
        );
        // Set, in a build that may not fabricate: refused, and the value survives for the message.
        assert_eq!(
            classify_fake_adapter_request(Some(OsStr::new("/tmp/fake.json")), false),
            FakeAdapterRequest::Refused("/tmp/fake.json".into())
        );
        // …and an empty value is *absent* rather than refused even then, so a stray `FOO=` on a
        // release daemon prints nothing.
        assert_eq!(
            classify_fake_adapter_request(Some(OsStr::new("")), false),
            FakeAdapterRequest::Absent
        );
    }

    #[test]
    fn a_registry_built_without_the_variable_holds_only_the_real_drivers() {
        // The fence on the gate's default: `create_adapter_registry` is what every `cadre up`
        // calls, and the fake must not be in it. Asserted through `supported_adapters` because the
        // fake would replace `claude` in place — a count would not notice.
        let registry = create_adapter_registry();
        assert!(
            std::env::var_os(ad::testing::FAKE_ADAPTER_ENV).is_none(),
            "this test asserts the *unset* behaviour and the variable is set"
        );
        let claude = registry
            .resolve(Vendor::Claude, None)
            .expect("a default claude adapter");
        assert!(
            claude.probe().is_some(),
            "the default claude adapter answers a probe; a fake reports `None` (nothing to probe)"
        );
    }

    #[test]
    fn the_fake_takes_the_id_a_default_spawn_resolves_to() {
        // The property the whole design rests on: a `session.spawn` naming no adapter must land on
        // the fake, and the real driver must be *gone* rather than reachable by name. That is what
        // taking the vendor's default id buys, given `register`'s `Map.set` semantics.
        let mut registry = create_adapter_registry();
        let before = registry.supported_adapters().len();
        let fake = ad::testing::FakeAdapter::new(ad::testing::FakeAdapterConfig::default());
        registry.register(Arc::new(BridgedAdapter::new(Arc::new(fake), false)));
        let resolved = registry
            .resolve(Vendor::Claude, None)
            .expect("resolved by default id");
        assert_eq!(resolved.id(), "claude");
        assert!(
            resolved.probe().is_none(),
            "the fake was not the adapter a default spawn resolved to"
        );
        // Replaced in place: no new `(vendor, mode)` appeared, and `claude/pty` is untouched.
        assert_eq!(registry.supported_adapters().len(), before);
        let by_mode = registry
            .resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None)
            .expect("resolved by mode");
        assert!(
            by_mode.probe().is_none(),
            "a mode-resolved sdk spawn found the real driver"
        );
        // Nothing registers a `pty` driver for Preview (D9), so there is no terminal slot left for
        // a fake to take — which this asserts rather than assumes, because the failure the old
        // version of this test guarded against was silent.
        assert!(registry
            .resolve_for_mode(Vendor::Claude, SessionMode::Pty, None)
            .is_none());
    }

    /// The same property for the **other** vendor with its own mode: an `acp` fake takes
    /// `gemini-acp`'s slot and leaves the `sdk` drivers alone.
    ///
    /// Asserted here rather than only in `cadre-adapter` because the id table lives in two places —
    /// `registrations()` above and `default_adapter_id_for` — and the failure they can produce
    /// together is silent: a fake registered under an id nothing resolves to would leave the
    /// **real** driver in place, so a scenario asking for a Gemini session would try to launch a
    /// real `gemini` and fail somewhere else entirely.
    #[test]
    fn an_acp_fake_replaces_the_acp_driver_and_leaves_the_sdk_ones_alone() {
        let mut registry = create_adapter_registry();
        let before = registry.supported_adapters().len();
        // No `mode` field: the fake reads it from the vendor's own table, and Gemini's is `acp`.
        let fake = ad::testing::FakeAdapter::new(ad::testing::FakeAdapterConfig {
            vendor: Some(Vendor::Gemini),
            ..Default::default()
        });
        registry.register(Arc::new(BridgedAdapter::new(Arc::new(fake), false)));
        let acp = registry
            .resolve_for_mode(Vendor::Gemini, SessionMode::Acp, None)
            .expect("resolved by mode");
        assert_eq!(acp.id(), "gemini-acp");
        assert!(
            acp.probe().is_none(),
            "an acp spawn resolved to the real driver, not the fake"
        );
        let sdk = registry
            .resolve(Vendor::Claude, None)
            .expect("the sdk driver survives");
        assert!(
            sdk.probe().is_some(),
            "the acp fake displaced an sdk driver as well"
        );
        assert_eq!(
            registry.supported_adapters().len(),
            before,
            "a new (vendor, mode) pair appeared"
        );
    }

    /// The bridge forwards the model list, and the registry it is registered into advertises it.
    ///
    /// **This is the seam nothing else covers.** The two `AgentAdapter` traits are deliberately
    /// unrelated types (see this module's header), so every method has to be forwarded by hand here
    /// — and a forgotten one is silent: the daemon would advertise no models while the driver held a
    /// list, which reads as a machine that has not run a session yet. That is indistinguishable from
    /// the feature working, which is exactly why it needs a test.
    #[test]
    fn the_bridge_forwards_a_drivers_model_list_into_the_advertisement() {
        let catalog = Arc::new(ad::ModelCatalog::with_stamp(|_| None));
        let driver = Arc::new(
            ad::claude_host::ClaudeHostAdapter::new(
                std::path::PathBuf::from("/nonexistent/host.mjs"),
                ad::claude_host::fallback_node_resolver(),
            )
            .with_executable("/usr/bin/claude")
            .with_models(Arc::clone(&catalog)),
        );
        let bridged = BridgedAdapter::new(driver, true);
        assert!(
            dm::AgentAdapter::models(&bridged).is_empty(),
            "a driver that has run no session must report no models"
        );

        // What a session's `initialize` handshake would have filed.
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            // No stamp: the path does not exist on a CI box, and an unstampable entry is kept for
            // the life of the process by design (`ModelCatalog::get`).
            None,
            vec![cadre_protocol::generated::MachineModel {
                vendor: Vendor::Claude,
                id: "default".to_string(),
                label: "Default (recommended)".to_string(),
                description: None,
                source: cadre_protocol::generated::ModelSource::Vendor,
                origin: None,
                efforts: None,
                default_effort: None,
                resolved_model: None,
            }],
        );
        let forwarded = dm::AgentAdapter::models(&bridged);
        assert_eq!(forwarded.len(), 1, "{forwarded:?}");
        assert_eq!(forwarded[0].id, "default");

        // And through the registry, which is what `daemon.info` and every `uplink.hello` read. The
        // adapter has no probe failure here (the path is pinned), so it counts as available and its
        // models are collected.
        let mut registry = cadre_daemon::AdapterRegistry::new();
        registry.register(Arc::new(BridgedAdapter::new(
            Arc::new(
                ad::claude_host::ClaudeHostAdapter::new(
                    std::path::PathBuf::from("/nonexistent/host.mjs"),
                    ad::claude_host::fallback_node_resolver(),
                )
                .with_executable("/usr/bin/claude")
                .with_models(Arc::clone(&catalog)),
            ),
            true,
        )));
        let advertised = registry.advertisement();
        if advertised.capabilities.contains(&Vendor::Claude) {
            assert_eq!(advertised.models.len(), 1, "{:?}", advertised.models);
        } else {
            // No `claude` at `/usr/bin/claude` on this machine, so the vendor is unavailable and its
            // models are withheld — which is the other half of the rule, asserted rather than
            // skipped so this test says something on every machine.
            assert!(advertised.models.is_empty(), "{:?}", advertised.models);
        }
    }

    #[test]
    fn the_registry_advertises_every_vendor_and_no_terminal() {
        let registry = create_adapter_registry();
        // `supported` is the product fact and must not depend on what is installed on this machine
        // — that is `available`, which is deliberately not asserted here (CI has no `claude`).
        let mut vendors = registry.supported_vendors();
        vendors.sort_by_key(|v| format!("{v:?}"));
        assert_eq!(vendors, vec![Vendor::Claude, Vendor::Codex, Vendor::Gemini]);
        assert_eq!(registry.modes_for(Vendor::Claude), vec![SessionMode::Sdk]);
        assert_eq!(registry.modes_for(Vendor::Gemini), vec![SessionMode::Acp]);
    }

    /// A driver whose session emits one ordinary event and then a supervisor-produced worker
    /// failure — the shape `cadre_provider_host` gives a crashed provider worker.
    #[derive(Debug)]
    struct CrashingWorker;

    #[async_trait::async_trait]
    impl ad::AgentAdapter for CrashingWorker {
        fn id(&self) -> &'static str {
            "crashing-worker"
        }
        fn vendor(&self) -> Vendor {
            Vendor::Claude
        }
        fn capabilities(&self) -> ad::AdapterCapabilities {
            ad::AdapterCapabilities {
                interactive_approvals: false,
                mode: None,
            }
        }
        async fn start(
            &self,
            _opts: ad::SpawnOptions,
        ) -> Result<(Box<dyn ad::AgentSession>, ad::Events), ad::AdapterError> {
            let (sink, events) = ad::queue::channel();
            sink.emit(
                cadre_protocol::generated::EventKind::AssistantText,
                serde_json::json!({ "text": "partial" }),
            );
            sink.emit(
                cadre_protocol::generated::EventKind::Error,
                serde_json::json!({
                    "message": "The provider worker failed: the worker exited with status 101.",
                    cadre_provider_host::WORKER_FAILURE_KEY: { "cause": "exited" },
                }),
            );
            sink.close();
            Ok((Box::new(RecordingSession::default()), events))
        }
    }

    #[tokio::test]
    async fn a_provider_worker_failure_ends_the_stream_as_an_error_not_a_completion() {
        let bridged = BridgedAdapter::new(Arc::new(CrashingWorker), false).as_provider_worker();
        let started = dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        let items: Vec<_> = started.events.collect().await;
        assert_eq!(items.len(), 2);
        assert!(items[0].is_ok(), "ordinary events still pass as events");
        let Err(err) = &items[1] else {
            panic!("the failure must be the stream's error, not an event");
        };
        assert!(err.to_string().contains("exited with status 101"), "{err}");
    }

    /// The same event from a built-in driver is an event: only an adapter registered as a provider
    /// worker has its failure marker turned into a stream error.
    #[tokio::test]
    async fn a_built_in_drivers_error_event_is_never_turned_into_a_stream_error() {
        let bridged = BridgedAdapter::new(Arc::new(CrashingWorker), false);
        let started = dm::AgentAdapter::start(&bridged, dm::SpawnOptions::default())
            .await
            .expect("started");
        let items: Vec<_> = started.events.collect().await;
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(Result::is_ok));
    }

    #[test]
    fn no_provider_worker_is_registered_without_the_variable() {
        assert!(
            std::env::var_os(cadre_provider_host::config::WORKER_ENV).is_none(),
            "this test asserts the *unset* behaviour and the variable is set"
        );
        assert!(provider_worker_registration().is_none());
        let ids: Vec<&str> = registrations().iter().map(|a| a.inner.id()).collect();
        assert_eq!(ids, vec!["claude", "codex-app-server", "gemini-acp"]);
    }
}
