//! **Does this vendor actually work here?** — proved by spending one trivial turn on it.
//!
//! # What nothing else in CADRE could answer
//!
//! Four things look like they answer this and none of them does.
//! [`cadre_adapter::availability::AvailabilityProbe`] answers *is the binary on `PATH`*;
//! [`cadre_adapter::version::VersionProbe`] answers *what `--version` prints*;
//! [`crate::providers::ProvidersStore::describe`]'s `reference` answers *the vendor's own files name
//! an account*; and [`crate::discovery`] — the closest of the four — sends one `GET /models` and its
//! own header says "Not a validation". So a stale OAuth session, a revoked key and a dead proxy in
//! `ANTHROPIC_BASE_URL` all read as ready everywhere in CADRE and fail at the *first real turn*,
//! with the vendor's raw error, in a chat the reader had just started.
//!
//! # Why it goes through the adapter and not through `claude -p "hi"`
//!
//! Because the only useful property of this verdict is that **it cannot pass while a spawn fails**,
//! and a shell-out shares nothing with a spawn but a binary name. Here the turn goes through
//! [`cadre_daemon::AdapterRegistry::resolve`] — the same adapter a `session.spawn` with no adapter
//! id resolves to — and therefore through `adapters::BridgedAdapter::start`, which is the one place
//! [`crate::providers::ProvidersStore::session_env`] is applied. The credential, the endpoint and
//! the machine's default model all reach the probe exactly the way they reach a session, because it
//! is the same code path and not a reconstruction of it.
//!
//! # What a probe is not
//!
//! It is not a session, and the four fences below are what keep it from becoming one by accident:
//!
//! 1. **No session identity.** It never enters [`cadre_daemon::SessionManager`], so it has no
//!    session id, emits no `session.*` event and writes no archive. Vendor persistence is also
//!    disabled: otherwise its transcript is discovered later as an ordinary mirrored chat.
//! 2. **Permission requests are denied.** `hi` needs no tool, so a tool call means the probe's own
//!    assumption broke; denying and reading on is the answer that neither hangs nor grants
//!    something a reader never approved.
//! 3. **A scratch cwd.** A temp directory, removed afterwards — never one of the machine's
//!    registered folders, so a vendor that scans its working directory on startup sees nothing of
//!    the user's.
//! 4. **A hard deadline** ([`PROBE_TIMEOUT`]). A hung CLI is a `fail` carrying a timeout sentence,
//!    not a command that never answers.
//!
//! # Why the daemon never does this on its own
//!
//! A turn costs money, and a headless `cadre up` on a build box has nobody to spend it for. So a
//! *client* asks (`machine.providers.probe`) and a cached verdict answers for free — which is what
//! lets the open box, the new-chat provider picker and the Providers page all ask on mount and
//! between them spend at most one turn per vendor.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use cadre_daemon as dm;
use cadre_protocol::binding::vendor_wire_name;
use cadre_protocol::generated::{
    EventKind, ProviderAuthMode, ProviderProbe, ProviderProbeState, Vendor,
};
use futures::StreamExt as _;
use serde::{Deserialize, Serialize};

use crate::providers::{Executables, ProvidersStore};

/// The prompt. Short on purpose: this bills the user, and the shortest thing that still requires a
/// completed round trip through the vendor's auth is the whole requirement.
pub const PROBE_PROMPT: &str = "hi";

