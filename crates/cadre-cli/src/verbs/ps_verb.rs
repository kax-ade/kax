//! `cadre ps` — every machine on the relay, and the sessions each is running.
//!
//! The shape is `cli.ts:1177-1210`: authenticate to the relay, `GET /machines`, dial every machine
//! that is **online**, wait a fixed grace period for `session.list.result` frames to arrive, and
//! print the roster. The grace period is the whole synchronisation mechanism in the original —
//! there is no "every machine has answered" signal to wait on, because a machine that never
//! answers is indistinguishable from one that is merely slow.
//!
//! # Why a machine can appear with nothing under it
//!
//! `MultiMachineTransport::add_machine` fires and forgets: a failed dial resolves rather than
//! erroring, because the fan-out reconciler that normally drives it runs off a store subscription
//! and has nobody to report to. A machine listed `online` that does not answer therefore costs one
//! grace period and prints with no sessions beneath it. That is the TypeScript's behaviour and the
//! honest rendering — "offline" and "online but silent" are different facts, and collapsing them
//! would hide a machine that is up and wedged.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_forwarder::multi_machine::{MultiMachineTransport, MultiMachineTransportOptions};
use cadre_forwarder::relay_transport::{
    RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use cadre_forwarder::rest::RelayRest;
use cadre_protocol::generated::{ClientHello, DaemonEvent};
use cadre_transport::SessionTransport;

use super::ps::{format_ps_json, format_ps_roster, PsSessions};
use super::relay_rest::fetch_machines;
use crate::errors::{DaemonControlErrorKind, Failure};

/// `PS_GRACE_MS` in `cli.ts`. Copied rather than re-tuned: it decides how much of the answer a
/// user sees, and a different value here would make the two CLIs disagree about the same relay
/// while both ship.
const PS_GRACE_MS: u64 = 1_500;

/// `cli.ts:180`, byte for byte — including the ASCII hyphen and the `<relay-url>` placeholder.
///
/// Copied rather than improved. Both CLIs answer the same machine until PR 7, and a user who
/// greps their scrollback for the sentence one of them printed should find it whichever ran. It
/// moved to [`super::NOT_LOGGED_IN`] when `spawn` and `attach` landed and needed the same
/// sentence; a second literal here is exactly the drift the move prevents.
use super::NOT_LOGGED_IN;

pub async fn run_ps(relay_url_override: Option<&str>, json: bool) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    // Resolved **once** and threaded down. Resolving again inside `ps` ran the legacy migration
    // twice per invocation and left a window where the second answer could be a different account,
    // reported as the nonsense "the account disappeared".
    let account = match cadred::paths::resolve_account(&config_dir, relay_url_override) {
        Ok(account) => account,
        // `NotSignedIn` keeps the TypeScript's exact one line -- no `hint:`, no `--json` shape --
        // because a structured refusal here would be a nicer error and a different one. The
        // multi-account refusals are new, so they print themselves.
        Err(cadred::paths::AccountRefusal::NotSignedIn) => {
            eprintln!("{NOT_LOGGED_IN}");
            return 1;
        }
        Err(refusal) => {
            eprintln!("{refusal}");
            return 1;
        }
    };
    match ps(&account, relay_url_override, json).await {
        Ok(()) => 0,
        Err(failure) => crate::cli::report_failure(&failure, json),
    }
}

fn relay_failure(message: String) -> Failure {
    Failure::control(
        DaemonControlErrorKind::NotStoppable,
        message,
        "Check the relay URL and that this machine is still enrolled: `cadre login`.",
    )
}

