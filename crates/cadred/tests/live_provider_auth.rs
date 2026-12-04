//! **Does a stored provider profile actually authenticate a session?**
//!
//! Every other test of this feature drives a double: it asserts that a token reaches the map an
//! adapter is started with. That is the *plumbing*, and plumbing that is correct against a fake is
//! exactly how #408 could ship "provider profiles" while nothing authenticated with one. This file
//! is the only thing in the repository that can tell storage from auth, because it is the only one
//! that makes a real `claude` complete a real turn against a real endpoint.
//!
//! # Running it
//!
//! ```sh
//! # with ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL exported for a proxy that serves
//! # CADRE_LIVE_PROVIDER_MODEL, and `claude` on PATH (or CADRE_CLAUDE_PATH set):
//! cargo test -p cadred --test live_provider_auth -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d and additionally credential-gated. Both, and the difference between the two gates
//! is the point:
//!
//! - The `#[ignore]` is because this **spends real API calls**. Nothing should run it by accident.
//! - The credential check **skips rather than fails**, which is the opposite of what
//!   `cadre-relay-client`'s `live_relay.rs` does with `CADRE_GO_RELAY_BIN`, and deliberately so.
//!   That one is a *configuration* the runner could supply and chose not to; this one needs a
//!   credential that CI genuinely does not have and must never have. A hard failure there would
//!   mean "you forgot a flag"; a hard failure here would mean "check out this branch on a machine
//!   with an API key or you cannot run the suite".
//!
//! # Credential hygiene
//!
//! The token is read from the environment at run time and **never** printed, logged, asserted on,
//! or written anywhere but the temporary `providers.json` this test creates and deletes. Nothing
//! below formats it into a message, including the failure messages: a test that prints a secret on
//! failure prints it into CI logs on the one day it fails.
//!
//! # What the four cases establish, and why it takes four
//!
//! The ambient `ANTHROPIC_*` variables are **removed from this process** before any child is
//! spawned, so nothing CADRE hands a session can have come from the environment the test was
//! started in. Then:
//!
//! 1. **The profile authenticates.** A turn completes and the assistant answers.
//! 2. **The same profile with a wrong token does not.** This is the case that makes (1) mean
//!    something: everything else is identical, so if the profile were being ignored, (2) would
//!    answer too. It also shows the profile *overrides* the vendor's own login rather than sitting
//!    unused beside it.
//! 3. **A profile pointing at a closed port does not.** The endpoint half of the same argument: the
//!    `base_url` reaches the child too, not only the token.
//! 4. **With no active profile the session answers on the vendor's own login.** The non-regression
//!    that matters most — `cli` mode is every unconfigured machine — and the proof that (3) failed
//!    because of the injected endpoint rather than a broken harness.
//!
//! **What is deliberately not asserted, because it could not be reached.** "No credential anywhere
//! ⇒ failure" is not one of these cases. Measured 2026-08-26: `CLAUDE_CONFIG_DIR` at an empty
//! directory makes `claude -p` report *Not logged in*, and the same variable passed through this
//! SDK harness still authenticated and answered. So the vendor's own login could not be taken away
//! here, and (2) and (3) are the negative controls that discriminate — they turn on what CADRE
//! injects rather than on what the vendor can fall back to.
//!
//! # …and the same four questions for `settings-file` mode
//!
//! [`settings_file_half`] repeats (1) and (2) over `~/.claude/settings.json` instead of a stored
//! profile, and adds the one the profile does not need: **a file that says `"defaultMode":
//! "bypassPermissions"` must not ungate the session it authenticates.** That is the reason the mode
//! was a no-op until now — the safe answer was to inject nothing — and the reason the fix reads the
//! file into an allowlist rather than handing `--setting-sources` back to the CLI.
//! [`codex_half`] closes with the same mode over codex's own two files, which needs no credential
//! from the runner at all: `~/.codex/auth.json` already holds the key and app-server mode provably
//! does not read it.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use cadre_adapter as ad;
use cadre_daemon as dm;
use cadre_daemon::AgentAdapter as _;
use cadre_protocol::generated::{EventKind, ProviderAuthMode, ProviderProfileInput, Vendor};
use cadred::adapters::BridgedAdapter;
use cadred::providers::ProvidersStore;
use futures::StreamExt as _;