/// Answer `machine.providers.probe` — the whole command, including the reply frame.
///
/// **A closure rather than the [`cadre_daemon::AdapterRegistry`] itself**, matching
/// [`crate::models::RefreshModels`] and [`crate::models::AdvertisedModels`]: the host is handed the
/// *question it can ask*, not the machinery that answers it. `daemon.rs` owns the registry, so it
/// owns this too, and nothing in `host.rs` has to know that a vendor may have several adapters or
/// which of them a default spawn resolves to.
///
/// The `bool` is the write permit. It travels as an argument rather than being captured because the
/// two surfaces that reach this disagree about it: the local socket is the person at the keyboard
/// and passes `true`, while a relay binding passes the machine share role's answer.
///
/// Boxed and pinned because the work is `async` and the host stores this behind a `dyn`. It resolves
/// when every verdict has been **filed**, so the frame it returns is the one this command produced.
pub type ProbeProviders = Arc<
    dyn Fn(
            cadre_protocol::generated::ClientCommand,
            bool,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<Output = Option<cadre_protocol::generated::DaemonEvent>>
                    + Send,
            >,
        > + Send
        + Sync,
>;

/// How long one vendor gets to answer before the verdict is `fail`.
///
/// Generous rather than tight, because the first turn of a cold CLI includes its own start-up: a
/// `claude` that has to resolve a version manager shim and open a TLS connection is seconds before
/// it is anything. Erring long costs a reader a slow *Testing…*; erring short files a `fail` against
/// a vendor that works, which is the failure that would make this feature worse than nothing.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// Where verdicts persist, under the state directory CADRE owns.
///
/// **Not in any vendor's file**, which is the standing rule this module inherits rather than
/// re-decides — see `crate::providers`' module header for the two measured reasons.
const CACHE_FILE: &str = "provider-probes.json";

/// One vendor's persisted verdict. `probing` is deliberately not representable here: see
/// [`in_flight`].
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredVerdict {
    /// `true` for a pass. A bool rather than the wire enum because only two of the four states are
    /// ever persisted, and a file that could hold `probing` would be a file that can lie.
    passed: bool,
    /// The wire spelling of the route that answered.
    route: String,
    checked_at: String,
    key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Which vendors have a turn in flight **right now**, process-wide.
///
/// # Why this is memory and not the file
///
/// Because `probing` is the one state that must not survive the process. A daemon killed mid-probe
/// would otherwise come back holding a verdict it never reached, and every client would render
/// *Testing…* for a turn nobody is running — forever, because the thing that would clear it died.
/// So the file holds only settled verdicts and the transient state lives exactly as long as the
/// task that owns it.
///
/// Process-wide, like [`cadre_adapter::models::model_catalog`] and the availability memo: a machine
/// has one set of vendor processes whatever asks about them, and a per-store map would let two
/// callers each start a turn for the same vendor.
fn in_flight() -> &'static Mutex<Vec<Vendor>> {
    static IN_FLIGHT: OnceLock<Mutex<Vec<Vendor>>> = OnceLock::new();
    IN_FLIGHT.get_or_init(|| Mutex::new(Vec::new()))
}

/// Marks a vendor in flight and clears it on drop — including on a panic or an early `?`.
///
/// A guard rather than two statements, because every exit from [`probe_one`] has to clear the mark
/// and the timeout arm is the one that would be forgotten: a vendor left marked renders *Testing…*
/// with nothing running, which is the same permanent lie [`in_flight`] exists to prevent.
struct InFlightGuard(Vendor);

impl InFlightGuard {
    /// `None` when this vendor is already in flight, which is also the deduplication: two windows
    /// asking at once spend one turn, and the second reads the first one's verdict.
    fn claim(vendor: Vendor) -> Option<Self> {
        let mut held = in_flight().lock().unwrap_or_else(|e| e.into_inner());
        if held.contains(&vendor) {
            return None;
        }
        held.push(vendor);
        Some(Self(vendor))
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut held = in_flight().lock().unwrap_or_else(|e| e.into_inner());
        held.retain(|vendor| *vendor != self.0);
    }
}

fn cache_path(state_dir: &Path) -> std::path::PathBuf {
    state_dir.join(CACHE_FILE)
}

/// Serialises the whole read-modify-write of the cache file.
///
/// # Why a lock and not just careful writing
///
/// Because a verdict is filed with a read, an insert and a write, and **two vendors can be probed
/// concurrently**: two windows can each send a `machine.providers.probe`, and the local socket and a
/// relay binding can each answer one. Both read the same map, each inserts its own vendor, and the
/// second write drops the first vendor's verdict — so a reader who had just tested Claude would see
/// it go back to `unprobed` because somebody tested Codex. [`in_flight`] does not cover this: it
/// deduplicates *the same vendor*, which is a different race. Raised by an independent review.
///
/// Process-wide for the same reason `in_flight` is: one machine, one file.
fn cache_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn read_cache(state_dir: &Path) -> BTreeMap<String, StoredVerdict> {
    let Ok(raw) = std::fs::read_to_string(cache_path(state_dir)) else {
        return BTreeMap::new();
    };
    // A cache is not a setting: a file that cannot be parsed is discarded silently and the next ask
    // re-probes. Nothing a user typed is in here, so there is nothing to preserve and nothing to
    // warn about — unlike `providers.json`, whose parse failure prints.
    serde_json::from_str(&raw).unwrap_or_default()
}

/// File one vendor's verdict **without disturbing anybody else's**.
///
/// The read, the insert and the write happen under [`cache_lock`] as one step, which is what makes
/// concurrent probes of two vendors safe. `state_dir` is a parameter rather than the lock's key
/// because a process has one state directory in practice and a lock per path would be a map to keep
/// in step with nothing.
fn store_verdict(state_dir: &Path, vendor: Vendor, verdict: StoredVerdict) {
    let _guard = cache_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut cache = read_cache(state_dir);
    cache.insert(vendor_wire_name(vendor).to_string(), verdict);
    let Ok(text) = serde_json::to_string_pretty(&cache) else {
        return;
    };
    let _ = std::fs::create_dir_all(state_dir);
    /*
      **Written beside and renamed over**, rather than written in place.

      A direct write is not atomic, so a reader arriving mid-write sees truncated JSON — and
      `read_cache` reads that as *no verdicts at all*, which silently re-bills every vendor. A rename
      over an existing file is atomic on both platforms CADRE runs on, so a reader sees the old map
      or the new one and never half of either.

      Best-effort throughout, deliberately: failing to cache a verdict costs one repeated turn, while
      propagating the error would fail a probe that had already succeeded.
    */
    let temp = cache_path(state_dir).with_extension("json.tmp");
    if std::fs::write(&temp, text).is_ok() {
        let _ = std::fs::rename(&temp, cache_path(state_dir));
    }
}

/// **Everything that could change the answer, as one opaque string.**
///
/// The set is the argument, so it is worth reading as a list rather than as code:
///
/// - the **route** — a verdict proved one of `cli` / `settings-file` / `profile` and says nothing
///   about the other two;
/// - the **binary's identity**: its path, plus size and mtime. That is the same pair
///   [`cadre_adapter::version::VersionProbe`] keys its memo on, and it is here for the same reason —
///   `claude` **updates itself in place**, so a path alone would keep yesterday's verdict against
///   today's build;
/// - the **credential reference** the daemon reads for the vendor, which is what makes a fix
///   invalidate its own stale failure: `claude auth login` rewrites `~/.claude.json`, the reference
///   moves, and the next ask re-probes rather than reporting the failure the login just cured;
/// - the **environment** `session_env` would inject — so a changed `base_url` invalidates.
///
/// - the **credential itself**, which is what makes a *rotation* invalidate. An independent review
///   was right that recording a token as `<present>` cannot: replacing a profile's key while keeping
///   its id, name and endpoint leaves every other input identical, so the verdict reached against
///   the revoked credential survives its replacement — the one staleness this feature cannot
///   afford. `paths::provider_config_version` cannot help, because it excludes token values *on
///   purpose* (it is handed to every viewer of a shared machine). So the digest covers the secret
///   and **never leaves this machine** — see `ProviderProbe`'s note on why there is no `key` field
///   on the wire. Beside `providers.json`, which holds the same token in plaintext, it adds nothing;
/// - the stored configuration's **version token** as well, so a change to a profile's name, id or
///   model list invalidates too without this function having to enumerate them;
/// - the **machine's default model for this vendor**, because the probe deliberately passes
///   `model: None` and lets `BridgedAdapter::start` substitute it — so the turn runs on that model,
///   and a machine whose default is changed from an id its endpoint refuses to one it serves must
///   not keep the failure;
/// - the **ambient values of the vendor's own auth variables** in the *daemon's* environment, for
///   the `cli` route. Those are not in `session_env` (CADRE injects nothing there), but a session
///   inherits them, so a daemon restarted under a different `ANTHROPIC_BASE_URL` would otherwise
///   reuse a verdict reached against a different endpoint. Recorded under the same
///   presence-not-value rule.
///
/// The result is **daemon-local**. That is the condition under which covering the credential is
/// acceptable, and it is why `ProviderProbe` carries no `key`: a digest over a secret that crossed a
/// relay to a non-owner would be an oracle, while one sitting next to the plaintext it describes is
/// not a new fact about anything.
fn cache_key(store: &ProvidersStore, vendor: Vendor, executables: &Executables) -> String {
    use sha2::Digest as _;
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!("vendor={}", vendor_wire_name(vendor)));
    // Metadata only: managed credential files remain exclusively vendor-owned. Login or
    // selection invalidates the prior account's verdict; sealing and relabeling do not.
    let accounts = crate::provider_accounts::ProviderAccounts::new(store.state_dir());
    if store.state_dir().join("provider-accounts").exists() {
        match accounts.list() {
            Ok(index) => {
                let selected = index.selected.get(vendor_wire_name(vendor));
                if let Some(account) = index.accounts.iter().find(|a| Some(&a.id) == selected) {
                    parts.push(format!(
                        "native-account={}:{}",
                        account.id, account.login_revision
                    ));
                }
            }
            Err(error) => parts.push(format!("native-accounts-error={error}")),
        }
    }
    parts.push(format!(
        "route={}",
        route_wire(store.resolved_route(vendor))
    ));
    parts.push(format!(
        "config={}",
        crate::paths::provider_config_version(
            crate::paths::read_providers_config(store.state_dir()).get(vendor_wire_name(vendor))
        )
    ));
    parts.push(format!(
        "default-model={}",
        crate::models::ModelsStore::new(store.state_dir())
            .default_model(vendor)
            .unwrap_or_default()
    ));
    for name in ambient_auth_names(vendor) {
        match std::env::var(name) {
            Ok(value) => parts.push(format!("ambient:{name}={value}")),
            Err(_) => parts.push(format!("ambient:{name}=<unset>")),
        }
    }

    if let Some((_, report)) = executables.iter().find(|(named, _)| *named == vendor) {
        parts.push(format!("path={}", report.path.clone().unwrap_or_default()));
        // `--version` warms asynchronously after daemon startup. Its transition from None to
        // Some must not invalidate a paid probe against the same file. Path + size + mtime below
        // already identify the executable and still invalidate an actual vendor upgrade.
        if let Some(stat) = report
            .path
            .as_deref()
            .and_then(|path| std::fs::metadata(path).ok())
        {
            parts.push(format!("size={}", stat.len()));
            // Rendered as a duration since the epoch rather than as a formatted date: this is
            // compared, never displayed, and a platform whose mtime is unavailable contributes
            // nothing rather than a zero that would collide with a real timestamp.
            if let Ok(modified) = stat.modified().and_then(|at| {
                at.duration_since(std::time::UNIX_EPOCH)
                    .map_err(|e| std::io::Error::other(e.to_string()))
            }) {
                parts.push(format!("mtime={}", modified.as_millis()));
            }
        }
    }

    // **Values, credentials included.** See the note above: this digest stays on the machine, and
    // covering the token is the only way a rotation invalidates the verdict it revoked.
    for (name, value) in store.session_env(vendor) {
        parts.push(format!("env:{name}={value}"));
    }

    for provider in store.providers() {
        if provider.vendor != vendor {
            continue;
        }
        if let Some(reference) = provider.reference {
            for item in reference.entries {
                parts.push(format!("ref:{}={}", item.key, item.value));
            }
        }
    }

    let digest = sha2::Sha256::digest(parts.join("\n").as_bytes());
    digest
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The variables a vendor reads from its **own** environment when CADRE injects nothing.
///
/// Only the ones that change where a turn goes or whether it authenticates. Not `PATH` and not
/// `HOME`: the binary's identity is already in the key by path and mtime, and a `HOME` that moved
/// under a running daemon is a state with much larger problems than a stale verdict.
fn ambient_auth_names(vendor: Vendor) -> &'static [&'static str] {
    match vendor {
        Vendor::Claude => &[
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_API_KEY",
        ],
        Vendor::Codex => &["OPENAI_BASE_URL", "OPENAI_API_KEY"],
        _ => &[],
    }
}

