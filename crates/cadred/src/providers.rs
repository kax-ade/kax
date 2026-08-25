//! The auth half of a provider: what the vendor's own CLI already has, and what CADRE owns.
//!
//! # The one rule this module exists to keep
//!
//! **CADRE reads vendor configuration and never writes it.** Not `~/.claude/settings.json`, not
//! `~/.codex/config.toml`, not `~/.codex/auth.json`. Every write here lands in `~/.cadre`, and
//! [`tests::a_write_never_touches_a_vendor_file`] is the fence rather than this sentence.
//!
//! Two independent reasons, both measured rather than assumed:
//!
//! - the reference implementation this surface is modelled on **removed** its own `settings.json`
//!   write, because it destructively wiped user-configured keys with no recovery path;
//! - `cadre_claude_sdk::options` deliberately passes an **empty** `--setting-sources` so that
//!   `~/.claude/settings.json` never reaches a session at all — a security fix, because an ambient
//!   `"defaultMode": "bypassPermissions"` in that file silently ungated approvals.
//!
//! So the read side is a *display*: an account name, a provider name, a base URL. Never a
//! credential, because a read-only rendering of a secret is still a secret on the wire.
//!
//! # What CADRE does own
//!
//! Named profiles in `~/.cadre/providers.json` — a base URL, a token, and the model ids that
//! endpoint is known to serve. Its own file rather than a section of `config.json` because that
//! file's writer documents itself as holding no key material; see [`crate::paths::providers_path`].
//!
//! # How a profile reaches a session, and the place it deliberately does not
//!
//! [`ProvidersStore::session_env`] turns the active profile into a base URL and a credential;
//! [`crate::adapters::BridgedAdapter::start`] merges that **under** the binding's own `env`, into
//! the environment of the **vendor child** — `claude`, `codex`, `gemini`.
//!
//! **Not into `cadre_shell`'s terminals, and the earlier note here that this would require
//! widening `cadre_shell::env`'s allowlist was wrong.** That allowlist governs a shell a human or
//! an agent types arbitrary commands into; it refuses every `*_TOKEN` and `*_KEY` by construction,
//! and it is applied to the *daemon's own* environment (`cadre_adapter::pty::spawn_shell` builds
//! the block from `std::env::vars()`, and `spawn_pty` calls `env_clear` before setting it). So the
//! only way a profile could have leaked into a shell was via `cadred`'s own process environment —
//! which is why nothing here calls `std::env::set_var`. The list is untouched, and
//! [`tests::every_variable_a_profile_injects_is_one_the_shell_allowlist_refuses`] is the fence that
//! says so about the *names*, across both files at once.
//!
//! A vendor agent's own children do inherit the credential, because a vendor CLI runs user
//! commands by design. That is accepted rather than mitigated; the argument is on
//! [`ProvidersStore::session_env`].

use std::path::PathBuf;

use cadre_protocol::binding::vendor_wire_name;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MachineProvider, MachineProvidersResult, ProviderAuthMode,
    ProviderProfile, ProviderProfileInput, ProviderReference, ProviderReferenceEntriesItem,
    SessionEvent, SessionEventEvent, Vendor,
};

use crate::host::VCS_SESSION_ID;
use crate::paths::{StoredProfile, StoredProvider};

/// Every vendor the page shows, in the order it shows them.
const VENDORS: [Vendor; 3] = [Vendor::Claude, Vendor::Codex, Vendor::Gemini];

/// The most profiles one vendor may contribute, for the reason
/// [`crate::models::MAX_CUSTOM_PER_VENDOR`] exists: this list is copied onto a result frame, and a
/// hand-edited file must not be able to make that frame unbounded.
pub const MAX_PROFILES_PER_VENDOR: usize = 32;

/// The most models one profile may list, for the reason above: a profile is hand-editable too, and
/// capping the *number of profiles* alone leaves one profile able to carry an unbounded array.
pub const MAX_MODELS_PER_PROFILE: usize = 64;

/// The most characters any single string this module puts on a result frame may carry.
///
/// Generous, because these are names and URLs rather than identifiers, and a cap that cut a real
/// endpoint in half would be a worse bug than the one it prevents.
pub const MAX_FIELD_CHARS: usize = 512;

/// Reads `~/.cadre/providers.json` and the vendors' own configuration files.
#[derive(Clone, Debug)]
pub struct ProvidersStore {
    state_dir: PathBuf,
    /// The home directory the vendor files are looked for under. Injected so the tests can prove
    /// the "never writes a vendor file" rule against a directory they own.
    home: PathBuf,
}

