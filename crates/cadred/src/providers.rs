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
//! # What is deliberately *not* here yet
//!
//! **Nothing injects a profile into a spawned session.** Storing the choice and acting on it are
//! separate changes, and the second one needs a narrow, deliberate exception to
//! `cadre_shell::env`'s allowlist — which does not forward `ANTHROPIC_API_KEY` to child processes,
//! on purpose. Widening that allowlist to make a settings page work would trade a real containment
//! property for a convenience. The client says so on the page rather than implying the setting is
//! already live.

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
    /// **Scanned rather than parsed**, and the trade is deliberate: `cadred` has no TOML dependency
    /// and this is a read-only display that is never written back, so the worst case of a scan that
    /// misreads an exotic document is a line the page does not show. Adding a parser to the daemon
    /// for three display strings would be a heavier commitment than the feature is worth. What is
    /// handled is the shape Codex itself writes: a top-level `model_provider`, and the `base_url` /
    /// `env_key` of the matching `[model_providers.<name>]` table.
    fn codex_reference(&self) -> ProviderReference {
        let path = self.home.join(".codex").join("config.toml");
        let display = path.display().to_string();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return ProviderReference { path: None, entries: Vec::new(), detail: None };
        };
        let mut provider: Option<String> = None;
        let mut section = String::new();
        let mut base_url: Option<String> = None;
        let mut env_key: Option<String> = None;
        for line in raw.lines() {
            let line = line.trim();
            if let Some(header) = line.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
                section = header.trim().to_string();
                continue;
            }
            let Some((key, value)) = line.split_once('=') else { continue };
            let (key, value) = (key.trim(), unquote(value.trim()));
            if section.is_empty() && key == "model_provider" {
                provider = Some(value.to_string());
            } else if let Some(name) = section.strip_prefix("model_providers.") {
                // Compared after unquoting, because a provider whose name needs quoting in a table
                // header (`[model_providers.'my proxy']`) is spelled bare in `model_provider`.
                if provider.as_deref() == Some(unquote(name.trim())) {
                    match key {
                        "base_url" => base_url = Some(value.to_string()),
                        // The **name** of the variable Codex reads the key from, never its value.
                        "env_key" => env_key = Some(value.to_string()),
                        _ => {}
                    }
                }
            }
        }
        let mut entries = Vec::new();
        if let Some(provider) = provider {
            entries.push(entry("provider.name", &provider));
        }
        if let Some(base_url) = base_url {
            entries.push(entry("provider.baseUrl", &base_url));
        }
        if let Some(env_key) = env_key {
            entries.push(entry("provider.envKey", &env_key));
        }
        ProviderReference { path: Some(display), entries, detail: None }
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

/// A TOML scalar with its quotes removed. Anything else is returned as it stands.
fn unquote(value: &str) -> &str {
    let value = value.split_once(" #").map_or(value, |(before, _)| before).trim();
    for quote in ['"', '\''] {
        if let Some(inner) = value.strip_prefix(quote).and_then(|rest| rest.strip_suffix(quote)) {
            return inner;
        }
    }
    value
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
