//! `cadre attach` — join a session that already exists, wherever it is running.
//!
//! The body is `cli.ts:1243-1279`. Three round trips before a byte of the session is seen:
//! authenticate to the relay, ask every machine this token can see which one owns the session id,
//! then dial that machine. The lookup is [`super::relay_rest::resolve_session_machine`], ported in
//! PR 2 — online machines first, and a per-machine listing the relay refuses **aborts** rather
//! than being treated as "does not own it".
//!
//! # `lock: false`, which is not an oversight
//!
//! `cadre attach` never acquires the turn (`cli.ts:1272`). Attaching is joining a conversation
//! somebody else may be driving, and a viewer that grabbed the keyboard on arrival would take it
//! from whoever is typing. `cadre spawn --lock` is where a caller says otherwise.
//!
//! # The one line that is not an `error:`
//!
//! A session id that no accessible machine owns prints `session <id> not found on any accessible
//! machine` — with **no** `error: ` prefix, unlike every other failure in this verb, which goes
//! through the `catch` (`cli.ts:1257`). Copied rather than regularised: it is what a user greps
//! their scrollback for. A `hint:` line follows it, because the sentence names the symptom and
//! blames the wrong thing — see the call site (issue #184).

use std::sync::Arc;

use cadre_forwarder::relay_transport::{
    RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use cadre_forwarder::rest::RelayRest;

use super::relay_rest::{machine_is_online, resolve_session_machine};
use super::session_client::{run_session, RunSessionOptions, RunSessionStart};
use super::spawn_verb::{parse_permissions, report_error, usage_refusal};
use super::NOT_LOGGED_IN;
use crate::cli::AttachArgs;

/// `cli.ts:475`, byte for byte.
const USAGE: &str = "usage: cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]";

pub async fn run_attach(args: &AttachArgs) -> u8 {
    // `const [sessionId, extra] = positionals; if (!sessionId || extra) …` — the falsy test, so an
    // explicitly empty id is refused here rather than reaching `session.attach` as `""`.
    let Some(session_id) = args.session_id.as_deref().filter(|id| !id.is_empty()) else {
        return usage_refusal(USAGE);
    };
    if !args.extra.is_empty() {
        return usage_refusal(USAGE);
    }
    let permissions = match parse_permissions(args.permissions.as_deref()) {
        Ok(permissions) => permissions,
        Err(message) => return usage_refusal(message),
    };

    let config_dir = cadred::paths::default_config_dir();
    let user = match cadred::paths::resolve_account(&config_dir, args.url.as_deref()) {
        Ok(account) => account,
        Err(cadred::paths::AccountRefusal::NotSignedIn) => {
            eprintln!("{NOT_LOGGED_IN}");
            return 1;
        }
        Err(refusal) => {
            eprintln!("{refusal}");
            return 1;
        }
    };
    let relay_url = args.url.clone().unwrap_or_else(|| user.relay_url.clone());
    let http: Arc<dyn cadre_archive::HttpTransport> =
        Arc::new(cadred::http::DaemonHttpTransport::default());

    // The user's own credential, not a machine's: `/machines` and `/machines/:id/sessions` are
    // user-scoped reads. See `ps_verb` for why `RelayRest` is handed the user id.
    let token = match RelayRest::new(
        relay_url.clone(),
        user.user_id.clone(),
        user.public_key.clone(),
        user.secret_key.clone(),
        http.clone(),
    )
    .authenticate()
    .await
    {
        Ok(token) => token,
        Err(err) => return report_error(&err.to_string()),
    };

    let machine_id = match resolve_session_machine(http.as_ref(), &relay_url, &token, session_id)
        .await
    {
        // **An offline machine is a refusal, not a destination.** The session is still in the
        // relay's registry when its daemon goes away, so the lookup succeeds and the dial that
        // follows reaches a room nobody is listening in: measured against a real relay with the far
        // machine stopped, `cadre attach` wrote nothing to either stream and exited **0**, which a
        // script cannot tell from having joined.
        Ok(Some(machine)) if !machine.online => {
            // Asked once more before refusing: the flag above predates the session-list walk, so a
            // daemon that reconnected during it would otherwise be refused for being offline when it
            // is not. See `machine_is_online`.
            match machine_is_online(http.as_ref(), &relay_url, &token, &machine.machine_id).await {
                Ok(false) => {
                    eprintln!(
                        "{}",
                        offline_refusal(session_id, &machine.name, &machine.machine_id)
                    );
                    return 1;
                }
                Ok(true) => machine.machine_id,
                Err(message) => return report_error(&message),
            }
        }
        Ok(Some(machine)) => machine.machine_id,
        Ok(None) => {
            eprintln!("session {session_id} not found on any accessible machine");
            // A second line, and the first one left byte-identical: the sentence above is what a
            // user greps their scrollback for, and it also reads as a connectivity or permission
            // failure when it is neither (issue #184). What it actually means is that the relay's
            // registry has no row — which, before a daemon attributed its local spawns to a
            // binding, was the ordinary state of a session `cadre ps` was happily listing.
            eprintln!(
                "hint: this is the relay's session registry, not a connectivity check. If \
                 `cadre ps` lists it, the machine running it is on a build that does not register \
                 its locally started sessions — update that machine's daemon."
            );
            return 1;
        }
        Err(message) => return report_error(&message),
    };

    let client = RelayTransportClient::new(RelayTransportClientOptions {
        relay_only: args.relay_only,
        machine_key_pins: Some(super::machine_key_pins(&relay_url)),
        ..RelayTransportClientOptions::new(
            relay_url,
            &machine_id,
            RelayIdentity {
                user_id: user.user_id.clone(),
                public_key: user.public_key.clone(),
                secret_key: user.secret_key.clone(),
            },
            http.clone(),
        )
    });

    let identity = super::default_identity();
    let result = run_session(RunSessionOptions {
        client,
        start: RunSessionStart::Attach {
            session_id: session_id.to_string(),
        },
        permissions,
        user_id: identity.clone(),
        name: args.name.clone().unwrap_or(identity),
        // A relay dial, `--url` included (it is the *relay's* URL here, not a daemon socket): the
        // relay stamps the identity, and this machine's loopback token is not its to see.
        loopback: None,
        // Never the keyboard. See the module docs.
        lock: false,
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

/// What `cadre attach` says about a session whose machine is not connected.
///
/// Two lines, like the not-found refusal above and for the same reason: the first names the fact,
/// the second says what to do about it. It names the machine rather than only its id, because the
/// reader is about to go and start a daemon on it.
fn offline_refusal(session_id: &str, name: &str, machine_id: &str) -> String {
    // A blank name would read "on machine  (m-2)". `MachineInfo.name` is a `String` with no
    // non-empty guarantee, and a registry row written before names were required would have one.
    // (Raised by an independent review.)
    let named = if name.trim().is_empty() {
        machine_id.to_string()
    } else {
        format!("{name} ({machine_id})")
    };
    format!(
        "error: session {session_id} is on machine {named}, which is offline\n\
         hint: its daemon is not connected to the relay, so nothing there can answer. Start it on \
         that machine (`cadre daemon start`), then retry — `cadre ps` shows when it is back."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The refusal for a session whose machine is not connected. Two lines like the not-found one:
    /// the fact, then what to do. It names the machine because the reader is about to go and start a
    /// daemon on it, and it carries the `error: ` prefix that the not-found line deliberately lacks —
    /// this sentence is not one anybody greps scrollback for.
    #[test]
    fn an_offline_machine_is_named_along_with_the_way_out() {
        let message = offline_refusal("s-1", "liu-nas", "m-2");
        assert!(
            message.starts_with("error: session s-1 is on machine liu-nas (m-2), which is offline"),
            "{message}"
        );
        assert!(
            message.contains("cadre daemon start"),
            "it names the fix: {message}"
        );
        assert!(
            message.contains("cadre ps"),
            "and how to see it took: {message}"
        );
        assert_eq!(
            message.lines().count(),
            2,
            "two lines, like the not-found refusal: {message}"
        );
    }

    /// A blank name must not print "on machine  (m-2)". The id alone is still enough to act on.
    /// (Raised by an independent review.)
    #[test]
    fn a_machine_with_no_name_is_still_named_by_its_id() {
        for blank in ["", "   "] {
            let message = offline_refusal("s-1", blank, "m-2");
            assert!(
                message.contains("on machine m-2, which is offline"),
                "{message}"
            );
            assert!(!message.contains("machine  "), "no double space: {message}");
        }
    }

    /// `cli.test.ts`: "parses attach with options and errors without a session id" — the usage
    /// line, byte for byte, because it is the message the other CLI prints for the same input.
    #[test]
    fn the_usage_line_is_the_typescripts() {
        assert_eq!(
            USAGE,
            "usage: cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]"
        );
    }
}