impl ProvidersStore {
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self { state_dir: state_dir.into(), home: cadre_daemon_support::home::home_dir() }
    }

    /// The same store with the vendor files looked for under `home`. A test seam.
    #[must_use]
    pub fn with_home(state_dir: impl Into<PathBuf>, home: impl Into<PathBuf>) -> Self {
        Self { state_dir: state_dir.into(), home: home.into() }
    }

    /// Every vendor's provider configuration: what is stored, plus what the vendor's CLI has.
    ///
    /// One entry per vendor whether or not anybody has configured it, because "nobody has
    /// configured claude here" is exactly what the page has to be able to render — an absent entry
    /// would be indistinguishable from a daemon that does not know the vendor.
    #[must_use]
    pub fn providers(&self) -> Vec<MachineProvider> {
        let stored = crate::paths::read_providers_config(&self.state_dir);
        VENDORS
            .into_iter()
            .map(|vendor| {
                let entry = stored.get(vendor_wire_name(vendor));
                MachineProvider {
                    vendor,
                    mode: entry
                        .and_then(|e| e.mode.clone())
                        .map_or(ProviderAuthMode::Cli, ProviderAuthMode::from),
                    active_profile_id: entry.and_then(|e| e.active_profile_id.clone()),
                    profiles: entry
                        .map(|e| {
                            e.profiles
                                .iter()
                                .take(MAX_PROFILES_PER_VENDOR)
                                .map(|profile| ProviderProfile {
                                    id: bounded(&profile.id),
                                    name: bounded(&profile.name),
                                    // **Redacted, like every other endpoint that leaves this
                                    // daemon.** A base URL is a string a person typed, and a URL
                                    // carries secrets in two places: `user:pass@` userinfo and a
                                    // signed query. `redact_endpoint` is the same function
                                    // `SessionSummary`'s endpoint goes through, for the same reason
                                    // -- this frame crosses a relay and lands in a DOM.
                                    base_url: profile
                                        .base_url
                                        .as_deref()
                                        .map(|url| bounded(&cadre_protocol::binding::redact_endpoint(url))),
                                    // The token itself is **never** copied onto the wire. This is
                                    // the whole of what a reader gets to know about it.
                                    has_token: profile
                                        .token
                                        .as_ref()
                                        .is_some_and(|token| !token.is_empty()),
                                    models: profile
                                        .models
                                        .iter()
                                        .take(MAX_MODELS_PER_PROFILE)
                                        .map(|id| bounded(id))
                                        .collect(),
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                    reference: self.reference(vendor),
                }
            })
            .collect()
    }

    /// What the vendor's own installation says, or `None` when CADRE reads nothing for it.
    ///
    /// Gemini is the `None` case and it is a statement rather than an omission: CADRE reads no
    /// Gemini configuration at all, so reporting an empty entry list would claim a look that never
    /// happened. The client says which of the two it is.
    fn reference(&self, vendor: Vendor) -> Option<ProviderReference> {
        match vendor {
            Vendor::Claude => Some(self.claude_reference()),
            Vendor::Codex => Some(self.codex_reference()),
            _ => None,
        }
    }

    /// `~/.claude.json`'s `oauthAccount` — who the CLI is logged in as.
    ///
    /// Three fields and no others, chosen because they answer "which account is this?" and carry
    /// nothing that could authenticate anybody: the account uuid, the billing tier and the rate
    /// limit tier are all in that object too and none of them is on this list.
    fn claude_reference(&self) -> ProviderReference {
        let path = self.home.join(".claude.json");
        let display = path.display().to_string();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return ProviderReference { path: None, entries: Vec::new(), detail: None };
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return ProviderReference {
                path: Some(display),
                entries: Vec::new(),
                // The daemon's own sentence, because "could not be parsed" is actionable and
                // "nothing found" is not.
                detail: Some("this file is not valid JSON".to_string()),
            };
        };
        let account = value.get("oauthAccount");
        let mut entries = Vec::new();
        for (key, field) in
            [("account.email", "emailAddress"), ("account.name", "displayName"), ("account.organization", "organizationName")]
        {
            if let Some(text) = account.and_then(|a| a.get(field)).and_then(serde_json::Value::as_str) {
                if !text.is_empty() {
                    entries.push(entry(key, text));
                }
            }
        }
        ProviderReference { path: Some(display), entries, detail: None }
    }

    /// `~/.codex/config.toml`'s selected provider, and that provider's endpoint.
    ///
    /// **Parsed, because the selection in this file is indirect.** `model_provider` does not carry
    /// an endpoint; it carries a *key into* `model_providers`, and the endpoint is that entry's
    /// `base_url`. Reading it therefore means resolving one value against another, and TOML offers
    /// a person three ways to write the second — a table header, a quoted table header
    /// (`[model_providers."my proxy"]`) and a dotted key
    /// (`model_providers.my-proxy.base_url = …`) — plus comments, escapes and multi-line strings
    /// inside the values. The line scanner this replaced saw one of those three, so a file with two
    /// providers in it could have the *wrong* provider's endpoint rendered as the one in use, or
    /// (with dotted keys) none at all with nothing said about why.
    ///
    /// **A parse failure degrades to "not shown", never to a panic and never to a failed read.**
    /// This is a display: the cost of an unreadable file is a missing row and a sentence saying so,
    /// exactly as [`Self::claude_reference`] treats invalid JSON. Every other vendor's row is
    /// unaffected, because each is computed independently.
    ///
    /// The **name** of the key variable (`env_key`) is reported and its value is never read — the
    /// file names an environment variable, and resolving it would turn a display into a credential.
    fn codex_reference(&self) -> ProviderReference {
        let path = self.home.join(".codex").join("config.toml");
        let display = path.display().to_string();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return ProviderReference { path: None, entries: Vec::new(), detail: None };
        };
        let config = match toml::from_str::<CodexConfig>(&raw) {
            Ok(config) => config,
            Err(_) => {
                // The daemon's own sentence, for the reason `claude_reference` gives: "could not be
                // parsed" is actionable and "nothing found" is not. The parser's own message is
                // **not** included — it quotes the offending line of a user's configuration file,
                // and this string is broadcast to every viewer of a shared machine.
                //
                // Two sentences rather than one, decided by a second parse that only ever runs on
                // this path: a syntax error and a `model_providers` that is valid TOML of another
                // shape need different advice, and telling somebody to hunt for a typo they do not
                // have is worse than saying nothing.
                let detail = if toml::from_str::<toml::Table>(&raw).is_ok() {
                    "this file is valid TOML but its model_providers is not the shape Codex writes"
                } else {
                    "this file is not valid TOML"
                };
                return ProviderReference {
                    path: Some(display),
                    entries: Vec::new(),
                    detail: Some(detail.to_string()),
                };
            }
        };
        let mut entries = Vec::new();
        let Some((name, selected)) = config.selected() else {
            // No selection: Codex is on its own default, and naming an arbitrary table would be
            // inventing one. The path still goes back, so a person can go and look.
            return ProviderReference { path: Some(display), entries, detail: None };
        };
        entries.push(entry("provider.name", name));
        if let Some(base_url) = selected.and_then(|p| p.base_url.as_deref()) {
            entries.push(entry("provider.baseUrl", base_url));
        }
        if let Some(env_key) = selected.and_then(|p| p.env_key.as_deref()) {
            entries.push(entry("provider.envKey", env_key));
        }
        ProviderReference { path: Some(display), entries, detail: None }
    }

    /// `~/.codex/config.toml` as this module models it, or `None` when it is absent or unreadable.
    ///
    /// Shared by the display ([`Self::codex_reference`]) and by the injection
    /// ([`Self::session_env`]) so the two cannot disagree about which provider is selected — a page
    /// that names one endpoint while a session authenticates against another is worse than either
    /// half being wrong alone.
    fn codex_config(&self) -> Option<CodexConfig> {
        let raw = std::fs::read_to_string(self.home.join(".codex").join("config.toml")).ok()?;
        toml::from_str::<CodexConfig>(&raw).ok()
    }

    /// The environment a session of `vendor` starts with, from the **active profile** — empty
    /// whenever there is not one.
    ///
    /// # Where this is applied, and why not one layer lower
    ///
    /// [`crate::adapters::BridgedAdapter::start`] merges this **under** the binding's own `env`,
    /// which puts it in the environment of the vendor child and nowhere else. Three consequences,
    /// each deliberate:
    ///
    /// - **It is not in `cadred`'s own environment.** Nothing here calls `std::env::set_var`. A
    ///   credential in the daemon's process environment would be inherited by everything the daemon
    ///   starts, which includes [`cadre_shell`]'s terminals — and their allowlist would have to be
    ///   the only thing standing between a token and a shell. It is not asked to be.
    /// - **It is not in the recorded binding.** `cadre_daemon::ops::binding_from` builds the env a
    ///   session's `SessionSummary` and its `binding_changed` archive entry are derived from; this
    ///   is added *below* that crate, so a token cannot reach a summary, a relay frame or an
    ///   archive by construction rather than by redaction.
    /// - **The binding wins.** A caller that spelled `endpoint` or an explicit `env` entry is making
    ///   a per-session choice; this is the machine's default. Losing to the explicit one keeps the
    ///   recorded binding true of the process that is running, which is the property
    ///   `cadre_daemon::ops::binding_from` exists to keep.
    ///
    /// # What the vendor child then does with it, stated rather than left implicit
    ///
    /// **Anything the agent starts inherits this**, because a vendor CLI runs commands by design —
    /// claude has a `Bash` tool. So an agent can read the variable, and a prompt-injected agent can
    /// read it *and put it in a tool result*, which is normalized, relayed and archived. That is a
    /// real exposure and it is accepted rather than mitigated, on three grounds, stated in
    /// descending strength:
    ///
    /// 1. **It is not a new capability.** The vendor child has always inherited `cadred`'s whole
    ///    environment ([`cadre_claude_sdk`] sets overrides with `Command::env` and never
    ///    `env_clear`), so on any machine whose daemon was started from a shell holding
    ///    `ANTHROPIC_AUTH_TOKEN` the agent could already read exactly this. What changes is *where*
    ///    the value comes from, not who can see it.
    /// 2. **Withholding it is withholding the feature.** The vendor process is the party that has to
    ///    authenticate. There is no version of "the agent runs against my proxy" in which the agent's
    ///    process does not hold the proxy's credential.
    /// 3. **The same-user filesystem is already open to it.** An agent with a shell can read
    ///    `~/.cadre/providers.json` directly; `write_private_json`'s `0o600` is a fence against
    ///    *other users*, not against a process running as this one.
    ///
    /// Ground 3 alone would be too weak — "it could steal it anyway" is not a reason to hand it over
    /// — which is why 1 and 2 are the load-bearing ones. (The distinction between a same-user
    /// adversary and agent-executed untrusted code was raised by an independent review, and it is
    /// correct: they are not the same threat, and only grounds 1 and 2 address the second.)
    ///
    /// What none of that covers is `cadre-shell`, which needs no credential and gets none — see the
    /// fence in [`tests::every_variable_a_profile_injects_is_one_the_shell_allowlist_refuses`].
    #[must_use]
    pub fn session_env(&self, vendor: Vendor) -> std::collections::BTreeMap<String, String> {
        let mut env = std::collections::BTreeMap::new();
        let stored = crate::paths::read_providers_config(&self.state_dir);
        let Some(entry) = stored.get(vendor_wire_name(vendor)) else { return env };
        // `mode` decides, not the presence of a profile. `cli` and `settings-file` are statements
        // that the vendor resolves its own credentials, and a machine that had once configured a
        // profile and then switched back must not keep authenticating through it.
        if entry.mode.as_deref() != Some(ProviderAuthMode::Profile.to_string().as_str()) {
            return env;
        }
        let Some(active) = entry.active_profile_id.as_deref() else { return env };
        let Some(profile) = entry.profiles.iter().find(|profile| profile.id == active) else {
            return env;
        };
        if let Some(base_url) = profile.base_url.as_deref().map(str::trim).filter(|url| !url.is_empty()) {
            env.extend(cadre_protocol::binding::endpoint_env(vendor, base_url));
        }
        if let Some(token) = profile.token.as_deref().filter(|token| !token.is_empty()) {
            env.insert(self.token_env_name(vendor), token.to_string());
        }
        env
    }

    /// The variable this vendor reads its credential from **on this machine**.
    ///
    /// A constant for two of the three vendors, and a *question for the vendor's own file* for
    /// Codex — see [`default_token_env_name`]. The lookup is a read of `~/.codex/config.toml` and
    /// never a write, so it keeps this module's one rule; and the name is validated by
    /// [`is_env_name`] before it is used, because that file is hand-editable and an unchecked value
    /// would let it choose which variable a credential lands in.
    #[must_use]
    pub fn token_env_name(&self, vendor: Vendor) -> String {
        let default = default_token_env_name(vendor).to_string();
        if vendor != Vendor::Codex {
            return default;
        }
        self.codex_config()
            .as_ref()
            .and_then(|config| config.selected().and_then(|(_, provider)| provider))
            .and_then(|provider| provider.env_key.as_deref())
            .map(str::trim)
            .filter(|name| is_env_name(name))
            .map_or(default, str::to_string)
    }

    /// Replace one vendor's stored configuration.
    ///
    /// **A profile whose input carries no `token` keeps the stored one.** That is what lets a
    /// client which has never received a secret send a whole profile list back without erasing the
    /// credentials in it — the property the read shape's missing `token` field depends on. An
    /// explicit empty string clears one, which absence cannot express.
    ///
    /// # Errors
    ///
    /// Whatever [`crate::paths::write_stored_provider`] reports — notably `InvalidData` for a
    /// `providers.json` that does not parse, which is refused rather than overwritten.
    pub fn set(
        &self,
        vendor: Vendor,
        mode: &ProviderAuthMode,
        active_profile_id: Option<&str>,
        profiles: &[ProviderProfileInput],
    ) -> std::io::Result<PathBuf> {
        /*
          **Read-modify-write, held under one lock for the whole daemon.**

          Every write to this file is a read of the current state, a merge (a profile with no token
          keeps the stored one) and a replace. Two of those interleaved lose the earlier one — and
          what is lost here is a credential, not a preference, so the ordinary "last writer wins on
          a whole-list replace" trade this codebase accepts for model ids is not good enough.

          Every writer is this process: a client, local or relayed, reaches the file only through
          `machine.providers.write`. So a process-wide lock closes it completely. `static` rather
          than a field, because the store is constructed per command from a state directory.
          (Raised by an independent review.)
        */
        static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        // `unwrap_or_else` on the poison rather than a propagate: the guarded section holds no
        // invariant across a panic — it re-reads the file every time — so refusing every later
        // write because one panicked would be a worse outcome than continuing.
        let _guard = WRITE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let previous = crate::paths::read_providers_config(&self.state_dir);
        let previous = previous.get(vendor_wire_name(vendor));
        let mut next = Vec::new();
        for input in profiles.iter().take(MAX_PROFILES_PER_VENDOR) {
            let id = input.id.trim();
            let name = input.name.trim();
            if id.is_empty() || name.is_empty() {
                continue;
            }
            if next.iter().any(|seen: &StoredProfile| seen.id == id) {
                continue;
            }
            let stored = previous.and_then(|p| p.profiles.iter().find(|profile| profile.id == id));
            let token = match input.token.as_deref() {
                None => stored.and_then(|profile| profile.token.clone()),
                Some("") => None,
                Some(token) => Some(token.to_string()),
            };
            next.push(StoredProfile {
                // Bounded on the way *in* as well as on the way out, so a client cannot make the
                // file itself unbounded and a later reader cannot be handed a frame it must
                // truncate. (Raised by an independent review.)
                id: bounded(id),
                name: bounded(name),
                base_url: input
                    .base_url
                    .as_ref()
                    .map(|url| bounded(url.trim()))
                    .filter(|url| !url.is_empty()),
                token,
                models: input
                    .models
                    .iter()
                    .take(MAX_MODELS_PER_PROFILE)
                    .map(|id| bounded(id.trim()))
                    .filter(|id| !id.is_empty())
                    .collect(),
            });
        }
        // A selection that names no surviving profile is dropped rather than stored: a dangling
        // `activeProfileId` would render as "profile" mode with nothing selected, which is a state
        // no user asked for and the page cannot explain.
        let active = active_profile_id
            .map(str::trim)
            .filter(|id| !id.is_empty() && next.iter().any(|profile| profile.id == *id))
            .map(str::to_string);
        crate::paths::write_stored_provider(
            &self.state_dir,
            vendor_wire_name(vendor),
            &StoredProvider {
                // `cli` is the default, so storing it is storing nothing — and an entry that holds
                // only the default is removed, which keeps a hand-edited file from accumulating
                // husks.
                mode: (*mode != ProviderAuthMode::Cli).then(|| mode.to_string()),
                active_profile_id: active,
                profiles: next,
            },
        )
    }
}

/// One reference row, **bounded and redacted** on the way out.
///
/// Both halves matter and both were raised by an independent review. A vendor's config file is
/// hand-edited, so an unbounded value would copy a whole pasted document onto a result frame; and
/// `provider.baseUrl` is a URL, which carries secrets in its userinfo and its query, so it goes
/// through the same `redact_endpoint` every other endpoint leaving this daemon does.
fn entry(key: &str, value: &str) -> ProviderReferenceEntriesItem {
    let value = if key.ends_with("baseUrl") {
        cadre_protocol::binding::redact_endpoint(value).into_owned()
    } else {
        value.to_string()
    };
    ProviderReferenceEntriesItem { key: key.to_string(), value: bounded(&value) }
}

/// A string fit for a result frame: bounded, and free of control characters.
///
/// The same rule `cadre_adapter::models::is_wire_safe` applies to a model id, and applied here for
/// the same reason — everything this module reads comes from a hand-editable file. **Truncated
/// rather than dropped**, unlike a model id: an id is a key and half of one is a different model,
/// while these are display strings and half of one still identifies what it names.
fn bounded(value: &str) -> String {
    let clean: String = value.chars().filter(|c| !c.is_control()).collect();
    match clean.char_indices().nth(MAX_FIELD_CHARS) {
        None => clean,
        Some((cut, _)) => clean[..cut].to_string(),
    }
}

/// The environment variable a vendor reads its **credential** from.
///
/// The companion to [`cadre_protocol::binding::endpoint_env`], which names the base-URL variable,
/// and kept here rather than beside it for one reason: the protocol package is compiled into a
/// browser client, and a table of credential variable names is only ever consulted by the process
/// that is about to hand one to a child. Nothing on the wire needs it.
///
/// **`ANTHROPIC_AUTH_TOKEN` rather than `ANTHROPIC_API_KEY`, and that is a measurement.** The two
/// are not synonyms in Claude Code: the first is sent as `Authorization: Bearer`, the second as
/// `x-api-key`. A profile exists to point CADRE at *someone else's* endpoint, and a gateway in front
/// of the Anthropic API is overwhelmingly a bearer-token one. Verified on 2026-08-25 against the
/// proxy this was developed on: `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL` completes a turn.
///
/// The other two are the vendors' documented defaults and are **weaker claims**, in the same way
/// [`cadre_protocol::binding::endpoint_env`]'s Gemini entry is weaker than its Claude one:
///
/// - **Codex** reads the variable *its own `config.toml` names* in the selected provider's
///   `env_key`, and only falls back to `OPENAI_API_KEY` when the file names none. So the answer for
///   this vendor is not a constant, and [`ProvidersStore::token_env_name`] asks the file — a machine
///   whose `env_key = "MY_PROXY_KEY"` would otherwise store a profile that silently does nothing,
///   because CADRE would set a variable Codex is not looking at. (Raised by an independent review.)
/// - **Gemini** reads `GEMINI_API_KEY` under API-key auth, and ignores it entirely when the CLI has
///   a cached OAuth session — the same caveat, and for the same reason, as its base URL.
#[must_use]
fn default_token_env_name(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "ANTHROPIC_AUTH_TOKEN",
        Vendor::Codex => "OPENAI_API_KEY",
        Vendor::Gemini => "GEMINI_API_KEY",
    }
}

