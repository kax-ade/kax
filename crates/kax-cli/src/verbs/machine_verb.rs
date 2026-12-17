//! `kax machine add` — put **the machine you are on** into a workspace, in one command.
//!
//! # Why this exists beside `kax login --key`
//!
//! Enrolment was built for a machine nobody signs in on: somebody who manages the workspace mints a
//! key ([`super::invite::mint_auth_key`]), sends it over chat, and the headless box redeems it
//! ([`super::pair::run_enroll_machine`]). That is two people and a secret in transit, and it is the
//! wrong shape for the common case — *my laptop, my workspace, me signed in on both*. There the
//! minter and the redeemer are the same person on the same machine, so the key has no journey to
//! make and no reason to be seen by anybody.
//!
//! So this verb does both halves **in one process**. The key is minted, spent and dropped without
//! ever being printed, written down or passed as an argument, which is the property that lets the
//! desktop app drive it: `packages/client/src-tauri/src/argv.rs` refuses `login` through
//! `kax_exec` precisely because a key on a command line is readable by every other process on the
//! machine, and this verb never puts one there.
//!
//! # The two paths, and why the second one is not a fallback
//!
//! Minting is gated on `canManage` (owner or admin), so a **member** cannot mint a key for their own
//! machine — `POST /workspaces/{id}/auth-keys` answers the relay's uniform 401 and
//! [`mint_auth_key_for`] turns it into a sentence naming the role. That is not a bug to route around: a
//! member who could mint enrolment keys could enrol anything. Their path is `--key-stdin`, where
//! somebody who *can* manage the workspace hands them a key and this verb redeems it with their own
//! user token — which is what makes them a member as well (`AddWorkspaceMemberIfAbsent`,
//! `services/api/internal/server/org_writes.go`). One paste, both halves.
//!
//! Stdin, not `--key`, for the reason `kax accounts upsert` already reads its payload there.
//!
//! # Enrolling twice would be silent and wrong
//!
//! `POST /enroll/machine` creates a **new** machine row every time; nothing about the request says
//! "this box again". A second run would therefore leave the relay listing one laptop twice, one of
//! them a ghost the daemon no longer forwards for — and a GUI whose button can be clicked twice
//! would produce exactly that.
//!
//! The rule is **one daemon, one machine, one workspace**, keyed on
//! `(relay, workspace, account)`; it lives in [`kaxd::paths::binding_serves`] and is enforced
//! inside [`run_enroll_machine`], which is the funnel every enrolment route passes through. This
//! verb's own job is one step earlier: resolve the workspace *before* minting, so the invariant can
//! be checked before a key exists rather than after. Skip that and the check still holds — it just
//! holds having spent a key.
//!
//! The check is by workspace **id**, so `--workspace <name>` on the `--key-stdin` path (where no
//! workspace list is fetched, because the key names one) cannot be compared and is not: there the
//! invariant is checked after the redemption, which is what `orphanedMachineId` reports.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kax_archive::HttpTransport;
use kaxd::paths::Binding;

use super::invite::{
    list_workspaces, mint_auth_key_for, select_workspace, MintOptions, RelaySession,
};
use super::pair::{
    binding_id_for, confirm_trusted_relay_consent, run_enroll_machine, EnrollMachineOptions,
    Membership, TRUSTED_CONSENT_REQUIRED_ERROR,
};

/// The key this verb mints for itself: least privilege, single use, and short enough that a crash
/// between the mint and the redemption cannot leave a usable secret on the relay for long.
///
/// `member` rather than `admin` because the role is what the *redeemer* is granted in the workspace,
/// and the redeemer here is somebody who already manages it — `AddWorkspaceMemberIfAbsent` will not
/// demote them, and a key that leaked in the seconds it exists should not be able to promote anyone.
const SELF_ENROL_ROLE: &str = "member";
const SELF_ENROL_USES: i64 = 1;
const SELF_ENROL_TTL_SECONDS: i64 = 300;

