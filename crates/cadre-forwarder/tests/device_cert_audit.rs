//! The owner-device audit: what a daemon says about the keys the relay hands it.
//!
//! Warn-only today, so what is worth asserting is *what it says*, not what it stops. The audit is a
//! pure function precisely so these can be written without standing up a relay — a method that
//! logged directly would have left the one interesting property untested.

use cadre_crypto::{b64_encode, generate_signing_key_pair, sign_detached};
use cadre_forwarder::device_cert::{audit_owner_devices, canonical_cert_json};
use cadre_protocol::generated::{DeviceCertBody, DeviceKey, MachineOwnerResponse};

fn owner(upk: Option<&str>, devices: Vec<DeviceKey>) -> MachineOwnerResponse {
    MachineOwnerResponse {
        user_id: "u-1".into(),
        public_key: devices
            .first()
            .map_or_else(String::new, |d| d.public_key.clone()),
        devices: Some(devices),
        display_name: "Owner".into(),
        upk: upk.map(str::to_owned),
    }
}

fn uncertified(id: &str, key: &str) -> DeviceKey {
    DeviceKey {
        device_id: Some(id.to_owned()),
        public_key: key.to_owned(),
        cert: None,
        sig: None,
    }
}

/// **The signal a pin exists to produce.** An account's root is immutable, so a relay reporting a
/// different one is either serving another account's root or has been told to.
#[test]
fn reports_a_root_that_is_not_the_pinned_one() {
    let pinned = generate_signing_key_pair();
    let substituted = generate_signing_key_pair();

    let lines = audit_owner_devices(
        Some(&pinned.public_key),
        "m-1",
        &owner(Some(&substituted.public_key), vec![]),
    );

    assert!(
        lines
            .iter()
            .any(|line| line.contains("not the one this machine pinned")),
        "expected the pin mismatch to be reported, got {lines:?}"
    );
}

/// Today's ordinary state. It must be visible rather than silent -- and must not read as an attack,
/// because no backfill was ever possible.
#[test]
fn reports_an_uncertified_device_without_refusing_it() {
    let root = generate_signing_key_pair();

    let lines = audit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(Some(&root.public_key), vec![uncertified("d-1", "k-1")]),
    );

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("no certificate"), "{}", lines[0]);
    assert!(lines[0].contains("sealing to it anyway"), "{}", lines[0]);
}

/// A properly certified device is not worth a line. Without this the audit would say something
/// about every device on every poll, which is how a real signal gets filtered out by whoever reads
/// the log.
#[test]
fn says_nothing_about_a_certified_device() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let cert = DeviceCertBody {
        user_id: "u-1".into(),
        device_id: "d-1".into(),
        device_public_key: device.public_key.clone(),
        upk: root.public_key.clone(),
        issued_at: "2026-09-08T12:00:00.000Z".into(),
    };
    let sig = sign_detached(
        &b64_encode(canonical_cert_json(&cert).as_bytes()),
        &root.secret_key,
    )
    .expect("sign");

    let certified = DeviceKey {
        device_id: Some("d-1".to_owned()),
        public_key: device.public_key.clone(),
        cert: Some(cert),
        sig: Some(sig),
    };
    let lines = audit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(Some(&root.public_key), vec![certified]),
    );

    assert!(lines.is_empty(), "{lines:?}");
}

/// With nothing pinned the audit still runs against the relay's claim: "this certificate is for
/// another device" is meaningful even from a source that chose the root. Only the *pin mismatch*
/// line is unavailable, because there is nothing to mismatch against.
#[test]
fn audits_against_the_relays_claim_when_nothing_is_pinned() {
    let root = generate_signing_key_pair();

    let lines = audit_owner_devices(
        None,
        "m-1",
        &owner(Some(&root.public_key), vec![uncertified("d-1", "k-1")]),
    );

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("no certificate"), "{}", lines[0]);
}

/// No pin and no reported root is an account with no recovery key at all. There is nothing to
/// verify against, and inventing a verdict would report every device as broken for a reason that is
/// not about the devices.
#[test]
fn says_nothing_when_there_is_no_root_at_all() {
    let lines = audit_owner_devices(None, "m-1", &owner(None, vec![uncertified("d-1", "k-1")]));
    assert!(lines.is_empty(), "{lines:?}");
}

/// Key material never reaches a log line, whatever the verdict.
#[test]
fn never_logs_key_material() {
    let pinned = generate_signing_key_pair();
    let substituted = generate_signing_key_pair();

    let lines = audit_owner_devices(
        Some(&pinned.public_key),
        "m-1",
        &owner(
            Some(&substituted.public_key),
            vec![uncertified("d-1", "secret-looking-key")],
        ),
    );

    assert!(!lines.is_empty(), "the mismatch should have been reported");
    for line in &lines {
        assert!(!line.contains(&pinned.public_key), "{line}");
        assert!(!line.contains(&substituted.public_key), "{line}");
        assert!(!line.contains("secret-looking-key"), "{line}");
    }
}

/// A pinned machine seeing **no** reported root is a change worth hearing about: the relay only
/// ever had a pin to give because it served one, so silence now is a regression or a withholding.
///
/// The first version required both values to be non-empty and so said nothing here -- a false
/// negative in the one direction a pin exists to cover. Raised in review.
#[test]
fn reports_a_relay_that_has_stopped_serving_a_root() {
    let pinned = generate_signing_key_pair();

    let lines = audit_owner_devices(Some(&pinned.public_key), "m-1", &owner(None, vec![]));

    assert!(
        lines
            .iter()
            .any(|line| line.contains("reports no owner root")),
        "{lines:?}"
    );
}

/// A control character in a relay-supplied device id must not reach a log line intact: a newline
/// there forges a line, and an escape sequence corrupts whatever reads the output.
#[test]
fn neutralises_control_characters_in_a_device_id() {
    let root = generate_signing_key_pair();

    let lines = audit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(
            Some(&root.public_key),
            vec![uncertified("d-1\nrelay: forged line", "k-1")],
        ),
    );

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(!lines[0].contains('\n'), "{}", lines[0]);
    // The id is still recognisable -- the point is to neutralise it, not to discard the one part of
    // the message that says which row to look at.
    assert!(lines[0].contains("d-1"), "{}", lines[0]);
}