async fn ps(
    user: &cadred::paths::Account,
    relay_url_override: Option<&str>,
    json: bool,
) -> Result<(), Failure> {
    let relay_url = relay_url_override.unwrap_or(&user.relay_url).to_string();
    let http: Arc<dyn cadre_archive::HttpTransport> =
        Arc::new(cadred::http::DaemonHttpTransport::default());

    // The user's own credential, not a machine's: `/machines` is a user-scoped read. `RelayRest`
    // takes a `machine_id` because the daemon's uses of it are machine-scoped; the field is unused
    // by `authenticate`, and passing the user id keeps the value truthful rather than empty.
    let token = RelayRest::new(
        relay_url.clone(),
        user.user_id.clone(),
        user.public_key.clone(),
        user.secret_key.clone(),
        http.clone(),
    )
    .authenticate()
    .await
    .map_err(|err| relay_failure(format!("could not authenticate to {relay_url}: {err}")))?;

    let machines = fetch_machines(http.as_ref(), &relay_url, &token)
        .await
        .map_err(|err| relay_failure(format!("could not list machines: {err}")))?;

    let sessions = Arc::new(Mutex::new(PsSessions::new()));
    let identity = RelayIdentity {
        user_id: user.user_id.clone(),
        public_key: user.public_key.clone(),
        secret_key: user.secret_key.clone(),
    };

    // The factory the pool cannot default (see `multi_machine`'s module docs). Pinned on first use
    // (issue #876): `ps` has no out-of-band channel for a machine's key, so the first key whose
    // grant opens is the one expected from then on, shared with `attach` and `spawn` through the
    // same `known_machines.json`.
    let factory_relay = relay_url.clone();
    let factory_identity = identity.clone();
    let factory_http = http.clone();
    let factory_pins = super::machine_key_pins(&relay_url);
    let pool = MultiMachineTransport::new(MultiMachineTransportOptions {
        client_factory: Arc::new(move |machine_id: &str| {
            RelayTransportClient::new(RelayTransportClientOptions {
                machine_key_pins: Some(Arc::clone(&factory_pins)),
                ..RelayTransportClientOptions::new(
                    factory_relay.clone(),
                    machine_id,
                    factory_identity.clone(),
                    factory_http.clone(),
                )
            }) as Arc<dyn SessionTransport>
        }),
        client_hello: Some(ClientHello {
            r#type: ClientHello::TYPE.to_string(),
            user_id: user.user_id.clone(),
            name: user.display_name.clone(),
            protocol_version: None,
            token: None,
        }),
        relay_only: false,
        dial_backoff: None,
        now: None,
    });

    let collector = Arc::clone(&sessions);
    // `on_machine_event`, not `on_event`: the roster is grouped by the machine that **answered**,
    // and that is a fact the pool knows from the subscription the frame arrived on. Reading
    // `summary.machine_id` instead is issue #177's empty roster — see [`PsSessions::add`] — and
    // looking the attribution up separately would need a "not found" branch with nothing correct to
    // put in it.
    let _subscription = pool.on_machine_event(move |machine_id: &str, event: &DaemonEvent| {
        // Only `session.list.result` contributes. Everything else a machine pushes during the
        // grace period is dropped rather than buffered: `ps` is a snapshot, and a session that
        // starts while it runs belongs to the next one.
        if let DaemonEvent::SessionListResult(result) = event {
            let mut held = collector.lock().expect("ps sessions");
            // Before the summaries, and unconditionally: a machine that answers with an empty list
            // leaves nothing behind otherwise, and `--json` reports "answered with none" and
            // "never answered" as different facts (`answered`). The text cannot tell them apart
            // and does not try.
            held.mark_answered(machine_id);
            for summary in &result.sessions {
                held.add(machine_id, summary.clone());
            }
        }
    });

    // No `session.list` is sent from here, and that is deliberate rather than an omission.
    // `add_machine` sends one to each member **as its own dial completes**, immediately after the
    // `client.hello` — so every machine is asked exactly once, at the only moment it can answer.
    //
    // Broadcasting one from this loop instead looks equivalent and is strictly worse: the dial is
    // fire-and-forget, so a single `pool.send` reaches only the machines already connected, and a
    // machine that finishes dialling during the grace period is never asked and renders with no
    // sessions. The TypeScript sends nothing here either (`cli.ts:1198-1202`), for the same reason.
    for machine in machines.iter().filter(|machine| machine.online) {
        pool.add_machine(&machine.machine_id).await;
    }
    tokio::time::sleep(Duration::from_millis(PS_GRACE_MS)).await;

    // Two renderings of the same collected state, and only the one that was asked for is built.
    // `--json` used to print `format_ps_roster`'s lines inside a JSON array, which handed a script
    // the human format and a nesting it had to recover from leading spaces (#189).
    let held = sessions.lock().expect("ps sessions");
    if json {
        println!("{}", format_ps_json(&machines, &held));
    } else {
        for line in format_ps_roster(&machines, &held) {
            println!("{line}");
        }
    }
    Ok(())
}
