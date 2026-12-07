//! `pair.ts`'s two network flows: enrolling a machine with a workspace auth key, and signing a
//! human in through the relay's device flow.
//!
//! The file's other half — `defaultConfigDir`, `readBindings`, `readUserConfig` — was ported into
//! [`cadred::paths`] with the daemon, and the two writers it needed (`appendBinding` and
//! `runDeviceLogin`'s `writeFileSync`) landed there beside them rather than here. What is left is
//! the part that talks to a relay.
//!
//! # Everything is read loosely, on purpose
//!
//! `cadre-protocol` generates real types for all four of these payloads
//! ([`cadre_protocol::generated::DeviceAuthStartResponse`],
//! [`cadre_protocol::generated::DeviceAuthPollResponse`] and friends) and this module uses none of
//! them. `pair.ts` does not validate: every response is a bare TypeScript `as` cast, which checks
//! nothing at runtime. Decoding strictly here would change three observable behaviours:
//!
//! 1. A poll answering an unrecognised `status` throws `device login <status>` in the TypeScript —
//!    naming the status the relay actually sent. A strict decode would answer a parse error and
//!    lose it.
//! 2. `DeviceAuthPollOk` requires `token` and `refreshToken`; `runDeviceLogin` reads neither and
//!    checks `userId` by hand, with its own sentence for the absent case.
//! 3. `expiresAt` is read from the start response and never used at all.
//!
//! So the payloads are [`serde_json::Value`] and the fields are read by name. Where JavaScript's
//! `undefined` would be *interpolated into a string*, this port says so at the call site.
//!
//! # Why a browser is never opened
//!
//! `runDeviceLogin`'s default `openBrowser` is
//! `import("open").then((open) => open.default(url)).catch(() => console.log(...))`, and `open` is
//! **not a dependency of `packages/cli`** — not in `dependencies`, not in `devDependencies`, and
//! not resolvable from the workspace root. The dynamic import therefore always rejects and the
//! catch always runs, so the shipped behaviour of `cadre login <relay-url>` is to print
//! `open this URL: <url>` and wait. That is what [`print_verification_url`] does. Adding a real
//! browser launcher here would be a nicer CLI and a different one.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use cadre_archive::{HttpRequest, HttpTransport};
use cadred::paths::{Binding, UserConfig};
use sha2::{Digest as _, Sha256};

/// `opts.relayUrl.replace(/\/$/, "")` — **one** trailing slash, not every one.
///
/// `trim_end_matches('/')` would turn `http://relay.test//` into `http://relay.test` where the
/// TypeScript leaves `http://relay.test/`. The same note is on
/// [`super::relay_rest`]'s `relay_path`, for the same reason.
fn strip_one_trailing_slash(relay_url: &str) -> &str {
    relay_url.strip_suffix('/').unwrap_or(relay_url)
}

/// `createHash("sha256").update(`${relayUrl}|${machineId}`).digest("hex").slice(0, 12)`.
///
/// Lower-case hex, because that is what Node's `digest("hex")` produces and the id is a **file
/// name**: a binding written by one CLI has to be found by the other.
#[must_use]
pub fn binding_id_for(relay_url: &str, machine_id: &str) -> String {
    let digest = Sha256::digest(format!("{relay_url}|{machine_id}").as_bytes());
    let mut hex = String::with_capacity(12);
    for byte in digest.iter().take(6) {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// One JSON exchange, in the shape `fetch` reports it: the status, and whatever body arrived.
///
/// A body that is not JSON becomes `{}` — `res.json().catch(() => ({}))`, which is what makes
/// `body.error ?? "unknown error"` the answer for a relay that returns an HTML error page.
struct JsonResponse {
    status: u16,
    body: serde_json::Value,
}

impl JsonResponse {
    /// `res.ok`.
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// `body.error ?? "unknown error"`.
    fn error_detail(&self) -> String {
        self.body
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown error")
            .to_string()
    }
}

async fn post_json(
    http: &dyn HttpTransport,
    url: &str,
    authorization: Option<&str>,
    body: &serde_json::Value,
) -> Result<JsonResponse, String> {
    let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
    if let Some(token) = authorization {
        headers.push(("authorization".to_string(), format!("Bearer {token}")));
    }
    let response = http
        .send(HttpRequest {
            method: "POST",
            url: url.to_string(),
            headers,
            body: Some(serde_json::to_vec(body).map_err(|err| err.to_string())?),
        })
        .await
        // A `fetch` that rejects surfaces the transport's own words, which is what the CLI's outer
        // `catch` prints after `error: `.
        .map_err(|err| err.to_string())?;
    Ok(JsonResponse {
        status: response.status,
        body: serde_json::from_slice(&response.body)
            .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new())),
    })
}

/// Read the owner's root public key, so enrolment can pin it.
///
/// # Why the pin is taken here and not by the daemon
///
/// This is the moment the trust decision is actually being made: an operator ran a command on a
/// machine they are standing at, against a relay they named. Every later read happens unattended,
/// so a daemon that adopted the first root it saw would be adopting whatever the relay said at some
/// arbitrary reconnect. Pinning at enrolment is what makes "trust it once, deliberately" true
/// rather than "trust whatever it says first".
///
/// # Never fails an enrolment
///
/// Answers `None` for every failure -- an older relay with no `upk` field, an account that never
/// provisioned recovery, a request that did not go through. All three are real states, none of them
/// means the enrolment is bad, and refusing to enrol a machine because its owner has no recovery
/// key would be a new way to be locked out. `None` records *nothing pinned*, which is exactly what
/// this machine knows.
async fn read_owner_root(
    http: &dyn HttpTransport,
    relay_url: &str,
    machine_id: &str,
    user_token: Option<&str>,
) -> Option<String> {
    let mut headers = Vec::new();
    if let Some(token) = user_token {
        headers.push(("authorization".to_string(), format!("Bearer {token}")));
    }
    let response = http
        .send(HttpRequest {
            method: "GET",
            url: format!("{relay_url}/machines/{machine_id}/owner"),
            headers,
            body: None,
        })
        .await
        .ok()?;
    if response.status < 200 || response.status >= 300 {
        return None;
    }
    let body: serde_json::Value = serde_json::from_slice(&response.body).ok()?;
    body.get("upk")
        .and_then(serde_json::Value::as_str)
        .filter(|upk| !upk.is_empty())
        .map(str::to_owned)
}

/// The `membership` the relay reports after a key redemption that carried a user token (#51).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Membership {
    pub user_id: String,
    pub role: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnrolledMachine {
    pub machine_id: String,
    pub workspace_id: String,
    /// Pinned trust mode recorded on the binding (`"trusted"` or `"private"`, #981).
    pub trust_mode: String,
    pub config_path: PathBuf,
    pub membership: Option<Membership>,
    /// False when the one-machine invariant found a binding already covering this
    /// `(relay, workspace, account)` and this call **reused** it. See [`run_enroll_machine`].
    ///
    /// "Already done" is a success, not an error: clicking "add this machine" twice has to be a
    /// harmless no-op, so every caller gets the existing ids back rather than a refusal.
    pub binding_written: bool,
    /// The machine row a redemption created that this daemon then declined to carry.
    ///
    /// Set only on the path the pre-check cannot cover — a key that names its own workspace, redeemed
    /// without `--workspace`, where the workspace is not known until the relay answers. By then the
    /// row exists and there is no route to delete it (the relay serves no machine-delete), so the
    /// honest outcome is: keep the binding that was already there, do not write a second one, and
    /// name the orphan so an operator can remove it.
    pub orphaned_machine_id: Option<String>,
}