fn route_wire(route: ProviderAuthMode) -> String {
    match route {
        ProviderAuthMode::Cli => "cli".to_string(),
        ProviderAuthMode::SettingsFile => "settings-file".to_string(),
        ProviderAuthMode::Profile => "profile".to_string(),
        other => format!("{other}"),
    }
}

/// **What each vendor's `probe` field should say right now**, without spending anything.
///
/// Every vendor gets an entry, and the state is the honest reading of three sources in order: a
/// turn in flight is `probing`; a stored verdict whose key still describes the world is `pass` or
/// `fail`; anything else — never asked, or asked before something moved — is `unprobed`.
///
/// **`unprobed` rather than an absent field**, which is the whole backward-compatibility mechanism
/// and is stated on the wire type: a daemon that supports probing always reports one of the four
/// states, so an *absent* `probe` means only "this daemon predates the feature". That is what lets a
/// client disable a picker entry on `unprobed` — a probe is being asked for and settles in seconds —
/// while leaving it enabled where no verdict is ever coming, instead of disabling every vendor on
/// every older daemon with no control anywhere able to fix it.
#[must_use]
pub fn verdicts(store: &ProvidersStore, executables: &Executables) -> Vec<(Vendor, ProviderProbe)> {
    let cache = read_cache(store.state_dir());
    let held = in_flight()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    crate::providers::VENDORS
        .iter()
        .map(|vendor| {
            let route = store.resolved_route(*vendor);
            if held.contains(vendor) {
                /*
                  **`probing` carries the verdict it is re-testing**, where there is one.

                  The state alone would make a forced re-test of a broken vendor look momentarily
                  like a vendor nobody had ever tested: the error would vanish from the warning and
                  the row would fall back to "configured" for the length of the turn. So the last
                  settled entry's fields ride along and only `state` says a turn is in flight —
                  which is what `AgentStatus.probing` documents on the client side, and an
                  independent review was right that without this the two disagreed.

                  Unfiltered by key deliberately: this is what the *previous* verdict said, and the
                  turn now running is the thing that will replace it.
                */
                let previous = cache.get(vendor_wire_name(*vendor));
                return (
                    *vendor,
                    ProviderProbe {
                        state: ProviderProbeState::Probing,
                        route: previous
                            .map_or(route, |entry| ProviderAuthMode::from(entry.route.clone())),
                        checked_at: previous.map(|entry| entry.checked_at.clone()),
                        error: previous.and_then(|entry| entry.error.clone()),
                    },
                );
            }
            let key = cache_key(store, *vendor, executables);
            let stored = cache
                .get(vendor_wire_name(*vendor))
                .filter(|entry| entry.key == key);
            let probe = match stored {
                Some(entry) => ProviderProbe {
                    state: if entry.passed {
                        ProviderProbeState::Pass
                    } else {
                        ProviderProbeState::Fail
                    },
                    // The route the verdict was *reached* under, read back off the entry rather
                    // than recomputed: they agree today because the key covers the route, and
                    // reporting the stored one keeps that an invariant of the data instead of a
                    // property two call sites happen to share.
                    route: ProviderAuthMode::from(entry.route.clone()),
                    checked_at: Some(entry.checked_at.clone()),
                    error: entry.error.clone(),
                },
                None => ProviderProbe {
                    state: ProviderProbeState::Unprobed,
                    route,
                    checked_at: None,
                    error: None,
                },
            };
            (*vendor, probe)
        })
        .collect()
}

