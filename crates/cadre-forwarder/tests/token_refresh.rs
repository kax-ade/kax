//! The grantee poll outlives the token it was started with.
//!
//! The relay's machine tokens live five minutes and the socket's is replaced only on a reconnect,
//! but the poll re-reads `/machines/{id}/owner` and `/shares` every minute for as long as the uplink
//! stays up. Before the fix it presented the token cached at connect, so once a daemon had been
//! connected longer than the TTL every poll got `401`, and the owner and share list -- which share
//! revocation (#870) and root pinning (#924) rely on -- silently stopped refreshing.
//!
//! These drive the real forwarder against a stub relay that expires its tokens while the uplink
//! stays up -- on the test's command rather than a wall-clock TTL, so the counts asserted are exact
//! however loaded the machine is. The tokens are opaque, so the forwarder cannot schedule a refresh
//! from their claims and the `401` path is what is under test here; the clock-driven path (tokens
//! that expire after N seconds, refreshed before they do) is covered in `rest.rs` under paused time.
//!
//! # Every test here was watched failing first
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `the_poll_keeps_refreshing_after_the_token_expires` | `authorized_get` returns the first `401` without re-authenticating | red |
//! | `the_poll_keeps_refreshing_after_the_token_expires` | `bearer` ignores the cache and mints per call, so `/shares` does not reuse the replacement | red |
//! | `a_persistent_refusal_is_surfaced_once_and_does_not_spin` | the `note_refresh_outcome` call deleted from `refresh_grantees` | red |
//! | `a_persistent_refusal_is_surfaced_once_and_does_not_spin` | `authorized_get` retries a `401` up to five more times | red |

mod common;

use cadre_crypto::generate_signing_key_pair;
use cadre_protocol::generated::FrameScope;
use common::{harness_with_rest, open_grant, summary};
use std::time::Duration;

/// A device the owner enrols after the connect-time token expired is still found by the poll, and
/// the expiry costs **exactly one** re-authentication, however many polls run afterwards: `/shares`
/// and every later poll reuse the replacement.
///
/// The expiry is triggered by the test rather than by a wall-clock TTL, so the counts are exact on
/// a loaded machine too. The clock-driven path is covered in `rest.rs` under paused time.
#[tokio::test]
async fn the_poll_keeps_refreshing_after_the_token_expires() {
    let desktop = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-token-expiry",
        vec![summary("s-1")],
        // Unique, opaque tokens: the forwarder cannot read a lifetime from them, so only the `401`
        // path can replace one.
        |rest| *rest.token_ttl.lock().expect("token ttl mutex") = Some(Duration::from_secs(3600)),
        |options| options.grantee_refresh_interval = Some(Duration::from_millis(25)),
    )
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let baseline = Counts::of(&h);

    // Only the poll can find this: nothing is pushed, and the uplink does not reconnect.
    *h.rest
        .owner_second_device
        .lock()
        .expect("owner device mutex") = Some(("d-desktop".to_owned(), desktop.public_key.clone()));
    // The connect-time token (and every other) expires while the uplink stays up.
    h.rest.expire_tokens();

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

    // Several more polls after the one that recovered.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while Counts::of(&h).since(&baseline).shares < 4 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the poll stopped running: {:?}",
            Counts::of(&h).since(&baseline)
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let d = Counts::of(&h).since(&baseline);
    assert_eq!(
        (d.unauthorized, d.verifies),
        (1, 1),
        "one refusal and one re-authentication for one expiry, across every poll: {d:?}"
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

    let baseline = Counts::of(&h);
    h.rest
        .refuse_bearer
        .store(true, std::sync::atomic::Ordering::SeqCst);

    common::wait_for_log(&h, "the refresh failure warning", |line| {
        line.contains("warn: could not refresh")
    })
    .await;
    // Many more polls -- counted rather than slept for, so a loaded machine only makes this slower.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while {
        let d = Counts::of(&h).since(&baseline);
        d.owner + d.shares < 12
    } {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the poll stopped running"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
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
    let d = Counts::of(&h).since(&baseline);
    let (requests, reauths) = (d.owner + d.shares, d.verifies);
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

/// The stub's counters, for comparing across an interval.
#[derive(Debug)]
struct Counts {
    verifies: usize,
    unauthorized: usize,
    owner: usize,
    shares: usize,
}

impl Counts {
    fn of(h: &common::Harness) -> Self {
        Self {
            verifies: h.rest.verifies(),
            unauthorized: h.rest.unauthorized(),
            owner: h.rest.calls_to("/owner"),
            shares: h.rest.calls_to("/shares"),
        }
    }

    fn since(&self, earlier: &Self) -> Self {
        Self {
            verifies: self.verifies - earlier.verifies,
            unauthorized: self.unauthorized - earlier.unauthorized,
            owner: self.owner - earlier.owner,
            shares: self.shares - earlier.shares,
        }
    }
}
