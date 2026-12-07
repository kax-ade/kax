//! `cadre invite` and `cadre workspaces` — the whole admin side of onboarding a machine (#16).
//!
//! This is `cli.ts`'s `parseInviteArgs`, `parseWorkspacesArgs` and `runEnrollmentCommand`, in place
//! of the register / login / create-workspace / mint-auth-key `curl` sequence `deploy/README.md`
//! used to document. The first two of those are what `cadre login <relay-url>` already does, so
//! what is left is two authenticated REST calls — [`super::invite`].
//!
//! # The credential is printed once, and "printed" is not "confined"
//!
//! The relay keeps only a SHA-256 and this process writes the key to no file, so a key lost between
//! here and its recipient is minted again rather than recovered. But it is in this terminal's
//! scrollback, and `cadre login --key` puts it in the recipient's argv and shell history.
//! Revocation is the answer to that, which is why the mint output names the command — and names its
//! limit, so the reader does not over-trust it.
//!
//! # Why the flags are `Vec<String>` and not `Option<String>`
//!
//! `parseInviteArgs` declares every string flag `multiple: true` and then refuses a repetition by
//! hand, because `parseArgs`' last-one-wins is fine for `--cwd` and is not fine for the flags that
//! decide a credential's **scope, role and lifetime**: `--role member --role admin` would mint an
//! admin key while the transcript shows both words. `clap`'s default for `Option<String>` is the
//! same last-one-wins, so the vector plus [`only_once`] is what preserves the refusal.

use std::sync::Arc;

use cadre_protocol::generated::DaemonBindingInfo;

use super::invite::{
    create_workspace_with_trust_mode, describe_auth_key_state, list_auth_keys, list_workspaces,
    mint_auth_key, parse_ttl_seconds, revoke_auth_key, select_workspace, MintOptions, RelaySession,
    DEFAULT_INVITE_TTL_SECONDS,
};
use super::spawn_verb::{report_error, usage_refusal};
use crate::cli::{InviteArgs, WorkspacesArgs};

/// The roles an enrollment key may carry.
///
/// `owner` is missing on purpose: a workspace has one owner, and the role is not something a bearer
/// token found in a chat log should be able to claim.
const INVITE_ROLES: [&str; 3] = ["admin", "member", "viewer"];

/// `AuthKey.maxUses` is a Postgres `Int`; the protocol schema bounds it and so does this.
const MAX_INVITE_USES: i64 = 2_147_483_647;

/// Where a command sends its calls, and how it prints the answer.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Scope {
    pub workspace: Option<String>,
    pub url: Option<String>,
    /// `--account`: which of this machine's accounts acts. `None` is the active account.
    pub account: Option<String>,
    pub json: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnrollmentCommand {
    InviteCreate {
        role: String,
        uses: i64,
        ttl_seconds: i64,
        name: String,
        scope: Scope,
    },
    InviteList {
        scope: Scope,
    },
    InviteRevoke {
        key_id: String,
        scope: Scope,
    },
    WorkspacesList {
        scope: Scope,
    },
    WorkspacesCreate {
        name: String,
        private: bool,
        scope: Scope,
    },
}

impl EnrollmentCommand {
    fn scope(&self) -> &Scope {
        match self {
            Self::InviteCreate { scope, .. }
            | Self::InviteList { scope }
            | Self::InviteRevoke { scope, .. }
            | Self::WorkspacesList { scope }
            | Self::WorkspacesCreate { scope, .. } => scope,
        }
    }
}

/// `onlyOnce` — a repetition arrives as a two-element vector instead of quietly overwriting.
///
/// # Errors
///
/// `--<flag> was given <n> times; pass it once (values: <a, b>)`.
fn only_once<'a>(values: &'a [String], flag: &str) -> Result<Option<&'a str>, String> {
    if values.len() > 1 {
        return Err(format!(
            "--{flag} was given {} times; pass it once (values: {})",
            values.len(),
            values.join(", ")
        ));
    }
    Ok(values.first().map(String::as_str))
}

