//! Verifying device certificates, including one the **TypeScript** issuer produced.
//!
//! # Why a frozen cross-language vector is here and not just round-trip tests
//!
//! Rust does not issue certificates -- only a device holding the account root does, and that is the
//! desktop client. So a suite that signed with Rust and verified with Rust would prove the two
//! halves of *this* file agree, which is not the question. The question is whether this verifier
//! accepts what `packages/client/src/crypto/device-cert.ts` produces, and the only way to ask it
//! without running Node is to freeze one of its outputs.
//!
//! The vector below was produced by that module and is **not editable from this side**. If it
//! stops verifying, the canonical form has diverged -- member order, JSON escaping, or the base64
//! transport around the signed bytes -- and the fix is in whichever side moved, never here.

use cadre_crypto::{b64_encode, generate_signing_key_pair, sign_detached};
use cadre_forwarder::device_cert::{canonical_cert_json, verify_device_cert, CertVerdict};
use cadre_protocol::generated::DeviceCertBody;

/// A certificate emitted by the TypeScript issuer, frozen.
///
/// Generated with `issueDeviceCert(root.secretKey, body)` for the fixed keypair below; the account
/// root's public half is `ROOT_UPK`.
const TS_ROOT_UPK: &str = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
const TS_SIG: &str =
    "hwFVv9H7z20CBcXD2Xq2MqtT47pA4fwCCDTHZQ9Mrs45w+3eK2yXv5dqOPmwPBgi/c0JOp9+7xjPYQe7GcQjCQ==";
const TS_DEVICE_PK: &str = "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=";

fn body() -> DeviceCertBody {
    DeviceCertBody {
        user_id: "u-1".into(),
        device_id: "d-1".into(),
        device_public_key: TS_DEVICE_PK.into(),
        upk: TS_ROOT_UPK.into(),
        issued_at: "2026-09-08T12:00:00.000Z".into(),
    }
}

/// Sign with the **real** canonical function, never a copy of it.
///
/// A copy is how the two drift: these round-trip tests would keep passing while the verifier and
/// the issuer disagreed about the bytes. The format is fenced by the frozen vector above; these are
/// about the verification *logic*.
fn sign_with(root_secret: &str, cert: &DeviceCertBody) -> String {
    sign_detached(
        &b64_encode(canonical_cert_json(cert).as_bytes()),
        root_secret,
    )
    .expect("sign")
}

/// **The cross-language fence.** This certificate was signed by the TypeScript issuer, and nothing
/// in this crate can produce it.
///
/// It is the only test here that proves the two canonical forms agree. Everything below signs with
/// Rust and verifies with Rust, which would keep passing if both sides drifted together -- member
/// order, JSON escaping, or the base64 transport around the signed bytes. A failure here means one
/// language moved, and the fix belongs in whichever one did, never in this fixture.
#[test]
fn accepts_a_certificate_the_typescript_issuer_produced() {
    let verdict = verify_device_cert(
        TS_ROOT_UPK,
        "u-1",
        Some("d-1"),
        TS_DEVICE_PK,
        Some(&body()),
        Some(TS_SIG),
    );
    assert_eq!(
        verdict,
        CertVerdict::Ok,
        "the Rust verifier no longer accepts what the TypeScript issuer signs; the canonical form \
         has diverged -- do not edit this vector, fix the side that moved"
    );
}

#[test]
fn accepts_a_certificate_the_pinned_root_issued() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    cert.upk = root.public_key.clone();
    let sig = sign_with(&root.secret_key, &cert);

    let verdict = verify_device_cert(
        &root.public_key,
        "u-1",
        Some("d-1"),
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::Ok);
}