/// Is this a name that may be handed to a child as an environment variable?
///
/// Applied to `env_key`, which comes out of a **hand-editable vendor file**. Without it a
/// `config.toml` could name a string containing `=`, a NUL or a thousand characters, and CADRE
/// would put a credential under it. The rule is the conservative one every platform agrees on:
/// non-empty ASCII letters, digits and underscores, not starting with a digit, and bounded.
#[must_use]
fn is_env_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The two keys of `~/.codex/config.toml` this module reads, and nothing else.
///
/// Deliberately **not** a model of Codex's configuration. Serde drops unknown keys, so every other
/// setting in the file — profiles, sandbox policy, MCP servers, whatever the next release adds —
/// deserializes to nothing and cannot make this read fail. What is modelled is exactly the pair
/// that answers "which endpoint is this CLI talking to?".
#[derive(Debug, Default, serde::Deserialize)]
struct CodexConfig {
    /// The **key** of the selected entry in [`Self::model_providers`], not an endpoint.
    #[serde(default)]
    model_provider: Option<String>,
    /// Keyed by that name. A `BTreeMap` because the lookup is by name and the order is not a fact
    /// about the file — the first table in it is not the selected one, which is the whole reason a
    /// scanner got this wrong.
    #[serde(default)]
    model_providers: std::collections::BTreeMap<String, CodexProvider>,
    /// The active `[profiles.*]`, when the file names one.
    ///
    /// **A second level of indirection, and it outranks the first.** Codex lets a person keep
    /// several named configurations and select one with a top-level `profile`; a profile that
    /// carries its own `model_provider` is what Codex actually uses, whichever provider the
    /// top-level key names. Modelling only the top level would render the endpoint of a provider the
    /// CLI is *not* talking to — the same defect as picking the wrong `[model_providers.*]` table,
    /// one indirection higher up. (Raised by an independent review.)
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    profiles: std::collections::BTreeMap<String, CodexProfile>,
}