pub struct EnrollMachineOptions {
    pub relay_url: String,
    pub auth_key: String,
    pub name: String,
    pub config_dir: PathBuf,
    /// What turns enrolment into onboarding (#51). Without it the relay puts the *machine* in the
    /// workspace and nobody else — right for a headless box, wrong for a teammate's laptop.
    pub user_token: Option<String>,
    /// Which of this machine's accounts is doing the enrolling — stamped onto the binding so a
    /// frame arriving on its forwarder can be attributed to an account (#203 §A2).
    ///
    /// Empty for `--machine-only`, where by construction nobody is signed in. That is the same
    /// value an older `bindings/<id>.json` reads back as, so "owned by nobody" has one meaning.
    pub account_id: String,
    /// The workspace **id** the caller believes this key targets, when it knows one.
    ///
    /// What it buys is the difference between preventing a duplicate machine row and merely
    /// detecting one: given this, the invariant is checked before anything is minted or redeemed.
    /// `None` is the `--key-stdin` path with no `--workspace`, where the key names the workspace and
    /// nothing local can know which until the relay answers — see
    /// [`EnrolledMachine::orphaned_machine_id`].
    ///
    /// An id, never a name: a binding records ids, so a name could not be compared against one.
    pub workspace_id: Option<String>,
    /// When `true`, sends `requirePrivate: true` so the relay refuses with `409` *before* spending
    /// `auth_key` if the workspace is `trusted` (issue #981).
    pub require_private: bool,
    pub http: Arc<dyn HttpTransport>,
}

/// Sentinel error substring returned by `POST /enroll/machine` when `requirePrivate: true` targets
/// a `trusted` workspace.
pub const TRUSTED_CONSENT_REQUIRED_ERROR: &str = "trusted workspace requires consent";

/// Obtain machine-owner consent before enrolling into a `trusted` workspace (issue #981).
///
/// - If `trust_relay_flag` is `true`, consent was explicitly passed on the command line (`--trust-relay`).
/// - Else if `allow_prompt` is `true` and stdin is an interactive terminal, prompts `[y/N]` on stderr.
/// - Otherwise refuses with a clear sentence naming `--trust-relay`.
///
/// # Errors
///
/// Returns an error string when consent is not granted.
pub fn confirm_trusted_relay_consent(
    workspace_label: &str,
    trust_relay_flag: bool,
    allow_prompt: bool,
) -> Result<(), String> {
    use std::io::{IsTerminal as _, Write as _};
    if trust_relay_flag {
        return Ok(());
    }
    if allow_prompt && std::io::stdin().is_terminal() {
        eprint!(
            "Workspace {workspace_label} is a trusted-relay workspace. The relay operator can read \
             and drive sessions on this machine. Continue? [y/N] "
        );
        let _ = std::io::stderr().flush();
        let mut answer = String::new();
        std::io::stdin()
            .read_line(&mut answer)
            .map_err(|err| format!("reading confirmation: {err}"))?;
        let trimmed = answer.trim().to_ascii_lowercase();
        if trimmed == "y" || trimmed == "yes" {
            return Ok(());
        }
        return Err("enrolment cancelled: trusted-relay consent was not granted".to_string());
    }
    Err(format!(
        "workspace {workspace_label} is a trusted-relay workspace (the relay can read and drive \
         sessions on this machine). Pass --trust-relay to confirm enrolment."
    ))
}

