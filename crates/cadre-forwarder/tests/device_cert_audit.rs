//! Which owner device keys a daemon will seal to, and what it says about the rest.
//!
//! The decision is a pure function precisely so these can be written without standing up a relay —
//! a method that logged and filtered inline would have left the one interesting property untested.
//!
//! The rule under test, stated once:
//!
//! - a certificate that is present and **wrong** is always refused;
//! - a **missing** one is refused when this machine is *strict*, which it is if it pinned an owner
//!   root at enrolment, or if some device in the same answer is validly certified.
//!
//! The two clauses of "strict" are tested separately and each case says which one it is exercising.
//! That is not pedantry: an independent review showed the peer clause is defeatable on its own -- it
//! is read off the relay's answer, so a relay omits the certified rows and it never binds -- and a
//! case that pinned *and* had a certified peer would have passed either way while proving neither.
//! See `admit_owner_devices` for why refusal is conditional rather than absolute.

use cadre_crypto::{b64_encode, generate_signing_key_pair, sign_detached, SigningKeyPairB64};
use cadre_forwarder::device_cert::{admit_owner_devices, canonical_cert_json};
use cadre_protocol::generated::{DeviceCertBody, DeviceKey, MachineOwnerResponse};

fn owner(upk: Option<&str>, devices: Vec<DeviceKey>) -> MachineOwnerResponse {
    MachineOwnerResponse {
        relay_grantee: None,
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

/// A device key with a genuine certificate from `root`.
fn certified(root: &SigningKeyPairB64, id: &str) -> DeviceKey {
    let device = generate_signing_key_pair();
    let cert = DeviceCertBody {
        user_id: "u-1".into(),
        device_id: id.into(),
        device_public_key: device.public_key.clone(),
        upk: root.public_key.clone(),
        issued_at: "2026-09-08T12:00:00.000Z".into(),
    };
    let sig = sign_detached(
        &b64_encode(canonical_cert_json(&cert).as_bytes()),
        &root.secret_key,
    )
    .expect("sign");
    DeviceKey {
        device_id: Some(id.to_owned()),
        public_key: device.public_key,
        cert: Some(cert),
        sig: Some(sig),
    }
}

fn admitted_ids(owner: &MachineOwnerResponse) -> Vec<String> {
    owner
        .devices
        .iter()
        .flatten()
        .map(|d| d.device_id.clone().unwrap_or_default())
        .collect()
}

/// **The signal a pin exists to produce.** An account's root is immutable, so a relay reporting a
/// different one is either serving another account's root or has been told to.
#[test]
fn reports_a_root_that_is_not_the_pinned_one() {
    let pinned = generate_signing_key_pair();
    let substituted = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&pinned.public_key),
        "m-1",
        &owner(Some(&substituted.public_key), vec![]),
    );

    assert!(
        admission
            .lines
            .iter()
            .any(|line| line.contains("not the one this machine pinned")),
        "expected the pin mismatch to be reported, got {:?}",
        admission.lines
    );
}

/// The whole fleet on the day certificates shipped, on a machine enrolled before them. Nothing is
/// refused, because "no certificate" carries no signal while it describes every device -- and no
/// backfill was ever possible.
///
/// **Unpinned deliberately.** A pin means the machine was enrolled by a certificate-era build, and
/// that is exactly the signal that makes it strict -- see the case below.
#[test]
fn seals_to_an_uncertified_device_on_an_unpinned_machine() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        None,
        "m-1",
        &owner(Some(&root.public_key), vec![uncertified("d-1", "k-1")]),
    );

    assert_eq!(admitted_ids(&admission.owner), vec!["d-1"]);
    assert_eq!(admission.lines.len(), 1, "{:?}", admission.lines);
    assert!(
        admission.lines[0].contains("no certificate"),
        "{}",
        admission.lines[0]
    );
    assert!(
        admission.lines[0].contains("sealing to it anyway"),
        "{}",
        admission.lines[0]
    );
}

/// **The flip.** Once the account has a certified device, an uncertified one beside it is either a
/// machine that has not signed in on a current build or a row the relay inserted -- and the
/// approval handshake is what admits the first case, so refusing is now the right default.
#[test]
fn refuses_an_uncertified_device_once_another_is_certified() {
    let root = generate_signing_key_pair();

    // Unpinned, so the certified peer is the *only* thing that can make this strict -- pinned, the
    // case would pass on the pin alone and say nothing about the clause it names.
    let admission = admit_owner_devices(
        None,
        "m-1",
        &owner(
            Some(&root.public_key),
            vec![certified(&root, "d-1"), uncertified("d-2", "k-2")],
        ),
    );

    assert_eq!(admitted_ids(&admission.owner), vec!["d-1"]);
    assert!(
        admission
            .lines
            .iter()
            .any(|line| line.contains("refusing to seal") && line.contains("d-2")),
        "{:?}",
        admission.lines
    );
}