impl CodexConfig {
    /// The selected provider's name and its entry, resolving the profile indirection first.
    ///
    /// `Some((name, None))` is a real answer rather than a bug: `model_provider` may name a provider
    /// with no `[model_providers.*]` table, which is how Codex's own built-in ones are spelled. The
    /// name is still worth reporting; there is simply no endpoint beside it.
    fn selected(&self) -> Option<(&str, Option<&CodexProvider>)> {
        let name = self
            .profile
            .as_deref()
            .and_then(|active| self.profiles.get(active))
            .and_then(|profile| profile.model_provider.as_deref())
            .or(self.model_provider.as_deref())
            .filter(|name| !name.is_empty())?;
        // Looked up by the **whole** name, which is what makes a quoted header and a dotted key the
        // same fact: `toml` has already un-quoted both into one map key.
        Some((name, self.model_providers.get(name)))
    }
}

/// One `[profiles.*]` entry, in the single field that changes which provider is in use.
#[derive(Debug, Default, serde::Deserialize)]
struct CodexProfile {
    model_provider: Option<String>,
}

/// One `[model_providers.*]` entry, in the two fields that are display material.
#[derive(Debug, Default, serde::Deserialize)]
struct CodexProvider {
    base_url: Option<String>,
    /// The **name** of the variable Codex reads the key from. Never its value: this module reports
    /// where a credential comes from and never what it is.
    env_key: Option<String>,
}