/// `cadre invite [create|list|revoke]` — the default verb is `create`, because that is the common
/// case.
///
/// # Errors
///
/// Every refusal `parseInviteArgs` makes, in its words. All of them are exit-2 usage errors.
pub fn parse_invite_args(args: &InviteArgs) -> Result<EnrollmentCommand, String> {
    // The evaluation order of `parseInviteArgs`' object literal, because it decides *which*
    // duplicate is named when two flags are both repeated.
    let workspace = only_once(&args.workspace, "workspace")?;
    let role = only_once(&args.role, "role")?;
    let uses = only_once(&args.uses, "uses")?;
    let ttl = only_once(&args.ttl, "ttl")?;
    let name = only_once(&args.name, "name")?;
    let url = only_once(&args.url, "url")?;
    let account = only_once(&args.account, "account")?;

    let scope = |json: bool| Scope {
        workspace: workspace.map(str::to_string),
        url: url.map(str::to_string),
        account: account.map(str::to_string),
        json,
    };
    let verb = args.positionals.first().map(String::as_str);
    let extra = args.positionals.get(1).map(String::as_str);

    // Flags that mean nothing to the verb are refused rather than dropped. Accepting them silently
    // would teach a caller that `cadre invite revoke k-1 --ttl 5m` shortens something, which it
    // does not, and that `--json` on a revoke returns a machine-readable answer, which it does not
    // either.
    if matches!(verb, Some("list" | "revoke")) {
        let mint_only = [("role", role), ("uses", uses), ("ttl", ttl), ("name", name)]
            .into_iter()
            .find_map(|(flag, value)| value.map(|_| flag));
        if let Some(flag) = mint_only {
            return Err(format!(
                "--{flag} only applies to minting a key, not to `cadre invite {}`",
                verb.unwrap_or_default()
            ));
        }
    }
    if verb == Some("list") {
        if extra.is_some() {
            return Err(
                "usage: cadre invite list [--workspace <id|name>] [--url <relay-url>] [--json]"
                    .to_string(),
            );
        }
        return Ok(EnrollmentCommand::InviteList {
            scope: scope(args.json),
        });
    }
    if verb == Some("revoke") {
        let Some(key_id) = extra else {
            return Err(
                "usage: cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>]"
                    .to_string(),
            );
        };
        if args.positionals.len() > 2 {
            return Err("cadre invite revoke takes one key id".to_string());
        }
        if args.json {
            return Err(
                "cadre invite revoke has no --json output; it either revokes the key or fails"
                    .to_string(),
            );
        }
        // `--json` is refused above, so the scope carried here never has it set.
        return Ok(EnrollmentCommand::InviteRevoke {
            key_id: key_id.to_string(),
            scope: scope(false),
        });
    }
    if let Some(verb) = verb.filter(|verb| *verb != "create") {
        return Err(format!(
            "unknown invite verb: {verb} (expected create, list or revoke)"
        ));
    }
    if let Some(extra) = extra {
        return Err(format!("unexpected argument {extra}"));
    }

    let role = role.unwrap_or("member");
    if !INVITE_ROLES.contains(&role) {
        return Err(if role == "owner" {
            "--role owner is refused: a workspace has one owner, and an enrollment key handed over in chat must not be able to claim it".to_string()
        } else {
            format!("--role must be {}", INVITE_ROLES.join(", "))
        });
    }
    // Digits only, deliberately: `Number("0x10")` is 16 and `Number("1e21")` is an integer big
    // enough to overflow the relay's `Int` column, so both would mint something other than what was
    // typed.
    if let Some(raw) = uses {
        if raw.is_empty() || !raw.chars().all(|c| c.is_ascii_digit()) {
            return Err(format!("--uses must be a whole number (got {raw})"));
        }
    }
    // Digits only and already checked, so the only way this parse fails is a value too large for
    // an `i64` — which is far beyond `MAX_INVITE_USES` and lands on the same refusal.
    let uses_value = match uses {
        None => 1,
        Some(raw) => raw.parse::<i64>().unwrap_or(i64::MAX),
    };
    if !(1..=MAX_INVITE_USES).contains(&uses_value) {
        // `--uses 0` is the relay's spelling of "unlimited". The route keeps accepting it for a
        // fleet key minted by a script, but the command an admin reaches for must not be the one
        // that mints a secret with no use bound — that is the standing secret #16 exists to retire.
        return Err(if uses_value < 1 {
            format!(
                "--uses must be at least 1 (got {}); an enrollment key with no use limit is a standing secret",
                uses.unwrap_or_default()
            )
        } else {
            format!("--uses must not exceed {MAX_INVITE_USES}")
        });
    }
    let ttl_seconds = match ttl {
        None => DEFAULT_INVITE_TTL_SECONDS,
        Some(raw) => parse_ttl_seconds(raw)?,
    };
    Ok(EnrollmentCommand::InviteCreate {
        role: role.to_string(),
        uses: uses_value,
        ttl_seconds,
        name: name.unwrap_or("invite").to_string(),
        scope: scope(args.json),
    })
}

/// `cadre workspaces [create <name>]`.
///
/// # Errors
///
/// `parseWorkspacesArgs`' three refusals, in its words.
pub fn parse_workspaces_args(args: &WorkspacesArgs) -> Result<EnrollmentCommand, String> {
    let url = only_once(&args.url, "url")?.map(str::to_string);
    let account = only_once(&args.account, "account")?.map(str::to_string);
    let verb = args.positionals.first().map(String::as_str);
    let name = args.positionals.get(1).map(String::as_str);
    let extra = args.positionals.get(2);
    let Some(verb) = verb else {
        if args.private {
            return Err(
                "--private is only valid with `cadre workspaces create <name>`".to_string(),
            );
        }
        return Ok(EnrollmentCommand::WorkspacesList {
            scope: Scope {
                workspace: None,
                url,
                account,
                json: args.json,
            },
        });
    };
    if verb != "create" {
        return Err(format!("unknown workspaces verb: {verb} (expected create)"));
    }
    let (Some(name), None) = (name, extra) else {
        return Err(
            "usage: cadre workspaces create <name> [--private] [--url <relay-url>]".to_string(),
        );
    };
    if args.json {
        return Err("cadre workspaces create has no --json output; use `cadre workspaces --json` to read the result".to_string());
    }
    Ok(EnrollmentCommand::WorkspacesCreate {
        name: name.to_string(),
        private: args.private,
        scope: Scope {
            workspace: None,
            url,
            account,
            json: false,
        },
    })
}

/// `describeUses` — how a use limit reads in the mint summary.
fn describe_uses(max_uses: i64) -> String {
    match max_uses {
        0 => "unlimited uses".to_string(),
        1 => "single use".to_string(),
        n => format!("{n} uses"),
    }
}

