//! `cadre ps` — every machine on the relay, and the sessions each is running.
//!
//! Query the relay directory, dial online machines concurrently, and print when they have all
//! answered or the snapshot deadline has passed. An online machine that did not answer remains
//! distinguishable from one that answered with no sessions.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_forwarder::multi_machine::{MultiMachineTransport, MultiMachineTransportOptions};
use cadre_forwarder::relay_transport::{
    RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use cadre_protocol::generated::{ClientHello, DaemonEvent};
use cadre_transport::SessionTransport;

use super::ps::{format_ps_json, format_ps_roster, PsSessions};
use super::relay_rest::fetch_machines;
use crate::errors::{DaemonControlErrorKind, Failure};

const MAX_PARALLEL_DIALS: usize = 16;

pub async fn run_ps(
    relay_url_override: Option<&str>,
    account: Option<&str>,
    json: bool,
    timeout_ms: u64,
) -> u8 {
    // Resolved **once** and threaded down. Resolving again inside `ps` ran the legacy migration
    // twice per invocation and left a window where the second answer could be a different account
    // -- and with the desktop app able to move the active pointer at any moment, a second read is
    // a second identity. See `account_auth`'s module docs.
    let account = match super::account_auth::resolve_for_verb(account, relay_url_override) {
        Ok(account) => account,
        Err(code) => return code,
    };
    match ps(
        &account,
        relay_url_override,
        json,
        Duration::from_millis(timeout_ms),
    )
    .await
    {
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
    timeout: Duration,
) -> Result<(), Failure> {
    let relay_url = relay_url_override.unwrap_or(&user.relay_url).to_string();
    let http: Arc<dyn cadre_archive::HttpTransport> =
        Arc::new(cadred::http::DaemonHttpTransport::default());

    // The user's own credential, not a machine's: `/machines` is a user-scoped read. `RelayRest`
    // takes a `machine_id` because the daemon's uses of it are machine-scoped; the field is unused
    // by `authenticate`, and passing the user id keeps the value truthful rather than empty.
    let token = super::account_auth::authenticate_account(user, &relay_url, http.clone())
        .await
        .map_err(|err| match err {
            // The account-naming refusals carry their own `error:` line and remedy; the
            // control-failure shape would print `error: error: ...` and a hint that is wrong for
            // them ("still enrolled" -- the machine is, the account's device is not).
            err if err.names_the_account() => Failure::control(
                DaemonControlErrorKind::NotStoppable,
                err.to_string()
                    .strip_prefix("error: ")
                    .map(str::to_owned)
                    .unwrap_or_else(|| err.to_string()),
                "",
            ),
            err => relay_failure(format!("could not authenticate to {relay_url}: {err}")),
        })?;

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
    let relay_grant_pin = super::relay_trust::RelayGrantPin::load(&relay_url);
    let pool = MultiMachineTransport::new(MultiMachineTransportOptions {
        client_factory: Arc::new(move |machine_id: &str| {
            let options = RelayTransportClientOptions {
                machine_key_pins: Some(Arc::clone(&factory_pins)),
                ..RelayTransportClientOptions::new(
                    factory_relay.clone(),
                    machine_id,
                    factory_identity.clone(),
                    factory_http.clone(),
                )
            };
            RelayTransportClient::new(super::relay_trust::RelayGrantPin::apply(
                relay_grant_pin.as_ref(),
                options,
            )) as Arc<dyn SessionTransport>
        }),
        client_hello: Some(ClientHello {
            r#type: ClientHello::TYPE.to_string(),
            user_id: user.user_id.clone(),
            name: user.display_name.clone(),
            protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                cadre_protocol::plugin_roster::all_contribution_kinds(),
            ),
            token: None,
        }),
        relay_only: false,
        dial_backoff: None,
        now: None,
    });

    let collector = Arc::clone(&sessions);
    let changes = Arc::new(tokio::sync::Notify::new());
    let notify = Arc::clone(&changes);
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
            drop(held);
            notify.notify_one();
        }
    });

    let online: Vec<_> = machines
        .iter()
        .filter(|machine| machine.online)
        .map(|machine| machine.machine_id.clone())
        .collect();
    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_PARALLEL_DIALS));
    let mut dials = tokio::task::JoinSet::new();
    for id in &online {
        let (pool, semaphore, id) = (pool.clone(), semaphore.clone(), id.clone());
        dials.spawn(async move {
            let _permit = semaphore
                .acquire()
                .await
                .expect("dial semaphore remains open");
            // Each member requests its own roster immediately after connecting.
            pool.add_machine(&id).await;
        });
    }
    wait_for_roster(&online, &sessions, &changes, timeout).await;
    dials.shutdown().await;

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

async fn wait_for_roster(
    online: &[String],
    sessions: &Mutex<PsSessions>,
    changes: &tokio::sync::Notify,
    timeout: Duration,
) {
    let _ = tokio::time::timeout(timeout, async {
        loop {
            let ready = {
                let sessions = sessions.lock().expect("ps sessions");
                online.iter().all(|id| sessions.answered(id))
            };
            if ready {
                return;
            }
            changes.notified().await;
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn waits_for_the_slowest_answer_without_a_fixed_tail() {
        let online = [String::from("one"), String::from("two")];
        let sessions = Mutex::new(PsSessions::new());
        let changes = tokio::sync::Notify::new();
        let start = tokio::time::Instant::now();
        let reply = async {
            for id in &online {
                tokio::time::sleep(Duration::from_millis(900)).await;
                sessions.lock().unwrap().mark_answered(id);
                changes.notify_one();
            }
        };
        tokio::join!(
            wait_for_roster(&online, &sessions, &changes, Duration::from_secs(5)),
            reply
        );
        assert_eq!(start.elapsed(), Duration::from_millis(1800));
    }

    #[tokio::test(start_paused = true)]
    async fn stops_at_the_deadline_with_partial_answers_and_does_not_wait_for_offline_machines() {
        let sessions = Mutex::new(PsSessions::new());
        let changes = tokio::sync::Notify::new();
        let start = tokio::time::Instant::now();
        let budget = Duration::from_secs(5);
        wait_for_roster(&[], &sessions, &changes, budget).await;
        assert_eq!(start.elapsed(), Duration::ZERO);
        sessions.lock().unwrap().mark_answered("one");
        wait_for_roster(
            &["one".into(), "silent".into()],
            &sessions,
            &changes,
            budget,
        )
        .await;
        assert_eq!(start.elapsed(), budget);
        assert!(sessions.lock().unwrap().answered("one"));
        assert!(!sessions.lock().unwrap().answered("silent"));
    }
}