/// Absent is **uncertified, not invalid**. Every device enrolled before certificates existed has
/// none, and a daemon treating absent as invalid would stop sealing to the whole fleet on upgrade.
#[test]
fn reports_an_absent_certificate_as_uncertified() {
    let root = generate_signing_key_pair();
    let verdict = verify_device_cert(&root.public_key, "u-1", Some("d-1"), "pk", None, None);
    assert_eq!(verdict, CertVerdict::NoCert);
    assert!(!verdict.accepted());
}

/// **The substitution the mechanism exists to stop**: a genuine certificate served beside a key of
/// the relay's choosing.
#[test]
fn refuses_a_certificate_served_beside_another_key() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let impostor = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    cert.upk = root.public_key.clone();
    let sig = sign_with(&root.secret_key, &cert);

    let verdict = verify_device_cert(
        &root.public_key,
        "u-1",
        Some("d-1"),
        &impostor.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::WrongDevice);
}

/// The mirror image: the right key re-filed under another device row.
#[test]
fn refuses_a_certificate_refiled_under_another_device() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    cert.upk = root.public_key.clone();
    let sig = sign_with(&root.secret_key, &cert);

    let verdict = verify_device_cert(
        &root.public_key,
        "u-1",
        Some("d-2"),
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::WrongDevice);
}

/// Signing `userId` binds it to the signature; it takes a *comparison* to bind the certificate to
/// the account being verified. Reachable when two accounts share a root.
#[test]
fn refuses_a_certificate_issued_for_another_account() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.user_id = "u-other".into();
    cert.device_public_key = device.public_key.clone();
    cert.upk = root.public_key.clone();
    let sig = sign_with(&root.secret_key, &cert);

    let verdict = verify_device_cert(
        &root.public_key,
        "u-1",
        Some("d-1"),
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::WrongAccount);
}

/// A superseded root generation, reported as that rather than as a bad signature -- the two need
/// different responses, and one would otherwise hide in the other's noise.
#[test]
fn names_a_superseded_root_rather_than_a_bad_signature() {
    let pinned = generate_signing_key_pair();
    let other = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    cert.upk = other.public_key.clone();
    let sig = sign_with(&other.secret_key, &cert);

    let verdict = verify_device_cert(
        &pinned.public_key,
        "u-1",
        Some("d-1"),
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::WrongRoot);
}

/// A signature from something that is not the pinned root, while claiming to be it.
#[test]
fn refuses_a_signature_the_pinned_root_did_not_make() {
    let pinned = generate_signing_key_pair();
    let impostor = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    // Names the real root, so `WrongRoot` passes and the signature is what has to catch it.
    cert.upk = pinned.public_key.clone();
    let sig = sign_with(&impostor.secret_key, &cert);

    let verdict = verify_device_cert(
        &pinned.public_key,
        "u-1",
        Some("d-1"),
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::BadSignature);
}

/// The signature covers the whole body. Tested on `issuedAt` because it is the only member with no
/// explicit comparison behind it, so it is what shows the signature itself is load-bearing.
#[test]
fn refuses_a_body_edited_after_signing() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    cert.upk = root.public_key.clone();
    let sig = sign_with(&root.secret_key, &cert);

    cert.issued_at = "2020-01-01T00:00:00.000Z".into();
    let verdict = verify_device_cert(
        &root.public_key,
        "u-1",
        Some("d-1"),
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::BadSignature);
}

/// A listing that omits the id must not fail for that reason alone: `DeviceKey.deviceId` is
/// optional on the wire, and the account said nothing wrong.
#[test]
fn accepts_a_certificate_when_the_listing_carries_no_device_id() {
    let root = generate_signing_key_pair();
    let device = generate_signing_key_pair();
    let mut cert = body();
    cert.device_public_key = device.public_key.clone();
    cert.upk = root.public_key.clone();
    let sig = sign_with(&root.secret_key, &cert);

    let verdict = verify_device_cert(
        &root.public_key,
        "u-1",
        None,
        &device.public_key,
        Some(&cert),
        Some(&sig),
    );
    assert_eq!(verdict, CertVerdict::Ok);
}