/// Spend a turn on each vendor that needs one, and file the verdicts.
///
/// `force` is what **Test** sends and the only thing that does: an automatic ask must be answerable
/// from the cache, or a page render would bill somebody.
///
/// **Vendors are probed in sequence, not joined**, for the reason
/// `daemon::start_daemon`'s model refresh gives: two of them at once means two vendor processes on a
/// machine the reader is also using.
pub async fn probe(
    registry: &dm::AdapterRegistry,
    store: &ProvidersStore,
    executables: &Executables,
    vendors: &[Vendor],
    force: bool,
    // `Send + Sync` for the reason `answer_discovery`'s is: this future is boxed into a host handler
    // that must be `Send`, so everything held across the vendor's turn has to be too.
    now: &(dyn Fn() -> String + Send + Sync),
) {
    for vendor in vendors {
        probe_one(registry, store, executables, *vendor, force, now).await;
    }
}

/// The answer to `machine.providers.probe`, or `None` when the command is not that one.
///
/// **Async, and therefore its own function rather than an arm of [`crate::providers::answer`]** —
/// the same split, for the same reason, as `answer_discovery`: that function is synchronous because
/// every other `machine.providers.*` operation is a sub-kilobyte read of one local file, and folding
/// a vendor turn into it would put a page's read behind a CLI's start-up.
///
/// The reply is an ordinary `machine.providers.result`, which is the point of hanging the verdict on
/// [`cadre_protocol::generated::MachineProvider`]: there is no second event type for a client to
/// learn, and the frame a probe returns is the same frame its read returns, so the Providers page,
/// the open box and the new-chat picker all update from the shape they already handle.
///
/// # Owner only
///
/// `may_write` gates it, with the permit a provider *write* uses. Not because a verdict is
/// sensitive, but because **spending a turn spends the machine owner's credential** — a capability
/// rather than a reading, and one a viewer with `read` on a shared machine has not been given. Same
/// rule and same resolver as `answer_discovery`.
pub async fn answer_probe(
    registry: &dm::AdapterRegistry,
    store: &ProvidersStore,
    advertised: &(dyn Fn() -> dm::registry::AdapterAdvertisement + Send + Sync),
    executables: &Executables,
    may_write: bool,
    now: &(dyn Fn() -> String + Send + Sync),
    command: &cadre_protocol::generated::ClientCommand,
) -> Option<cadre_protocol::generated::DaemonEvent> {
    let cadre_protocol::generated::ClientCommand::MachineProvidersProbeCmd(cmd) = command else {
        return None;
    };
    if !may_write {
        return Some(crate::providers::probe_refusal(
            "only the machine's owner can spend a turn testing how it authenticates",
            cmd.request_id.clone(),
            now,
        ));
    }
    /*
      **Absent `vendors` means what the machine says it can launch, not every vendor CADRE knows.**

      Probing a vendor whose binary is not there costs a guaranteed failure and files a verdict that
      says nothing the `unavailable` list did not already say better — with the resolver's own
      sentence, which is what the open box already renders for that case. So the default set is
      `capabilities`, and an explicitly named vendor is still honoured: a reader pressing Test on a
      row is entitled to the attempt and to its error.
    */
    let wanted: Vec<Vendor> = match &cmd.vendors {
        Some(named) if !named.is_empty() => named.clone(),
        _ => advertised().capabilities,
    };
    probe(
        registry,
        store,
        executables,
        &wanted,
        cmd.force.unwrap_or(false),
        now,
    )
    .await;
    // Read *after* the probes, so the frame carries the verdicts this command produced rather than
    // the ones it replaced.
    Some(crate::providers::result(
        store,
        &|| advertised(),
        executables,
        cmd.request_id.clone(),
    ))
}

async fn probe_one(
    registry: &dm::AdapterRegistry,
    store: &ProvidersStore,
    executables: &Executables,
    vendor: Vendor,
    force: bool,
    // `Send + Sync` for the reason `answer_discovery`'s is: this future is boxed into a host handler
    // that must be `Send`, so everything held across the vendor's turn has to be too.
    now: &(dyn Fn() -> String + Send + Sync),
) {
    let key = cache_key(store, vendor, executables);
    if !force {
        let cache = read_cache(store.state_dir());
        if cache
            .get(vendor_wire_name(vendor))
            .is_some_and(|entry| entry.key == key)
        {
            return;
        }
    }
    /*
      Claimed *before* the turn and released by the guard's `Drop`, so every exit clears it.

      A second asker meeting the claim **returns without waiting**, and its reply therefore carries
      `probing` rather than a verdict — which is what the caller renders as *Testing…*. It does not
      start a rival CLI, which is the point of the claim; what it does not do is block a relay
      connection for up to `PROBE_TIMEOUT` behind somebody else's turn. The client re-asks when it
      sees `probing`, which is what closes the loop (an independent review caught that an earlier
      comment here claimed the second asker read the first's verdict — it does not).
    */
    let Some(_guard) = InFlightGuard::claim(vendor) else {
        return;
    };
    let route = store.resolved_route(vendor);
    let outcome = spend_a_turn(registry, vendor, Some(store.state_dir())).await;
    store_verdict(
        store.state_dir(),
        vendor,
        StoredVerdict {
            passed: outcome.is_ok(),
            route: route_wire(route),
            checked_at: now(),
            // The key computed *before* the turn, not after: a credential file rewritten while the
            // probe ran describes a world this verdict did not test, and storing that key would
            // claim it did.
            key,
            // Bounded, because this is the one field whose content comes from a process CADRE does
            // not control and lands in a file. The same ceiling `providers::bounded` applies to
            // every other vendor-sourced string that reaches disk here.
            error: outcome.err().map(|message| bounded_error(&message)),
        },
    );
}

/// The most of a vendor's error text that is kept.
///
/// Enough for an HTTP status and a sentence, and short of a CLI that decides to print its whole
/// help. The cache is read on every `machine.providers.read`, so an unbounded field would put a
/// vendor's stdout on the wire once per page render.
const MAX_ERROR_CHARS: usize = 512;

