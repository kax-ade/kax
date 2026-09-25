//! The grantee poll outlives the token it was started with.
//!
//! The relay's machine tokens live five minutes and the socket's is replaced only on a reconnect,
//! but the poll re-reads `/machines/{id}/owner` and `/shares` every minute for as long as the uplink
//! stays up. Before the fix it presented the token cached at connect, so once a daemon had been
//! connected longer than the TTL every poll got `401`, and the owner and share list -- which share
//! revocation (#870) and root pinning (#924) rely on -- silently stopped refreshing.
//!
//! These drive the real forwarder against a stub relay whose tokens expire after a fraction of a
//! second. The tokens are opaque, so the forwarder cannot schedule a refresh from their claims and
//! the `401` path is what is under test here; the proactive path is covered in `rest.rs`.
//!
//! # Every test here was watched failing first
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `the_poll_keeps_refreshing_after_the_token_expires` | `authorized_get` returns the first `401` without re-authenticating | red |
//! | `a_persistent_refusal_is_surfaced_once_and_does_not_spin` | the `note_refresh_outcome` call deleted from `refresh_grantees` | red |
//! | `a_persistent_refusal_is_surfaced_once_and_does_not_spin` | `authorized_get` retries a `401` up to five more times | red |

mod common;

use cadre_crypto::generate_signing_key_pair;
use cadre_protocol::generated::FrameScope;
use common::{harness_with_rest, open_grant, summary};
use std::time::Duration;

/// A device the owner enrols after the connect-time token expired is still found by the poll, and
/// finding it cost exactly one re-authentication.
#[tokio::test]
async fn the_poll_keeps_refreshing_after_the_token_expires() {
    const TTL: Duration = Duration::from_millis(250);
    let desktop = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-token-expiry",
        vec![summary("s-1")],
        |rest| *rest.token_ttl.lock().expect("token ttl mutex") = Some(TTL),
        // Twice the TTL, so the first poll after `start` is guaranteed to find the token expired,
        // and far enough apart that one poll's re-authentication can be counted on its own.
        |options| options.grantee_refresh_interval = Some(TTL * 2),
    )
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let (minted, refused) = (h.rest.verifies(), h.rest.unauthorized());
    assert_eq!(
        refused, 0,
        "nothing was refused while the first token was fresh"
    );

    // Only the poll can find this: nothing is pushed, and the uplink does not reconnect.
    *h.rest
        .owner_second_device
        .lock()
        .expect("owner device mutex") = Some(("d-desktop".to_owned(), desktop.public_key.clone()));

    let recorded = h
        .relay
        .wait_for(
            "a grant for the device enrolled after the token expired",
            |r| {
                r.grants().iter().any(|grant| {
                    grant.grantee_device_id.as_deref() == Some("d-desktop")
                        && grant.scope == FrameScope::Machine
                })
            },
        )
        .await;
    let grant = recorded
        .grants()
        .into_iter()
        .rfind(|grant| grant.grantee_device_id.as_deref() == Some("d-desktop"))
        .expect("the grant just waited for");
    assert!(open_grant(&grant, &desktop.secret_key).is_some());

    assert_eq!(
        (h.rest.verifies() - minted, h.rest.unauthorized() - refused),
        (1, 1),
        "the first poll after expiry: one refusal, one re-authentication, and `/shares` reuses it"
    );
    assert_eq!(h.forwarder.relay_refresh_error(), None);
}

/// A refusal no fresh token fixes is reported -- once in the log, and on `relay_refresh_error` for
/// `daemon.info` -- and costs one re-authentication per request rather than a loop. When the relay
/// accepts the machine again, the error clears and the recovery is logged.
#[tokio::test]
async fn a_persistent_refusal_is_surfaced_once_and_does_not_spin() {
    let h = harness_with_rest(
        "m-token-refused",
        vec![summary("s-1")],
        |_| {},
        |options| options.grantee_refresh_interval = Some(Duration::from_millis(20)),
    )
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    assert_eq!(h.forwarder.relay_refresh_error(), None);

    let minted = h.rest.verifies();
    let owner_calls = h.rest.calls_to("/owner");
    let share_calls = h.rest.calls_to("/shares");
    h.rest
        .refuse_bearer
        .store(true, std::sync::atomic::Ordering::SeqCst);

    common::wait_for_log(&h, "the refresh failure warning", |line| {
        line.contains("warn: could not refresh")
    })
    .await;
    // Many more polls.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let error = h
        .forwarder
        .relay_refresh_error()
        .expect("a persistent failure is reported for daemon.info");
    assert!(error.contains("401"), "{error}");

    let warnings = h
        .logs
        .lock()
        .expect("log mutex")
        .iter()
        .filter(|line| line.contains("could not refresh") || line.contains("still failing"))
        .count();
    assert_eq!(warnings, 1, "rate-limited: one line, not one per poll");

    // Bounded: each refused request costs one retry and one re-authentication, never more.
    let requests =
        (h.rest.calls_to("/owner") - owner_calls) + (h.rest.calls_to("/shares") - share_calls);
    let reauths = h.rest.verifies() - minted;
    assert!(requests >= 8, "the poll kept running ({requests} requests)");
    assert!(
        reauths * 2 <= requests + 2,
        "{reauths} re-authentications for {requests} requests is a spin"
    );

    h.rest
        .refuse_bearer
        .store(false, std::sync::atomic::Ordering::SeqCst);
    common::wait_for_log(&h, "the recovery line", |line| {
        line.contains("grantee refresh recovered")
    })
    .await;
    assert_eq!(h.forwarder.relay_refresh_error(), None);
}