/// What `kax machine add` did, in the shape the desktop app reads as JSON.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MachineAdded {
    pub machine_id: String,
    pub workspace_id: String,
    pub trust_mode: String,
    pub binding_id: String,
    pub name: String,
    pub membership: Option<Membership>,
    /// False when an existing binding already covered this `(relay, workspace, account)` tuple and
    /// nothing was enrolled. The caller still gets the ids, because "it is already done" is a
    /// success — clicking "add this machine" twice must be a harmless no-op.
    ///
    /// **Not** `restartRequired`, and there is no such field any more: `kaxd` reconciles
    /// `bindings/` while it runs (`kaxd::bindings`), so a binding this verb writes brings its
    /// uplink up on its own within a debounce.
    pub binding_written: bool,
    /// A machine row the relay created that this daemon then declined to carry, from
    /// [`EnrolledMachine::orphaned_machine_id`]. `None` on every ordinary run.
    pub orphaned_machine_id: Option<String>,
}

impl MachineAdded {
    fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "machineId": self.machine_id,
            "workspaceId": self.workspace_id,
            "trustMode": self.trust_mode,
            "bindingId": self.binding_id,
            "name": self.name,
            "membership": match &self.membership {
                None => serde_json::Value::Null,
                Some(membership) => serde_json::json!({
                    "userId": membership.user_id,
                    "role": membership.role,
                }),
            },
            "bindingWritten": self.binding_written,
            "orphanedMachineId": match &self.orphaned_machine_id {
                None => serde_json::Value::Null,
                Some(id) => serde_json::Value::String(id.clone()),
            },
        })
    }
}

pub struct AddOptions<'a> {
    pub relay_url: String,
    /// An id or a name, as [`select_workspace`] reads it. `None` means "the one you manage", which
    /// is the only unambiguous default — and the one the GUI never needs, because it knows the id.
    pub workspace: Option<&'a str>,
    pub exact_id: bool,
    pub name: String,
    /// `Some` for the `--key-stdin` path: redeem this instead of minting one.
    pub auth_key: Option<String>,
    /// Which account is enrolling — part of the one-machine key, so two humans on one box get two
    /// machine rows rather than one shared private key. See [`kaxd::paths::binding_serves`].
    /// The signed-in account doing the enrolling. Required — a machine added by nobody is
    /// `kax login --key --machine-only`'s job, and that verb still exists.
    pub account_id: String,
    pub user_token: String,
    pub config_dir: PathBuf,
    /// Explicit machine-owner consent to enrol into a trusted-relay workspace (`--trust-relay`, #981).
    pub trust_relay: bool,
    /// Whether an interactive TTY prompt may be used when `trust_relay` is `false`.
    pub allow_prompt: bool,
    pub http: Arc<dyn HttpTransport>,
}

/// The binding that already serves this tuple, if any — [`kaxd::paths::find_binding`], which is
/// also what [`run_enroll_machine`] enforces with. One predicate, so this verb cannot decide a
/// second click is fine and then be overruled two functions later.
fn existing_binding(
    config_dir: &Path,
    relay_url: &str,
    workspace_id: &str,
    account_id: &str,
) -> Option<Binding> {
    kaxd::paths::find_binding(config_dir, relay_url, workspace_id, account_id)
}

fn already(binding: Binding, name: String) -> MachineAdded {
    let trust_mode = if binding.trust_mode.is_empty() {
        "trusted".to_string()
    } else {
        binding.trust_mode.clone()
    };
    MachineAdded {
        machine_id: binding.machine_id,
        workspace_id: binding.workspace_id,
        trust_mode,
        binding_id: binding.binding_id,
        name,
        // Unknown, and not worth a round trip to learn: the membership half was settled whenever
        // this binding was first written, and `null` here means "this run granted nothing".
        membership: None,
        binding_written: false,
        orphaned_machine_id: None,
    }
}