fn bounded_error(message: &str) -> String {
    let trimmed = message.trim();
    if trimmed.chars().count() <= MAX_ERROR_CHARS {
        return trimmed.to_string();
    }
    trimmed.chars().take(MAX_ERROR_CHARS).collect::<String>() + "…"
}

/// One turn, and the only thing that decides `pass`.
///
/// `Ok(())` means an assistant reply arrived. Every `Err` carries the vendor's own sentence, because
/// composing a CADRE one here would throw away the only thing in the whole feature that tells a
/// person what to fix.
async fn spend_a_turn(
    registry: &dm::AdapterRegistry,
    vendor: Vendor,
    state_dir: Option<&Path>,
) -> Result<(), String> {
    spend_a_turn_in(
        registry,
        vendor,
        &crate::mirror::claude_projects_root(),
        state_dir,
    )
    .await
}

/// The probe's scratch cwd, and the tidy-up after it: on drop -- every exit of
/// [`spend_a_turn_in`], a failed start and a dropped future included -- the empty
/// `~/.claude/projects/<scratch>/memory/` Claude made for it is removed (#998), then the scratch
/// directory itself. Only directories named for this scratch and holding no file are touched; see
/// [`crate::mirror::remove_empty_project_dirs`].
struct ProbeScratch {
    dir: tempfile::TempDir,
    vendor: Vendor,
    projects_root: std::path::PathBuf,
}

impl Drop for ProbeScratch {
    fn drop(&mut self) {
        if self.vendor == Vendor::Claude {
            if let Some(name) = self.dir.path().file_name().and_then(|n| n.to_str()) {
                crate::mirror::remove_empty_project_dirs(&self.projects_root, name);
            }
        }
    }
}

/// [`spend_a_turn`] with Claude's projects root injected, so a test can point it at a temp home.
async fn spend_a_turn_in(
    registry: &dm::AdapterRegistry,
    vendor: Vendor,
    projects_root: &Path,
    state_dir: Option<&Path>,
) -> Result<(), String> {
    // `resolve(vendor, None)` — the adapter a `session.spawn` naming no adapter id gets, so the
    // probe verifies the route the *default* spawn takes rather than one of the vendor's others.
    let adapter = registry
        .resolve(vendor, None)
        .ok_or_else(|| format!("this daemon has no {} adapter", vendor_wire_name(vendor)))?;
    let mut scratch = ProbeScratch {
        dir: tempfile::Builder::new()
            .prefix("cadre-probe-")
            .tempdir()
            .map_err(|e| format!("could not make a scratch directory to probe in: {e}"))?,
        vendor,
        projects_root: projects_root.to_path_buf(),
    };
    /*
      **The deadline is inside this function, not around it**, and that is the fix for a leak an
      independent review found rather than a stylistic choice.

      Wrapping the whole of `spend_a_turn` in `tokio::time::timeout` *drops* the future when the
      deadline passes — so the `session.stop()` at the bottom never runs, and a hung vendor CLI is
      left running with nobody holding a handle to it. Every probe against a wedged `claude` would
      leak one. The same hole was open on the `?` after `send`.

      So the session is started first, and everything that can fail after that point runs with the
      handle in scope and funnels through one `stop`. Only the *start* is left outside, because
      there is nothing to stop until it returns — and `AgentAdapter::start` failing is a fast local
      error rather than a wait.
    */
    let probe_id = format!("provider-probe-{}", uuid::Uuid::new_v4());
    let started = adapter
        .start(dm::SpawnOptions {
            cwd: scratch.dir.path().display().to_string(),
            // Internal adapter option: normal session spawns reserve this key because they must
            // remain resumable. A probe bypasses the session manager and must leave no transcript.
            args: BTreeMap::from([("persistSession".into(), serde_json::json!(false))]),
            // No model, so the machine's own default applies exactly as it would to a session —
            // `BridgedAdapter::start` substitutes it, which is part of what makes this the same
            // path rather than a similar one.
            model: None,
            // No vendor flag: CADRE's own gate answers approvals, and this probe answers them by
            // refusing. See the module header's fence 2.
            permission_mode: None,
            bypass_approvals: false,
            // Empty, so nothing displaces the profile's own credentials
            // (`adapters::displaces_profile`).
            env: BTreeMap::new(),
            mcp_servers: BTreeMap::new(),
            cols: None,
            rows: None,
            // Internal custody identity; owner_local stays false so no plugin tools are offered.
            session_id: Some(probe_id.clone()),
            owner_local: false,
            native_account_authorized: true,
            provider_account_source: None,
            tool_free_planning: false,
        })
        .await;
    // The bridge pinned the actual launch before start, even when the vendor failed. Clean the
    // scratch project under that home, rather than whichever profile is selected afterwards.
    if vendor == Vendor::Claude {
        if let Some(state_dir) = state_dir {
            if let Ok(Some(home)) = crate::provider_accounts::ProviderAccounts::new(state_dir)
                .transcript_home(vendor, Some(&probe_id), None)
            {
                scratch.projects_root = home.join("projects");
            }
        }
    }
    let dm::StartedAgent { session, events } = started.map_err(|e| e.to_string())?;
    // Everything from here to `stop` runs under one deadline and one handle. `await`ing this inner
    // future can never skip the stop below, because the timeout is applied to *it* rather than to
    // the whole function.
    let verdict = tokio::time::timeout(PROBE_TIMEOUT, one_turn(&*session, events, vendor))
        .await
        .unwrap_or_else(|_| {
            // The vendor's own words are what every other failure carries, and a timeout has none —
            // so this is the one message CADRE writes itself, and it says what was waited for.
            Err(format!(
                "{} did not answer within {}s",
                vendor_wire_name(vendor),
                PROBE_TIMEOUT.as_secs()
            ))
        });
    // Asked to stop whatever the verdict, and **on every path including the timeout**: a probe that
    // left a vendor process running would be a background CLI nobody can see, holding a turn lock on
    // nothing. `scratch` is dropped after this, so the temp directory -- and the empty project
    // directory Claude made for it -- outlive the child.
    let _ = session.stop().await;
    drop(scratch);
    verdict
}