/// `runEnrollmentCommand` — the five bodies, writing through the caller's sink.
///
/// The sink is `io.stdout` made explicit: the TypeScript threads a `CliIo` through every verb, and
/// what that buys here is the same thing it buys there — the output can be asserted without a
/// process.
///
/// # Errors
///
/// Whatever the REST layer or [`select_workspace`] refused with. The caller prefixes it with
/// `error: ` and exits 1.
pub async fn run_enrollment_command(
    parsed: &EnrollmentCommand,
    session: &RelaySession,
    out: &mut dyn FnMut(&str),
) -> Result<(), String> {
    let scope = parsed.scope();
    let workspace = scope.workspace.as_deref();
    match parsed {
        EnrollmentCommand::WorkspacesCreate { name, private, .. } => {
            let trust_mode = if *private { Some("private") } else { None };
            let created = create_workspace_with_trust_mode(session, name, trust_mode).await?;
            if created.trust_mode == "private" {
                out(&format!(
                    "created private workspace {} ({}); you are its {}",
                    created.name, created.workspace_id, created.role
                ));
            } else {
                out(&format!(
                    "created workspace {} ({}); you are its {}",
                    created.name, created.workspace_id, created.role
                ));
            }
            out(&format!(
                "mint an enrollment key for it with: cadre invite --workspace {}",
                created.workspace_id
            ));
            Ok(())
        }
        EnrollmentCommand::WorkspacesList { .. } => {
            let rows = list_workspaces(session).await?;
            if scope.json {
                out(&json_array(rows.iter().map(|row| row.raw.clone())));
                return Ok(());
            }
            if rows.is_empty() {
                out("(none) - create one with `cadre workspaces create <name>`");
                return Ok(());
            }
            for row in &rows {
                out(&format!("{}  {}  {}", row.workspace_id, row.name, row.role));
            }
            Ok(())
        }
        EnrollmentCommand::InviteList { .. } => {
            let workspace = select_workspace(&list_workspaces(session).await?, workspace)?;
            let keys = list_auth_keys(session, &workspace.workspace_id).await?;
            if scope.json {
                out(&json_array(keys.iter().map(|key| key.raw.clone())));
                return Ok(());
            }
            out(&format!(
                "enrollment keys in {} ({}) - the keys themselves are not stored, only their hashes:",
                workspace.name, workspace.workspace_id
            ));
            if keys.is_empty() {
                out("  (none)");
                return Ok(());
            }
            let now = time::UtcDateTime::now();
            let now_ms = now.unix_timestamp() * 1_000 + i64::from(now.millisecond());
            for key in &keys {
                let spent = format!(
                    "{}/{}",
                    key.uses,
                    if key.max_uses == 0 {
                        "unlimited".to_string()
                    } else {
                        key.max_uses.to_string()
                    }
                );
                // Minter and creation time are here because revocation is by key id: an admin who
                // has lost the terminal that printed a key needs some way to tell several live ones
                // apart, and `--name` is optional.
                out(&format!(
                    "  {}  {}  {}  used {spent}  minted {} by {}  expires {}  {}",
                    key.id,
                    describe_auth_key_state(key, now_ms),
                    key.role,
                    key.created_at,
                    key.created_by_user_id,
                    key.expires_at,
                    key.name
                ));
            }
            Ok(())
        }
        EnrollmentCommand::InviteRevoke { key_id, .. } => {
            let target = select_workspace(&list_workspaces(session).await?, workspace)?;
            revoke_auth_key(session, &target.workspace_id, key_id).await?;
            out(&format!(
                "revoked {key_id} in {} ({}); it can no longer enrol a machine",
                target.name, target.workspace_id
            ));
            Ok(())
        }
        EnrollmentCommand::InviteCreate {
            role,
            uses,
            ttl_seconds,
            name,
            ..
        } => {
            let minted = mint_auth_key(
                session,
                &MintOptions {
                    workspace,
                    role,
                    uses: *uses,
                    ttl_seconds: *ttl_seconds,
                    name,
                },
            )
            .await?;
            let enroll_command = format!(
                "cadre login {} --key {} --name <machine-name>",
                session.relay_url, minted.auth_key
            );
            if scope.json {
                out(&serde_json::to_string(&serde_json::json!({
                    "authKey": minted.auth_key,
                    "info": minted.info.raw,
                    "enrollCommand": enroll_command,
                }))
                .unwrap_or_default());
                return Ok(());
            }
            out(&format!(
                "minted an enrollment key for workspace {} ({})",
                minted.workspace.name, minted.workspace.workspace_id
            ));
            out(&format!(
                "  role {}   {}   expires {}",
                minted.info.role,
                describe_uses(minted.info.max_uses),
                minted.info.expires_at
            ));
            out("run these on the machine being enrolled - the relay keeps only a hash, so this is the only time the key is shown:");
            // Both lines, in this order, because the second is what grants workspace membership:
            // the relay makes the *redeemer* a member, so a machine enrolled before anyone signs in
            // joins a workspace its user cannot see. `cadre login --key` refuses in that state
            // rather than spending the key.
            out(&format!("  cadre login {}", session.relay_url));
            out(&format!("  {enroll_command}"));
            // Said out loud because the key is about to be pasted into a chat window, which is not
            // a channel anyone can un-send from.
            out(&format!(
                "treat it like a password. If it reaches the wrong person: cadre invite revoke {}",
                minted.info.id
            ));
            out("  (that stops further enrolments; a machine already enrolled with it stays enrolled)");
            Ok(())
        }
    }
}

/// `JSON.stringify(rows)` — compact, and the rows exactly as the relay sent them.
fn json_array(rows: impl Iterator<Item = serde_json::Value>) -> String {
    serde_json::to_string(&serde_json::Value::Array(rows.collect())).unwrap_or_default()
}

pub async fn run_invite(args: &InviteArgs) -> u8 {
    match parse_invite_args(args) {
        Ok(parsed) => run_parsed(&parsed).await,
        Err(message) => usage_refusal(&message),
    }
}

pub async fn run_workspaces(args: &WorkspacesArgs) -> u8 {
    match parse_workspaces_args(args) {
        Ok(parsed) => run_parsed(&parsed).await,
        Err(message) => usage_refusal(&message),
    }
}

/// `cli.ts:1159-1175` — the wrapper both verbs share: resolve the account, authenticate, run, and
/// turn anything thrown into `error: <message>` with exit 1.
async fn run_parsed(parsed: &EnrollmentCommand) -> u8 {
    // `--url` here *is* a relay, so it doubles as the account selector on a multi-relay machine;
    // `--account` names one outright, which is the only way to pick between two on one relay.
    let user = match super::account_auth::resolve_for_verb(
        parsed.scope().account.as_deref(),
        parsed.scope().url.as_deref(),
    ) {
        Ok(account) => account,
        Err(code) => return code,
    };
    let relay_url = parsed
        .scope()
        .url
        .clone()
        .unwrap_or_else(|| user.relay_url.clone());
    let http: Arc<dyn cadre_archive::HttpTransport> =
        Arc::new(cadred::http::DaemonHttpTransport::default());
    // The user's own credential: every route below is user-scoped.
    let token =
        match super::account_auth::authenticate_account(&user, &relay_url, http.clone()).await {
            Ok(token) => token,
            Err(err) if err.names_the_account() => {
                eprintln!("{err}");
                return 1;
            }
            Err(err) => return report_error(&err.to_string()),
        };
    let session = RelaySession {
        relay_url,
        token,
        http,
    };
    match run_enrollment_command(parsed, &session, &mut |line| println!("{line}")).await {
        Ok(()) => 0,
        Err(message) => report_error(&message),
    }
}

