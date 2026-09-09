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
//!    session id, emits no `session.*` event, appears in no chat list and writes no archive. The
//!    only thing it produces is a verdict.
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
        >
        + Send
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

fn read_cache(state_dir: &Path) -> BTreeMap<String, StoredVerdict> {
    let Ok(raw) = std::fs::read_to_string(cache_path(state_dir)) else {
        return BTreeMap::new();
    };
    // A cache is not a setting: a file that cannot be parsed is discarded silently and the next ask
    // re-probes. Nothing a user typed is in here, so there is nothing to preserve and nothing to
    // warn about — unlike `providers.json`, whose parse failure prints.
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_cache(state_dir: &Path, cache: &BTreeMap<String, StoredVerdict>) {
    let Ok(text) = serde_json::to_string_pretty(cache) else { return };
    // Best-effort, and deliberately so: failing to cache a verdict costs one repeated turn, while
    // propagating the error would fail a probe that had already succeeded.
    let _ = std::fs::create_dir_all(state_dir);
    let _ = std::fs::write(cache_path(state_dir), text);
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
/// **Token values are not in it; token *presence* is.** A key derived from a secret is a secret at
/// rest, in a file with no reason to hold one, for no benefit: rotating a token also changes the
/// reference or the file that carries it. Names are matched rather than an allowlist consulted,
/// because a new credential variable must default to *hidden* rather than to *hashed*.
fn cache_key(store: &ProvidersStore, vendor: Vendor, executables: &Executables) -> String {
    use sha2::Digest as _;
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!("vendor={}", vendor_wire_name(vendor)));
    parts.push(format!("route={}", route_wire(store.resolved_route(vendor))));

    if let Some((_, report)) = executables.iter().find(|(named, _)| *named == vendor) {
        parts.push(format!("path={}", report.path.clone().unwrap_or_default()));
        parts.push(format!("version={}", report.version.clone().unwrap_or_default()));
        if let Some(stat) = report.path.as_deref().and_then(|path| std::fs::metadata(path).ok()) {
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

    for (name, value) in store.session_env(vendor) {
        if looks_like_a_secret(&name) {
            parts.push(format!("env:{name}=<present>"));
        } else {
            parts.push(format!("env:{name}={value}"));
        }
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
    digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

/// Is this environment variable name one whose *value* must stay out of the key?
///
/// Matched on the name rather than looked up in a table of known credentials, so a variable a later
/// vendor introduces is hidden by default. The cost of a false positive is nil — a hidden value
/// still invalidates through the reference or the file it came from — and the cost of a false
/// negative is a secret in a cache file.
fn looks_like_a_secret(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper.contains("TOKEN") || upper.contains("KEY") || upper.contains("SECRET")
        || upper.contains("PASSWORD")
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
    let held = in_flight().lock().unwrap_or_else(|e| e.into_inner()).clone();
    crate::providers::VENDORS
        .iter()
        .map(|vendor| {
            let route = store.resolved_route(*vendor);
            if held.contains(vendor) {
                return (
                    *vendor,
                    ProviderProbe {
                        state: ProviderProbeState::Probing,
                        route,
                        checked_at: None,
                        key: None,
                        error: None,
                    },
                );
            }
            let key = cache_key(store, *vendor, executables);
            let stored = cache.get(vendor_wire_name(*vendor)).filter(|entry| entry.key == key);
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
                    key: Some(entry.key.clone()),
                    error: entry.error.clone(),
                },
                None => ProviderProbe {
                    state: ProviderProbeState::Unprobed,
                    route,
                    checked_at: None,
                    key: None,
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
    probe(registry, store, executables, &wanted, cmd.force.unwrap_or(false), now).await;
    // Read *after* the probes, so the frame carries the verdicts this command produced rather than
    // the ones it replaced.
    Some(crate::providers::result(store, &|| advertised(), executables, cmd.request_id.clone()))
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
        if cache.get(vendor_wire_name(vendor)).is_some_and(|entry| entry.key == key) {
            return;
        }
    }
    // Claimed *before* the turn and released by the guard's `Drop`, so every exit clears it — and
    // a second asker meeting the claim reads the first's verdict rather than starting a rival CLI.
    let Some(_guard) = InFlightGuard::claim(vendor) else { return };
    let route = store.resolved_route(vendor);
    let outcome = match tokio::time::timeout(PROBE_TIMEOUT, spend_a_turn(registry, vendor)).await {
        Ok(result) => result,
        // The vendor's own words are what every other failure carries, and a timeout has none — so
        // this is the one message CADRE writes itself, and it says what was waited for.
        Err(_) => Err(format!(
            "{} did not answer within {}s",
            vendor_wire_name(vendor),
            PROBE_TIMEOUT.as_secs()
        )),
    };
    let mut cache = read_cache(store.state_dir());
    cache.insert(
        vendor_wire_name(vendor).to_string(),
        StoredVerdict {
            passed: outcome.is_ok(),
            route: route_wire(route),
            checked_at: now(),
            // The key computed *before* the turn, not after: a credential file rewritten while the
            // probe ran describes a world this verdict did not test, and storing that key would
            // claim it did.
            key,
            error: outcome.err(),
        },
    );
    write_cache(store.state_dir(), &cache);
}

/// One turn, and the only thing that decides `pass`.
///
/// `Ok(())` means an assistant reply arrived. Every `Err` carries the vendor's own sentence, because
/// composing a CADRE one here would throw away the only thing in the whole feature that tells a
/// person what to fix.
async fn spend_a_turn(registry: &dm::AdapterRegistry, vendor: Vendor) -> Result<(), String> {
    // `resolve(vendor, None)` — the adapter a `session.spawn` naming no adapter id gets, so the
    // probe verifies the route the *default* spawn takes rather than one of the vendor's others.
    let adapter = registry
        .resolve(vendor, None)
        .ok_or_else(|| format!("this daemon has no {} adapter", vendor_wire_name(vendor)))?;
    let scratch = tempfile::Builder::new()
        .prefix("cadre-probe-")
        .tempdir()
        .map_err(|e| format!("could not make a scratch directory to probe in: {e}"))?;
    let started = adapter
        .start(dm::SpawnOptions {
            cwd: scratch.path().display().to_string(),
            args: BTreeMap::new(),
            // No model, so the machine's own default applies exactly as it would to a session —
            // `BridgedAdapter::start` substitutes it, which is part of what makes this the same
            // path rather than a similar one.
            model: None,
            // No vendor flag: CADRE's own gate answers approvals, and this probe answers them by
            // refusing. See the module header's fence 2.
            permission_mode: None,
            // Empty, so nothing displaces the profile's own credentials
            // (`adapters::displaces_profile`).
            env: BTreeMap::new(),
            mcp_servers: BTreeMap::new(),
            cols: None,
            rows: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    let dm::StartedAgent { session, mut events } = started;
    session.send(PROBE_PROMPT).await.map_err(|e| e.to_string())?;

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
                    format!("{} reported an error with no message", vendor_wire_name(vendor))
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
    // Asked to stop whatever the verdict: a probe that left a vendor process running would be a
    // background CLI nobody can see, holding a turn lock on nothing.
    let _ = session.stop().await;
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

    fn store(dir: &Path) -> ProvidersStore {
        ProvidersStore::with_home(dir.join("state"), dir.join("home"))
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
        LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|e| e.into_inner())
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
        let mut cache = BTreeMap::new();
        cache.insert(
            vendor_wire_name(Vendor::Claude).to_string(),
            StoredVerdict {
                passed: true,
                route: "cli".to_string(),
                checked_at: "2026-09-09T00:00:00.000Z".to_string(),
                key,
                error: None,
            },
        );
        write_cache(store.state_dir(), &cache);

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
            .set(Vendor::Claude, &ProviderAuthMode::SettingsFile, None, &[], None)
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
            .and_then(|data| data.get("message").and_then(|m| m.as_str()).map(str::to_string))
            .unwrap_or_default();
        assert!(message.contains("owner"), "{message}");
        assert!(
            read_cache(store.state_dir()).is_empty(),
            "a refused probe must not have spent a turn first"
        );
    }

    #[test]
    fn a_token_value_never_reaches_the_cache_key() {
        assert!(looks_like_a_secret("ANTHROPIC_AUTH_TOKEN"));
        assert!(looks_like_a_secret("OPENAI_API_KEY"));
        assert!(looks_like_a_secret("some_secret_thing"));
        assert!(!looks_like_a_secret("ANTHROPIC_BASE_URL"));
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