/// Send `hi` and read until something settles it. Split out so the deadline can wrap *this* rather
/// than the session's whole lifetime — see [`spend_a_turn`].
async fn one_turn(
    session: &dyn dm::AgentSession,
    mut events: dm::EventStream,
    vendor: Vendor,
) -> Result<(), String> {
    session
        .send(PROBE_PROMPT)
        .await
        .map_err(|e| e.to_string())?;

    let mut verdict: Result<(), String> = Err(format!(
        "{} started but produced no reply",
        vendor_wire_name(vendor)
    ));
    while let Some(event) = events.next().await {
        let event = match event {
            Ok(event) => event,
            Err(err) => {
                verdict = Err(err.to_string());
                break;
            }
        };
        match event.kind {
            // The one thing that proves the route: the vendor authenticated and answered.
            EventKind::AssistantText => {
                verdict = Ok(());
                break;
            }
            EventKind::Error => {
                verdict = Err(error_text(&event.data).unwrap_or_else(move || {
                    format!(
                        "{} reported an error with no message",
                        vendor_wire_name(vendor)
                    )
                }));
                break;
            }
            // Fence 2: `hi` needs no tool, so this is the probe's assumption breaking rather than
            // something to grant. Denied and read past — the vendor may still answer in words,
            // which is a pass, and if it does not the deadline files the failure.
            EventKind::PermissionRequest => {
                if let Some(request_id) = request_id_of(&event.data) {
                    let _ = session
                        .respond_permission(
                            &request_id,
                            dm::Decision::Deny,
                            dm::ApprovalScope::Once,
                            None,
                        )
                        .await;
                }
            }
            _ => {}
        }
    }
    verdict
}