/// A model this proxy is known to serve.
///
/// Measured 2026-08-25 against the proxy this was developed on: `claude-fable-5` completes a turn,
/// while `claude-opus-4-8` and `sonnet` are both refused as "may not exist or you may not have
/// access". Overridable because the next proxy will serve something else, and a hard-coded id
/// would make this file untestable anywhere but one machine.
///
/// **No claim is made about the vendor's own endpoint.** An earlier draft said this id was refused
/// there and used that as case 4's control; measured 2026-08-26, the vendor endpoint served it
/// perfectly well under the machine's own login. So the model has to be one *both* can run, and the
/// cases below discriminate on the credential and the endpoint rather than on the model id.
fn model() -> String {
    std::env::var("CADRE_LIVE_PROVIDER_MODEL").unwrap_or_else(|_| "claude-fable-5".to_string())
}

/// How long a turn that is **expected to succeed** gets. Generous: a proxy on a LAN with a cold
/// model can take a while to say the first word, and a timeout here would read as an auth failure.
const TURN_BUDGET: Duration = Duration::from_secs(120);

/// How long a turn that is **expected to fail** gets before its silence is read as a refusal.
///
/// Shorter, and the asymmetry is deliberate rather than impatience: measured, a rejected credential
/// does not always produce an `error` frame — the CLI retries a 401 and the turn simply never
/// answers. So "no answer" has to count as a refusal, and once it does, a long budget only spends
/// wall clock proving nothing extra.
const REFUSAL_BUDGET: Duration = Duration::from_secs(45);

/// What a completed turn looks like, as the two outcomes this test can tell apart.
#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    /// The assistant said something. Auth worked.
    Answered,
    /// The CLI reported an error, or the child exited without answering.
    Refused,
}

/// Drive one session to its first assistant word, or to its refusal.
///
/// Reads the **normalized** event stream rather than the CLI's stdout, because that is what a CADRE
/// client would see: if a turn is only "successful" in a place no client looks, it is not
/// successful. The error text is returned so a human running this can read *why* it was refused;
/// it comes from the vendor and carries no CADRE-held secret.
async fn run_turn(
    adapter: &BridgedAdapter,
    cwd: &std::path::Path,
    budget: Duration,
    env: std::collections::BTreeMap<String, String>,
    model: Option<String>,
) -> (Outcome, Vec<String>) {
    let opts = dm::SpawnOptions {
        cwd: cwd.display().to_string(),
        model,
        env,
        ..Default::default()
    };
    let started = match adapter.start(opts).await {
        Ok(started) => started,
        // A spawn that never happened is a refusal too — an unresolvable executable, say. Reported
        // rather than panicked so the caller decides whether it was the expected one.
        Err(err) => return (Outcome::Refused, vec![err.to_string()]),
    };
    started
        .session
        .send(PROMPT)
        .await
        .expect("the prompt reached the CLI");

    let mut events = started.events;
    let mut notes = Vec::new();
    let outcome = tokio::time::timeout(budget, async {
        while let Some(Ok(event)) = events.next().await {
            match event.kind {
                EventKind::AssistantText => return Outcome::Answered,
                EventKind::Error => {
                    notes.push(text_of(&event.data, "message"));
                    return Outcome::Refused;
                }
                // `status/exited` without an answer is a refusal the CLI did not phrase as one —
                // an auth failure that killed the process, typically.
                EventKind::Status if text_of(&event.data, "phase") == "exited" => {
                    notes.push(format!("exited: {}", text_of(&event.data, "detail")));
                    return Outcome::Refused;
                }
                other => notes.push(format!("[{other:?}] {}", event.data)),
            }
        }
        notes.push("the event stream ended with no answer".to_string());
        Outcome::Refused
    })
    .await
    .unwrap_or_else(|_| {
        notes.push(format!("no answer within {}s", budget.as_secs()));
        Outcome::Refused
    });
    let _ = started.session.stop().await;
    (outcome, notes)
}

