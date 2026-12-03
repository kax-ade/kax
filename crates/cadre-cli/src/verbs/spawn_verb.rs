//! `cadre spawn` — start a session and drive it from this terminal, line by line.
//!
//! The body is `cli.ts:1305-1345`: choose a transport, then hand it to
//! [`super::session_client::run_session`]. The choice is the whole verb — a `--machine` spawn goes
//! over the relay to *another* machine, and everything else is a loopback WebSocket to the daemon
//! on this one.
//!
//! # Validation stays string-shaped, deliberately
//!
//! `--vendor` and `--permissions` are read as free strings and checked against a literal list,
//! rather than declared to `clap` as `ValueEnum`s. That is the third trap the port's own notes
//! name — "a closed Rust enum where zod validated a loose string has already broken this port
//! twice" — and here the cost is concrete and user-visible: `clap` would answer
//! `invalid value 'gemini' for '--vendor <VENDOR>' [possible values: claude, codex]` where the
//! TypeScript answers `--vendor must be claude or codex`. Both refuse; only one of them is the
//! sentence the other CLI prints for the same input.
//!
//! # What `--relay-only` does here, and what it cannot do yet
//!
//! It is forwarded to the relay transport and reported by `transport_info`. The **WebRTC data path
//! is not ported** (PR 2b's manifest says so and names the eight unported peer tests), so there is
//! today no direct path for it to refuse: every relay-mode spawn already travels the socket floor.
//! Forwarded rather than dropped, because the flag's meaning is a *policy*, and a policy silently
//! not carried is worse than one that is currently a no-op.

use std::sync::Arc;

use cadre_forwarder::relay_transport::{
    RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use cadre_protocol::generated::Vendor;
use cadre_transport::session_transport::SessionTransport;
use cadre_transport::{TransportClient, TransportClientOptions};

use super::session_client::{run_session, PermissionPolicy, RunSessionOptions, RunSessionStart};
use crate::cli::SpawnArgs;
use crate::errors::EXIT_USAGE;

/// `values.url ?? "ws://127.0.0.1:7878"` — the loopback daemon.
pub(crate) const DEFAULT_DAEMON_URL: &str = "ws://127.0.0.1:7878";

/// `--vendor must be claude or codex`, and `--permissions must be allow, deny, or prompt`.
///
/// The Oxford comma in the second is the TypeScript's and is kept; the first has none, also the
/// TypeScript's. They are inconsistent with each other in both implementations.
const VENDOR_REFUSAL: &str = "--vendor must be claude or codex";
pub(crate) const PERMISSIONS_REFUSAL: &str = "--permissions must be allow, deny, or prompt";

/// `values.vendor !== "claude" && values.vendor !== "codex"`.
pub(crate) fn parse_vendor(vendor: Option<&str>) -> Result<Vendor, &'static str> {
    match vendor {
        Some("claude") => Ok(Vendor::Claude),
        Some("codex") => Ok(Vendor::Codex),
        _ => Err(VENDOR_REFUSAL),
    }
}

/// `values.permissions ?? "prompt"`, then the three-way check.
pub(crate) fn parse_permissions(
    permissions: Option<&str>,
) -> Result<PermissionPolicy, &'static str> {
    match permissions.unwrap_or("prompt") {
        "allow" => Ok(PermissionPolicy::Allow),
        "deny" => Ok(PermissionPolicy::Deny),
        "prompt" => Ok(PermissionPolicy::Prompt),
        _ => Err(PERMISSIONS_REFUSAL),
    }
}