/// `cadre bindings` — every relay this machine is enrolled with.
///
/// Restores a command that `docs/install.md` has been telling people to run since before the Rust
/// port, in a walkthrough whose other steps are verified against a live relay: step 6b prints its
/// expected output and then says "a `bindings` line naming your relay means the daemon is dialling
/// out to it". Until now it answered `error: unrecognized subcommand 'bindings'`, which is where the
/// setup path visibly broke. `README.md`'s command table promised it too.
///
/// The line is `cli.ts`'s, field for field and two spaces between:
/// `${bindingId}  ${relayUrl}  ${workspaceId}  ${machineId}`. Note the order — the workspace before
/// the machine — because it is the order the doc's example was written from, and the daemon's own
/// `bindings` status line spells the pair the other way round (`machineId@relayUrl`). Neither is
/// wrong; they are different lines, and this one is the one a reader is comparing against.
///
/// **The keys are not printed**, which is the one thing this must never do: a binding file carries
/// `secretKey`, and §7.3's rule for `daemon.info` — ids and URLs only — is the same rule here.
///
/// With no bindings, **stdout stays empty** as the TypeScript's did, and the sentence a human wants
/// goes to stderr. A first draft put it on stdout, which was the wrong trade twice over: it broke the
/// one-line-per-binding shape that a script carried over from the TypeScript CLI parses, and it
/// asserted "(none)" on the very channel that had just failed to enumerate anything — including when
/// `read_bindings` skipped files it could not parse, where "none exist" is false. stderr is where a
/// diagnostic belongs, and it answers "did the enrolment take?" without claiming to be data.
/// (Raised by an independent review.)
///
/// The legacy case needs nothing here: `read_bindings` already prints its own line for a
/// `relay.json` with no `bindings/` directory, naming the directory and saying to re-run
/// `cadre login`. Adding a second sentence about it would be this verb guessing at a state the layer
/// below it has already described.
pub fn run_bindings() -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    let bindings = cadred::paths::read_bindings(&config_dir);
    if bindings.is_empty() {
        eprintln!(
            "no relay bindings in {} — enrol this machine with `cadre login <relay-url> --key \
             <auth-key>`",
            config_dir.display()
        );
        return 0;
    }
    for line in binding_lines(&bindings) {
        println!("{line}");
    }
    0
}

/// The §7.3-safe projection of the binding directory, for `daemon status --json`.
///
/// **Never serialize [`cadred::paths::Binding`] itself.** It derives `Serialize` and carries
/// `secretKey` alongside `publicKey`, and this payload is printed to stdout and pasted into bug
/// reports. `DaemonBindingInfo` is the ids-and-URLs shape the daemon already publishes on
/// `daemon.info`, so both answers about bindings share one wire type.
///
/// The empty `workspace_id` becomes `None` rather than `""`: on disk the field is `#[serde(default)]`
/// and an unscoped binding spells that as empty, while on the wire "absent" is what
/// `servesTarget` reads as "serves every workspace on this relay". Passing `""` through would make
/// an unscoped binding match nothing.
#[must_use]
pub fn configured_binding_infos(bindings: &[cadred::paths::Binding]) -> Vec<DaemonBindingInfo> {
    bindings
        .iter()
        .map(|binding| DaemonBindingInfo {
            binding_id: binding.binding_id.clone(),
            machine_id: binding.machine_id.clone(),
            relay_url: binding.relay_url.clone(),
            workspace_id: if binding.workspace_id.is_empty() {
                None
            } else {
                Some(binding.workspace_id.clone())
            },
            trust_mode: (!binding.trust_mode.is_empty()).then(|| binding.parsed_trust_mode()),
            // Configured, not carried: only a running uplink has refused anything.
            trust_alerts: None,
            relay_refresh_error: None,
            relay_sender_warning: None,
        })
        .collect()
}