/// Enrol this machine with a workspace auth key — `pair.ts:171-217`.
///
/// # This is the mint site, so this is where the one-machine invariant lives
///
/// **A daemon must end up with one machine in one workspace.** The relay cannot enforce that —
/// `Machine` is unique by `publicKey` and every enrolment mints a fresh keypair, so every enrolment
/// is unique by construction and no column identifies the host — so enforcement has to be local, in
/// the config directory, which is the only place the box is known. `cadred::paths::binding_serves`
/// is the rule and carries the full argument, including why the tuple is
/// `(relay, workspace, account)` and what the harm is (projects are daemon-scoped while checkouts
/// are machine-scoped, so two bindings in one workspace advertise the same directories twice).
///
/// It is enforced *here* rather than in `cadre machine add` or in the GUI because this function is
/// what every route goes through — `machine add`, `cadre enroll`, `cadre login --key` — and a check
/// in one of them leaves the others as the hole.
///
/// Two checks, because one is not always possible:
///
/// 1. **Before the redemption**, when [`EnrollMachineOptions::workspace_id`] says which workspace is
///    being targeted. Nothing is minted and nothing is spent; the existing binding is returned with
///    `binding_written: false`.
/// 2. **After it**, on the key path where the workspace is not knowable until the relay answers.
///    The machine row now exists and cannot be withdrawn, so the existing binding is kept, no second
///    binding is written, and the new row is reported as [`EnrolledMachine::orphaned_machine_id`] for
///    an operator to remove. Strictly better than the alternative: two bindings would mean two live
///    uplinks publishing the same local directories as two machines' checkouts, which is the damage
///    the invariant exists to prevent.
///
/// # Two limits, both stated rather than papered over
///
/// **It is check-then-write, not a lock.** Two enrolments racing in *separate processes* can both
/// pass the check and both write, and nothing here prevents that. It is not fixed with a lock file
/// in the config directory, on the grounds `paths` gives for the same choice elsewhere: a stale lock
/// is a state nobody can clear, and the window here is the microseconds between a directory read and
/// a file write. The two callers that can realistically double-fire are already closed on their own
/// side — the GUI refuses a concurrent `addThisMachine` and disables the button — and the surviving
/// case is a human running two CLIs in lockstep. (Raised by review; accepted.)
///
/// **A binding file that will not parse reads as absent.** [`cadred::paths::read_bindings`] skips
/// one and keeps the rest, by the rule that a broken optional file must never stop a daemon from
/// working, so an unreadable binding does not satisfy the invariant and this will enrol beside it.
/// That is the right way round: a corrupt file is a box with *no* working machine in that workspace,
/// and refusing to enrol would leave it with none. The duplicate becomes visible if the file is ever
/// repaired, and `cadred::bindings` reports it then. (Raised by review; accepted.)
///
/// # Errors
///
/// `enroll failed (<status>): <detail>` for a relay refusal, the transport's own words for a
/// request that never completed, and the write failure if the binding cannot be persisted.
pub async fn run_enroll_machine(options: &EnrollMachineOptions) -> Result<EnrolledMachine, String> {
    let relay_url = strip_one_trailing_slash(&options.relay_url).to_string();
    // (1) Before the mint. The cheapest and only complete answer: nothing has been created yet, so
    // "already enrolled" costs no relay call and no key.
    if let Some(workspace_id) = &options.workspace_id {
        if let Some(existing) = cadred::paths::find_binding(
            &options.config_dir,
            &relay_url,
            workspace_id,
            &options.account_id,
        ) {
            return Ok(reused(&options.config_dir, existing));
        }
    }
    let key_pair = cadre_crypto::generate_signing_key_pair();
    // #995 §2: prove the new machine key. A relay that predates the enrolment proof ignores the
    // member (unknown members are stripped), so this enrols there too; one that requires it refuses
    // an enrolment without it.
    //
    // Best-effort: when no challenge can be had, the enrolment goes without a proof. That costs
    // nothing -- the relay is the verifier, and one that requires a proof answers
    // `key proof required` -- and it keeps the enrolment's own refusal as the error a user reads.
    let proof = key_proof(
        options.http.as_ref(),
        &relay_url,
        &key_pair.public_key,
        &key_pair.secret_key,
        PURPOSE_ENROLL_MACHINE,
    )
    .await
    .ok();
    let mut body = serde_json::json!({
        "authKey": options.auth_key,
        "publicKey": key_pair.public_key,
        "name": options.name,
    });
    if let Some(proof) = proof {
        body["proof"] = proof;
    }
    if options.require_private {
        body["requirePrivate"] = serde_json::Value::Bool(true);
    }
    let response = post_json(
        options.http.as_ref(),
        &format!("{relay_url}/enroll/machine"),
        options.user_token.as_deref(),
        &body,
    )
    .await?;
    if !response.ok() {
        if response.status == 409 && response.error_detail() == TRUSTED_CONSENT_REQUIRED_ERROR {
            let ws_label = response
                .body
                .get("workspaceName")
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    response
                        .body
                        .get("workspaceId")
                        .and_then(serde_json::Value::as_str)
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or("this workspace");
            return Err(format!("{TRUSTED_CONSENT_REQUIRED_ERROR}: {ws_label}"));
        }
        return Err(format!(
            "enroll failed ({}): {}",
            response.status,
            response.error_detail()
        ));
    }

    // `const { machineId } = body` with no check. A relay answering 2xx without one would have the
    // TypeScript interpolate the string `undefined` into a binding id and a file name; this
    // refuses instead, in the shape `runDeviceLogin` already uses for the same hole one function
    // below ("device login succeeded without userId"). Recorded as a divergence rather than
    // reproduced, because the faithful behaviour is a binding on disk named after a coercion.
    let machine_id = response
        .body
        .get("machineId")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "enroll succeeded without machineId".to_string())?
        .to_string();
    // `body.workspaceId ?? ""`.
    let workspace_id = response
        .body
        .get("workspaceId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let trust_mode = response
        .body
        .get("trustMode")
        .and_then(serde_json::Value::as_str)
        .filter(|m| *m == "private" || *m == "trusted")
        .unwrap_or("trusted")
        .to_string();
    if options.require_private && trust_mode != "private" {
        return Err(format!("{TRUSTED_CONSENT_REQUIRED_ERROR}: {workspace_id}"));
    }
    let membership = match response.body.get("membership") {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => Some(Membership {
            user_id: value
                .get("userId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string(),
            role: value
                .get("role")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string(),
        }),
    };

    // (2) After it, for the path (1) could not cover: a key names its own workspace, so a redemption
    // is the first moment anything local learns which one. See the invariant note above.
    if let Some(existing) = cadred::paths::find_binding(
        &options.config_dir,
        &relay_url,
        &workspace_id,
        &options.account_id,
    ) {
        eprintln!(
            "[cadre] this machine is already {} in workspace {} for this account, so the key just \
             redeemed created a second machine row ({machine_id}) that this daemon will not carry. \
             One daemon holds one machine per workspace -- projects are daemon-scoped, so two would \
             advertise the same directories twice. Remove {machine_id} on the relay.",
            existing.machine_id, existing.workspace_id,
        );
        let mut reused = reused(&options.config_dir, existing);
        reused.orphaned_machine_id = Some(machine_id);
        // The membership the redemption *did* create is real and worth reporting even though no
        // binding was written: it is why the person is now in the workspace.
        reused.membership = membership;
        return Ok(reused);
    }

    // Before the binding is written, so the pin lands in the same file rather than needing a second
    // write nothing would retry. See `read_owner_root` for why a failure here is not an error.
    let owner_root = read_owner_root(
        options.http.as_ref(),
        &relay_url,
        &machine_id,
        options.user_token.as_deref(),
    )
    .await;

    let binding = Binding {
        binding_id: binding_id_for(&relay_url, &machine_id),
        relay_url,
        machine_id: machine_id.clone(),
        public_key: key_pair.public_key,
        secret_key: key_pair.secret_key,
        workspace_id: workspace_id.clone(),
        account_id: options.account_id.clone(),
        owner_recovery_public_key: owner_root.unwrap_or_default(),
        trust_mode: trust_mode.clone(),
    };
    let config_path = cadred::paths::append_binding(&options.config_dir, &binding)
        .map_err(|err| err.to_string())?;
    if let Ok(mut identity) =
        cadred::daemon_identity::DaemonIdentity::load_or_create(&options.config_dir)
    {
        let _ = identity.record_alias(&options.config_dir, &binding.relay_url, &binding.machine_id);
    }
    Ok(EnrolledMachine {
        machine_id,
        workspace_id,
        trust_mode,
        config_path,
        membership,
        binding_written: true,
        orphaned_machine_id: None,
    })
}

/// The existing binding, as an enrolment result. Nothing was minted and nothing was written.
///
/// `membership: None` means *this run granted nothing*, which is the truth on the pre-check path:
/// the membership half was settled whenever the binding was first written, and re-learning it would
/// cost a round trip to report something that did not change.
fn reused(config_dir: &std::path::Path, binding: Binding) -> EnrolledMachine {
    let trust_mode = if binding.trust_mode.is_empty() {
        "trusted".to_string()
    } else {
        binding.trust_mode.clone()
    };
    EnrolledMachine {
        config_path: cadred::paths::binding_path(config_dir, &binding.binding_id),
        machine_id: binding.machine_id,
        workspace_id: binding.workspace_id,
        trust_mode,
        membership: None,
        binding_written: false,
        orphaned_machine_id: None,
    }
}

/// `openBrowser`, and `delayMs` — the two seams `pair.test.ts` replaces.
pub type OpenBrowserFn = Arc<dyn Fn(&str) + Send + Sync>;
pub type DelayFn = Arc<dyn Fn(u64) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// The default `openBrowser`. See the module docs: `open` is not installed, so this *is* the
/// shipped behaviour rather than a fallback anyone reaches.
#[must_use]
pub fn print_verification_url() -> OpenBrowserFn {
    Arc::new(|url: &str| println!("open this URL: {url}"))
}

#[must_use]
pub fn sleep_delay() -> DelayFn {
    Arc::new(|ms: u64| Box::pin(tokio::time::sleep(Duration::from_millis(ms))))
}

/// `opts.pollLimit ?? 200`.
pub const DEFAULT_POLL_LIMIT: usize = 200;

pub struct DeviceLoginOptions {
    pub relay_url: String,
    pub config_dir: PathBuf,
    pub display_name: Option<String>,
    pub http: Arc<dyn HttpTransport>,
    pub open_browser: OpenBrowserFn,
    pub delay_ms: DelayFn,
    pub poll_limit: usize,
}

impl DeviceLoginOptions {
    #[must_use]
    pub fn new(
        relay_url: impl Into<String>,
        config_dir: PathBuf,
        http: Arc<dyn HttpTransport>,
    ) -> Self {
        Self {
            relay_url: relay_url.into(),
            config_dir,
            display_name: None,
            http,
            open_browser: print_verification_url(),
            delay_ms: sleep_delay(),
            poll_limit: DEFAULT_POLL_LIMIT,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceLogin {
    pub user_id: String,
    pub config_path: PathBuf,
    /// The `accounts/<accountId>.json` this login wrote — [`cadred::paths::account_id_for`].
    pub account_id: String,
}

/// The domain prefix of a key-binding proof (#995 §2). One literal per language, each pinned by a
/// test against the same vector: `services/api/internal/challenge` (`KeyBindingPrefix`) and
/// `packages/transport/src/relay-client.ts` (`KEY_BINDING_PREFIX`).
pub const KEY_BINDING_PREFIX: &str = "cadre-key-binding:v1:";

/// The route a key is bound on: `POST /auth/device/start`.
pub const PURPOSE_DEVICE_START: &str = "device-start";
/// The route a key is bound on: `POST /enroll/machine`.
pub const PURPOSE_ENROLL_MACHINE: &str = "enroll-machine";

/// `cadre-key-binding:v1:<purpose>:<publicKey>:<nonce>`, `nonce` exactly as the relay returned it.
#[must_use]
pub fn key_binding_transcript(purpose: &str, public_key: &str, nonce: &str) -> String {
    format!("{KEY_BINDING_PREFIX}{purpose}:{public_key}:{nonce}")
}

/// Proof that this CLI holds the key it binds (#871, #995 §2): a challenge the relay issued for
/// the key, signed over [`key_binding_transcript`] for `purpose` so it can never serve as a
/// sign-in signature. The relay consumes the challenge, so the proof is single-use.
async fn key_proof(
    http: &dyn HttpTransport,
    relay_url: &str,
    public_key: &str,
    secret_key: &str,
    purpose: &str,
) -> Result<serde_json::Value, String> {
    let challenge = post_json(
        http,
        &format!("{relay_url}/auth/challenge"),
        None,
        &serde_json::json!({ "publicKey": public_key }),
    )
    .await?;
    if !challenge.ok() {
        return Err(format!(
            "key proof challenge failed ({}): {}",
            challenge.status,
            challenge.error_detail()
        ));
    }
    let field = |name: &str| {
        challenge
            .body
            .get(name)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let (challenge_id, nonce) = (field("challengeId"), field("nonce"));
    if !cadre_crypto::is_challenge_nonce(&nonce) {
        return Err("key proof challenge failed: the relay issued a malformed nonce".to_string());
    }
    let message =
        cadre_crypto::b64_encode(key_binding_transcript(purpose, public_key, &nonce).as_bytes());
    let signature = cadre_crypto::sign_detached(&message, secret_key)
        .map_err(|err| format!("key proof challenge failed: {err}"))?;
    Ok(serde_json::json!({ "challengeId": challenge_id, "signature": signature }))
}

/// The relay's device flow — `pair.ts:219-278`.
///
/// # Errors
///
/// `device login start failed (<status>): <detail>`, `device login poll failed (<status>):
/// <detail>`, `device login denied`/`device login expired` (or whatever unrecognised status the
/// relay sent), `device login succeeded without userId`, and `device login timed out` once the
/// poll limit is spent.
pub async fn run_device_login(options: &DeviceLoginOptions) -> Result<DeviceLogin, String> {
    let relay_url = strip_one_trailing_slash(&options.relay_url).to_string();
    let key_pair = cadre_crypto::generate_signing_key_pair();
    let proof = key_proof(
        options.http.as_ref(),
        &relay_url,
        &key_pair.public_key,
        &key_pair.secret_key,
        PURPOSE_DEVICE_START,
    )
    .await?;
    let start = post_json(
        options.http.as_ref(),
        &format!("{relay_url}/auth/device/start"),
        None,
        &serde_json::json!({
            "deviceKind": "cli", "devicePublicKey": key_pair.public_key, "proof": proof,
        }),
    )
    .await?;
    if !start.ok() {
        return Err(format!(
            "device login start failed ({}): {}",
            start.status,
            start.error_detail()
        ));
    }
    let device_code = start
        .body
        .get("deviceCode")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let verification_url = start
        .body
        .get("verificationUrl")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    // `start.interval * 1000`. A missing `interval` is `NaN * 1000` in the TypeScript, which
    // `setTimeout` treats as zero; `f64::NAN as u64` is also zero, so the busy-poll both produce
    // for a malformed start response is the same busy-poll.
    let interval_ms = (start
        .body
        .get("interval")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(f64::NAN)
        * 1000.0) as u64;
    (options.open_browser)(verification_url);

    for _ in 0..options.poll_limit {
        let poll = post_json(
            options.http.as_ref(),
            &format!("{relay_url}/auth/device/poll"),
            None,
            &serde_json::json!({ "deviceCode": device_code }),
        )
        .await?;
        if !poll.ok() {
            return Err(format!(
                "device login poll failed ({}): {}",
                poll.status,
                poll.error_detail()
            ));
        }
        let status = poll
            .body
            .get("status")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if status != "authorization_pending" {
            if status != "ok" {
                // Whatever the relay said, not a closed enum's rendering of it.
                return Err(format!("device login {status}"));
            }
            let Some(user_id) = poll.body.get("userId").and_then(serde_json::Value::as_str) else {
                return Err("device login succeeded without userId".to_string());
            };
            let config = UserConfig {
                relay_url,
                user_id: user_id.to_string(),
                public_key: key_pair.public_key,
                secret_key: key_pair.secret_key,
                // `opts.displayName ?? poll.userId` — the id itself, when nobody named one.
                display_name: options
                    .display_name
                    .clone()
                    .unwrap_or_else(|| user_id.to_string()),
            };
            let account_id = cadred::paths::account_id_for(&config.relay_url, &config.user_id);

            // # Signing in again as an identity this machine already holds keeps its old keypair
            //
            // The freshly minted key above has already been registered as a device, which is
            // harmless — the relay allows a user many devices. What is *not* harmless is storing it
            // over the one already on disk: since #180 archive grants are sealed to every live
            // device key, so replacing the stored secret forfeits every archive sealed to the old
            // one, with no error until somebody tries to read a transcript back. Issue #203's
            // decision 6 is to reuse the stored key and never revoke, and this is where it is kept.
            //
            // `userId` is only known now, after the poll — which is why the mint above cannot be
            // conditional: the key is needed to *start* the flow, before the relay says who logged
            // in.
            let existing = cadred::paths::read_accounts(&options.config_dir)
                .into_iter()
                .find(|candidate| candidate.account_id == account_id);
            let (public_key, secret_key) = match &existing {
                Some(held) => {
                    eprintln!(
                        "[cadre] already signed in as {} here -- keeping the device key already on disk, so archives sealed to it stay readable",
                        held.user_id
                    );
                    (held.public_key.clone(), held.secret_key.clone())
                }
                None => (config.public_key.clone(), config.secret_key.clone()),
            };
            // # The fields this verb does not own ride through untouched
            //
            // `usk`, the recovery keys and `device_id` are written by the desktop app's enrolment,
            // never by this verb — it has no way to learn them. Defaulting them here would erase
            // the GUI's E2E material on the next `cadre login`, and for exactly `secret_key`'s
            // reason: `usk` is a *decryption* key, so losing it forfeits what was sealed to it with
            // no error until somebody opens a transcript. So the held record is the base and only
            // the fields this flow actually establishes are written over it.
            //
            // `signed_out` is the one inherited field deliberately overridden: signing in is what
            // reverses a sign-out, so it must not be inherited as `true`.
            let account = cadred::paths::Account {
                account_id,
                relay_url: config.relay_url.clone(),
                user_id: config.user_id.clone(),
                public_key,
                secret_key,
                display_name: config.display_name.clone(),
                signed_out: false,
                ..existing.unwrap_or_default()
            };
            // Appended, not replaced: signing in to a second account leaves the first on disk.
            // That is the whole point of the change, so a failure here is fatal to the login rather
            // than a warning — a login that silently did not persist its account would report
            // success and leave the user acting as the previous one.
            //
            // Written **before** `user.json`, so if only one of the two lands it is the one every
            // current reader uses. The reverse order left `user.json` naming an identity that
            // `accounts/` did not hold.
            cadred::paths::append_account(&options.config_dir, &account)
                .map_err(|err| err.to_string())?;
            cadred::paths::write_active_account_id(&options.config_dir, &account.account_id)
                .map_err(|err| err.to_string())?;
            // `user.json` is still written, and deliberately so: it is what a *previous* build of
            // this CLI reads, so a downgrade does not look like being signed out. It carries the
            // keypair actually stored, not the freshly minted one, or the two would disagree.
            //
            // What this inherits: when sign-out lands (#203 §F) it has to remove `user.json`
            // alongside the account, or `migrate_user_config` will resurrect the signed-out
            // identity the next time `accounts/` is empty.
            let config_path = cadred::paths::write_user_config(
                &options.config_dir,
                &UserConfig {
                    public_key: account.public_key.clone(),
                    secret_key: account.secret_key.clone(),
                    ..config
                },
            )
            .map_err(|err| err.to_string())?;
            return Ok(DeviceLogin {
                user_id: user_id.to_string(),
                config_path,
                account_id: account.account_id,
            });
        }
        (options.delay_ms)(interval_ms).await;
    }
    Err("device login timed out".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use cadre_archive::HttpResponse;
    use std::sync::Mutex;

    /// One canned answer: the URL suffix it matches, the status, and the body.
    type Route = (&'static str, u16, serde_json::Value);
    /// A route that answers differently on each call — the poll does.
    type Sequence = (&'static str, Vec<(u16, serde_json::Value)>);
    /// One recorded request: URL, decoded body, and the `authorization` header if there was one.
    type Call = (String, serde_json::Value, Option<String>);

    /// `pair.test.ts`'s `vi.fn` fetch: a canned answer per URL, and a log of what was asked.
    /// The nonce the stub's default `/auth/challenge` issues (base64, as the relay's is).
    const STUB_NONCE: &str = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=";

    struct StubRelay {
        routes: Vec<Route>,
        sequenced: Mutex<Vec<Sequence>>,
        calls: Mutex<Vec<Call>>,
    }

    impl StubRelay {
        fn new(routes: Vec<Route>) -> Self {
            Self {
                routes,
                sequenced: Mutex::new(Vec::new()),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn sequenced(routes: Vec<Route>, sequenced: Vec<Sequence>) -> Self {
            Self {
                routes,
                sequenced: Mutex::new(sequenced),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> Vec<Call> {
            self.calls.lock().expect("calls").clone()
        }
    }

    #[async_trait]
    impl HttpTransport for StubRelay {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
            let body: serde_json::Value = request
                .body
                .as_deref()
                .and_then(|raw| serde_json::from_slice(raw).ok())
                .unwrap_or(serde_json::Value::Null);
            let auth = request
                .headers
                .iter()
                .find(|(name, _)| name == "authorization")
                .map(|(_, value)| value.clone());
            self.calls
                .lock()
                .expect("calls")
                .push((request.url.clone(), body, auth));
            {
                let mut sequenced = self.sequenced.lock().expect("sequenced");
                if let Some((_, answers)) = sequenced
                    .iter_mut()
                    .find(|(suffix, _)| request.url.ends_with(suffix))
                {
                    if !answers.is_empty() {
                        let (status, body) = answers.remove(0);
                        return Ok(HttpResponse {
                            status,
                            body: serde_json::to_vec(&body).expect("body"),
                        });
                    }
                }
            }
            /*
             * The owner read is answered as "no root" unless a test says otherwise, and it is the
             * one route with a default.
             *
             * Enrolment reads it to pin the owner's root, and `read_owner_root` treats every
             * failure as "nothing pinned" — so the *behaviour* every existing case here describes
             * is unchanged whether the route 404s or is absent. Without a default, each of the
             * fourteen cases would have to declare a route it does not care about, and the panic
             * above (which is what makes an unexpected request a visible failure rather than a
             * silent 404) would have to be softened for all of them.
             */
            // The device flow's proof of possession (#871) asks for a challenge first; every
            // device-login case gets the same one unless it declares its own.
            if request.url.ends_with("/auth/challenge")
                && !self.routes.iter().any(|(s, _, _)| s == &"/auth/challenge")
            {
                return Ok(HttpResponse {
                    status: 200,
                    body: serde_json::to_vec(&serde_json::json!({
                        "challengeId": "ch-1", "nonce": STUB_NONCE,
                    }))
                    .expect("body"),
                });
            }
            if request.url.ends_with("/owner")
                && !self.routes.iter().any(|(s, _, _)| s == &"/owner")
            {
                return Ok(HttpResponse {
                    status: 404,
                    body: b"{}".to_vec(),
                });
            }
            let (_, status, body) = self
                .routes
                .iter()
                .find(|(suffix, _, _)| request.url.ends_with(suffix))
                .unwrap_or_else(|| panic!("unexpected request: {}", request.url));
            Ok(HttpResponse {
                status: *status,
                body: serde_json::to_vec(body).expect("body"),
            })
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-cli-pair-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn read_json(path: &PathBuf) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(path).expect("read")).expect("json")
    }

    /// `pair.test.ts`: "enrolls a machine with an auth key and persists a binding".
    #[tokio::test]
    async fn enrolls_a_machine_with_an_auth_key_and_persists_a_binding() {
        let dir = temp_dir("enroll");
        let existing = Binding {
            binding_id: binding_id_for("http://other.test", "m-existing"),
            relay_url: "http://other.test".into(),
            machine_id: "m-existing".into(),
            public_key: "pk-existing".into(),
            secret_key: "sk-existing".into(),
            workspace_id: "w-existing".into(),
            account_id: "acc-existing".into(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        };
        cadred::paths::append_binding(&dir, &existing).expect("existing");

        let stub = Arc::new(StubRelay::new(vec![(
            "/enroll/machine",
            200,
            serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
        )]));
        let result = run_enroll_machine(&EnrollMachineOptions {
            relay_url: "http://relay.test".into(),
            auth_key: "K1".into(),
            name: "dev-box".into(),
            config_dir: dir.clone(),
            user_token: None,
            account_id: "acc-enroller".into(),
            workspace_id: None,
            require_private: false,
            http: stub.clone(),
        })
        .await
        .expect("enroll");

        assert_eq!(result.machine_id, "m-1");
        assert_eq!(result.workspace_id, "w-1");
        assert_eq!(result.membership, None);

        // The owner read is filtered out: enrolment makes it to pin the owner's root, and what this
        // asserts is the shape of the *enrolment* call. A total count was a proxy for that and
        // would break on every later request the flow gains.
        let calls: Vec<_> = stub
            .calls()
            .into_iter()
            .filter(|(url, _, _)| !url.ends_with("/owner") && !url.ends_with("/auth/challenge"))
            .collect();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "http://relay.test/enroll/machine");
        assert_eq!(calls[0].1["authKey"], "K1");
        assert_eq!(calls[0].1["name"], "dev-box");
        assert!(
            calls[0].1["publicKey"].as_str().expect("publicKey").len() > 20,
            "a real signing key, not a placeholder"
        );
        assert_eq!(calls[0].2, None, "no user token was given, so none is sent");
        // #995 §2: the enrolment proves the machine key it enrols, over the enroll-machine
        // transcript and never the bare nonce.
        let public_key = calls[0].1["publicKey"].as_str().expect("publicKey");
        let signature = calls[0].1["proof"]["signature"].as_str().expect("proof");
        assert_eq!(calls[0].1["proof"]["challengeId"], "ch-1");
        let transcript = key_binding_transcript(PURPOSE_ENROLL_MACHINE, public_key, STUB_NONCE);
        assert!(cadre_crypto::verify_detached(
            &cadre_crypto::b64_encode(transcript.as_bytes()),
            signature,
            public_key
        ));
        assert!(!cadre_crypto::verify_detached(
            STUB_NONCE, signature, public_key
        ));

        let written = read_json(&result.config_path);
        assert_eq!(
            written["bindingId"],
            binding_id_for("http://relay.test", "m-1")
        );
        assert_eq!(written["relayUrl"], "http://relay.test");
        assert_eq!(written["machineId"], "m-1");
        assert_eq!(written["workspaceId"], "w-1");
        // The enrolling account is stamped on the binding, so a frame arriving on this binding's
        // forwarder can be attributed to an account (#203 §A2).
        assert_eq!(written["accountId"], "acc-enroller");
        // Both bindings survive, sorted by id — the new one did not replace the old.
        let ids: Vec<String> = cadred::paths::read_bindings(&dir)
            .into_iter()
            .map(|b| b.binding_id)
            .collect();
        let mut want = vec![
            existing.binding_id.clone(),
            binding_id_for("http://relay.test", "m-1"),
        ];
        want.sort();
        assert_eq!(ids, want);
    }

    /// **The pin is actually written**, which is the whole point of the field and the thing an
    /// earlier version of this change got wrong: the column existed, the forwarder read it, and
    /// nothing ever put a value in it -- so the "cannot lie differently later" guarantee was absent
    /// for every machine that had ever been enrolled. Raised in review.
    #[tokio::test]
    async fn enrolment_pins_the_owner_root_from_the_relay() {
        let dir = temp_dir("pins-owner-root");
        let stub = Arc::new(StubRelay::new(vec![
            (
                "/enroll/machine",
                200,
                serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
            ),
            ("/owner", 200, serde_json::json!({ "upk": "OWNER-ROOT" })),
        ]));

        run_enroll_machine(&EnrollMachineOptions {
            relay_url: "http://relay.test".into(),
            auth_key: "K1".into(),
            name: "dev-box".into(),
            config_dir: dir.clone(),
            user_token: Some("tok".into()),
            account_id: "acc-1".into(),
            workspace_id: None,
            require_private: false,
            http: stub.clone(),
        })
        .await
        .expect("enroll");

        let bindings = cadred::paths::read_bindings(&dir);
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].owner_recovery_public_key, "OWNER-ROOT");
    }

    /// A relay that cannot answer the owner read must not fail the enrolment: an older relay has no
    /// `upk` field, and an account that never provisioned recovery has no root. Both record
    /// *nothing pinned*, which is what this machine actually knows.
    #[tokio::test]
    async fn enrolment_succeeds_with_no_pin_when_the_relay_has_no_root() {
        let dir = temp_dir("pins-nothing");
        let stub = Arc::new(StubRelay::new(vec![(
            "/enroll/machine",
            200,
            serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
        )]));

        let result = run_enroll_machine(&EnrollMachineOptions {
            relay_url: "http://relay.test".into(),
            auth_key: "K1".into(),
            name: "dev-box".into(),
            config_dir: dir.clone(),
            user_token: None,
            account_id: "acc-1".into(),
            workspace_id: None,
            require_private: false,
            http: stub.clone(),
        })
        .await
        .expect("enrolment must not depend on the owner read");

        assert_eq!(result.machine_id, "m-1");
        let bindings = cadred::paths::read_bindings(&dir);
        assert_eq!(bindings[0].owner_recovery_public_key, "");
    }

    /// #51's whole point: the user token is what makes the redeemer a member, so it has to reach
    /// the relay as a bearer header.
    #[tokio::test]
    async fn a_user_token_is_sent_as_a_bearer_header_and_the_membership_comes_back() {
        let dir = temp_dir("enroll-token");
        let stub = Arc::new(StubRelay::new(vec![(
            "/enroll/machine",
            200,
            serde_json::json!({
                "machineId": "m-1",
                "workspaceId": "w-1",
                "membership": { "userId": "u-1", "role": "admin" },
            }),
        )]));
        let result = run_enroll_machine(&EnrollMachineOptions {
            // The trailing slash is load-bearing: exactly one is stripped.
            relay_url: "http://relay.test/".into(),
            auth_key: "K1".into(),
            name: "dev-box".into(),
            config_dir: dir,
            user_token: Some("tok".into()),
            account_id: String::new(),
            workspace_id: None,
            require_private: false,
            http: stub.clone(),
        })
        .await
        .expect("enroll");

        let enrol = stub
            .calls()
            .into_iter()
            .find(|(url, _, _)| url.ends_with("/enroll/machine"))
            .expect("the enrolment call");
        assert_eq!(enrol.2, Some("Bearer tok".to_string()));
        assert_eq!(enrol.0, "http://relay.test/enroll/machine");
        assert_eq!(
            result.membership,
            Some(Membership {
                user_id: "u-1".into(),
                role: "admin".into()
            })
        );
    }

    /// `pair.test.ts`: "surfaces enrollment failures".
    #[tokio::test]
    async fn an_enrollment_the_relay_refuses_names_the_status_and_the_relays_reason() {
        let dir = temp_dir("enroll-refused");
        let stub = Arc::new(StubRelay::new(vec![(
            "/enroll/machine",
            400,
            serde_json::json!({ "error": "invalid auth key" }),
        )]));
        let err = run_enroll_machine(&EnrollMachineOptions {
            relay_url: "http://relay.test".into(),
            auth_key: "EXPIRED000".into(),
            name: "x".into(),
            config_dir: dir.clone(),
            user_token: None,
            account_id: String::new(),
            workspace_id: None,
            require_private: false,
            http: stub,
        })
        .await
        .expect_err("400");
        assert_eq!(err, "enroll failed (400): invalid auth key");
        assert!(
            cadred::paths::read_bindings(&dir).is_empty(),
            "nothing is written on a refusal"
        );
    }

    /// `res.json().catch(() => ({}))` — a refusal whose body is not JSON still produces a sentence.
    #[tokio::test]
    async fn a_refusal_with_no_readable_body_says_unknown_error() {
        let dir = temp_dir("enroll-unreadable");
        struct Html;
        #[async_trait]
        impl HttpTransport for Html {
            async fn send(&self, _: HttpRequest) -> cadre_archive::Result<HttpResponse> {
                Ok(HttpResponse {
                    status: 502,
                    body: b"<html>bad gateway</html>".to_vec(),
                })
            }
        }
        let err = run_enroll_machine(&EnrollMachineOptions {
            relay_url: "http://relay.test".into(),
            auth_key: "K1".into(),
            name: "x".into(),
            config_dir: dir,
            user_token: None,
            account_id: String::new(),
            workspace_id: None,
            require_private: false,
            http: Arc::new(Html),
        })
        .await
        .expect_err("502");
        assert_eq!(err, "enroll failed (502): unknown error");
    }

    /// #203 decision 6, and the reason it is not merely tidiness: archive grants are sealed to a
    /// device key (#180), so a re-login that stored its freshly minted key over the old one would
    /// forfeit every archive sealed to the old one — silently, until somebody opened a transcript.
    #[tokio::test]
    async fn signing_in_again_keeps_the_device_key_the_account_already_holds() {
        let dir = temp_dir("relogin-keeps-key");
        let login = || {
            let dir = dir.clone();
            async move {
                let stub = Arc::new(StubRelay::sequenced(
                    vec![(
                        "/auth/device/start",
                        200,
                        serde_json::json!({
                            "deviceCode": "dc", "userCode": "AAAA",
                            "verificationUrl": "http://test/device", "interval": 0,
                        }),
                    )],
                    vec![(
                        "/auth/device/poll",
                        vec![(200, serde_json::json!({ "status": "ok", "userId": "u1" }))],
                    )],
                ));
                run_device_login(&DeviceLoginOptions {
                    open_browser: Arc::new(|_: &str| {}),
                    poll_limit: 2,
                    ..DeviceLoginOptions::new("http://relay.test", dir, stub)
                })
                .await
                .expect("device login")
            }
        };

        let first = login().await;
        let held = cadred::paths::read_accounts(&dir)
            .pop()
            .expect("one account");
        let second = login().await;

        assert_eq!(
            first.account_id, second.account_id,
            "the same identity, so the same record"
        );
        let after = cadred::paths::read_accounts(&dir);
        assert_eq!(
            after.len(),
            1,
            "a re-login is an update, not a second account"
        );
        assert_eq!(
            after[0].secret_key, held.secret_key,
            "the archive-decrypting key survived"
        );
        assert_eq!(after[0].public_key, held.public_key);
        // `user.json` carries the key that was *stored*, not the one just minted, or a downgraded
        // binary would authenticate as a device this account no longer claims.
        let legacy = cadred::paths::read_user_config(&dir).expect("user.json");
        assert_eq!(legacy.secret_key, held.secret_key);
    }

    /// The defect #203 §A names: a second `cadre login` on the *same* relay used to overwrite the
    /// first identity, because `user.json` could hold only one.
    #[tokio::test]
    async fn two_logins_on_one_relay_leave_two_accounts_on_disk() {
        let dir = temp_dir("two-logins");
        let login_as = |user: &'static str| {
            let dir = dir.clone();
            async move {
                let stub = Arc::new(StubRelay::sequenced(
                    vec![(
                        "/auth/device/start",
                        200,
                        serde_json::json!({
                            "deviceCode": "dc", "userCode": "AAAA",
                            "verificationUrl": "http://test/device", "interval": 0,
                        }),
                    )],
                    vec![(
                        "/auth/device/poll",
                        vec![(200, serde_json::json!({ "status": "ok", "userId": user }))],
                    )],
                ));
                run_device_login(&DeviceLoginOptions {
                    open_browser: Arc::new(|_: &str| {}),
                    poll_limit: 2,
                    ..DeviceLoginOptions::new("http://relay.test", dir, stub)
                })
                .await
                .expect("device login")
            }
        };

        let first = login_as("u1").await;
        let first_secret = cadred::paths::read_accounts(&dir)
            .into_iter()
            .find(|a| a.user_id == "u1")
            .expect("u1")
            .secret_key;
        let second = login_as("u2").await;
        assert_ne!(
            first.account_id, second.account_id,
            "one relay, two identities, two ids"
        );
        // The first account's key is byte-for-byte what it was, not merely different from the
        // second's — that comparison would hold even if the second login had rewritten it.
        assert_eq!(
            cadred::paths::read_accounts(&dir)
                .into_iter()
                .find(|a| a.user_id == "u1")
                .expect("u1 survived")
                .secret_key,
            first_secret
        );

        let accounts = cadred::paths::read_accounts(&dir);
        assert_eq!(
            accounts.len(),
            2,
            "the first account survived the second login"
        );
        let mut users: Vec<&str> = accounts.iter().map(|a| a.user_id.as_str()).collect();
        users.sort_unstable();
        assert_eq!(users, vec!["u1", "u2"]);
        // Each keeps its own keypair — the collision the relay's globally unique
        // `Device_publicKey_key` would otherwise make indistinguishable.
        assert_ne!(accounts[0].secret_key, accounts[1].secret_key);

        // The most recent login is active, and naming the shared relay is now ambiguous rather than
        // silently answered with one of them.
        assert_eq!(
            cadred::paths::read_active_account_id(&dir).as_deref(),
            Some(second.account_id.as_str())
        );
        assert!(matches!(
            cadred::paths::resolve_account(&dir, Some("http://relay.test")),
            Err(cadred::paths::AccountRefusal::AmbiguousRelay { .. })
        ));
    }

    /// `pair.test.ts`: "runs browser device login and persists user.json".
    #[tokio::test]
    async fn runs_browser_device_login_and_persists_user_json() {
        let dir = temp_dir("device-login");
        let stub = Arc::new(StubRelay::sequenced(
            vec![(
                "/auth/device/start",
                200,
                serde_json::json!({
                    "deviceCode": "dc",
                    "userCode": "ABCDEFGH",
                    "verificationUrl": "http://test/device?user_code=ABCDEFGH",
                    "interval": 1,
                    "expiresAt": "2026-08-16T00:01:00.000Z",
                }),
            )],
            vec![(
                "/auth/device/poll",
                vec![
                    (
                        200,
                        serde_json::json!({ "status": "authorization_pending" }),
                    ),
                    (
                        200,
                        serde_json::json!({
                            "status": "ok", "token": "t", "refreshToken": "r", "userId": "u1",
                        }),
                    ),
                ],
            )],
        ));
        let opened: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let delays: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
        let opened_sink = Arc::clone(&opened);
        let delays_sink = Arc::clone(&delays);

        let result = run_device_login(&DeviceLoginOptions {
            display_name: Some("Yihao".into()),
            open_browser: Arc::new(move |url: &str| {
                opened_sink.lock().expect("opened").push(url.to_string());
            }),
            delay_ms: Arc::new(move |ms: u64| {
                delays_sink.lock().expect("delays").push(ms);
                Box::pin(std::future::ready(()))
            }),
            poll_limit: 3,
            ..DeviceLoginOptions::new("http://relay.test", dir.clone(), stub.clone())
        })
        .await
        .expect("device login");

        assert_eq!(
            opened.lock().expect("opened").clone(),
            vec!["http://test/device?user_code=ABCDEFGH".to_string()]
        );
        assert_eq!(
            delays.lock().expect("delays").clone(),
            vec![1000],
            "interval seconds → ms"
        );
        assert_eq!(result.user_id, "u1");

        let written = read_json(&result.config_path);
        assert_eq!(written["relayUrl"], "http://relay.test");
        assert_eq!(written["userId"], "u1");
        assert_eq!(written["displayName"], "Yihao");
        assert!(written["publicKey"].as_str().expect("publicKey").len() > 20);
        assert!(written["secretKey"].as_str().expect("secretKey").len() > 20);
        assert_eq!(
            written.as_object().expect("object").len(),
            5,
            "and nothing else"
        );
        let read_back = cadred::paths::read_user_config(&dir).expect("user.json");
        assert_eq!(read_back.user_id, "u1");
        assert_eq!(read_back.display_name, "Yihao");

        // The account this login wrote beside `user.json`, and the active pointer to it.
        let expected_id = cadred::paths::account_id_for("http://relay.test", "u1");
        assert_eq!(result.account_id, expected_id);
        let accounts = cadred::paths::read_accounts(&dir);
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].account_id, expected_id);
        assert_eq!(accounts[0].user_id, "u1");
        assert_eq!(accounts[0].display_name, "Yihao");
        assert_eq!(
            accounts[0].secret_key, read_back.secret_key,
            "the same keypair, not a second one"
        );
        assert_eq!(
            cadred::paths::read_active_account_id(&dir).as_deref(),
            Some(expected_id.as_str())
        );
        // Resolution answers from `accounts/`, not `user.json`. Asserted by making the legacy file
        // say something *different*: a test where both agree would pass either way.
        cadred::paths::write_user_config(
            &dir,
            &cadred::paths::UserConfig {
                relay_url: "http://somewhere-else.test".into(),
                user_id: "not-u1".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "impostor".into(),
            },
        )
        .expect("contradicting user.json");
        assert_eq!(
            cadred::paths::resolve_account(&dir, None)
                .expect("resolves")
                .user_id,
            "u1"
        );

        // The start body is what `pair.test.ts` asserts on.
        let calls = stub.calls();
        // #871: the key is proven before it is bound -- a challenge for it, then its signature
        // over the nonce in the start body.
        assert_eq!(calls[0].0, "http://relay.test/auth/challenge");
        let public_key = calls[0].1["publicKey"].as_str().expect("key").to_string();
        assert_eq!(calls[1].0, "http://relay.test/auth/device/start");
        assert_eq!(calls[1].1["deviceKind"], "cli");
        assert_eq!(calls[1].1["devicePublicKey"], public_key.as_str());
        assert_eq!(
            read_back.public_key, public_key,
            "the key it proved is the key it kept"
        );
        assert_eq!(calls[1].1["proof"]["challengeId"], "ch-1");
        // #995 §2: over the device-start transcript, not the bare nonce.
        let signature = calls[1].1["proof"]["signature"]
            .as_str()
            .expect("signature");
        assert!(cadre_crypto::verify_detached(
            &cadre_crypto::b64_encode(
                key_binding_transcript(PURPOSE_DEVICE_START, &public_key, STUB_NONCE).as_bytes()
            ),
            signature,
            &public_key,
        ));
        assert!(!cadre_crypto::verify_detached(
            STUB_NONCE,
            signature,
            &public_key
        ));
        assert_eq!(calls[2].0, "http://relay.test/auth/device/poll");
        assert_eq!(calls[2].1["deviceCode"], "dc");
        assert_eq!(
            calls.len(),
            4,
            "challenge, start, a pending poll, then the one that answers"
        );
    }

    /// `opts.displayName ?? poll.userId` — nobody named one, so the id is the name.
    #[tokio::test]
    async fn an_unnamed_login_takes_the_user_id_as_its_display_name() {
        let dir = temp_dir("device-login-unnamed");
        let stub = Arc::new(StubRelay::new(vec![
            (
                "/auth/device/start",
                200,
                serde_json::json!({ "deviceCode": "dc", "verificationUrl": "http://t", "interval": 5 }),
            ),
            (
                "/auth/device/poll",
                200,
                serde_json::json!({ "status": "ok", "userId": "u1" }),
            ),
        ]));
        let result = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_| {}),
            ..DeviceLoginOptions::new("http://relay.test", dir, stub)
        })
        .await
        .expect("device login");
        assert_eq!(read_json(&result.config_path)["displayName"], "u1");
    }

    /// `pair.test.ts`: "surfaces a device login the relay refuses".
    #[tokio::test]
    async fn a_device_login_the_relay_refuses_names_the_status_and_the_reason() {
        let dir = temp_dir("device-login-refused");
        let stub = Arc::new(StubRelay::new(vec![(
            "/auth/device/start",
            503,
            serde_json::json!({ "error": "device flow unavailable" }),
        )]));
        let err = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_| {}),
            ..DeviceLoginOptions::new("http://relay.test", dir, stub)
        })
        .await
        .expect_err("503");
        assert_eq!(
            err,
            "device login start failed (503): device flow unavailable"
        );
    }

    /// The three terminal answers that are not `ok`, each reported with the word the relay used —
    /// including one this build has never heard of, which a typed decode would have swallowed.
    #[tokio::test]
    async fn a_denied_expired_or_unrecognised_poll_is_reported_with_the_relays_own_word() {
        for status in ["denied", "expired", "something-new"] {
            let dir = temp_dir(&format!("device-login-{status}"));
            let stub = Arc::new(StubRelay::new(vec![
                (
                    "/auth/device/start",
                    200,
                    serde_json::json!({ "deviceCode": "dc", "verificationUrl": "http://t", "interval": 1 }),
                ),
                (
                    "/auth/device/poll",
                    200,
                    serde_json::json!({ "status": status }),
                ),
            ]));
            let err = run_device_login(&DeviceLoginOptions {
                open_browser: Arc::new(|_| {}),
                ..DeviceLoginOptions::new("http://relay.test", dir, stub)
            })
            .await
            .expect_err(status);
            assert_eq!(err, format!("device login {status}"));
        }
    }

    /// `if (!poll.userId) throw new Error("device login succeeded without userId")`.
    #[tokio::test]
    async fn an_ok_poll_with_no_user_id_is_refused_rather_than_written() {
        let dir = temp_dir("device-login-no-user");
        let stub = Arc::new(StubRelay::new(vec![
            (
                "/auth/device/start",
                200,
                serde_json::json!({ "deviceCode": "dc", "verificationUrl": "http://t", "interval": 1 }),
            ),
            (
                "/auth/device/poll",
                200,
                serde_json::json!({ "status": "ok", "token": "t" }),
            ),
        ]));
        let err = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_| {}),
            ..DeviceLoginOptions::new("http://relay.test", dir.clone(), stub)
        })
        .await
        .expect_err("no userId");
        assert_eq!(err, "device login succeeded without userId");
        assert!(cadred::paths::read_user_config(&dir).is_none());
    }

    /// The poll limit is a bound, not a deadline: `pollLimit` iterations and then a refusal.
    #[tokio::test]
    async fn a_login_nobody_approves_times_out_after_the_poll_limit() {
        let dir = temp_dir("device-login-timeout");
        let stub = Arc::new(StubRelay::new(vec![
            (
                "/auth/device/start",
                200,
                serde_json::json!({ "deviceCode": "dc", "verificationUrl": "http://t", "interval": 2 }),
            ),
            (
                "/auth/device/poll",
                200,
                serde_json::json!({ "status": "authorization_pending" }),
            ),
        ]));
        let delays: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
        let delays_sink = Arc::clone(&delays);
        let err = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_| {}),
            delay_ms: Arc::new(move |ms: u64| {
                delays_sink.lock().expect("delays").push(ms);
                Box::pin(std::future::ready(()))
            }),
            poll_limit: 4,
            ..DeviceLoginOptions::new("http://relay.test", dir, stub)
        })
        .await
        .expect_err("timeout");
        assert_eq!(err, "device login timed out");
        assert_eq!(delays.lock().expect("delays").clone(), vec![2000; 4]);
    }

    /// A poll the relay refuses mid-flow is its own sentence, distinct from the start's.
    #[tokio::test]
    async fn a_poll_the_relay_refuses_is_reported_as_a_poll_failure() {
        let dir = temp_dir("device-login-poll-refused");
        let stub = Arc::new(StubRelay::new(vec![
            (
                "/auth/device/start",
                200,
                serde_json::json!({ "deviceCode": "dc", "verificationUrl": "http://t", "interval": 1 }),
            ),
            (
                "/auth/device/poll",
                500,
                serde_json::json!({ "error": "boom" }),
            ),
        ]));
        let err = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_| {}),
            ..DeviceLoginOptions::new("http://relay.test", dir, stub)
        })
        .await
        .expect_err("500");
        assert_eq!(err, "device login poll failed (500): boom");
    }

    /// The binding id is a **file name** shared between the two CLIs, so it is pinned against
    /// values Node produced rather than against this implementation's own output.
    ///
    /// ```sh
    /// node -e 'const c=require("crypto");
    ///   const f=(r,m)=>c.createHash("sha256").update(`${r}|${m}`).digest("hex").slice(0,12);
    ///   console.log(f("http://relay.test","m-1"), f("http://other.test","m-existing"),
    ///               f("http://relay-a.test","m-a"))'
    /// ```
    #[test]
    fn the_binding_id_is_the_first_twelve_hex_characters_of_the_sha256_node_computes() {
        assert_eq!(binding_id_for("http://relay.test", "m-1"), "ef68edc55943");
        assert_eq!(
            binding_id_for("http://other.test", "m-existing"),
            "2c075e33dd4b"
        );
        assert_eq!(binding_id_for("http://relay-a.test", "m-a"), "a68e1eaa4c63");
        // **Inherited**: the `|` join is not injective, so a relay URL containing a pipe collides
        // with a different (relayUrl, machineId) pair. Asserted rather than fixed — the id names a
        // file both CLIs read, and a separator only one of them escapes would hide bindings.
        assert_eq!(
            binding_id_for("http://a|b", "c"),
            binding_id_for("http://a", "b|c")
        );
    }

    #[test]
    fn exactly_one_trailing_slash_is_stripped() {
        assert_eq!(
            strip_one_trailing_slash("http://relay.test"),
            "http://relay.test"
        );
        assert_eq!(
            strip_one_trailing_slash("http://relay.test/"),
            "http://relay.test"
        );
        assert_eq!(
            strip_one_trailing_slash("http://relay.test//"),
            "http://relay.test/"
        );
    }

    /// The vector `services/api/internal/challenge/binding_test.go` and
    /// `packages/transport/src/key-binding.test.ts` pin too (#995 §2).
    #[test]
    fn the_key_binding_transcript_is_the_pinned_literal() {
        const SECRET: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8DoQe/884Qvh1w3RjnS8CZZ+TWMJulDV8d3IZkElUxuA==";
        const PUBLIC: &str = "A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=";
        const NONCE: &str = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=";
        assert_eq!(KEY_BINDING_PREFIX, "cadre-key-binding:v1:");
        let transcript = key_binding_transcript(PURPOSE_ENROLL_MACHINE, PUBLIC, NONCE);
        assert_eq!(
            transcript,
            format!("cadre-key-binding:v1:enroll-machine:{PUBLIC}:{NONCE}")
        );
        assert_eq!(
            cadre_crypto::sign_detached(&cadre_crypto::b64_encode(transcript.as_bytes()), SECRET)
                .expect("sign"),
            "g+91IzaKSVQZPXifmGrNm6CkeN2f1OAwbk4RI13I3he6nP5B3yfF6SrcjNMK/Pf1W4gSBA/0m7lXmoqy4vA3DA=="
        );
    }

    /// #995 §2 after the 0.3.0 floor raise: `key proof invalid` is never retried with a bare nonce.
    #[tokio::test]
    async fn the_device_flow_does_not_fall_back_to_bare_nonce_on_invalid_proof() {
        let dir = temp_dir("device-login-no-bare-fallback");
        let stub = Arc::new(StubRelay::new(vec![(
            "/auth/device/start",
            400,
            serde_json::json!({ "error": "key proof invalid" }),
        )]));
        let err = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_: &str| {}),
            poll_limit: 2,
            ..DeviceLoginOptions::new("http://relay.test", dir, stub.clone())
        })
        .await
        .expect_err("refused");
        assert!(err.contains("key proof invalid"), "{err}");
        let starts: Vec<_> = stub
            .calls()
            .into_iter()
            .filter(|(url, _, _)| url.ends_with("/auth/device/start"))
            .collect();
        assert_eq!(
            starts.len(),
            1,
            "no bare-nonce retry after 0.3.0 floor raise"
        );
        let public_key = starts[0].1["devicePublicKey"].as_str().expect("key");
        let sig = starts[0].1["proof"]["signature"].as_str().expect("sig");
        let transcript = key_binding_transcript(PURPOSE_DEVICE_START, public_key, STUB_NONCE);
        assert!(cadre_crypto::verify_detached(
            &cadre_crypto::b64_encode(transcript.as_bytes()),
            sig,
            public_key
        ));
        assert!(!cadre_crypto::verify_detached(STUB_NONCE, sig, public_key));
    }

    /// Any other refusal is not retried.
    #[tokio::test]
    async fn the_device_flow_does_not_retry_another_refusal() {
        let dir = temp_dir("device-login-no-retry");
        let stub = Arc::new(StubRelay::new(vec![(
            "/auth/device/start",
            400,
            serde_json::json!({ "error": "key proof required" }),
        )]));
        let err = run_device_login(&DeviceLoginOptions {
            open_browser: Arc::new(|_: &str| {}),
            poll_limit: 2,
            ..DeviceLoginOptions::new("http://relay.test", dir, stub.clone())
        })
        .await
        .expect_err("refused");
        assert!(err.contains("key proof required"), "{err}");
        assert_eq!(
            stub.calls()
                .iter()
                .filter(|(url, _, _)| url.ends_with("/auth/device/start"))
                .count(),
            1
        );
    }
}
