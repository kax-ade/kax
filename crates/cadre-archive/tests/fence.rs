//! Port of `packages/daemon/src/archive/fence.test.ts`.
//!
//! The counter file's *content* is asserted byte-for-byte (`{"fenceEpoch":N}\n`), not just
//! parsed: this file is read by whichever implementation starts next, so a Rust daemon that
//! wrote a subtly different shape would be invisible until a Node daemon read it back.

use cadre_archive::fence::{
    claim_writer_lease, fence_counter_path, publish_writer_lease, record_observed_epoch,
    revoke_writer_lease, writer_lease_for, ClaimOptions, MAX_FENCE_EPOCH,
};
use cadre_protocol::generated::WriterLease;

fn temp_counter(name: &str) -> ClaimOptions {
    let dir = std::env::temp_dir().join(format!("cadre-fence-{}-{}", std::process::id(), name));
    std::fs::create_dir_all(&dir).expect("temp dir");
    ClaimOptions {
        path: Some(dir.join("fence.json")),
        writer_id: None,
    }
}

fn read(options: &ClaimOptions) -> String {
    std::fs::read_to_string(options.path.as_ref().unwrap()).expect("counter file")
}

#[tokio::test]
async fn starts_at_epoch_one_and_persists_the_bump() {
    let options = temp_counter("start");
    let first = claim_writer_lease(&options).await.expect("claim");
    assert_eq!(first.fence_epoch, 1);
    assert!(first.writer_id.len() > 8, "{}", first.writer_id);
    // The exact bytes the next process will parse.
    assert_eq!(read(&options), "{\"fenceEpoch\":1}\n");
}

#[tokio::test]
async fn bumps_monotonically_with_a_fresh_writer_id() {
    let options = temp_counter("bump");
    let first = claim_writer_lease(&options).await.expect("claim");
    let second = claim_writer_lease(&options).await.expect("claim");
    assert_eq!(second.fence_epoch, 2);
    assert_ne!(second.writer_id, first.writer_id);
    assert_eq!(
        claim_writer_lease(&options)
            .await
            .expect("claim")
            .fence_epoch,
        3
    );
}

#[tokio::test]
async fn treats_a_missing_empty_or_corrupt_counter_as_never_claimed() {
    let options = temp_counter("corrupt");
    let path = options.path.clone().unwrap();
    for content in [
        "{not json",
        "{\"fenceEpoch\":-4}",
        "{\"fenceEpoch\":\"seven\"}",
    ] {
        std::fs::write(&path, content).expect("write");
        assert_eq!(
            claim_writer_lease(&options)
                .await
                .expect("claim")
                .fence_epoch,
            1,
            "for {content}"
        );
    }
    // Fractional counters are not integers in JavaScript's sense either.
    std::fs::write(&path, "{\"fenceEpoch\":1.5}").expect("write");
    assert_eq!(
        claim_writer_lease(&options)
            .await
            .expect("claim")
            .fence_epoch,
        1
    );
}

#[tokio::test]
async fn resolves_the_counter_inside_the_daemon_state_dir() {
    let previous = std::env::var_os("CADRE_CONFIG_DIR");
    let state = std::env::temp_dir().join("cadre-state");
    std::env::set_var("CADRE_CONFIG_DIR", &state);
    let resolved = fence_counter_path();
    match previous {
        Some(value) => std::env::set_var("CADRE_CONFIG_DIR", value),
        None => std::env::remove_var("CADRE_CONFIG_DIR"),
    }
    assert_eq!(resolved, state.join("fence.json"));
}

/// A backup restore can roll this host's counter behind the relay's mark; without catching up,
/// its only host would be fenced on every start forever.
#[tokio::test]
async fn catches_up_to_an_observed_epoch_and_never_rolls_back() {
    let options = temp_counter("catchup");
    claim_writer_lease(&options).await.expect("claim"); // epoch 1
    record_observed_epoch(40, &options).await.expect("record");
    assert_eq!(
        claim_writer_lease(&options)
            .await
            .expect("claim")
            .fence_epoch,
        41
    );
    record_observed_epoch(7, &options).await.expect("record"); // lower: ignored
    record_observed_epoch(-1, &options).await.expect("record");
    assert_eq!(
        claim_writer_lease(&options)
            .await
            .expect("claim")
            .fence_epoch,
        42
    );
}

/// One forwarder per binding, both started without awaiting the other.
#[tokio::test]
async fn serializes_concurrent_claims() {
    let options = temp_counter("concurrent");
    let claims = futures_join3(
        claim_writer_lease(&options),
        claim_writer_lease(&options),
        claim_writer_lease(&options),
    )
    .await;
    let mut epochs: Vec<i64> = claims.iter().map(|lease| lease.fence_epoch).collect();
    epochs.sort_unstable();
    assert_eq!(epochs, vec![1, 2, 3]);
    assert_eq!(read(&options), "{\"fenceEpoch\":3}\n");
}

/// Minting `MAX_FENCE_EPOCH + 1` would fail `UplinkHello` validation and take the whole hello —
/// and with it the session registry — down. Better to run unfenced.
#[tokio::test]
async fn refuses_to_mint_an_epoch_the_protocol_would_reject() {
    let options = temp_counter("exhausted");
    std::fs::write(
        options.path.as_ref().unwrap(),
        format!("{{\"fenceEpoch\":{MAX_FENCE_EPOCH}}}"),
    )
    .expect("write");
    let err = claim_writer_lease(&options).await.expect_err("exhausted");
    assert!(err.to_string().contains("exhausted"), "{err}");
}

/// #755: a failed write must not leave `fence.json.<pid>.tmp` behind. A live `~/.cadre` had eight,
/// one per daemon that had died or errored between `create` and `rename`. The rename is made to
/// fail by putting a non-empty directory where the counter goes -- no platform renames a file over
/// one -- which exercises the error return rather than a crash, the half a drop guard can cover.
#[tokio::test]
async fn a_failed_write_leaves_no_temp_file_behind() {
    let options = temp_counter("failed-rename");
    let path = options.path.clone().unwrap();
    std::fs::create_dir_all(path.join("occupied")).expect("directory in the counter's place");

    claim_writer_lease(&options)
        .await
        .expect_err("renaming over a directory must fail");

    let parent = path.parent().unwrap();
    let debris: Vec<_> = std::fs::read_dir(parent)
        .expect("list")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(debris.is_empty(), "left behind: {debris:?}");
}

#[tokio::test]
async fn publishes_the_lease_per_machine() {
    let lease = WriterLease {
        fence_epoch: 9,
        writer_id: "w".to_owned(),
    };
    assert_eq!(writer_lease_for("fence-test-m-1"), None);
    publish_writer_lease("fence-test-m-1", lease.clone());
    assert_eq!(writer_lease_for("fence-test-m-1"), Some(lease));
    assert_eq!(writer_lease_for("fence-test-m-2"), None);
    // Revoked when the uplink is fenced: the archiver then presents nothing, which the relay
    // refuses on the chunk routes.
    revoke_writer_lease("fence-test-m-1");
    assert_eq!(writer_lease_for("fence-test-m-1"), None);
}

/// `Promise.all` for three futures, without pulling in `futures` for one call site.
async fn futures_join3<T>(
    a: impl std::future::Future<Output = cadre_archive::error::Result<T>>,
    b: impl std::future::Future<Output = cadre_archive::error::Result<T>>,
    c: impl std::future::Future<Output = cadre_archive::error::Result<T>>,
) -> Vec<T> {
    let (a, b, c) = tokio::join!(a, b, c);
    vec![a.expect("claim"), b.expect("claim"), c.expect("claim")]
}