/// Mint-and-redeem, or redeem-a-given-key. See the module docs for why both live here.
///
/// # Errors
///
/// [`list_workspaces`]'s or [`select_workspace`]'s while resolving the workspace,
/// [`mint_auth_key_for`]'s 401 sentence when the caller only belongs to it, and
/// [`run_enroll_machine`]'s for the redemption itself.
pub async fn add_this_machine(options: &AddOptions<'_>) -> Result<MachineAdded, String> {
    let session = RelaySession {
        relay_url: options.relay_url.clone(),
        token: options.user_token.clone(),
        http: options.http.clone(),
    };

    // Resolved here and handed to `run_enroll_machine`, which is what turns the invariant from
    // "detected afterwards" into "never created". `None` means the key names a workspace nothing
    // local can read.
    let mut target_workspace: Option<String> = None;
    let auth_key = match &options.auth_key {
        // The key names the workspace, so there is nothing to resolve and nothing to list. An id
        // passed alongside it is still worth honouring for the duplicate check; a name is not,
        // because a binding records ids.
        Some(key) => {
            if let Some(workspace_id) = options.workspace {
                if let Some(binding) = existing_binding(
                    &options.config_dir,
                    &options.relay_url,
                    workspace_id,
                    &options.account_id,
                ) {
                    return Ok(already(binding, options.name.clone()));
                }
                target_workspace = Some(workspace_id.to_string());
            }
            key.clone()
        }
        None => {
            let workspace = select_workspace(&list_workspaces(&session).await?, options.workspace)?;
            if options.exact_id && options.workspace != Some(workspace.workspace_id.as_str()) {
                return Err("The selected workspace changed. Refresh and try again.".into());
            }
            if let Some(binding) = existing_binding(
                &options.config_dir,
                &options.relay_url,
                &workspace.workspace_id,
                &options.account_id,
            ) {
                return Ok(already(binding, options.name.clone()));
            }
            // Issue #981: obtain explicit machine-owner consent before enrolling into a trusted
            // workspace (the relay can read and drive sessions there). Checked before minting an
            // auth key so a cancelled/unconsented enrolment never mints a credential.
            if workspace.trust_mode != "private" {
                let label = format!("{} ({})", workspace.name, workspace.workspace_id);
                confirm_trusted_relay_consent(&label, options.trust_relay, options.allow_prompt)?;
            }
            target_workspace = Some(workspace.workspace_id.clone());
            // `mint_auth_key_for`, not `mint_auth_key`: the workspace is already resolved, and the
            // resolving variant would fetch `/workspaces` a second time and could read a different
            // answer from it than the duplicate check above was made against.
            mint_auth_key_for(
                &session,
                &workspace,
                &MintOptions {
                    workspace: Some(&workspace.workspace_id),
                    role: SELF_ENROL_ROLE,
                    uses: SELF_ENROL_USES,
                    ttl_seconds: SELF_ENROL_TTL_SECONDS,
                    name: &options.name,
                },
            )
            .await?
            .auth_key
        }
    };

    let require_private = options.auth_key.is_some() && !options.trust_relay;
    let enrolled = match run_enroll_machine(&EnrollMachineOptions {
        relay_url: options.relay_url.clone(),
        auth_key: auth_key.clone(),
        name: options.name.clone(),
        config_dir: options.config_dir.clone(),
        // The whole point: without it the relay puts the machine in the workspace and not the person
        // holding it (#51).
        user_token: Some(options.user_token.clone()),
        account_id: options.account_id.clone(),
        workspace_id: target_workspace.clone(),
        require_private,
        http: options.http.clone(),
    })
    .await
    {
        Ok(enrolled) => enrolled,
        Err(err) if err.starts_with(TRUSTED_CONSENT_REQUIRED_ERROR) => {
            let label = err
                .strip_prefix(TRUSTED_CONSENT_REQUIRED_ERROR)
                .and_then(|s| s.strip_prefix(": "))
                .unwrap_or("this workspace");
            confirm_trusted_relay_consent(label, false, options.allow_prompt)?;
            run_enroll_machine(&EnrollMachineOptions {
                relay_url: options.relay_url.clone(),
                auth_key,
                name: options.name.clone(),
                config_dir: options.config_dir.clone(),
                user_token: Some(options.user_token.clone()),
                account_id: options.account_id.clone(),
                workspace_id: target_workspace,
                require_private: false,
                http: options.http.clone(),
            })
            .await?
        }
        Err(err) => return Err(err),
    };

    Ok(MachineAdded {
        // Recomputed rather than read off `config_path`'s stem: `binding_id_for` is the definition,
        // and the file name is downstream of it. Recomputed from the machine id the enrolment
        // *settled on*, which on the reuse path is the existing binding's rather than a new one's.
        binding_id: binding_id_for(
            options
                .relay_url
                .strip_suffix('/')
                .unwrap_or(&options.relay_url),
            &enrolled.machine_id,
        ),
        machine_id: enrolled.machine_id,
        workspace_id: enrolled.workspace_id,
        trust_mode: enrolled.trust_mode,
        name: options.name.clone(),
        membership: enrolled.membership,
        binding_written: enrolled.binding_written,
        orphaned_machine_id: enrolled.orphaned_machine_id,
    })
}