/// A properly certified device is not worth a line. Without this the log would say something about
/// every device on every poll, which is how a real signal gets filtered out by whoever reads it.
#[test]
fn says_nothing_about_a_certified_device() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(Some(&root.public_key), vec![certified(&root, "d-1")]),
    );

    assert_eq!(admitted_ids(&admission.owner), vec!["d-1"]);
    assert!(admission.lines.is_empty(), "{:?}", admission.lines);
}

/// A certificate that is present and wrong is refused whatever else the account looks like -- there
/// is no migration story for a signature that does not verify, so no reason to wait for a peer.
#[test]
fn refuses_a_wrongly_certified_device_even_with_no_certified_peer() {
    let root = generate_signing_key_pair();
    let other = generate_signing_key_pair();
    // A genuine certificate from a *different* root: the substitution a pin exists to catch.
    let mut foreign = certified(&other, "d-1");
    foreign.public_key = "k-1".into();

    // Unpinned and with no certified peer, so nothing here is strict: a present-and-wrong
    // certificate is refused on its own terms, which is what this case is for.
    let admission = admit_owner_devices(None, "m-1", &owner(Some(&root.public_key), vec![foreign]));

    assert!(
        admitted_ids(&admission.owner).is_empty(),
        "{:?}",
        admitted_ids(&admission.owner)
    );
    assert!(
        admission
            .lines
            .iter()
            .any(|line| line.contains("refusing to seal")),
        "{:?}",
        admission.lines
    );
}

/// Refusing **every** device has to mean sealing to nobody, and `grants::devices_of` takes the
/// legacy single-key fallback on an empty list as well as an absent one. So `public_key` is cleared
/// too, which is the shape that fallback's own reasoning accounts for: an empty key, refused by
/// `seal_key_to`. Without this the total refusal would seal to the very key it just rejected.
#[test]
fn clears_the_legacy_key_when_every_device_is_refused() {
    let root = generate_signing_key_pair();
    let other = generate_signing_key_pair();
    let mut foreign = certified(&other, "d-1");
    foreign.public_key = "k-1".into();

    let admission = admit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(Some(&root.public_key), vec![foreign]),
    );

    assert!(admission.owner.public_key.is_empty());
}

fn unenumerated(upk: &str) -> MachineOwnerResponse {
    MachineOwnerResponse {
        relay_grantee: None,
        user_id: "u-1".into(),
        public_key: "legacy-key".into(),
        devices: None,
        display_name: "Owner".into(),
        upk: Some(upk.to_owned()),
    }
}

/// A relay too old to enumerate devices sends `None`, and on an **unpinned** machine that must pass
/// through untouched: `devices_of` reads it as "use the legacy `publicKey`", so replacing it with an
/// empty list would not filter the set -- it would drop the owner's only key.
#[test]
fn leaves_an_unenumerated_device_list_alone_when_nothing_is_pinned() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(None, "m-1", &unenumerated(&root.public_key));

    assert!(admission.owner.devices.is_none());
    assert_eq!(admission.owner.public_key, "legacy-key");
}

/// **The one-field bypass, closed.** Raised in review: `devices: None` skipped every check below it
/// and handed `devices_of` a relay-chosen `publicKey` with no certificate near it -- the most
/// convenient shape for a hostile relay to send. On a machine that pinned a root, an answer with no
/// device list is a downgrade from what that relay already served, and is refused as one.
#[test]
fn refuses_an_unenumerated_device_list_on_a_pinned_machine() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &unenumerated(&root.public_key),
    );

    // Both halves, because either alone leaves the fallback reachable: an empty list takes the same
    // legacy path as an absent one, so the key has to be cleared with it.
    assert_eq!(admission.owner.devices, Some(Vec::new()));
    assert!(admission.owner.public_key.is_empty());
    assert!(
        admission
            .lines
            .iter()
            .any(|line| line.contains("no owner device list")),
        "{:?}",
        admission.lines
    );
}

/// **The downgrade-by-omission attack, closed.** Also raised in review, and it defeated the first
/// version of this rule outright: `any_certified` is read off the relay's own answer, so a relay
/// that wanted uncertified keys admitted simply left the certified rows out. The pin cannot be
/// omitted that way -- it is local -- so a pinned machine refuses a missing certificate whatever
/// the answer looks like.
#[test]
fn refuses_an_uncertified_device_on_a_pinned_machine_with_no_certified_peer() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(Some(&root.public_key), vec![uncertified("d-1", "k-1")]),
    );

    assert!(admitted_ids(&admission.owner).is_empty());
    assert!(admission.owner.public_key.is_empty());
    assert!(
        admission
            .lines
            .iter()
            .any(|line| line.contains("refusing to seal")),
        "{:?}",
        admission.lines
    );
}