/// The lines [`run_bindings`] prints, separated from the reading so the format can be asserted
/// without a home directory: `default_config_dir` resolves `CADRE_CONFIG_DIR`, and a test that set
/// it would be racing every other test in the binary for one process-wide variable.
fn binding_lines(bindings: &[cadred::paths::Binding]) -> Vec<String> {
    bindings
        .iter()
        .map(|binding| {
            format!(
                "{}  {}  {}  {}",
                binding.binding_id, binding.relay_url, binding.workspace_id, binding.machine_id
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {

    fn binding(id: &str, relay: &str, workspace: &str, machine: &str) -> cadred::paths::Binding {
        cadred::paths::Binding {
            binding_id: id.to_string(),
            relay_url: relay.to_string(),
            machine_id: machine.to_string(),
            public_key: "pk".to_string(),
            secret_key: "sk-must-never-be-printed".to_string(),
            workspace_id: workspace.to_string(),
            account_id: String::new(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        }
    }

    /// The field order is `docs/install.md`'s, which is what a reader compares their own output
    /// against: binding, relay, **workspace, machine** — the workspace before the machine, unlike the
    /// daemon's `machineId@relayUrl` status line. Two spaces, as `cli.ts` printed it.
    #[test]
    fn a_binding_prints_its_id_relay_workspace_and_machine_in_that_order() {
        let lines = binding_lines(&[binding(
            "7d5c485b3b89",
            "http://192.0.2.31:8799",
            "cmsxn5v050005gd2nwjj0gxts",
            "cmsxn6jue0007o41aetza1vay",
        )]);

        let expected = [
            "7d5c485b3b89",
            "http://192.0.2.31:8799",
            "cmsxn5v050005gd2nwjj0gxts",
            "cmsxn6jue0007o41aetza1vay",
        ]
        .join("  ");
        assert_eq!(lines, vec![expected]);
    }

    /// The same rule as the printed form, for the field `daemon status --json` now carries.
    ///
    /// `Binding` derives `Serialize`, so the whole struct — `secretKey` included — is one careless
    /// `to_value` away from stdout. This asserts the projection, not the intent.
    #[test]
    fn the_configured_bindings_payload_carries_no_key_material() {
        let infos = super::configured_binding_infos(&[binding(
            "7d5c485b3b89",
            "http://relay.test",
            "ws-1",
            "m-1",
        )]);
        let json = serde_json::to_string(&infos).expect("serializes");

        assert!(!json.contains("sk-must-never-be-printed"), "{json}");
        assert!(!json.contains("secretKey"), "{json}");
        assert!(!json.contains("publicKey"), "{json}");
        assert!(json.contains("\"machineId\":\"m-1\""), "{json}");
        assert!(json.contains("\"workspaceId\":\"ws-1\""), "{json}");
    }

    /// An unscoped binding serves every workspace on its relay, and it has to reach the client
    /// spelling that. On disk the field is `#[serde(default)]`, so "unscoped" is `""`; on the wire
    /// `servesTarget` reads *absent* as the wildcard and would treat `""` as a workspace id that
    /// matches nothing — turning the one binding that serves everything into one that serves nothing.
    #[test]
    fn an_unscoped_binding_reaches_the_wire_with_no_workspace_at_all() {
        let infos =
            super::configured_binding_infos(&[binding("b", "http://relay.test", "", "m-1")]);

        assert_eq!(infos[0].workspace_id, None);
        let json = serde_json::to_string(&infos).expect("serializes");
        assert!(!json.contains("workspaceId"), "{json}");
    }

    /// **The secret key must never reach stdout.** A binding file carries one, and §7.3's rule for
    /// `daemon.info` — ids and URLs only — is the same rule for a command a user pastes into a chat
    /// window when asking for help.
    #[test]
    fn the_secret_key_is_never_printed() {
        let lines = binding_lines(&[binding("b", "http://relay.test", "w", "m")]);
        assert!(
            !lines
                .iter()
                .any(|line| line.contains("sk-must-never-be-printed")),
            "{lines:?}"
        );
        assert!(
            !lines.iter().any(|line| line.contains("pk")),
            "nor the public key: {lines:?}"
        );
    }

    /// **Nothing on stdout for no bindings**, as `cli.ts` had it. The sentence a human wants is on
    /// stderr instead — see [`run_bindings`] — so a script that parses every stdout line as a binding
    /// still sees exactly none. (Raised by an independent review.)
    #[test]
    fn no_bindings_puts_nothing_on_stdout() {
        assert_eq!(binding_lines(&[]), Vec::<String>::new());
    }

    /// Every binding, not just the first: a machine may be enrolled with several relays, which is the
    /// whole reason `bindings/` is a directory rather than one `relay.json`.
    #[test]
    fn every_binding_gets_a_line() {
        let lines = binding_lines(&[
            binding("b1", "http://one.test", "w1", "m1"),
            binding("b2", "http://two.test", "w2", "m2"),
        ]);
        assert_eq!(lines.len(), 2);
        assert!(
            lines[0].contains("one.test") && lines[1].contains("two.test"),
            "{lines:?}"
        );
    }

    use super::*;
    use async_trait::async_trait;
    use cadre_archive::{HttpRequest, HttpResponse, HttpTransport};
    use std::sync::Mutex;

    fn invite_args(positionals: &[&str]) -> InviteArgs {
        InviteArgs {
            positionals: positionals.iter().map(|s| (*s).to_string()).collect(),
            workspace: Vec::new(),
            role: Vec::new(),
            uses: Vec::new(),
            ttl: Vec::new(),
            name: Vec::new(),
            url: Vec::new(),
            account: Vec::new(),
            json: false,
        }
    }

    fn workspaces_args(positionals: &[&str]) -> WorkspacesArgs {
        WorkspacesArgs {
            positionals: positionals.iter().map(|s| (*s).to_string()).collect(),
            url: Vec::new(),
            account: Vec::new(),
            private: false,
            json: false,
        }
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| (*s).to_string()).collect()
    }

    /// `cli.test.ts`: "defaults invite to a single-use one-hour member key".
    #[test]
    fn invite_defaults_to_a_single_use_one_hour_member_key() {
        assert_eq!(
            parse_invite_args(&invite_args(&[])).expect("bare invite"),
            EnrollmentCommand::InviteCreate {
                role: "member".into(),
                uses: 1,
                ttl_seconds: 3600,
                name: "invite".into(),
                scope: Scope::default(),
            }
        );
        // `create` spelled out is the same command.
        assert_eq!(
            parse_invite_args(&invite_args(&["create"])).expect("create"),
            parse_invite_args(&invite_args(&[])).expect("bare invite")
        );
    }

    #[test]
    fn invite_carries_every_flag_it_is_given() {
        let args = InviteArgs {
            workspace: strings(&["Ops"]),
            role: strings(&["admin"]),
            uses: strings(&["5"]),
            ttl: strings(&["2h"]),
            name: strings(&["bob-laptop"]),
            url: strings(&["http://other.test"]),
            json: true,
            ..invite_args(&[])
        };
        assert_eq!(
            parse_invite_args(&args).expect("flags"),
            EnrollmentCommand::InviteCreate {
                role: "admin".into(),
                uses: 5,
                ttl_seconds: 7200,
                name: "bob-laptop".into(),
                scope: Scope {
                    workspace: Some("Ops".into()),
                    url: Some("http://other.test".into()),
                    account: None,
                    json: true,
                },
            }
        );
    }

    /// A repetition is refused rather than silently resolved, because these flags decide a
    /// credential's scope, role and lifetime.
    #[test]
    fn a_repeated_flag_is_refused_and_names_both_values() {
        let args = InviteArgs {
            role: strings(&["member", "admin"]),
            ..invite_args(&[])
        };
        assert_eq!(
            parse_invite_args(&args).expect_err("repeated"),
            "--role was given 2 times; pass it once (values: member, admin)"
        );
        // The check order is `parseInviteArgs`' object-literal order, so `workspace` is named
        // first when two flags are both repeated.
        let both = InviteArgs {
            workspace: strings(&["a", "b"]),
            role: strings(&["member", "admin"]),
            ..invite_args(&[])
        };
        assert!(parse_invite_args(&both)
            .expect_err("both")
            .starts_with("--workspace was given"));
    }

    /// `--role owner` gets its own sentence, because the reason is the interesting part.
    #[test]
    fn the_owner_role_is_refused_with_the_reason_rather_than_the_list() {
        let owner = InviteArgs {
            role: strings(&["owner"]),
            ..invite_args(&[])
        };
        assert_eq!(
            parse_invite_args(&owner).expect_err("owner"),
            "--role owner is refused: a workspace has one owner, and an enrollment key handed over in chat must not be able to claim it"
        );
        let nonsense = InviteArgs {
            role: strings(&["wizard"]),
            ..invite_args(&[])
        };
        assert_eq!(
            parse_invite_args(&nonsense).expect_err("wizard"),
            "--role must be admin, member, viewer"
        );
    }

    /// `--uses 0` is the relay's spelling of "unlimited", and the command an admin reaches for
    /// must not be the one that mints a standing secret.
    #[test]
    fn uses_must_be_a_whole_number_in_range() {
        let uses = |raw: &str| InviteArgs {
            uses: strings(&[raw]),
            ..invite_args(&[])
        };
        assert_eq!(
            parse_invite_args(&uses("0")).expect_err("zero"),
            "--uses must be at least 1 (got 0); an enrollment key with no use limit is a standing secret"
        );
        assert_eq!(
            parse_invite_args(&uses("2147483648")).expect_err("too many"),
            "--uses must not exceed 2147483647"
        );
        // `Number("0x10")` is 16 and `Number("1e21")` overflows the relay's Int column, so both
        // are refused as non-numbers rather than silently minting something else.
        for bad in ["0x10", "1e21", "-1", "", " 1", "1.5"] {
            assert_eq!(
                parse_invite_args(&uses(bad)).expect_err(bad),
                format!("--uses must be a whole number (got {bad})"),
                "{bad}"
            );
        }
        let EnrollmentCommand::InviteCreate {
            uses: at_the_bound, ..
        } = parse_invite_args(&uses("2147483647")).expect("the bound itself")
        else {
            panic!("not a mint")
        };
        assert_eq!(at_the_bound, MAX_INVITE_USES);
    }

    /// `parseTtlSeconds`' refusal reaches the caller as a usage error rather than being swallowed.
    #[test]
    fn a_bad_ttl_is_reported_in_parse_ttl_seconds_own_words() {
        let args = InviteArgs {
            ttl: strings(&["31d"]),
            ..invite_args(&[])
        };
        assert_eq!(
            parse_invite_args(&args).expect_err("31d"),
            "--ttl must not exceed 2592000s (30d); an enrollment key is a bearer secret"
        );
    }

    /// `cadre invite list` / `revoke`, and the mint-only flags they refuse.
    #[test]
    fn list_and_revoke_refuse_the_flags_that_only_mean_something_to_a_mint() {
        for verb in ["list", "revoke"] {
            for (flag, args) in [
                (
                    "role",
                    InviteArgs {
                        role: strings(&["admin"]),
                        ..invite_args(&[verb, "k-1"])
                    },
                ),
                (
                    "uses",
                    InviteArgs {
                        uses: strings(&["2"]),
                        ..invite_args(&[verb, "k-1"])
                    },
                ),
                (
                    "ttl",
                    InviteArgs {
                        ttl: strings(&["5m"]),
                        ..invite_args(&[verb, "k-1"])
                    },
                ),
                (
                    "name",
                    InviteArgs {
                        name: strings(&["x"]),
                        ..invite_args(&[verb, "k-1"])
                    },
                ),
            ] {
                assert_eq!(
                    parse_invite_args(&args).expect_err(flag),
                    format!("--{flag} only applies to minting a key, not to `cadre invite {verb}`")
                );
            }
        }
    }

    #[test]
    fn invite_list_takes_no_positional_and_invite_revoke_takes_exactly_one() {
        assert_eq!(
            parse_invite_args(&invite_args(&["list"])).expect("list"),
            EnrollmentCommand::InviteList {
                scope: Scope::default()
            }
        );
        assert_eq!(
            parse_invite_args(&invite_args(&["list", "extra"])).expect_err("extra"),
            "usage: cadre invite list [--workspace <id|name>] [--url <relay-url>] [--json]"
        );
        assert_eq!(
            parse_invite_args(&invite_args(&["revoke", "k-1"])).expect("revoke"),
            EnrollmentCommand::InviteRevoke {
                key_id: "k-1".into(),
                scope: Scope::default()
            }
        );
        assert_eq!(
            parse_invite_args(&invite_args(&["revoke"])).expect_err("no key"),
            "usage: cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>]"
        );
        assert_eq!(
            parse_invite_args(&invite_args(&["revoke", "k-1", "k-2"])).expect_err("two keys"),
            "cadre invite revoke takes one key id"
        );
        let json_revoke = InviteArgs {
            json: true,
            ..invite_args(&["revoke", "k-1"])
        };
        assert_eq!(
            parse_invite_args(&json_revoke).expect_err("--json"),
            "cadre invite revoke has no --json output; it either revokes the key or fails"
        );
    }

    #[test]
    fn an_unknown_invite_verb_names_the_three_that_exist() {
        assert_eq!(
            parse_invite_args(&invite_args(&["mint"])).expect_err("mint"),
            "unknown invite verb: mint (expected create, list or revoke)"
        );
        assert_eq!(
            parse_invite_args(&invite_args(&["create", "extra"])).expect_err("extra"),
            "unexpected argument extra"
        );
    }

    #[test]
    fn workspaces_defaults_to_list_and_create_needs_exactly_one_name() {
        assert_eq!(
            parse_workspaces_args(&workspaces_args(&[])).expect("list"),
            EnrollmentCommand::WorkspacesList {
                scope: Scope::default()
            }
        );
        let json = WorkspacesArgs {
            json: true,
            ..workspaces_args(&[])
        };
        assert_eq!(
            parse_workspaces_args(&json).expect("list --json"),
            EnrollmentCommand::WorkspacesList {
                scope: Scope {
                    workspace: None,
                    url: None,
                    account: None,
                    json: true
                }
            }
        );
        assert_eq!(
            parse_workspaces_args(&workspaces_args(&["create", "Dev"])).expect("create"),
            EnrollmentCommand::WorkspacesCreate {
                name: "Dev".into(),
                private: false,
                scope: Scope::default()
            }
        );
        assert_eq!(
            parse_workspaces_args(&WorkspacesArgs {
                private: true,
                ..workspaces_args(&["create", "Secret"])
            })
            .expect("create private"),
            EnrollmentCommand::WorkspacesCreate {
                name: "Secret".into(),
                private: true,
                scope: Scope::default()
            }
        );
        assert_eq!(
            parse_workspaces_args(&workspaces_args(&["create"])).expect_err("no name"),
            "usage: cadre workspaces create <name> [--private] [--url <relay-url>]"
        );
        assert_eq!(
            parse_workspaces_args(&workspaces_args(&["create", "Dev", "extra"]))
                .expect_err("extra"),
            "usage: cadre workspaces create <name> [--private] [--url <relay-url>]"
        );
        assert_eq!(
            parse_workspaces_args(&workspaces_args(&["list"])).expect_err("list"),
            "unknown workspaces verb: list (expected create)"
        );
        let json_create = WorkspacesArgs {
            json: true,
            ..workspaces_args(&["create", "Dev"])
        };
        assert_eq!(
            parse_workspaces_args(&json_create).expect_err("--json"),
            "cadre workspaces create has no --json output; use `cadre workspaces --json` to read the result"
        );
    }

    #[test]
    fn describe_uses_reads_the_three_cases_the_typescript_names() {
        assert_eq!(describe_uses(0), "unlimited uses");
        assert_eq!(describe_uses(1), "single use");
        assert_eq!(describe_uses(7), "7 uses");
    }

    /// The stub from [`super::super::invite`]'s tests, once more: a table of `"<METHOD> <path>"`.
    struct StubRelay(
        Vec<(&'static str, u16, serde_json::Value)>,
        Mutex<Vec<String>>,
    );

    #[async_trait]
    impl HttpTransport for StubRelay {
        async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
            let key = format!(
                "{} {}",
                request.method,
                request.url.replace("http://relay.test", "")
            );
            self.1.lock().expect("calls").push(key.clone());
            let (_, status, body) = self
                .0
                .iter()
                .find(|(route, _, _)| *route == key)
                .unwrap_or_else(|| panic!("unexpected request: {key}"));
            Ok(HttpResponse {
                status: *status,
                body: serde_json::to_vec(body).expect("body"),
            })
        }
    }

    fn stub_session(routes: Vec<(&'static str, u16, serde_json::Value)>) -> RelaySession {
        RelaySession {
            relay_url: "http://relay.test".into(),
            token: "tok".into(),
            http: Arc::new(StubRelay(routes, Mutex::new(Vec::new()))),
        }
    }

    async fn lines(
        parsed: &EnrollmentCommand,
        session: &RelaySession,
    ) -> Result<Vec<String>, String> {
        let mut out = Vec::new();
        run_enrollment_command(parsed, session, &mut |line| out.push(line.to_string())).await?;
        Ok(out)
    }

    fn workspace_row(id: &str, name: &str, role: &str) -> serde_json::Value {
        serde_json::json!({
            "workspaceId": id, "name": name, "role": role,
            "createdAt": "1970-01-01T00:00:00.000Z",
        })
    }

    /// The mint output, every line of it — this is the copy a user pastes into a chat window, so
    /// it is the copy most worth pinning.
    #[tokio::test]
    async fn the_mint_output_names_the_workspace_the_limits_and_the_revoke_command() {
        let info = serde_json::json!({
            "id": "k-1", "workspaceId": "w-1", "role": "member", "name": "bob-laptop",
            "maxUses": 1, "uses": 0, "createdByUserId": "u-1",
            "expiresAt": "2126-01-01T00:00:00.000Z", "revokedAt": serde_json::Value::Null,
            "createdAt": "2026-08-16T00:00:00.000Z",
        });
        let session = stub_session(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_row("w-1", "Dev", "owner")]),
            ),
            (
                "POST /workspaces/w-1/auth-keys",
                200,
                serde_json::json!({ "authKey": "raw-secret", "info": info }),
            ),
        ]);
        let parsed = EnrollmentCommand::InviteCreate {
            role: "member".into(),
            uses: 1,
            ttl_seconds: 3600,
            name: "bob-laptop".into(),
            scope: Scope::default(),
        };
        assert_eq!(
            lines(&parsed, &session).await.expect("mint"),
            vec![
                "minted an enrollment key for workspace Dev (w-1)",
                "  role member   single use   expires 2126-01-01T00:00:00.000Z",
                "run these on the machine being enrolled - the relay keeps only a hash, so this is the only time the key is shown:",
                "  cadre login http://relay.test",
                "  cadre login http://relay.test --key raw-secret --name <machine-name>",
                "treat it like a password. If it reaches the wrong person: cadre invite revoke k-1",
                "  (that stops further enrolments; a machine already enrolled with it stays enrolled)",
            ]
        );

        // `--json` is the same mint, as one object, with the enrollment command inside it.
        let json = EnrollmentCommand::InviteCreate {
            role: "member".into(),
            uses: 1,
            ttl_seconds: 3600,
            name: "bob-laptop".into(),
            scope: Scope {
                workspace: None,
                url: None,
                account: None,
                json: true,
            },
        };
        let printed = lines(&json, &session).await.expect("mint --json");
        assert_eq!(printed.len(), 1);
        let payload: serde_json::Value = serde_json::from_str(&printed[0]).expect("json");
        assert_eq!(payload["authKey"], "raw-secret");
        assert_eq!(
            payload["info"], info,
            "the relay's own row, not a re-encoding of it"
        );
        assert_eq!(
            payload["enrollCommand"],
            "cadre login http://relay.test --key raw-secret --name <machine-name>"
        );
    }

    #[tokio::test]
    async fn the_key_listing_names_the_workspace_the_state_and_the_minter() {
        let key = |id: &str, revoked: serde_json::Value, max_uses: i64, uses: i64| {
            serde_json::json!({
                "id": id, "workspaceId": "w-1", "role": "member", "name": "laptop",
                "maxUses": max_uses, "uses": uses, "createdByUserId": "u-1",
                "expiresAt": "2126-01-01T00:00:00.000Z", "revokedAt": revoked,
                "createdAt": "2026-08-16T00:00:00.000Z",
            })
        };
        let session = stub_session(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_row("w-1", "Dev", "owner")]),
            ),
            (
                "GET /workspaces/w-1/auth-keys",
                200,
                serde_json::json!([
                    key("k-1", serde_json::Value::Null, 1, 0),
                    key("k-2", serde_json::json!("2026-08-16T00:00:00.000Z"), 0, 3),
                ]),
            ),
        ]);
        assert_eq!(
            lines(&EnrollmentCommand::InviteList { scope: Scope::default() }, &session)
                .await
                .expect("list"),
            vec![
                "enrollment keys in Dev (w-1) - the keys themselves are not stored, only their hashes:",
                "  k-1  live  member  used 0/1  minted 2026-08-16T00:00:00.000Z by u-1  expires 2126-01-01T00:00:00.000Z  laptop",
                "  k-2  revoked  member  used 3/unlimited  minted 2026-08-16T00:00:00.000Z by u-1  expires 2126-01-01T00:00:00.000Z  laptop",
            ]
        );
    }

    #[tokio::test]
    async fn an_empty_key_listing_still_names_the_workspace_it_looked_in() {
        let session = stub_session(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_row("w-1", "Dev", "owner")]),
            ),
            ("GET /workspaces/w-1/auth-keys", 200, serde_json::json!([])),
        ]);
        assert_eq!(
            lines(&EnrollmentCommand::InviteList { scope: Scope::default() }, &session)
                .await
                .expect("list"),
            vec![
                "enrollment keys in Dev (w-1) - the keys themselves are not stored, only their hashes:",
                "  (none)",
            ]
        );
    }

    #[tokio::test]
    async fn revoking_names_the_key_the_workspace_and_what_it_can_no_longer_do() {
        let session = stub_session(vec![
            (
                "GET /workspaces",
                200,
                serde_json::json!([workspace_row("w-1", "Dev", "owner")]),
            ),
            (
                "DELETE /workspaces/w-1/auth-keys/k-1",
                200,
                serde_json::json!({ "ok": true }),
            ),
        ]);
        assert_eq!(
            lines(
                &EnrollmentCommand::InviteRevoke {
                    key_id: "k-1".into(),
                    scope: Scope::default()
                },
                &session
            )
            .await
            .expect("revoke"),
            vec!["revoked k-1 in Dev (w-1); it can no longer enrol a machine"]
        );
    }

    #[tokio::test]
    async fn listing_workspaces_prints_a_row_each_and_names_the_fix_for_an_empty_relay() {
        let session = stub_session(vec![(
            "GET /workspaces",
            200,
            serde_json::json!([
                workspace_row("w-1", "Dev", "owner"),
                workspace_row("w-2", "Ops", "viewer"),
            ]),
        )]);
        assert_eq!(
            lines(
                &EnrollmentCommand::WorkspacesList {
                    scope: Scope::default()
                },
                &session
            )
            .await
            .expect("list"),
            vec!["w-1  Dev  owner", "w-2  Ops  viewer"]
        );

        let empty = stub_session(vec![("GET /workspaces", 200, serde_json::json!([]))]);
        assert_eq!(
            lines(
                &EnrollmentCommand::WorkspacesList {
                    scope: Scope::default()
                },
                &empty
            )
            .await
            .expect("empty"),
            vec!["(none) - create one with `cadre workspaces create <name>`"]
        );
    }

    /// `--json` carries a key this build has never heard of straight through, which is the whole
    /// reason the rows keep the JSON they arrived as.
    #[tokio::test]
    async fn workspaces_json_prints_the_relays_rows_including_fields_this_build_does_not_know() {
        let mut row = workspace_row("w-1", "Dev", "owner");
        row.as_object_mut()
            .expect("object")
            .insert("somethingNew".into(), serde_json::json!(1));
        let session = stub_session(vec![(
            "GET /workspaces",
            200,
            serde_json::json!([row.clone()]),
        )]);
        let printed = lines(
            &EnrollmentCommand::WorkspacesList {
                scope: Scope {
                    workspace: None,
                    url: None,
                    account: None,
                    json: true,
                },
            },
            &session,
        )
        .await
        .expect("json");
        assert_eq!(printed.len(), 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&printed[0]).expect("json"),
            serde_json::json!([row])
        );
    }

    #[tokio::test]
    async fn creating_a_workspace_names_the_command_that_mints_a_key_for_it() {
        let session = stub_session(vec![(
            "POST /workspaces",
            200,
            workspace_row("w-9", "Dev", "owner"),
        )]);
        assert_eq!(
            lines(
                &EnrollmentCommand::WorkspacesCreate {
                    name: "Dev".into(),
                    private: false,
                    scope: Scope::default()
                },
                &session
            )
            .await
            .expect("create"),
            vec![
                "created workspace Dev (w-9); you are its owner",
                "mint an enrollment key for it with: cadre invite --workspace w-9",
            ]
        );
    }
}