/// The auth key, read from stdin and nowhere else.
///
/// Trimmed because a shell heredoc and a `printf` disagree about the trailing newline, and a key
/// with one appended is refused by the relay as "not a key" rather than as "malformed input".
fn read_key_from_stdin() -> Result<String, String> {
    let mut raw = String::new();
    std::io::stdin()
        .read_to_string(&mut raw)
        .map_err(|err| format!("reading stdin: {err}"))?;
    let key = raw.trim().to_string();
    if key.is_empty() {
        return Err("--key-stdin was given but stdin was empty".to_string());
    }
    Ok(key)
}

pub async fn run_machine_add(args: &crate::cli::MachineAddArgs) -> u8 {
    let config_dir = kaxd::paths::default_config_dir();
    kaxd::paths::migrate_user_config(&config_dir);
    // The positional relay doubles as the account selector, exactly as `--url` does for the
    // enrolment verbs: on a machine signed in to two relays, naming one names the identity too.
    // `--account` names it outright, which is the only way to pick between two on one relay.
    let user = match kaxd::paths::resolve_named_account(
        &config_dir,
        args.account.as_deref(),
        args.relay_url.as_deref(),
    ) {
        Ok(account) => account,
        Err(refusal) => {
            eprintln!("{refusal}");
            return 1;
        }
    };
    let relay_url = args
        .relay_url
        .clone()
        .unwrap_or_else(|| user.relay_url.clone());
    let auth_key = if args.key_stdin {
        match read_key_from_stdin() {
            Ok(key) => Some(key),
            Err(message) => {
                eprintln!("error: {message}");
                return 1;
            }
        }
    } else {
        None
    };

    let http: Arc<dyn kax_archive::HttpTransport> =
        Arc::new(kaxd::http::DaemonHttpTransport::default());
    let token = match super::account_auth::authenticate_account(
        &user,
        relay_url.strip_suffix('/').unwrap_or(&relay_url),
        http.clone(),
    )
    .await
    {
        Ok(token) => token,
        Err(err) if err.names_the_account() => {
            eprintln!("{err}");
            return 1;
        }
        Err(err) => {
            eprintln!("error: {err}");
            return 1;
        }
    };

    let name = args
        .name
        .clone()
        .unwrap_or_else(super::login_verb::default_machine_name);
    let added = add_this_machine(&AddOptions {
        relay_url,
        workspace: args.workspace_id.as_deref().or(args.workspace.as_deref()),
        exact_id: args.workspace_id.is_some(),
        name,
        auth_key,
        account_id: user.account_id.clone(),
        user_token: token,
        config_dir,
        trust_relay: args.trust_relay,
        allow_prompt: !args.key_stdin && !args.json,
        http,
    })
    .await;

    match added {
        Ok(added) => {
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&added.to_json()).unwrap_or_default()
                );
            } else if added.binding_written {
                println!(
                    "added this machine as {} in workspace {}",
                    added.machine_id, added.workspace_id
                );
                // No restart instruction, and that is the change: a running daemon watches
                // `bindings/` and reconciles, so the uplink comes up on its own. See
                // `kaxd::bindings`.
                println!("the local daemon picks the new uplink up on its own; no restart needed");
            } else if let Some(orphan) = &added.orphaned_machine_id {
                println!(
                    "this machine is already {} in workspace {}; the key you redeemed created a \
                     second machine row ({orphan}) that this daemon will not carry. Remove {orphan} \
                     on the relay.",
                    added.machine_id, added.workspace_id
                );
            } else {
                println!(
                    "this machine is already {} in workspace {}; nothing to do",
                    added.machine_id, added.workspace_id
                );
            }
            0
        }
        Err(message) => {
            eprintln!("error: {message}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use kax_archive::{HttpRequest, HttpResponse};
    use std::sync::Mutex;

    /// One canned reply per request, in order, with every request recorded.
    struct Canned {
        replies: Mutex<std::collections::VecDeque<(u16, serde_json::Value)>>,
        seen: Mutex<Vec<(String, String, serde_json::Value)>>,
    }

    impl Canned {
        fn new(replies: Vec<(u16, serde_json::Value)>) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into_iter().collect()),
                seen: Mutex::new(Vec::new()),
            })
        }
    }

    #[async_trait]
    impl HttpTransport for Canned {
        async fn send(&self, request: HttpRequest) -> kax_archive::Result<HttpResponse> {
            let body: serde_json::Value = request
                .body
                .as_deref()
                .and_then(|bytes| serde_json::from_slice(bytes).ok())
                .unwrap_or(serde_json::Value::Null);
            self.seen.lock().expect("seen").push((
                request.method.to_string(),
                request.url.clone(),
                body,
            ));
            /*
             * The owner read is answered 404 without consuming a queued reply.
             *
             * These tests assert an exact *sequence* of calls, and enrolment now reads
             * `/machines/{id}/owner` to pin the owner's root. Letting that consume a reply would
             * shift every later answer by one and make each case describe a sequence it does not
             * mean; queueing an extra reply in all six would say the opposite — that the read is
             * part of what each is about. It is not: `read_owner_root` treats any failure as
             * "nothing pinned", so a 404 leaves every assertion here exactly as written.
             */
            // The enrolment proof's challenge (#995 §2) is answered without consuming a queued
            // reply either, for the same reason as the owner read below.
            if request.url.ends_with("/auth/challenge") {
                return Ok(HttpResponse {
                    status: 200,
                    body: serde_json::to_vec(&serde_json::json!({
                        "challengeId": "ch-enrol", "nonce": "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=",
                    }))
                    .expect("body"),
                });
            }
            if request.method == "GET" && request.url.ends_with("/owner") {
                return Ok(HttpResponse {
                    status: 404,
                    body: b"{}".to_vec(),
                });
            }
            // Exhausting the list is how a test asserts a call was *not* made: the next request
            // fails loudly instead of quietly matching a catch-all route.
            let next = self.replies.lock().expect("replies").pop_front();
            let (status, payload) = next.unwrap_or_else(|| {
                panic!("unexpected request: {} {}", request.method, request.url)
            });
            Ok(HttpResponse {
                status,
                body: serde_json::to_vec(&payload).expect("body"),
            })
        }
    }

    /// The crate's own idiom (`pair.rs`), rather than a dev-dependency for four calls: a directory
    /// named after the process *and the thread*, because these tests run in parallel.
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kax-cli-machine-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn workspaces(role: &str) -> serde_json::Value {
        serde_json::json!([{ "workspaceId": "w-1", "name": "Dev", "role": role }])
    }

    fn options<'a>(
        dir: &std::path::Path,
        http: Arc<dyn HttpTransport>,
        workspace: Option<&'a str>,
        auth_key: Option<String>,
    ) -> AddOptions<'a> {
        options_as(dir, http, workspace, auth_key, "acct-1")
    }

    /// The same, naming the enrolling account — the third leg of the one-machine key.
    fn options_as<'a>(
        dir: &std::path::Path,
        http: Arc<dyn HttpTransport>,
        workspace: Option<&'a str>,
        auth_key: Option<String>,
        account_id: &str,
    ) -> AddOptions<'a> {
        AddOptions {
            relay_url: "http://relay.test".to_string(),
            workspace,
            exact_id: false,
            name: "laptop".to_string(),
            auth_key,
            account_id: account_id.to_string(),
            user_token: "user-token".to_string(),
            config_dir: dir.to_path_buf(),
            trust_relay: true,
            allow_prompt: false,
            http,
        }
    }

    #[tokio::test]
    async fn exact_id_refuses_a_different_workspace_named_after_the_missing_id() {
        let dir = temp_dir("exact-id");
        let http = Canned::new(vec![(200, workspaces("owner"))]);
        let mut opts = options(&dir, http.clone(), Some("Dev"), None);
        opts.exact_id = true;
        let result = add_this_machine(&opts).await;
        assert!(matches!(result, Err(message) if message.contains("workspace changed")));
        assert_eq!(http.seen.lock().unwrap().len(), 1);
    }

    /// The whole verb in one pass: list, mint, enrol — and the user token on the enrolment, which is
    /// the field the membership half depends on.
    #[tokio::test]
    async fn minting_and_redeeming_happen_in_one_run() {
        let dir = temp_dir("mint");
        let http = Canned::new(vec![
            (200, workspaces("owner")),
            (
                200,
                serde_json::json!({ "authKey": "minted-key", "info": {} }),
            ),
            (
                200,
                serde_json::json!({
                    "machineId": "m-1",
                    "workspaceId": "w-1",
                    "membership": { "userId": "u-1", "role": "member" },
                }),
            ),
        ]);
        let added = add_this_machine(&options(&dir, http.clone(), None, None))
            .await
            .expect("added");

        assert_eq!(added.machine_id, "m-1");
        assert_eq!(added.workspace_id, "w-1");
        assert_eq!(added.binding_id, binding_id_for("http://relay.test", "m-1"));
        assert!(added.binding_written, "a fresh enrolment writes a binding");
        assert_eq!(
            added.membership,
            Some(Membership {
                user_id: "u-1".into(),
                role: "member".into()
            })
        );

        // list, mint, enrol -- in that order, and the owner read enrolment now makes to pin the
        // root is filtered out rather than counted. The *ordering* is what this asserts, and a
        // total count would keep breaking on every later call that is not part of it.
        let seen = http.seen.lock().unwrap().clone();
        let flow: Vec<_> = seen
            .iter()
            .filter(|(_, url, _)| !url.ends_with("/owner") && !url.ends_with("/auth/challenge"))
            .collect();
        assert_eq!(flow.len(), 3, "list, mint, enrol: {seen:?}");
        assert!(
            flow[1].1.ends_with("/workspaces/w-1/auth-keys"),
            "minted for the resolved id"
        );
        assert_eq!(
            flow[1].2["role"], "member",
            "least privilege: see SELF_ENROL_ROLE"
        );
        assert!(flow[2].1.ends_with("/enroll/machine"));
        assert_eq!(
            flow[2].2["authKey"], "minted-key",
            "the minted key is the one redeemed"
        );
        // The binding landed, which is what the daemon reads on its next start.
        let bindings = kaxd::paths::read_bindings(&dir);
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].workspace_id, "w-1");
        assert_eq!(bindings[0].account_id, "acct-1");
    }

    /// A key supplied on stdin skips the mint entirely — the member path, where minting is refused.
    #[tokio::test]
    async fn a_supplied_key_skips_the_mint() {
        let dir = temp_dir("supplied-key");
        let http = Canned::new(vec![(
            200,
            serde_json::json!({ "machineId": "m-2", "workspaceId": "w-9" }),
        )]);
        let added = add_this_machine(&options(
            &dir,
            http.clone(),
            None,
            Some("handed-to-me".into()),
        ))
        .await
        .expect("added");

        assert_eq!(
            added.workspace_id, "w-9",
            "the key names the workspace, not the caller"
        );
        let seen = http.seen.lock().unwrap().clone();
        // Named absences rather than a total count. The count was a proxy for "no mint and no
        // workspace list", and enrolment now also reads `/owner` to pin the owner's root -- so the
        // proxy started failing for a request this test has no opinion about. Asserting what it
        // actually means keeps it from breaking again on the next added call.
        assert!(
            !seen.iter().any(|(_, url, _)| url.ends_with("/workspaces")),
            "no /workspaces list: {seen:?}"
        );
        assert!(
            !seen.iter().any(|(_, url, _)| url.ends_with("/auth-keys")),
            "no mint: {seen:?}"
        );
        let enroll = seen
            .iter()
            .find(|(_, url, _)| url.ends_with("/enroll/machine"))
            .expect("the enrolment call");
        assert_eq!(enroll.2["authKey"], "handed-to-me");
    }

    /// The duplicate guard. Without it a second click enrols a second machine row for the same box,
    /// and the relay has no way to tell they are one laptop.
    #[tokio::test]
    async fn a_second_run_reuses_the_binding_instead_of_enrolling_again() {
        let dir = temp_dir("second-run");
        let first = Canned::new(vec![
            (200, workspaces("owner")),
            (
                200,
                serde_json::json!({ "authKey": "minted-key", "info": {} }),
            ),
            (
                200,
                serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
            ),
        ]);
        add_this_machine(&options(&dir, first, None, None))
            .await
            .expect("first");

        // Only the workspace listing is canned: reaching the mint would exhaust the replies and fail.
        let second = Canned::new(vec![(200, workspaces("owner"))]);
        let again = add_this_machine(&options(&dir, second.clone(), None, None))
            .await
            .expect("second");

        assert_eq!(again.machine_id, "m-1", "the same machine, not a new one");
        assert!(
            !again.binding_written,
            "nothing was written the second time"
        );
        assert_eq!(
            second.seen.lock().unwrap().len(),
            1,
            "resolved the workspace, then stopped"
        );
        assert_eq!(kaxd::paths::read_bindings(&dir).len(), 1);
    }

    /// **The invariant, on the path that had no guard at all.** A key names its own workspace, so
    /// `--key-stdin` without `--workspace` cannot be pre-checked — and this is the path the desktop
    /// app's Join box takes, because a pasted key is redeemed for a workspace the person is not in
    /// yet. Before the post-redemption check, pasting one twice produced two machine rows for one
    /// box; now the second redemption is reported and its row is not carried.
    ///
    /// Drop the second `find_binding` in `run_enroll_machine` and this goes red twice: two bindings
    /// on disk, and no `orphaned_machine_id` to tell anybody.
    #[tokio::test]
    async fn a_pasted_key_redeemed_twice_leaves_one_binding_and_names_the_orphan() {
        let dir = temp_dir("key-twice");
        let first = Canned::new(vec![(
            200,
            serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
        )]);
        let added = add_this_machine(&options(&dir, first, None, Some("handed-to-me".into())))
            .await
            .expect("first");
        assert!(added.binding_written);

        let second = Canned::new(vec![(
            200,
            serde_json::json!({
                "machineId": "m-2",
                "workspaceId": "w-1",
                "membership": { "userId": "u-1", "role": "member" },
            }),
        )]);
        let again = add_this_machine(&options(&dir, second, None, Some("handed-again".into())))
            .await
            .expect("second");

        assert_eq!(
            again.machine_id, "m-1",
            "the machine this daemon carries, not the new row"
        );
        assert!(!again.binding_written, "no second binding");
        assert_eq!(
            again.orphaned_machine_id.as_deref(),
            Some("m-2"),
            "the row the relay minted has to be named, because nothing can delete it"
        );
        // The membership the redemption really created is still reported: it is why the person is
        // now in the workspace, and it happened whether or not a binding was written.
        assert_eq!(
            again.membership,
            Some(Membership {
                user_id: "u-1".into(),
                role: "member".into()
            })
        );
        let bindings = kaxd::paths::read_bindings(&dir);
        assert_eq!(bindings.len(), 1, "one daemon, one machine, one workspace");
        assert_eq!(bindings[0].machine_id, "m-1");
    }

    /// The invariant must not **over**-collapse. A second human signed in on the same box gets their
    /// own machine row, because the alternative is two accounts sharing one `0o600` private key —
    /// a security regression rather than a tidy-up. `Machine.ownerUserId` is the enroller.
    #[tokio::test]
    async fn a_different_account_on_the_same_box_still_gets_its_own_machine() {
        let dir = temp_dir("other-account");
        let first = Canned::new(vec![
            (200, workspaces("owner")),
            (200, serde_json::json!({ "authKey": "k1", "info": {} })),
            (
                200,
                serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
            ),
        ]);
        add_this_machine(&options(&dir, first, None, None))
            .await
            .expect("first");

        let second = Canned::new(vec![
            (200, workspaces("owner")),
            (200, serde_json::json!({ "authKey": "k2", "info": {} })),
            (
                200,
                serde_json::json!({ "machineId": "m-2", "workspaceId": "w-1" }),
            ),
        ]);
        let added = add_this_machine(&options_as(&dir, second, None, None, "acct-2"))
            .await
            .expect("second account");

        assert_eq!(added.machine_id, "m-2");
        assert!(
            added.binding_written,
            "a second account is a second machine, by design"
        );
        assert_eq!(kaxd::paths::read_bindings(&dir).len(), 2);
    }

    /// And a sibling **workspace** on the same relay is its own tuple too: one machine per
    /// workspace, not one machine per relay.
    #[tokio::test]
    async fn a_sibling_workspace_still_gets_its_own_machine() {
        let dir = temp_dir("other-workspace");
        let first = Canned::new(vec![(
            200,
            serde_json::json!({ "machineId": "m-1", "workspaceId": "w-1" }),
        )]);
        add_this_machine(&options(&dir, first, Some("w-1"), Some("key-1".into())))
            .await
            .expect("first");

        let second = Canned::new(vec![(
            200,
            serde_json::json!({ "machineId": "m-2", "workspaceId": "w-2" }),
        )]);
        let added = add_this_machine(&options(&dir, second, Some("w-2"), Some("key-2".into())))
            .await
            .expect("second workspace");

        assert_eq!(added.machine_id, "m-2");
        assert!(added.binding_written);
        assert_eq!(kaxd::paths::read_bindings(&dir).len(), 2);
    }

    /// A member gets the role sentence, not a bare 401 — and no machine row is created.
    #[tokio::test]
    async fn a_member_is_told_which_role_minting_needs() {
        let dir = temp_dir("member");
        let http = Canned::new(vec![
            (200, workspaces("member")),
            (401, serde_json::json!({ "error": "unauthorized" })),
        ]);
        let refusal = add_this_machine(&options(&dir, http, Some("w-1"), None))
            .await
            .expect_err("a member cannot mint");

        assert!(
            refusal.contains("owner or admin"),
            "names the role gate: {refusal}"
        );
        assert!(
            kaxd::paths::read_bindings(&dir).is_empty(),
            "nothing was enrolled"
        );
    }

    /// Issue #981: enrolling into a trusted workspace without `--trust-relay` (and with no TTY)
    /// is refused BEFORE minting any auth key, while a `private` workspace needs no `--trust-relay`
    /// and pins `trust_mode: "private"` on the binding.
    #[tokio::test]
    async fn trusted_workspace_requires_consent_while_private_workspace_pins_private() {
        let dir = temp_dir("trust-consent");
        let trusted_http = Canned::new(vec![(
            200,
            serde_json::json!([{ "workspaceId": "w-trusted", "name": "Acme", "role": "owner", "trustMode": "trusted" }]),
        )]);
        let mut opts = options(&dir, trusted_http.clone(), Some("w-trusted"), None);
        opts.trust_relay = false;
        let err = add_this_machine(&opts)
            .await
            .expect_err("trusted workspace without --trust-relay must fail");
        assert!(err.contains("--trust-relay"), "names the flag: {err}");
        assert_eq!(
            trusted_http.seen.lock().expect("seen").len(),
            1,
            "must refuse BEFORE minting any auth key"
        );
        assert!(kaxd::paths::read_bindings(&dir).is_empty());

        // Now enrol into a private workspace without `--trust-relay` -> succeeds and pins private!
        let priv_http = Canned::new(vec![
            (
                200,
                serde_json::json!([{ "workspaceId": "w-priv", "name": "Secret", "role": "owner", "trustMode": "private" }]),
            ),
            (
                200,
                serde_json::json!({ "authKey": "ak-priv", "info": { "id": "k-1", "role": "member", "name": "laptop", "maxUses": 1, "uses": 0, "createdAt": "2026-12-08T00:00:00Z", "createdByUserId": "u-1", "expiresAt": "2026-12-08T01:00:00Z" } }),
            ),
            (
                200,
                serde_json::json!({ "machineId": "m-priv", "workspaceId": "w-priv", "trustMode": "private" }),
            ),
        ]);
        let mut priv_opts = options(&dir, priv_http, Some("w-priv"), None);
        priv_opts.trust_relay = false;
        let added = add_this_machine(&priv_opts)
            .await
            .expect("private workspace enrolls without --trust-relay");
        assert_eq!(added.trust_mode, "private");
        let bindings = kaxd::paths::read_bindings(&dir);
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].trust_mode, "private");
    }
}