/// An empty enumerated list must not fall back to the legacy key either. Raised in review: the
/// clearing was guarded by `!devices.is_empty()`, so `Some([])` beside a relay-chosen `publicKey`
/// went straight through `devices_of`'s empty-list fallback and got sealed to.
#[test]
fn clears_the_legacy_key_for_an_empty_enumerated_list() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &MachineOwnerResponse {
            relay_grantee: None,
            user_id: "u-1".into(),
            public_key: "relay-chosen-key".into(),
            devices: Some(Vec::new()),
            display_name: "Owner".into(),
            upk: Some(root.public_key.clone()),
        },
    );

    assert!(admission.owner.public_key.is_empty());
}

/// With nothing pinned the checks still run against the relay's claim: "this certificate is for
/// another device" is meaningful even from a source that chose the root. Only the *pin mismatch*
/// line is unavailable, because there is nothing to mismatch against.
#[test]
fn checks_against_the_relays_claim_when_nothing_is_pinned() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        None,
        "m-1",
        &owner(
            Some(&root.public_key),
            vec![certified(&root, "d-1"), uncertified("d-2", "k-2")],
        ),
    );

    assert_eq!(admitted_ids(&admission.owner), vec!["d-1"]);
}

/// No pin and no reported root is an account with no recovery key at all. There is nothing to
/// verify against, so nothing may be refused -- inventing a verdict would strand every device for a
/// reason that is not about the devices.
#[test]
fn admits_everything_when_there_is_no_root_at_all() {
    let admission = admit_owner_devices(None, "m-1", &owner(None, vec![uncertified("d-1", "k-1")]));

    assert_eq!(admitted_ids(&admission.owner), vec!["d-1"]);
    assert!(admission.lines.is_empty(), "{:?}", admission.lines);
}

/// Key material never reaches a log line, whatever the verdict.
#[test]
fn never_logs_key_material() {
    let pinned = generate_signing_key_pair();
    let substituted = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&pinned.public_key),
        "m-1",
        &owner(
            Some(&substituted.public_key),
            vec![uncertified("d-1", "secret-looking-key")],
        ),
    );

    assert!(
        !admission.lines.is_empty(),
        "the mismatch should have been reported"
    );
    for line in &admission.lines {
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

    let admission = admit_owner_devices(Some(&pinned.public_key), "m-1", &owner(None, vec![]));

    assert!(
        admission
            .lines
            .iter()
            .any(|line| line.contains("reports no owner root")),
        "{:?}",
        admission.lines
    );
}

/// A control character in a relay-supplied device id must not reach a log line intact: a newline
/// there forges a line, and an escape sequence corrupts whatever reads the output.
#[test]
fn neutralises_control_characters_in_a_device_id() {
    let root = generate_signing_key_pair();

    let admission = admit_owner_devices(
        Some(&root.public_key),
        "m-1",
        &owner(
            Some(&root.public_key),
            vec![uncertified("d-1\nrelay: forged line", "k-1")],
        ),
    );

    assert_eq!(admission.lines.len(), 1, "{:?}", admission.lines);
    assert!(!admission.lines[0].contains('\n'), "{}", admission.lines[0]);
    // The id is still recognisable -- the point is to neutralise it, not to discard the one part of
    // the message that says which row to look at.
    assert!(admission.lines[0].contains("d-1"), "{}", admission.lines[0]);
}

/// A **first-use** pin is not strict until the account has shown a certified device (issue #924).
/// Pinning a legacy binding's owner root must not become the outage `admit_owner_devices` warns
/// about: an account whose devices all predate certificates keeps being sealed to.
#[test]
fn a_first_use_pin_that_is_not_yet_strict_admits_an_uncertified_device() {
    use cadre_forwarder::device_cert::{admit_owner_devices_pinned, PinnedRoot};
    let root = generate_signing_key_pair();
    let pin = PinnedRoot {
        root: root.public_key.clone(),
        strict: false,
    };

    let admission = admit_owner_devices_pinned(
        Some(&pin),
        "m-1",
        &owner(Some(&root.public_key), vec![uncertified("d-1", "k-1")]),
    );

    assert_eq!(admitted_ids(&admission.owner), vec!["d-1"]);
    assert!(!admission.certified_against_pin);
    assert!(admission.alerts.is_empty(), "{:?}", admission.alerts);
}

/// ...and it still refuses a device certified by a root other than the pinned one, which is the
/// half of the pin that holds from the first moment.
#[test]
fn a_first_use_pin_refuses_a_substituted_root_even_before_it_is_strict() {
    use cadre_forwarder::device_cert::{admit_owner_devices_pinned, PinnedRoot};
    let root = generate_signing_key_pair();
    let substitute = generate_signing_key_pair();
    let pin = PinnedRoot {
        root: root.public_key.clone(),
        strict: false,
    };

    let admission = admit_owner_devices_pinned(
        Some(&pin),
        "m-1",
        &owner(
            Some(&substitute.public_key),
            vec![certified(&substitute, "d-1")],
        ),
    );

    assert!(admitted_ids(&admission.owner).is_empty());
    assert!(admission.owner.public_key.is_empty());
    assert!(
        admission
            .alerts
            .iter()
            .any(|line| line.contains("not the one this machine pinned")),
        "{:?}",
        admission.alerts
    );
}