fn error_text(data: &serde_json::Value) -> Option<String> {
    let text = data.get("message")?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn request_id_of(data: &serde_json::Value) -> Option<String> {
    Some(data.get("requestId")?.as_str()?.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn provider_probes_request_no_persistence_at_the_adapter_boundary() {
        struct RecordingAdapter(Mutex<Option<dm::SpawnOptions>>);
        #[async_trait::async_trait]
        impl dm::AgentAdapter for RecordingAdapter {
            fn id(&self) -> &str {
                "claude"
            }
            fn vendor(&self) -> Vendor {
                Vendor::Claude
            }
            fn capabilities(&self) -> dm::AdapterCapabilities {
                dm::AdapterCapabilities {
                    interactive_approvals: true,
                    mode: None,
                }
            }
            async fn start(
                &self,
                opts: dm::SpawnOptions,
            ) -> Result<dm::StartedAgent, dm::AgentError> {
                *self.0.lock().unwrap() = Some(opts);
                Err(dm::AgentError::new("recorded without starting a vendor"))
            }
        }
        let adapter = Arc::new(RecordingAdapter(Mutex::new(None)));
        let mut registry = dm::AdapterRegistry::new();
        registry.register(adapter.clone());
        assert!(spend_a_turn(&registry, Vendor::Claude, None).await.is_err());
        let recorded = adapter.0.lock().unwrap();
        let opts = recorded.as_ref().expect("the probe reached the adapter");
        assert!(opts.native_account_authorized && !opts.owner_local);
        assert!(opts
            .session_id
            .as_deref()
            .unwrap()
            .starts_with("provider-probe-"));
        assert_eq!(
            opts.args.get("persistSession"),
            Some(&serde_json::json!(false))
        );
        assert!(
            !Path::new(&opts.cwd).exists(),
            "the scratch directory was cleaned up"
        );
    }

    /// #998: Claude creates `~/.claude/projects/<sanitized cwd>/memory/` for the probe's scratch
    /// cwd even with persistence off. The probe removes that empty directory, and nothing else: a
    /// real project's (empty) memory directory stays. (A scratch-named directory holding a file is
    /// kept too; the shared helper's own test in `prompt_enhance` covers that.)
    #[tokio::test]
    async fn a_claude_probe_removes_the_empty_project_dir_it_caused_and_nothing_else() {
        /// Does what Claude Code 2.1.280 does on start: make the project's empty memory directory.
        struct LitteringAdapter {
            projects_root: std::path::PathBuf,
            made: Mutex<Option<std::path::PathBuf>>,
        }
        #[async_trait::async_trait]
        impl dm::AgentAdapter for LitteringAdapter {
            fn id(&self) -> &str {
                "claude"
            }
            fn vendor(&self) -> Vendor {
                Vendor::Claude
            }
            fn capabilities(&self) -> dm::AdapterCapabilities {
                dm::AdapterCapabilities {
                    interactive_approvals: true,
                    mode: None,
                }
            }
            async fn start(
                &self,
                opts: dm::SpawnOptions,
            ) -> Result<dm::StartedAgent, dm::AgentError> {
                let sanitized: String = opts
                    .cwd
                    .chars()
                    .map(|c| {
                        if matches!(c, '/' | '\\' | ':' | '.') {
                            '-'
                        } else {
                            c
                        }
                    })
                    .collect();
                let project = self.projects_root.join(sanitized);
                std::fs::create_dir_all(project.join("memory")).unwrap();
                *self.made.lock().unwrap() = Some(project);
                Err(dm::AgentError::new("littered without starting a vendor"))
            }
        }
        let home = tempfile::tempdir().unwrap();
        let projects_root = home.path().join(".claude").join("projects");
        let real = projects_root.join("-Users-me-project").join("memory");
        std::fs::create_dir_all(&real).unwrap();
        let adapter = Arc::new(LitteringAdapter {
            projects_root: projects_root.clone(),
            made: Mutex::new(None),
        });
        let mut registry = dm::AdapterRegistry::new();
        registry.register(adapter.clone());

        assert!(
            spend_a_turn_in(&registry, Vendor::Claude, &projects_root, None)
                .await
                .is_err()
        );
        let made = adapter
            .made
            .lock()
            .unwrap()
            .clone()
            .expect("the probe started Claude");
        assert!(
            !made.exists(),
            "the empty project directory the probe caused is removed: {}",
            made.display()
        );
        assert!(
            real.is_dir(),
            "a real project's memory directory is untouched"
        );
    }

    fn store(dir: &Path) -> ProvidersStore {
        ProvidersStore::with_home(dir.join("state"), dir.join("home"))
    }

    #[test]
    fn native_account_selection_and_login_invalidate_probe_but_sealing_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = crate::provider_accounts::ProviderAccounts::new(store.state_dir());
        let a = accounts.create(Vendor::Claude, "A").unwrap();
        let b = accounts.create(Vendor::Claude, "B").unwrap();
        let ambient = cache_key(&store, Vendor::Claude, &Vec::new());
        accounts.select(Vendor::Claude, Some(&a.id)).unwrap();
        let before_login = cache_key(&store, Vendor::Claude, &Vec::new());
        assert_ne!(ambient, before_login);
        accounts.login(Vendor::Claude, &a.id, |_| Ok(())).unwrap();
        let logged_in = cache_key(&store, Vendor::Claude, &Vec::new());
        assert_ne!(before_login, logged_in);
        accounts
            .prepare(
                Vendor::Claude,
                "probe-test",
                None,
                &dir.path().join("ambient"),
                true,
                true,
            )
            .unwrap();
        assert_eq!(logged_in, cache_key(&store, Vendor::Claude, &Vec::new()));
        accounts.select(Vendor::Claude, Some(&b.id)).unwrap();
        assert_ne!(logged_in, cache_key(&store, Vendor::Claude, &Vec::new()));
    }

    #[test]
    fn provider_probes_stay_cached_when_the_async_version_read_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let binary = dir.path().join("claude");
        std::fs::write(&binary, b"binary-v1").unwrap();
        let mut executables: Executables = serde_json::from_value(serde_json::json!([
            ["claude", {"path": binary}]
        ]))
        .unwrap();
        let cold = cache_key(&store, Vendor::Claude, &executables);
        executables[0].1.version = Some("2.1.268".into());
        assert_eq!(
            cold,
            cache_key(&store, Vendor::Claude, &executables),
            "warming --version is not a change to the executable or credentials"
        );
        let modified = std::fs::metadata(&binary).unwrap().modified().unwrap();
        std::fs::write(&binary, b"binary-v2").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&binary)
            .unwrap()
            .set_modified(modified + Duration::from_secs(2))
            .unwrap();
        assert_ne!(
            cold,
            cache_key(&store, Vendor::Claude, &executables),
            "a same-size replacement must invalidate through mtime"
        );
        std::fs::write(&binary, b"a genuinely different binary").unwrap();
        assert_ne!(
            cold,
            cache_key(&store, Vendor::Claude, &executables),
            "replacing the binary must still invalidate the verdict"
        );
    }

    /// Serialises the cases that read or write [`in_flight`].
    ///
    /// That set is **process-wide by design** — a machine has one set of vendor processes whatever
    /// asks about them — and `cargo test` runs these in parallel threads of one process. So a case
    /// holding a claim for gemini and a case asserting that every vendor is `unprobed` are not
    /// independent, and they interleaved on the first run: the second saw the first's claim and read
    /// it as `probing`.
    ///
    /// A lock rather than a weaker assertion, because "every vendor is unprobed" is exactly the
    /// claim worth keeping — it is what a fresh install reports, and the wire's whole
    /// backward-compatibility story rests on it. `into_inner` on a poisoned lock for the reason the
    /// production code does it: a panic in one case must not cascade into unrelated failures.
    fn in_flight_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn a_vendor_nobody_has_asked_about_is_unprobed_rather_than_absent() {
        let _serial = in_flight_lock();
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let verdicts = verdicts(&store, &Vec::new());
        assert_eq!(verdicts.len(), crate::providers::VENDORS.len());
        for (vendor, probe) in verdicts {
            assert_eq!(
                probe.state,
                ProviderProbeState::Unprobed,
                "{} should be unprobed",
                vendor_wire_name(vendor)
            );
            assert!(probe.checked_at.is_none());
            assert!(probe.error.is_none());
        }
    }

    /// The cache's whole purpose: a verdict is only reported while it still describes the world.
    #[test]
    fn a_verdict_survives_a_reread_and_dies_when_an_input_moves() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let key = cache_key(&store, Vendor::Claude, &Vec::new());
        store_verdict(
            store.state_dir(),
            Vendor::Claude,
            StoredVerdict {
                passed: true,
                route: "cli".to_string(),
                checked_at: "2026-09-09T00:00:00.000Z".to_string(),
                key,
                error: None,
            },
        );

        let claude = |store: &ProvidersStore| {
            verdicts(store, &Vec::new())
                .into_iter()
                .find(|(vendor, _)| *vendor == Vendor::Claude)
                .expect("claude is probed")
                .1
        };
        assert_eq!(claude(&store).state, ProviderProbeState::Pass);

        // Move one input the key covers — the route — and the same file must stop answering.
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::SettingsFile,
                None,
                &[],
                None,
            )
            .expect("switching mode");
        assert_eq!(
            claude(&store).state,
            ProviderProbeState::Unprobed,
            "a verdict reached under `cli` says nothing about `settings-file`"
        );
    }

    /// **A viewer on a shared machine cannot spend the owner's credential**, and the refusal has to
    /// happen before anything starts.
    ///
    /// The same rule and the same permit as `machine.providers.discover`, and here the stake is
    /// larger than a request to a gateway: this starts a vendor agent and runs a turn on somebody
    /// else's box. Asserted on the *cache* rather than on the message alone, because a refusal that
    /// still probed would have spent the turn before saying no.
    #[tokio::test]
    async fn a_viewer_who_may_not_write_cannot_spend_a_turn_on_this_machine() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let registry = dm::AdapterRegistry::new();
        let command = cadre_protocol::generated::ClientCommand::MachineProvidersProbeCmd(
            cadre_protocol::generated::MachineProvidersProbeCmd {
                r#type: cadre_protocol::generated::MachineProvidersProbeCmd::TYPE.to_string(),
                machine_id: "m1".to_string(),
                vendors: Some(vec![Vendor::Claude]),
                force: Some(true),
                request_id: Some("r1".to_string()),
            },
        );
        let answer = answer_probe(
            &registry,
            &store,
            &|| dm::registry::AdapterAdvertisement::default(),
            &Vec::new(),
            false,
            &|| "2026-09-09T00:00:00.000Z".to_string(),
            &command,
        )
        .await
        .expect("a refusal is still an answer");
        let cadre_protocol::generated::DaemonEvent::SessionEvent(event) = answer else {
            panic!("expected the out-of-band refusal, got {answer:?}")
        };
        let message = event
            .event
            .data
            .and_then(|data| {
                data.get("message")
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default();
        assert!(message.contains("owner"), "{message}");
        assert!(
            read_cache(store.state_dir()).is_empty(),
            "a refused probe must not have spent a turn first"
        );
    }

    /// **Filing one vendor's verdict must not drop another's.**
    ///
    /// Two windows can each send a probe, and the local socket and a relay binding can each answer
    /// one, so two vendors are filed concurrently against one file. An unlocked read-insert-write
    /// loses whichever landed first — a reader who had just tested Claude would watch it go back to
    /// `unprobed` because somebody tested Codex. Raised by an independent review; `in_flight` does
    /// not cover it, because that deduplicates one vendor rather than serialising the file.
    #[test]
    fn filing_one_vendors_verdict_keeps_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let verdict = |route: &str| StoredVerdict {
            passed: true,
            route: route.to_string(),
            checked_at: "2026-09-09T00:00:00.000Z".to_string(),
            key: "k".to_string(),
            error: None,
        };
        store_verdict(store.state_dir(), Vendor::Claude, verdict("cli"));
        store_verdict(store.state_dir(), Vendor::Codex, verdict("profile"));

        let cache = read_cache(store.state_dir());
        assert_eq!(cache.len(), 2, "both verdicts survive: {cache:?}");
        assert_eq!(cache[vendor_wire_name(Vendor::Claude)].route, "cli");
        assert_eq!(cache[vendor_wire_name(Vendor::Codex)].route, "profile");
    }

    /// **A rotated credential invalidates its own verdict**, which recording a token as `<present>`
    /// alone does not achieve.
    ///
    /// Replace a profile's key while keeping its id, name and endpoint and every other input this
    /// key covers is unchanged — so the verdict reached against the *revoked* credential would
    /// survive its replacement, which is the one staleness this feature cannot afford. The stored
    /// configuration's version token is what closes it: a one-way digest of every stored field,
    /// including the secret, already on the wire as `providerVersions`. Raised by an independent
    /// review.
    #[test]
    fn rotating_a_token_moves_the_key_although_nothing_visible_changed() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let profile = |token: &str| cadre_protocol::generated::ProviderProfileInput {
            id: "p1".to_string(),
            name: "one".to_string(),
            base_url: Some("https://gw.example/v1".to_string()),
            token: Some(token.to_string()),
            models: Vec::new(),
        };
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[profile("sk-old")],
                None,
            )
            .expect("first token");
        let before = cache_key(&store, Vendor::Claude, &Vec::new());
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[profile("sk-new")],
                None,
            )
            .expect("rotated token");
        assert_ne!(before, cache_key(&store, Vendor::Claude, &Vec::new()));
    }

    /// The probe runs on the machine's default model, so changing that model has to invalidate.
    ///
    /// `spend_a_turn` passes `model: None` on purpose and lets `BridgedAdapter::start` substitute
    /// the machine default — which means the turn ran on it. A machine whose default moves from an
    /// id its endpoint refuses to one it serves must not keep the failure. Raised by an independent
    /// review.
    #[test]
    fn changing_the_machines_default_model_moves_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let models = crate::models::ModelsStore::new(store.state_dir());
        let before = cache_key(&store, Vendor::Claude, &Vec::new());
        models
            .set(
                Vendor::Claude,
                &[],
                &crate::paths::DefaultModelWrite::Set("claude-opus-5".to_string()),
                None,
            )
            .expect("storing a machine default");
        assert_ne!(before, cache_key(&store, Vendor::Claude, &Vec::new()));
    }

    /// **No credential in plaintext, anywhere the verdict is written or sent.**
    ///
    /// The key *covers* the token — that is what makes a rotation invalidate — so what has to be
    /// fenced is that it covers it as a **digest** and nothing carries the value itself: not the
    /// cache file, and not the frame. This replaces a test that only asserted a name-matching helper
    /// agreed with itself, which proved nothing about either file.
    #[test]
    fn no_credential_reaches_the_cache_file_or_the_wire() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        const TOKEN: &str = "sk-do-not-write-me-down";
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[cadre_protocol::generated::ProviderProfileInput {
                    id: "p1".to_string(),
                    name: "one".to_string(),
                    base_url: Some("https://gw.example/v1".to_string()),
                    token: Some(TOKEN.to_string()),
                    models: Vec::new(),
                }],
                None,
            )
            .expect("storing a profile");

        let key = cache_key(&store, Vendor::Claude, &Vec::new());
        assert!(
            !key.contains(TOKEN),
            "the key is a digest, not the value: {key}"
        );
        store_verdict(
            store.state_dir(),
            Vendor::Claude,
            StoredVerdict {
                passed: false,
                route: route_wire(store.resolved_route(Vendor::Claude)),
                checked_at: "2026-09-09T00:00:00.000Z".to_string(),
                key,
                error: Some("401".to_string()),
            },
        );
        let written = std::fs::read_to_string(cache_path(store.state_dir())).expect("the cache");
        assert!(
            !written.contains(TOKEN),
            "the cache file must hold no credential: {written}"
        );

        // And the frame: `ProviderProbe` has no `key` field at all, so serialising a verdict cannot
        // carry the digest off the machine either.
        let (_, probe) = verdicts(&store, &Vec::new())
            .into_iter()
            .find(|(vendor, _)| *vendor == Vendor::Claude)
            .expect("claude is reported");
        let frame = serde_json::to_string(&probe).expect("a probe serialises");
        assert!(!frame.contains(TOKEN), "{frame}");
        assert!(
            !frame.contains("key"),
            "no digest crosses the wire: {frame}"
        );
    }

    /// A digest is only useful if it moves. Two stores whose only difference is the endpoint a
    /// profile names must not share a verdict.
    #[test]
    fn the_key_moves_when_a_profile_endpoint_does() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let profile = |base: &str| cadre_protocol::generated::ProviderProfileInput {
            id: "p1".to_string(),
            name: "one".to_string(),
            base_url: Some(base.to_string()),
            token: Some("shhh".to_string()),
            models: Vec::new(),
        };
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[profile("https://one.example")],
                None,
            )
            .expect("first profile");
        let first = cache_key(&store, Vendor::Claude, &Vec::new());
        store
            .set(
                Vendor::Claude,
                &ProviderAuthMode::Profile,
                Some("p1"),
                &[profile("https://two.example")],
                None,
            )
            .expect("second profile");
        assert_ne!(first, cache_key(&store, Vendor::Claude, &Vec::new()));
    }

    /// The in-flight mark is what makes `probing` visible, and dropping the guard is what stops it
    /// being permanent. Both halves in one test, because either alone passes for the wrong reason.
    #[test]
    fn probing_is_visible_while_a_turn_is_held_and_gone_afterwards() {
        let _serial = in_flight_lock();
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let state_of = |store: &ProvidersStore| {
            verdicts(store, &Vec::new())
                .into_iter()
                .find(|(vendor, _)| *vendor == Vendor::Gemini)
                .expect("gemini is probed")
                .1
                .state
        };
        {
            let guard = InFlightGuard::claim(Vendor::Gemini).expect("a free vendor is claimable");
            assert_eq!(state_of(&store), ProviderProbeState::Probing);
            assert!(
                InFlightGuard::claim(Vendor::Gemini).is_none(),
                "a second asker must not start a rival turn"
            );
            drop(guard);
        }
        assert_eq!(state_of(&store), ProviderProbeState::Unprobed);
    }
}