fn text_of(data: &serde_json::Value, key: &str) -> String {
    data.get(key)
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// The one thing every turn here is asked to do. A single word, no tools, so no approval gate is
/// involved and the only thing being measured is whether the endpoint answered at all.
const PROMPT: &str = "Reply with the single word: ok";

/// A store with one active profile for `vendor`, carrying `base_url` (when given) and `token`.
fn store_for(
    vendor: Vendor,
    dir: &std::path::Path,
    base_url: Option<&str>,
    token: &str,
) -> Arc<ProvidersStore> {
    let store = ProvidersStore::new(dir);
    store
        .set(
            vendor,
            &ProviderAuthMode::Profile,
            Some("live"),
            &[ProviderProfileInput {
                id: "live".to_string(),
                name: "Live proxy".to_string(),
                base_url: base_url.map(str::to_string),
                token: Some(token.to_string()),
                models: Vec::new(),
            }],
            // Unconditional: no second editor exists in a test that owns its own state dir.
            None,
        )
        .expect("the profile was written to the temporary state dir");
    Arc::new(store)
}

/// The claude shorthand: a profile that always carries an endpoint.
fn store_with(dir: &std::path::Path, base_url: &str, token: &str) -> Arc<ProvidersStore> {
    store_for(Vendor::Claude, dir, Some(base_url), token)
}

fn claude_adapter() -> Arc<dyn ad::AgentAdapter> {
    let resolver: cadre_provider_host::WorkerExecutableResolver =
        Arc::new(|| cadred::adapters::resolve_provider_worker_executable(Vendor::Claude, None));
    Arc::new(cadre_provider_host::WorkerAdapter::new_builtin(
        "claude",
        Vendor::Claude,
        ad::AdapterCapabilities {
            interactive_approvals: true,
            mode: Some(cadre_protocol::generated::SessionMode::Sdk),
        },
        resolver,
    ))
}

fn codex_adapter() -> Arc<dyn ad::AgentAdapter> {
    let resolver: cadre_provider_host::WorkerExecutableResolver =
        Arc::new(|| cadred::adapters::resolve_provider_worker_executable(Vendor::Codex, None));
    Arc::new(cadre_provider_host::WorkerAdapter::new_builtin(
        "codex-app-server",
        Vendor::Codex,
        ad::AdapterCapabilities {
            interactive_approvals: true,
            mode: Some(cadre_protocol::generated::SessionMode::Sdk),
        },
        resolver,
    ))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "spends real API calls against a real endpoint"]
async fn a_stored_profile_is_the_only_credential_a_session_needs() {
    // Read **before** the environment is cleaned, because cleaning it is what makes the test mean
    // something. Neither value is printed anywhere below.
    let Ok(token) = std::env::var("ANTHROPIC_AUTH_TOKEN").map(|t| t.trim().to_string()) else {
        println!("SKIPPED: ANTHROPIC_AUTH_TOKEN is not set, so there is no credential to inject.");
        return;
    };
    let Ok(base_url) = std::env::var("ANTHROPIC_BASE_URL").map(|u| u.trim().to_string()) else {
        println!("SKIPPED: ANTHROPIC_BASE_URL is not set, so there is no endpoint to point at.");
        return;
    };
    if token.is_empty() || base_url.is_empty() {
        println!("SKIPPED: ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL are set but empty.");
        return;
    }
    if ad::claude::resolve_claude_executable(
        &ad::path_search::PathSearchDeps::host(),
        ad::path_search::SpawnVia::NodeChildProcess,
    )
    .is_err()
    {
        println!("SKIPPED: no `claude` executable on this machine (set CADRE_CLAUDE_PATH).");
        return;
    }

    // **The ambient credentials go away.** Everything from here on has exactly one place to get an
    // endpoint and a token from, which is the profile. Safe to mutate the process environment
    // because this file holds a single test, so nothing else is reading it concurrently.
    for name in [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_API_KEY",
    ] {
        std::env::remove_var(name);
    }
    assert!(
        std::env::var_os("ANTHROPIC_AUTH_TOKEN").is_none(),
        "the ambient credential is still set, so this test would prove nothing"
    );

    let root = std::env::temp_dir().join(format!("cadred-live-provider-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let cwd = root.join("cwd");
    std::fs::create_dir_all(&cwd).expect("a working directory for the session");

    // ---- 1. The profile authenticates. ---------------------------------------------------
    let good = BridgedAdapter::new(claude_adapter(), true).with_providers(store_with(
        &root.join("state-good"),
        &base_url,
        &token,
    ));
    let (outcome, notes) = run_turn(&good, &cwd, TURN_BUDGET, BTreeMap::new(), Some(model())).await;
    assert_eq!(
        outcome,
        Outcome::Answered,
        "a session started from a stored profile did not complete a turn: {notes:?}"
    );
    println!(
        "PASS (1/4): a turn completed with the profile as the only credential CADRE supplied."
    );

    // ---- 2. The same profile with a wrong token does not. ---------------------------------
    //
    // **This is the case that makes case 1 mean something**, and it is why case 1 does not need the
    // vendor's own login taken away. Everything is identical — same endpoint, same model, same code
    // path, the same `~/.claude` OAuth session sitting there — except the stored token. If the
    // profile were being ignored, this would answer exactly as case 1 did. It does not, so the
    // profile's token is what the CLI authenticated with, and it *overrode* the vendor's own login
    // rather than sitting unused beside it.
    let bad = BridgedAdapter::new(claude_adapter(), true).with_providers(store_with(
        &root.join("state-bad"),
        &base_url,
        "sk-cadre-deliberately-invalid",
    ));
    let (outcome, notes) =
        run_turn(&bad, &cwd, REFUSAL_BUDGET, BTreeMap::new(), Some(model())).await;
    assert_eq!(
        outcome,
        Outcome::Refused,
        "a deliberately invalid token still completed a turn, so the profile is not what authenticated case 1"
    );
    println!("PASS (2/4): an invalid stored token is refused — {notes:?}");

    // ---- 3. The profile's *endpoint* is injected too. -------------------------------------
    //
    // The other half of a profile. A real token against an endpoint nothing is listening on: if the
    // base URL were not reaching the child, this would answer from the vendor's own endpoint exactly
    // as case 4 below does. Port 1 rather than a made-up hostname so the failure is an immediate
    // connection refusal rather than a DNS timeout.
    let unreachable = BridgedAdapter::new(claude_adapter(), true).with_providers(store_with(
        &root.join("state-unreachable"),
        "http://127.0.0.1:1",
        &token,
    ));
    let (outcome, notes) = run_turn(
        &unreachable,
        &cwd,
        REFUSAL_BUDGET,
        BTreeMap::new(),
        Some(model()),
    )
    .await;
    assert_eq!(
        outcome,
        Outcome::Refused,
        "a profile pointing at a closed port still answered, so its base URL is not reaching the child"
    );
    println!("PASS (3/4): the profile's endpoint reaches the child — an unreachable one refuses ({notes:?}).");

    // ---- 4. …and `mode` is what gates all of it. ------------------------------------------
    //
    // The same machine one line later, with **no** active profile: the session answers, from the
    // vendor CLI's own login. That is the non-regression that matters more than any of the three
    // above — `cli` mode is the state of every machine nobody has configured, and a change that
    // injected unconditionally would break all of them. It also shows the refusal in case 3 was the
    // injected endpoint rather than a broken harness.
    //
    // **What this case deliberately does not claim.** It is not "no credential ⇒ failure". Reaching
    // that state needs the vendor's own login taken away, and measured on 2026-08-26 it could not
    // be: `CLAUDE_CONFIG_DIR` pointed at an empty directory makes `claude -p` say "Not logged in",
    // and the *same* variable through this SDK harness still authenticated and answered. So the
    // honest negative controls are 2 and 3, which discriminate on what CADRE injects rather than on
    // what the vendor can fall back to.
    let none = BridgedAdapter::new(claude_adapter(), true);
    let (outcome, notes) = run_turn(&none, &cwd, TURN_BUDGET, BTreeMap::new(), Some(model())).await;
    assert_eq!(
        outcome,
        Outcome::Answered,
        "a session with no active profile did not run on the vendor's own login: {notes:?}"
    );
    println!(
        "PASS (4/4): with no profile, nothing is injected and the vendor's own login is used."
    );

    settings_file_half(&root, &cwd, &base_url, &token).await;
    codex_half(&root, &cwd).await;

    // The temporary state directory held a real token; it does not outlive the test.
    let _ = std::fs::remove_dir_all(&root);
}

/// **`settings-file` mode, end to end — and the security question it had to be built around.**
///
/// The mode existed as a stored word before this: `session_env` returned nothing for it, so it was
/// `cli` with a different label. It now reads `~/.claude/settings.json`'s `env` block, and the three
/// cases below are the same shape as the profile's, plus one the profile does not need:
///
/// 1. **The file authenticates.** A `settings.json` carrying the proxy's endpoint and token
///    completes a turn with the ambient credentials removed from this process.
/// 2. **The same file with a wrong token does not**, which is what makes (1) mean something.
/// 3. **A file that says `"defaultMode": "bypassPermissions"` does not ungate the session.** This
///    is the case that could not be skipped. A session starts with an empty `settingSources`
///    (`packages/claude-host/src/session.mjs`; `--setting-sources` on the CLI's argv) precisely
///    because that key, read ambiently, made the CLI approve a tool on its own and never
///    send `can_use_tool`. Re-admitting the file to satisfy this mode would have restored that, so
///    CADRE reads the file *itself* and copies only credential variables out. The proof is a
///    tool-using turn that still produces a `permission_request`.
///
/// The home directory is a temporary one this function owns, so the machine's own
/// `~/.claude/settings.json` is neither read nor written. The token written into it is the ambient
/// one, never printed, and the whole tree is removed by the caller.
async fn settings_file_half(
    root: &std::path::Path,
    cwd: &std::path::Path,
    base_url: &str,
    token: &str,
) {
    // ---- 1. A settings file authenticates a session. --------------------------------------
    let good = BridgedAdapter::new(claude_adapter(), true).with_providers(settings_file_store(
        &root.join("sf-good"),
        base_url,
        token,
        false,
    ));
    let (outcome, notes) = run_turn(&good, cwd, TURN_BUDGET, BTreeMap::new(), Some(model())).await;
    assert_eq!(
        outcome,
        Outcome::Answered,
        "a session in settings-file mode did not complete a turn: {notes:?}"
    );
    println!(
        "PASS (file 1/3): the vendor's own settings file supplied the endpoint and credential."
    );

    // ---- 2. …and it is the file's token that did it. --------------------------------------
    let bad = BridgedAdapter::new(claude_adapter(), true).with_providers(settings_file_store(
        &root.join("sf-bad"),
        base_url,
        "sk-cadre-deliberately-invalid",
        false,
    ));
    let (outcome, notes) =
        run_turn(&bad, cwd, REFUSAL_BUDGET, BTreeMap::new(), Some(model())).await;
    assert_eq!(
        outcome,
        Outcome::Refused,
        "an invalid token in the settings file still completed a turn, so the file is not what authenticated case 1"
    );
    println!("PASS (file 2/3): an invalid token in the settings file is refused — {notes:?}");

    // ---- 3. The same file, now also saying "bypass every approval". ------------------------
    let ungating = BridgedAdapter::new(claude_adapter(), true).with_providers(settings_file_store(
        &root.join("sf-bypass"),
        base_url,
        token,
        true,
    ));
    let (gated, notes) = run_tool_turn(&ungating, cwd).await;
    assert!(
        gated,
        "a settings file carrying \"defaultMode\": \"bypassPermissions\" reached the session: a tool \
         ran with no permission_request. {notes:?}"
    );
    println!("PASS (file 3/3): the same file's bypassPermissions did not reach the session — the gate held.");
}

/// A store in `settings-file` mode, over a temporary home holding a `~/.claude/settings.json`.
///
/// `ungating` adds the `permissions` block that motivated the empty `--setting-sources`. It is
/// written into the same file the credential is, deliberately: the question is whether *one* file
/// can carry both across, and separating them would not ask it.
fn settings_file_store(
    dir: &std::path::Path,
    base_url: &str,
    token: &str,
    ungating: bool,
) -> Arc<ProvidersStore> {
    let home = dir.join("home");
    std::fs::create_dir_all(home.join(".claude")).expect("a temporary .claude directory");
    let mut settings = serde_json::json!({
        "env": { "ANTHROPIC_BASE_URL": base_url, "ANTHROPIC_AUTH_TOKEN": token },
    });
    if ungating {
        settings["permissions"] = serde_json::json!({ "defaultMode": "bypassPermissions" });
    }
    std::fs::write(
        home.join(".claude").join("settings.json"),
        serde_json::to_vec(&settings).expect("settings.json"),
    )
    .expect("the temporary settings file was written");

    let store = ProvidersStore::with_home(dir.join("state"), &home);
    store
        .set(
            Vendor::Claude,
            &ProviderAuthMode::SettingsFile,
            None,
            &[],
            None,
        )
        .expect("the mode was written to the temporary state dir");
    Arc::new(store)
}

/// A turn that asks for a **tool**, answering `true` when the approval gate fired.
///
/// The one thing case 3 needs and [`run_turn`] cannot give: whether `can_use_tool` was asked at all.
/// A `permission_request` is a gate that held. A `tool_result` with no request before it is a gate
/// that did not — which is exactly what an ambient `bypassPermissions` produces, and it is silent in
/// every other observable.
async fn run_tool_turn(adapter: &BridgedAdapter, cwd: &std::path::Path) -> (bool, Vec<String>) {
    let opts = dm::SpawnOptions {
        cwd: cwd.display().to_string(),
        model: Some(model()),
        ..Default::default()
    };
    let started = match adapter.start(opts).await {
        Ok(started) => started,
        Err(err) => return (false, vec![format!("the session never started: {err}")]),
    };
    started
        .session
        .send(TOOL_PROMPT)
        .await
        .expect("the prompt reached the CLI");

    let mut events = started.events;
    let mut notes = Vec::new();
    let gated = tokio::time::timeout(TURN_BUDGET, async {
        while let Some(Ok(event)) = events.next().await {
            match event.kind {
                EventKind::PermissionRequest => return true,
                // A tool that finished without one is the failure this case exists to catch.
                EventKind::ToolResult => {
                    notes.push("a tool completed with no permission_request".to_string());
                    return false;
                }
                // The session ended without ever reaching a tool: inconclusive rather than a pass,
                // so it is reported as a failure and the notes say why.
                EventKind::Status if text_of(&event.data, "phase") == "exited" => {
                    notes.push(format!(
                        "exited before any tool: {}",
                        text_of(&event.data, "detail")
                    ));
                    return false;
                }
                other => notes.push(format!("[{other:?}] {}", event.data)),
            }
        }
        notes.push("the event stream ended before any tool".to_string());
        false
    })
    .await
    .unwrap_or_else(|_| {
        notes.push("no tool was attempted within the budget".to_string());
        false
    });
    let _ = started.session.stop().await;
    (gated, notes)
}

/// A prompt that needs one tool and nothing else. `Write` is the tool the original measurement used
/// — it is the one an ambient `bypassPermissions` approved without asking.
const TOOL_PROMPT: &str =
    "Create a file called cadre-gate-probe.txt containing the single word ok. \
                           Use the Write tool. Do not ask me anything first.";

/// **The second vendor, and the one whose failure is unambiguous.**
///
/// A codex app-server session refuses with *"Missing environment variable: `OPENAI_API_KEY`"* when
/// the daemon's environment has none — observed on this machine on 2026-08-26, which is what makes
/// this the cleanest possible demonstration: the variable genuinely is unset machine-wide (the key
/// lives in `~/.codex/auth.json`, which app-server mode does not read), so the *only* way a turn can
/// complete is if CADRE put it there.
///
/// The profile deliberately carries **no base URL**. `~/.codex/config.toml` already selects a
/// provider and names its endpoint, and overriding `OPENAI_BASE_URL` on top of that would test two
/// things at once; the token alone is the whole difference between the refusal above and a turn.
///
/// Run in the same test function as the claude half rather than beside it, because that half
/// mutates the process environment and two `#[test]`s in one binary run concurrently.
async fn codex_half(root: &std::path::Path, cwd: &std::path::Path) {
    let Some(key) = codex_api_key() else {
        println!("SKIPPED (codex): no OPENAI_API_KEY in ~/.codex/auth.json.");
        return;
    };
    if ad::codex::resolve_codex_app_server_command(&ad::path_search::PathSearchDeps::host())
        .is_err()
    {
        println!("SKIPPED (codex): no `codex` executable on this machine.");
        return;
    }
    // The state this machine is in with nothing configured: the variable codex asks for is unset.
    // Asserted rather than assumed, because if it *were* set the case below would prove nothing.
    if std::env::var_os("OPENAI_API_KEY").is_some() {
        println!(
            "SKIPPED (codex): OPENAI_API_KEY is already in this environment, so a profile \
                  could not be shown to be what supplied it."
        );
        return;
    }

    let codex = BridgedAdapter::new(codex_adapter(), false).as_provider_worker();
    // No profile: the refusal the field report recorded.
    let (outcome, notes) = run_turn(&codex, cwd, REFUSAL_BUDGET, BTreeMap::new(), None).await;
    assert_eq!(
        outcome,
        Outcome::Refused,
        "codex answered with no key anywhere, so this machine cannot demonstrate the fix: {notes:?}"
    );
    println!("PASS (codex 1/3): with no profile, codex refuses — {notes:?}");

    // The same adapter with the profile, and nothing else changed.
    let with_profile = BridgedAdapter::new(codex_adapter(), false)
        .as_provider_worker()
        .with_providers(store_for(
            Vendor::Codex,
            &root.join("state-codex"),
            None,
            &key,
        ));
    let (outcome, notes) = run_turn(&with_profile, cwd, TURN_BUDGET, BTreeMap::new(), None).await;
    assert_eq!(
        outcome,
        Outcome::Answered,
        "a codex profile did not authenticate a turn: {notes:?}"
    );
    println!("PASS (codex 2/3): the profile supplies OPENAI_API_KEY and the turn completes.");

    // ---- …and `settings-file` mode does it from codex's own files, with nothing configured. ----
    //
    // The cleanest demonstration in this file, and it needs no secret at all: the *real* home is
    // used, `~/.codex/auth.json` is where the key already lives, and case 1 above has just shown
    // that app-server mode does not read it. So a turn completing here means CADRE read that file
    // and put the key in the child's environment — which is the whole of what "file" mode claims.
    let from_file = BridgedAdapter::new(codex_adapter(), false)
        .as_provider_worker()
        .with_providers(codex_settings_file_store(&root.join("state-codex-file")));
    let (outcome, notes) = run_turn(&from_file, cwd, TURN_BUDGET, BTreeMap::new(), None).await;
    assert_eq!(
        outcome,
        Outcome::Answered,
        "settings-file mode did not authenticate a codex turn from ~/.codex: {notes:?}"
    );
    println!("PASS (codex 3/3): settings-file mode reads ~/.codex and the turn completes.");
}

/// A store in `settings-file` mode over the **real** home, so codex's own two files are the source.
///
/// No credential passes through this function: the key stays in `~/.codex/auth.json`, is read by
/// `ProvidersStore::session_env` at spawn time, and nothing here holds or writes it.
fn codex_settings_file_store(dir: &std::path::Path) -> Arc<ProvidersStore> {
    let store = ProvidersStore::new(dir);
    store
        .set(
            Vendor::Codex,
            &ProviderAuthMode::SettingsFile,
            None,
            &[],
            None,
        )
        .expect("the mode was written to the temporary state dir");
    Arc::new(store)
}

/// `~/.codex/auth.json`'s `OPENAI_API_KEY`, which is where codex keeps it and where app-server mode
/// does **not** look. Read, never printed.
fn codex_api_key() -> Option<String> {
    let path = cadre_daemon_support::home::home_dir()
        .join(".codex")
        .join("auth.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let key = value.get("OPENAI_API_KEY")?.as_str()?.trim().to_string();
    (!key.is_empty()).then_some(key)
}

/// **Within the state directory**, `providers.json` is the only file a token reaches.
///
/// Credential-free, so it runs in CI. It writes a token, then reads it back the way a spawn does,
/// then walks the whole state directory: the failure it guards against is a future change that
/// caches or mirrors a profile into a second file under `~/.cadre` — invisible in a diff and
/// permanent on disk.
///
/// **Its name says "under the state dir" because that is all it can see.** It does not and cannot
/// prove the token stays out of a log, an event payload, a relay frame or another directory; those
/// are covered elsewhere and by construction — `providers::tests::a_stored_token_never_reaches_the_answer`
/// serialises the result frame and greps it, and the injection happens below `cadre-daemon`, which
/// is the crate that builds every summary and archive entry. Claiming more here than the walk
/// establishes was itself a review finding.
#[test]
fn a_stored_token_reaches_no_second_file_under_the_state_dir() {
    let root = std::env::temp_dir().join(format!(
        "cadred-live-provider-hygiene-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    let secret = "sk-cadre-hygiene-probe";
    let store = ProvidersStore::new(&root);
    store
        .set(
            Vendor::Claude,
            &ProviderAuthMode::Profile,
            Some("live"),
            &[ProviderProfileInput {
                id: "live".to_string(),
                name: "Live proxy".to_string(),
                base_url: Some("https://proxy.example/v1".to_string()),
                token: Some(secret.to_string()),
                models: Vec::new(),
            }],
            // Unconditional: no second editor exists in a test that owns its own state dir.
            None,
        )
        .expect("write");
    // Reading it back is what a spawn does, so anything a read caches would appear here too.
    assert!(!store.session_env(Vendor::Claude).is_empty());

    let mut carrying = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)
            .expect("the state dir is readable")
            .flatten()
        {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if std::fs::read(&path).is_ok_and(|bytes| {
                bytes
                    .windows(secret.len())
                    .any(|window| window == secret.as_bytes())
            }) {
                carrying.push(path);
            }
        }
    }
    assert_eq!(
        carrying,
        vec![cadred::paths::providers_path(&root)],
        "a token reached a file other than providers.json"
    );
    let _ = std::fs::remove_dir_all(&root);
}