/// `values.cwd ?? process.cwd()`.
///
/// A `cwd` this process cannot read is `""`, which the daemon refuses with its own message —
/// rather than a panic here. Node's `process.cwd()` throws in the same situation (a deleted
/// working directory), and the CLI's `catch` turns that into `error: <ENOENT…>`; the daemon's
/// refusal is the same shape one hop later.
pub(crate) fn resolve_cwd(cwd: Option<&str>) -> String {
    match cwd {
        Some(cwd) => cwd.to_string(),
        None => std::env::current_dir()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

/// `cadre spawn --account` without `--machine`.
pub(crate) const ACCOUNT_WITHOUT_MACHINE: &str = "--account selects the relay identity of a --machine spawn; without --machine the session starts on this machine's daemon, which no account signs for";

/// The `catch` every client verb ends in: `error: ${err.message}`, exit 1.
pub(crate) fn report_error(message: &str) -> u8 {
    eprintln!("error: {message}");
    1
}

pub async fn run_spawn(args: &SpawnArgs) -> u8 {
    let vendor = match parse_vendor(args.vendor.as_deref()) {
        Ok(vendor) => vendor,
        Err(message) => return usage_refusal(message),
    };
    let permissions = match parse_permissions(args.permissions.as_deref()) {
        Ok(permissions) => permissions,
        Err(message) => return usage_refusal(message),
    };
    // Refused rather than ignored: a local spawn talks to this machine's daemon over loopback and
    // signs nothing, so accepting the flag would tell the caller they had chosen an identity when
    // nothing was chosen.
    if args.account.is_some() && args.machine.is_none() {
        return usage_refusal(ACCOUNT_WITHOUT_MACHINE);
    }

    let client: Arc<dyn SessionTransport> = match args.machine.as_deref() {
        Some(machine_id) => {
            // `None` for the relay, not `args.url`: `--url` is the *daemon* socket here, not a
            // relay, so it must not be read as an account selector. `--account` is the selector.
            let user = match super::account_auth::resolve_for_verb(args.account.as_deref(), None) {
                Ok(account) => account,
                Err(code) => return code,
            };
            let http: Arc<dyn cadre_archive::HttpTransport> =
                Arc::new(cadred::http::DaemonHttpTransport::default());
            // One sign-in up front, before the transport's own. The dial below authenticates too,
            // but a refusal there surfaces as a connect error with the bare status in it; asking
            // first is what lets a revoked device be *said* (#203 SF). Only the refusals that name
            // the account stop here: anything else is left to the dial, which words it as before.
            if let Err(err) =
                super::account_auth::authenticate_account(&user, &user.relay_url, http.clone())
                    .await
            {
                if err.names_the_account() {
                    eprintln!("{err}");
                    return 1;
                }
            }
            // The relay recorded on the account, never `--url`: `--url` is the *daemon* socket and
            // a `--machine` spawn does not dial one. `cli.ts:1319` reads `user.relayUrl` for the
            // same reason.
            let options = RelayTransportClientOptions {
                relay_only: args.relay_only,
                machine_key_pins: Some(super::machine_key_pins(&user.relay_url)),
                ..RelayTransportClientOptions::new(
                    user.relay_url.clone(),
                    machine_id,
                    RelayIdentity {
                        user_id: user.user_id.clone(),
                        public_key: user.public_key.clone(),
                        secret_key: user.secret_key.clone(),
                    },
                    http,
                )
            };
            RelayTransportClient::new(super::relay_trust::RelayGrantPin::configure(options))
                as Arc<dyn SessionTransport>
        }
        None => Arc::new(TransportClient::new(
            args.url.as_deref().unwrap_or(DEFAULT_DAEMON_URL),
            TransportClientOptions::default(),
        )),
    };
    // Only a direct dial carries the loopback token (#746); a `--machine` spawn goes through the
    // relay, which stamps the identity and has no business seeing this machine's capability.
    let loopback = match args.machine {
        Some(_) => None,
        None => crate::probe::loopback_dial_for(
            &cadred::paths::default_config_dir(),
            args.url.as_deref().unwrap_or(DEFAULT_DAEMON_URL),
        ),
    };

    let identity = super::default_identity();
    let result = run_session(RunSessionOptions {
        client,
        start: RunSessionStart::Spawn {
            vendor,
            cwd: resolve_cwd(args.cwd.as_deref()),
            adapter_id: args.adapter.clone(),
            model: args.model.clone(),
            endpoint: args.endpoint.clone(),
        },
        permissions,
        user_id: identity.clone(),
        name: args.name.clone().unwrap_or(identity),
        loopback,
        lock: args.lock,
        stdout: Arc::new(|line: &str| println!("{line}")),
        stderr: Arc::new(|line: &str| eprintln!("{line}")),
        input: super::stdin_lines(),
    })
    .await;
    match result {
        Ok(()) => 0,
        Err(err) => report_error(&err.to_string()),
    }
}

/// A refusal the *parser* would have made in the TypeScript: message on stderr, exit 2.
///
/// **Where this differs, stated rather than hidden.** `main` prints the message and then the whole
/// `USAGE` block (`cli.ts:1071-1074`). Here `clap` owns the usage text, and printing a
/// hand-maintained second copy of it is precisely the drift this port keeps refusing — `cadre ps`
/// already carries a comment about one such copy. So the message is byte-identical and the exit
/// code is the same 2; what a user does not get is the usage block underneath it.
pub(crate) fn usage_refusal(message: &str) -> u8 {
    eprintln!("{message}");
    // Two writes, in this order, because `cli.ts:1072-1073` is two `io.stderr` calls in this order.
    // Every parse refusal in this CLI funnels through here, so this is the one place that has to
    // remember it — and the one place that would have to forget it for the two to drift apart.
    eprintln!("{}", crate::usage::USAGE);
    EXIT_USAGE
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `cli.test.ts`: "errors on missing/invalid vendor and unknown command".
    #[test]
    fn the_vendor_is_a_string_checked_against_two_literals_and_nothing_else() {
        assert_eq!(parse_vendor(Some("claude")), Ok(Vendor::Claude));
        assert_eq!(parse_vendor(Some("codex")), Ok(Vendor::Codex));
        for refused in [
            None,
            Some("gemini"),
            Some("Claude"),
            Some(""),
            Some("claude "),
        ] {
            assert_eq!(
                parse_vendor(refused),
                Err(VENDOR_REFUSAL),
                "{refused:?} must be refused with the TypeScript's sentence"
            );
        }
    }

    /// `cli.test.ts`: `["spawn", "--vendor", "claude", "--permissions", "maybe"]` is an error, and
    /// an absent `--permissions` is `prompt`.
    #[test]
    fn permissions_default_to_prompt_and_anything_else_is_refused_by_name() {
        assert_eq!(parse_permissions(None), Ok(PermissionPolicy::Prompt));
        assert_eq!(
            parse_permissions(Some("allow")),
            Ok(PermissionPolicy::Allow)
        );
        assert_eq!(parse_permissions(Some("deny")), Ok(PermissionPolicy::Deny));
        assert_eq!(
            parse_permissions(Some("prompt")),
            Ok(PermissionPolicy::Prompt)
        );
        assert_eq!(parse_permissions(Some("maybe")), Err(PERMISSIONS_REFUSAL));
        assert_eq!(parse_permissions(Some("ALLOW")), Err(PERMISSIONS_REFUSAL));
    }

    /// The two refusal sentences, pinned. They are what a user greps their scrollback for, and
    /// they must read the same whichever CLI answered.
    #[test]
    fn the_refusal_sentences_are_the_typescripts_byte_for_byte() {
        assert_eq!(VENDOR_REFUSAL, "--vendor must be claude or codex");
        assert_eq!(
            PERMISSIONS_REFUSAL,
            "--permissions must be allow, deny, or prompt"
        );
    }

    /// `values.cwd ?? process.cwd()` — the flag wins, and an absent one is this process's own.
    #[test]
    fn an_explicit_cwd_wins_over_this_processs_own() {
        assert_eq!(resolve_cwd(Some("/work")), "/work");
        assert_eq!(
            resolve_cwd(None),
            std::env::current_dir()
                .expect("a cwd")
                .to_string_lossy()
                .into_owned()
        );
    }
}