/// The answer to one `machine.providers.*` command, or `None` when it is not one of them.
///
/// The same contract [`crate::models::answer`] has, and the same two call sites use it: returning
/// the event rather than sending it is what lets the local `SessionHost` and the relay
/// `ForwarderHost` share one implementation of the semantics.
#[must_use]
pub fn answer(
    store: &ProvidersStore,
    advertised: &dyn Fn() -> cadre_daemon::registry::AdapterAdvertisement,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    match command {
        ClientCommand::MachineProvidersReadCmd(cmd) => {
            Some(result(store, advertised(), cmd.request_id.clone()))
        }
        ClientCommand::MachineProvidersWriteCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can change how it authenticates",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.set(cmd.vendor, &cmd.mode, cmd.active_profile_id.as_deref(), &cmd.profiles) {
                Ok(_) => Some(result(store, advertised(), cmd.request_id.clone())),
                Err(err) => Some(error(
                    &format!("this machine's providers could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        _ => None,
    }
}

/// The reply, from **one** reading of the advertisement — the rule `crate::models::result` states:
/// `models` and `harvest` describe the same instant or they are worse than useless.
fn result(
    store: &ProvidersStore,
    advertised: cadre_daemon::registry::AdapterAdvertisement,
    request_id: Option<String>,
) -> DaemonEvent {
    DaemonEvent::MachineProvidersResult(MachineProvidersResult {
        r#type: MachineProvidersResult::TYPE.to_string(),
        providers: store.providers(),
        models: advertised.models,
        // `Some` even when empty, for the reason `crate::models::result` gives: absent means *this
        // daemon does not report harvest state*, which is a claim only an older build may make.
        harvest: Some(advertised.harvest),
        request_id,
    })
}

/// A failure on the out-of-band sentinel stream, exactly as `crate::models::error` files one.
fn error(message: &str, request_id: Option<String>, now: &dyn Fn() -> String) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        r#type: SessionEvent::TYPE.to_string(),
        session_id: VCS_SESSION_ID.to_string(),
        seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
        ts: now(),
        request_id,
        event: SessionEventEvent { kind: EventKind::Error, data: Some(serde_json::json!({ "message": message })) },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_daemon::registry::AdapterAdvertisement;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-providers-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn now() -> String {
        "2026-08-25T00:00:00.000Z".to_string()
    }

    fn advertisement() -> AdapterAdvertisement {
        AdapterAdvertisement {
            capabilities: vec![Vendor::Claude],
            adapters: Vec::new(),
            unavailable: Vec::new(),
            models: Vec::new(),
            harvest: Vec::new(),
        }
    }

    fn input(id: &str, name: &str, token: Option<&str>) -> ProviderProfileInput {
        ProviderProfileInput {
            id: id.to_string(),
            name: name.to_string(),
            base_url: Some("https://proxy.example/v1".to_string()),
            token: token.map(str::to_string),
            models: vec!["claude-fable-5".to_string()],
        }
    }

    fn provider_for(providers: &[MachineProvider], vendor: Vendor) -> &MachineProvider {
        providers.iter().find(|p| p.vendor == vendor).expect("a row per vendor")
    }

    #[test]
    fn reports_the_claude_account_the_cli_is_logged_in_as() {
        let dir = temp_dir("claude-ref");
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"a@example.com","displayName":"A Person",
                "organizationName":"Acme","accountUuid":"7153d2bd","seatTier":"team_tier_1"}}"#,
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Claude).reference.clone().expect("claude");
        let keys: Vec<&str> = reference.entries.iter().map(|e| e.key.as_str()).collect();
        assert_eq!(keys, ["account.email", "account.name", "account.organization"]);
        assert_eq!(reference.entries[0].value, "a@example.com");
        // Nothing that could authenticate anybody, and nothing that was not asked for.
        assert!(!keys.contains(&"account.uuid"), "the uuid is not display material");
    }

    #[test]
    fn reports_the_codex_provider_and_its_endpoint_but_never_a_key() {
        let dir = temp_dir("codex-ref");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"\nmodel = \"gpt-5.6-sol\"\n\n\
             [model_providers.openai]\nbase_url = \"https://api.openai.com/v1\"\n\n\
             [model_providers.cliproxyapi]\nname = \"cliproxyapi\"\n\
             base_url = \"https://api.alayalab.ai/v1\"\nenv_key = \"OPENAI_API_KEY\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Codex).reference.clone().expect("codex");
        let pairs: Vec<(&str, &str)> =
            reference.entries.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        assert_eq!(
            pairs,
            [
                ("provider.name", "cliproxyapi"),
                // The *selected* provider's endpoint, not the first table in the file.
                ("provider.baseUrl", "https://api.alayalab.ai/v1"),
                ("provider.envKey", "OPENAI_API_KEY"),
            ]
        );
    }

    /// **Two providers configured, and the selected one is the second table.**
    ///
    /// The line scanner this replaced got the *ordering* case right by accident and the shapes
    /// below wrong: a `base_url` under a quoted table header, one under a nested sub-table of the
    /// wrong provider, and a value carrying a `#` that is not a comment. Each of those is a way for
    /// a scanner to attribute an endpoint to a provider that does not own it, which on this page is
    /// a URL a person would then trust.
    #[test]
    fn the_selected_provider_wins_over_every_other_table_in_the_file() {
        let dir = temp_dir("codex-two-tables");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            // The provider that is *not* selected comes first and carries a decoy in a sub-table;
            // the selected one is spelled with a quoted key, which `model_provider` spells bare.
            "model_provider = \"my proxy\"\nmodel = \"gpt-5.6-sol\"\n\n\
             [model_providers.openai]\nbase_url = \"https://api.openai.com/v1\"\n\
             env_key = \"OPENAI_API_KEY\"\n\
             [model_providers.openai.headers]\nbase_url = \"https://decoy.example/v1\"\n\n\
             [model_providers.\"my proxy\"]\nname = \"cliproxyapi\"\n\
             base_url = \"http://10.121.15.100:18789/v1#frag\"\n\
             wire_api = \"responses\"\nenv_key = \"MY_PROXY_KEY\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Codex).reference.clone().expect("codex");
        let pairs: Vec<(&str, &str)> =
            reference.entries.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        assert_eq!(
            pairs,
            [
                ("provider.name", "my proxy"),
                // Not `https://api.openai.com/v1`, and not the decoy under it.
                ("provider.baseUrl", "http://10.121.15.100:18789/v1"),
                ("provider.envKey", "MY_PROXY_KEY"),
            ]
        );
    }

    /// **The same two providers, written as dotted keys — the form a line scanner cannot see.**
    ///
    /// `model_providers.openai.base_url = …` is ordinary TOML and an ordinary way to write two
    /// small providers without two headers. A scanner keyed on `[table]` headers reports *neither*
    /// endpoint here, because there is no header to key on: the page silently loses a row it was
    /// asked to show. Selection still has to pick the second of the two.
    #[test]
    fn two_providers_written_as_dotted_keys_still_select_the_right_one() {
        let dir = temp_dir("codex-dotted");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"\n\
             model_providers.openai.base_url = \"https://api.openai.com/v1\"\n\
             model_providers.openai.env_key = \"OPENAI_API_KEY\"\n\
             model_providers.cliproxyapi.base_url = \"http://10.121.15.100:18789/v1\"\n\
             model_providers.cliproxyapi.env_key = \"MY_PROXY_KEY\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Codex).reference.clone().expect("codex");
        let pairs: Vec<(&str, &str)> =
            reference.entries.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        assert_eq!(
            pairs,
            [
                ("provider.name", "cliproxyapi"),
                ("provider.baseUrl", "http://10.121.15.100:18789/v1"),
                ("provider.envKey", "MY_PROXY_KEY"),
            ]
        );
    }

    /// A comment with no space before it, and an escape inside a value.
    ///
    /// Both are TOML a person writes and neither survives quote-stripping by hand: the scanner
    /// this replaced returned `"…/v1"# switched` — quotes and comment included — because its
    /// comment rule looked for `" #"` and its unquote needed the value to still end in a quote.
    /// A page that renders that is showing an endpoint nobody is using.
    #[test]
    fn a_tight_comment_does_not_end_up_inside_the_value() {
        let dir = temp_dir("codex-comment");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"# switched 2026-08\n\
             [model_providers.cliproxyapi]\n\
             base_url = \"http://10.121.15.100:18789/v1\"# the LAN box\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Codex).reference.clone().expect("codex");
        let pairs: Vec<(&str, &str)> =
            reference.entries.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        assert_eq!(
            pairs,
            [
                ("provider.name", "cliproxyapi"),
                ("provider.baseUrl", "http://10.121.15.100:18789/v1"),
            ]
        );
    }

    /// The real file on the machine this was built against, shape for shape.
    #[test]
    fn the_shape_codex_itself_writes_is_read_whole() {
        let dir = temp_dir("codex-real-shape");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"\nmodel = \"gpt-5.6-sol\"\n\
             [model_providers.cliproxyapi]\nname = \"cliproxyapi\"\n\
             base_url = \"http://10.121.15.100:18789/v1\"\nwire_api = \"responses\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Codex).reference.clone().expect("codex");
        let pairs: Vec<(&str, &str)> =
            reference.entries.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        // No `env_key` in this file, so no row for it — an absent key is not an empty one.
        assert_eq!(
            pairs,
            [
                ("provider.name", "cliproxyapi"),
                ("provider.baseUrl", "http://10.121.15.100:18789/v1"),
            ]
        );
    }

    /// **A `[profiles.*]` selection outranks the top-level `model_provider`.**
    ///
    /// Codex lets a person keep several named configurations and pick one with a top-level
    /// `profile`. A reader that models only the top level renders the endpoint of a provider the CLI
    /// is *not* using — the same defect as picking the wrong `[model_providers.*]` table, one
    /// indirection higher up. (Raised by an independent review.)
    #[test]
    fn an_active_codex_profile_decides_which_provider_is_in_use() {
        let dir = temp_dir("codex-profiles");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "profile = \"work\"\nmodel_provider = \"openai\"\n\n\
             [profiles.personal]\nmodel_provider = \"openai\"\n\
             [profiles.work]\nmodel_provider = \"cliproxyapi\"\n\n\
             [model_providers.openai]\nbase_url = \"https://api.openai.com/v1\"\n\
             env_key = \"OPENAI_API_KEY\"\n\
             [model_providers.cliproxyapi]\nbase_url = \"http://10.121.15.100:18789/v1\"\n\
             env_key = \"MY_PROXY_KEY\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let reference = provider_for(&store.providers(), Vendor::Codex).reference.clone().expect("codex");
        let pairs: Vec<(&str, &str)> =
            reference.entries.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        assert_eq!(
            pairs,
            [
                ("provider.name", "cliproxyapi"),
                ("provider.baseUrl", "http://10.121.15.100:18789/v1"),
                ("provider.envKey", "MY_PROXY_KEY"),
            ]
        );
        // …and the injection agrees with the display, which is the whole reason they share a parse.
        assert_eq!(store.token_env_name(Vendor::Codex), "MY_PROXY_KEY");
    }

    /// **A codex profile lands in the variable Codex is actually reading.**
    ///
    /// `env_key` names it and it is not always `OPENAI_API_KEY`. Setting the default regardless
    /// would store a profile that silently does nothing — the CLI would look at a variable CADRE
    /// never set. (Raised by an independent review.)
    #[test]
    fn a_codex_profile_uses_the_variable_the_vendor_file_names() {
        let dir = temp_dir("codex-env-key");
        let home = dir.join("home");
        let state = dir.join("state");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"\n[model_providers.cliproxyapi]\n\
             base_url = \"http://10.121.15.100:18789/v1\"\nenv_key = \"MY_PROXY_KEY\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(&state, &home);
        store
            .set(Vendor::Codex, &ProviderAuthMode::Profile, Some("p1"), &[profile_with(None, Some("sk-live"))])
            .expect("write");
        let env = store.session_env(Vendor::Codex);
        assert_eq!(env.get("MY_PROXY_KEY").map(String::as_str), Some("sk-live"));
        assert!(!env.contains_key("OPENAI_API_KEY"), "the default was set as well: {env:?}");

        // A file naming nothing falls back to the default, which is what almost every install has.
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"\n[model_providers.cliproxyapi]\n\
             base_url = \"http://10.121.15.100:18789/v1\"\n",
        )
        .unwrap();
        assert_eq!(store.token_env_name(Vendor::Codex), "OPENAI_API_KEY");
    }

    /// A hand-edited `env_key` cannot choose *any* string for a credential to land under.
    #[test]
    fn an_env_key_that_is_not_a_variable_name_is_refused() {
        let dir = temp_dir("codex-bad-env-key");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let long = "X".repeat(200);
        for hostile in ["", "PATH=x", "8BALL", "LD PRELOAD", long.as_str()] {
            std::fs::write(
                home.join(".codex").join("config.toml"),
                format!(
                    "model_provider = \"p\"\n[model_providers.p]\nenv_key = {}\n",
                    serde_json::to_string(hostile).unwrap()
                ),
            )
            .unwrap();
            let store = ProvidersStore::with_home(dir.join("state"), &home);
            assert_eq!(
                store.token_env_name(Vendor::Codex),
                "OPENAI_API_KEY",
                "a hand-edited env_key of {hostile:?} was used verbatim"
            );
        }
        // …and a legal-looking name is accepted, so the check is on the *shape* rather than on a
        // denylist. Stated because that is a deliberate limit: nothing but this file asks for the
        // name, and the worst a strange-but-legal one can do is break codex rather than leak.
        assert!(is_env_name("MY_PROXY_KEY"));
    }

    /// A file that is not TOML degrades to "not shown", with the daemon's own sentence.
    ///
    /// The rule the whole module rests on: this is a read-only display, so a parse failure costs a
    /// row on a page. It must not panic, must not fail the read of the *other* vendors, and must
    /// not silently claim the file was empty.
    #[test]
    fn a_config_that_is_not_toml_is_reported_rather_than_read() {
        let dir = temp_dir("codex-malformed");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"cliproxyapi\"\n[model_providers.oops\nbase_url = not a value\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(dir.join("state"), &home);
        let providers = store.providers();
        let reference = provider_for(&providers, Vendor::Codex).reference.clone().expect("codex");
        assert!(reference.entries.is_empty(), "{:?}", reference.entries);
        assert!(reference.path.is_some(), "the path is still worth saying, so a person can go and look");
        assert_eq!(reference.detail.as_deref(), Some("this file is not valid TOML"));
        // …and the read as a whole still answered for every vendor.
        assert_eq!(providers.len(), 3);
    }

    #[test]
    fn reads_nothing_for_gemini_and_says_so_by_reporting_no_reference() {
        let dir = temp_dir("gemini-ref");
        let store = ProvidersStore::with_home(dir.join("state"), dir.join("home"));
        assert!(provider_for(&store.providers(), Vendor::Gemini).reference.is_none());
    }

    #[test]
    fn a_vendor_nobody_configured_is_cli_mode_with_no_profiles() {
        let dir = temp_dir("defaults");
        let store = ProvidersStore::with_home(dir.join("state"), dir.join("home"));
        let providers = store.providers();
        assert_eq!(providers.len(), 3);
        let claude = provider_for(&providers, Vendor::Claude);
        assert_eq!(claude.mode, ProviderAuthMode::Cli);
        assert!(claude.profiles.is_empty());
        assert!(claude.active_profile_id.is_none());
    }

    #[test]
    fn a_stored_token_never_reaches_the_answer() {
        let dir = temp_dir("token-hidden");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        store
            .set(Vendor::Claude, &ProviderAuthMode::Profile, Some("p1"), &[input("p1", "Proxy", Some("sk-secret"))])
            .expect("write");

        let claude = provider_for(&store.providers(), Vendor::Claude).clone();
        assert_eq!(claude.mode, ProviderAuthMode::Profile);
        assert_eq!(claude.active_profile_id.as_deref(), Some("p1"));
        assert!(claude.profiles[0].has_token, "the page has to know the profile is complete");
        // The frame is what a relay forwards and a client renders. The secret is not on it.
        let frame = serde_json::to_string(&claude).unwrap();
        assert!(!frame.contains("sk-secret"), "a token must never be serialised onto the wire: {frame}");
    }

    #[test]
    fn a_write_with_no_token_keeps_the_stored_one_and_an_empty_one_clears_it() {
        let dir = temp_dir("token-merge");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        store
            .set(Vendor::Claude, &ProviderAuthMode::Profile, Some("p1"), &[input("p1", "Proxy", Some("sk-secret"))])
            .expect("write");

        // A rename sent back from a client that never received the secret.
        store
            .set(Vendor::Claude, &ProviderAuthMode::Profile, Some("p1"), &[input("p1", "Renamed", None)])
            .expect("write");
        let stored = crate::paths::read_providers_config(&state);
        assert_eq!(stored["claude"].profiles[0].name, "Renamed");
        assert_eq!(stored["claude"].profiles[0].token.as_deref(), Some("sk-secret"));

        // And the one thing absence cannot say.
        store
            .set(Vendor::Claude, &ProviderAuthMode::Profile, Some("p1"), &[input("p1", "Renamed", Some(""))])
            .expect("write");
        let stored = crate::paths::read_providers_config(&state);
        assert_eq!(stored["claude"].profiles[0].token, None);
        assert!(!provider_for(&store.providers(), Vendor::Claude).profiles[0].has_token);
    }

    #[test]
    fn a_selection_naming_no_surviving_profile_is_dropped() {
        let dir = temp_dir("dangling");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        store.set(Vendor::Claude, &ProviderAuthMode::Profile, Some("gone"), &[]).expect("write");
        assert!(provider_for(&store.providers(), Vendor::Claude).active_profile_id.is_none());
    }

    // ------------------------------------------------------- the injection half

    fn profile_with(base_url: Option<&str>, token: Option<&str>) -> ProviderProfileInput {
        ProviderProfileInput {
            id: "p1".to_string(),
            name: "Proxy".to_string(),
            base_url: base_url.map(str::to_string),
            token: token.map(str::to_string),
            models: Vec::new(),
        }
    }

    #[test]
    fn the_active_profile_becomes_the_endpoint_and_credential_a_session_starts_with() {
        let dir = temp_dir("session-env");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[profile_with(Some("http://10.0.0.1:18789"), Some("sk-live"))],
            )
            .expect("write");

        let env = store.session_env(Vendor::Claude);
        assert_eq!(env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://10.0.0.1:18789"));
        // The **bearer** variable, not `ANTHROPIC_API_KEY` -- see `token_env_name`.
        assert_eq!(env.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str), Some("sk-live"));
        assert_eq!(env.len(), 2, "nothing else is injected: {:?}", env.keys().collect::<Vec<_>>());

        // The other vendors are untouched by claude's profile.
        assert!(store.session_env(Vendor::Codex).is_empty());
    }

    #[test]
    fn each_vendor_gets_the_pair_of_variables_its_own_cli_reads() {
        let dir = temp_dir("session-env-vendors");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        for vendor in VENDORS {
            store
                .set(
                    vendor,
                    &ProviderAuthMode::Profile,
                    Some("p1"),
                    &[profile_with(Some("https://proxy.example/v1"), Some("sk-live"))],
                )
                .expect("write");
        }
        let names = |vendor| {
            let mut names: Vec<String> = store.session_env(vendor).into_keys().collect();
            names.sort();
            names
        };
        assert_eq!(names(Vendor::Claude), ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]);
        assert_eq!(names(Vendor::Codex), ["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
        assert_eq!(names(Vendor::Gemini), ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"]);
    }

    #[test]
    fn nothing_is_injected_unless_a_profile_is_both_selected_and_complete() {
        let dir = temp_dir("session-env-off");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));

        // Nothing stored at all: the ordinary machine, and the one that must not change.
        assert!(store.session_env(Vendor::Claude).is_empty());

        // Stored, but the mode says the vendor's own CLI resolves its own credentials. Injecting
        // here would silently override a login the user chose.
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Cli,
                Some("p1"),
                &[profile_with(Some("http://proxy"), Some("sk-live"))],
            )
            .expect("write");
        assert!(store.session_env(Vendor::Claude).is_empty(), "cli mode must resolve its own auth");
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::SettingsFile,
                Some("p1"),
                &[profile_with(Some("http://proxy"), Some("sk-live"))],
            )
            .expect("write");
        assert!(store.session_env(Vendor::Claude).is_empty(), "settings-file mode too");

        // Profile mode, but the selection is dropped by `set` because nothing survives it.
        store.set(Vendor::Claude, &ProviderAuthMode::Profile, Some("p1"), &[]).expect("write");
        assert!(store.session_env(Vendor::Claude).is_empty(), "no profile is selected");

        // Profile mode with a profile that carries a URL and no token: the URL still applies,
        // because "point at my proxy and let the CLI's own login authenticate" is a real
        // configuration and half of one is not a reason to ignore the other half.
        store
            .set(Vendor::Claude, &ProviderAuthMode::Profile, Some("p1"), &[profile_with(Some("http://proxy"), Some(""))])
            .expect("write");
        let env = store.session_env(Vendor::Claude);
        assert_eq!(env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://proxy"));
        assert!(!env.contains_key("ANTHROPIC_AUTH_TOKEN"), "a cleared token must not become an empty one");
    }

    /// **The containment property, asserted across the seam it protects.**
    ///
    /// A profile's credential belongs to the *vendor agent* and to nothing else. `cadre-shell` is a
    /// terminal a human (or an agent) types arbitrary commands into, and its environment is an
    /// allowlist for exactly that reason. This asserts that every variable this module injects is
    /// one that allowlist refuses — so the day somebody adds a vendor whose variable is named, say,
    /// `VENDOR_ENDPOINT_AUTH`, this test says whether it would have leaked into a shell.
    ///
    /// It is a fence on *two* files at once, which is why it lives here rather than in either: the
    /// names are chosen here and the refusal is enforced there.
    #[test]
    fn every_variable_a_profile_injects_is_one_the_shell_allowlist_refuses() {
        let dir = temp_dir("session-env-shell");
        let state = dir.join("state");
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        for vendor in VENDORS {
            store
                .set(
                    vendor,
                    &ProviderAuthMode::Profile,
                    Some("p1"),
                    &[profile_with(Some("https://proxy.example/v1"), Some("sk-live"))],
                )
                .expect("write");
        }
        for vendor in VENDORS {
            for name in store.session_env(vendor).keys() {
                // The **token** variables must be refused by name. The base-URL ones are a
                // different case and are checked below: they carry no credential, and the shell
                // allowlist declines them by simply not naming them.
                if name.contains("TOKEN") || name.contains("KEY") {
                    assert_eq!(
                        cadre_shell::allowlist_violations(&[name.as_str()]).len(),
                        1,
                        "{name} would be forwarded to a shell"
                    );
                }
                assert!(
                    !cadre_shell::shell_env_allowlist().contains(&name.as_str()),
                    "{name} is on the shell allowlist"
                );
            }
        }
    }

    #[test]
    fn a_write_never_touches_a_vendor_file() {
        // The rule this module exists for, as a fence rather than a sentence.
        let dir = temp_dir("no-vendor-write");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let files = [
            (home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"a@example.com"}}"#.to_string()),
            (home.join(".claude").join("settings.json"), r#"{"defaultMode":"acceptEdits"}"#.to_string()),
            (home.join(".codex").join("config.toml"), "model_provider = \"cliproxyapi\"\n".to_string()),
            (home.join(".codex").join("auth.json"), r#"{"OPENAI_API_KEY":"sk-vendor"}"#.to_string()),
        ];
        for (path, body) in &files {
            std::fs::write(path, body).unwrap();
        }

        let store = ProvidersStore::with_home(dir.join("state"), &home);
        for vendor in VENDORS {
            store
                .set(vendor, &ProviderAuthMode::Profile, Some("p1"), &[input("p1", "Proxy", Some("sk-cadre"))])
                .expect("write");
        }
        store.set(Vendor::Claude, &ProviderAuthMode::SettingsFile, None, &[]).expect("write");

        for (path, body) in &files {
            assert_eq!(&std::fs::read_to_string(path).unwrap(), body, "{} was modified", path.display());
        }
        // And everything that *was* written is under CADRE's own directory.
        assert!(dir.join("state").join("providers.json").exists());
    }

    #[test]
    fn a_read_is_answered_and_a_write_from_a_non_owner_is_refused() {
        let dir = temp_dir("answer");
        let store = ProvidersStore::with_home(dir.join("state"), dir.join("home"));
        let read = ClientCommand::MachineProvidersReadCmd(cadre_protocol::generated::MachineProvidersReadCmd {
            r#type: cadre_protocol::generated::MachineProvidersReadCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            request_id: Some("r1".to_string()),
        });
        let event = answer(&store, &advertisement, false, &now, &read).expect("a read is answered");
        let DaemonEvent::MachineProvidersResult(result) = event else { panic!("expected a result") };
        assert_eq!(result.providers.len(), 3);
        assert_eq!(result.request_id.as_deref(), Some("r1"));
        // Present-and-empty, never absent: absent is a claim only an older daemon may make.
        assert_eq!(result.harvest, Some(Vec::new()));

        let write = ClientCommand::MachineProvidersWriteCmd(cadre_protocol::generated::MachineProvidersWriteCmd {
            r#type: cadre_protocol::generated::MachineProvidersWriteCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            vendor: Vendor::Claude,
            mode: ProviderAuthMode::Profile,
            active_profile_id: Some("p1".to_string()),
            profiles: vec![input("p1", "Proxy", Some("sk-secret"))],
            request_id: Some("r2".to_string()),
        });
        let refusal = answer(&store, &advertisement, false, &now, &write).expect("a refusal is answered");
        let DaemonEvent::SessionEvent(event) = refusal else { panic!("expected an error event") };
        assert_eq!(event.request_id.as_deref(), Some("r2"));
        assert!(!store.state_dir_has_providers(), "a refused write must not have written");

        // And with the permit, it lands.
        let written = answer(&store, &advertisement, true, &now, &write).expect("a write is answered");
        assert!(matches!(written, DaemonEvent::MachineProvidersResult(_)));
        assert!(store.state_dir_has_providers());
    }

    #[test]
    fn an_endpoint_is_redacted_before_it_leaves_the_daemon() {
        // A URL carries secrets in two places, and a base URL is a string a person typed. The same
        // `redact_endpoint` a `SessionSummary` endpoint goes through, for the same reason: this
        // frame crosses a relay and lands in a DOM. (Raised by an independent review.)
        let dir = temp_dir("redact");
        let state = dir.join("state");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex").join("config.toml"),
            "model_provider = \"p\"\n[model_providers.p]\nbase_url = \"https://user:sk-secret@host/v1?key=sk-query\"\n",
        )
        .unwrap();
        let store = ProvidersStore::with_home(&state, &home);
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[ProviderProfileInput {
                    id: "p1".to_string(),
                    name: "Proxy".to_string(),
                    base_url: Some("https://user:sk-secret@host/v1".to_string()),
                    token: None,
                    models: Vec::new(),
                }],
            )
            .expect("write");

        let providers = store.providers();
        let frame = serde_json::to_string(&providers).unwrap();
        assert!(!frame.contains("sk-secret"), "userinfo must not reach the wire: {frame}");
        assert!(!frame.contains("sk-query"), "a signed query must not reach the wire: {frame}");
        // The host survives, or the row would describe an endpoint nobody is using.
        assert!(frame.contains("https://host/v1"), "{frame}");
    }

    #[test]
    fn a_hand_edited_file_cannot_make_the_result_frame_unbounded() {
        let dir = temp_dir("bounded");
        let state = dir.join("state");
        std::fs::create_dir_all(&state).unwrap();
        let huge = "x".repeat(MAX_FIELD_CHARS * 4);
        let models: Vec<String> = (0..MAX_MODELS_PER_PROFILE * 3).map(|n| format!("m-{n}")).collect();
        std::fs::write(
            crate::paths::providers_path(&state),
            serde_json::json!({
                "providers": { "claude": { "profiles": [{ "id": "p1", "name": huge, "models": models }] } }
            })
            .to_string(),
        )
        .unwrap();
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        let profile = provider_for(&store.providers(), Vendor::Claude).profiles[0].clone();
        assert_eq!(profile.name.chars().count(), MAX_FIELD_CHARS);
        assert_eq!(profile.models.len(), MAX_MODELS_PER_PROFILE);
    }

    #[test]
    fn a_write_keeps_a_key_this_build_does_not_know_about() {
        // A newer daemon may store a field here, and what it stores is a credential. A typed round
        // trip would delete it on the next write from an older build. (Raised by an independent
        // review.)
        let dir = temp_dir("unknown-keys");
        let state = dir.join("state");
        std::fs::create_dir_all(&state).unwrap();
        std::fs::write(
            crate::paths::providers_path(&state),
            r#"{"schemaVersion":9,"providers":{"codex":{"mode":"profile","futureSecret":"keep me"}}}"#,
        )
        .unwrap();
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        store
            .set(Vendor::Claude, &ProviderAuthMode::SettingsFile, None, &[])
            .expect("write");
        let raw = std::fs::read_to_string(crate::paths::providers_path(&state)).unwrap();
        assert!(raw.contains("futureSecret"), "an untouched vendor's unknown key was dropped: {raw}");
        assert!(raw.contains("schemaVersion"), "a top-level unknown key was dropped: {raw}");
    }

    #[test]
    fn an_unknown_mode_from_a_newer_build_survives_a_round_trip() {
        let dir = temp_dir("open-enum");
        let state = dir.join("state");
        std::fs::create_dir_all(&state).unwrap();
        std::fs::write(
            crate::paths::providers_path(&state),
            r#"{"providers":{"claude":{"mode":"invented-later","profiles":[]}}}"#,
        )
        .unwrap();
        let store = ProvidersStore::with_home(&state, dir.join("home"));
        let mode = provider_for(&store.providers(), Vendor::Claude).mode.clone();
        assert_eq!(mode.to_string(), "invented-later");
    }

    impl ProvidersStore {
        fn state_dir_has_providers(&self) -> bool {
            crate::paths::providers_path(&self.state_dir).exists()
        }
    }
}
