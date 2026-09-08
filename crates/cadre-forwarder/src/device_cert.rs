//! Verifying the account root's signature over a device key.
//!
//! # What this is for
//!
//! [`crate::grants`] seals a scope key to every device the relay lists as the owner's. So the
//! answer to *whose device is this* came from the relay alone, and a relay that inserted a row into
//! its own device table would be sealed the session key — to a key it holds. Nothing else in the
//! protocol contradicted it.
//!
//! A certificate makes the account answer instead. The signature is made by the user's root, whose
//! public half is `User.recoveryPublicKey` and whose secret half no server receives, so a relay can
//! store and serve certificates and cannot forge one.
//!
//! # This is a twin of `packages/client/src/crypto/device-cert.ts`
//!
//! The client issues; this verifies. The two must agree byte for byte about what was signed, so the
//! canonical form is written out here member by member exactly as it is there, in the order
//! `DeviceCertBody` declares — and neither side serialises a certificate any other way.
//!
//! Two things beyond member order that a Rust implementation has to get right, and both are silent
//! when wrong:
//!
//! - The signed message is the **UTF-8 bytes of that JSON**. `verify_detached` takes its message
//!   base64-encoded and decodes before verifying, so the base64 here is that function's transport
//!   and not part of the format.
//! - `serde_json` does not HTML-escape, which matches `JSON.stringify`. (Go's `encoding/json` does
//!   by default, which is the trap a Go verifier would hit.) The members this body carries — two
//!   cuids, two base64 keys and an ISO-8601 timestamp — contain no character the encoders disagree
//!   about, so the agreement holds today and would need re-checking the moment a free-text member
//!   is added.

use cadre_crypto::{b64_encode, verify_detached};
use cadre_protocol::generated::{DeviceCertBody, MachineOwnerResponse};

/// Why a device key was or was not accepted.
///
/// Distinct reasons rather than a boolean, because a daemon logs these and the responses differ. A
/// certificate naming a different root is an account whose root was reset — expected, and fixed by
/// re-enrolling this machine — while a bad signature is corruption or a forgery attempt. Collapsing
/// them would bury the second in the noise of the first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CertVerdict {
    /// Signed by the pinned root, for this account, this device and this key.
    Ok,
    /// No certificate at all. **Not invalid**: every device enrolled before certificates existed
    /// has none, and no backfill is possible because only a device holding the root can sign one.
    /// Refused only once the account has some other certified device — see [`admit_owner_devices`].
    NoCert,
    /// Issued for a different account. Only reachable when two accounts share a root, which is why
    /// signing `userId` is not enough on its own — it takes this comparison.
    WrongAccount,
    /// Issued under a different root generation than the one this daemon pinned.
    WrongRoot,
    /// A genuine certificate served beside the wrong key or under the wrong device id.
    WrongDevice,
    /// The pinned root did not make this signature.
    BadSignature,
}

impl CertVerdict {
    /// Whether this key may be sealed to under a strict policy.
    #[must_use]
    pub fn accepted(self) -> bool {
        matches!(self, Self::Ok)
    }

    /// A short reason for a log line. Never includes key material.
    #[must_use]
    pub fn reason(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::NoCert => "no certificate",
            Self::WrongAccount => "issued for a different account",
            Self::WrongRoot => "issued under a different account root",
            Self::WrongDevice => "issued for a different device",
            Self::BadSignature => "signature does not verify against the pinned root",
        }
    }
}

/// The exact bytes a certificate's signature covers.
///
/// # Assembled by hand, and `serde_json::json!` is specifically wrong here
///
/// The first version of this used `json!{...}`, and the cross-language vector caught it on the
/// first run. `serde_json::Value`'s object is a `BTreeMap` unless the `preserve_order` feature is
/// on, so `json!` emits members **alphabetically** — `deviceId, devicePublicKey, issuedAt, upk,
/// userId` — while `JSON.stringify` over an object literal emits them in insertion order. Two
/// different byte sequences for one logical certificate, and the only symptom is that every
/// signature the client produces fails to verify, which reads as a bad key.
///
/// So the members are concatenated in `DeviceCertBody`'s declaration order, and only the *values*
/// go through `serde_json` — which is what escapes them, identically to `JSON.stringify`, without
/// being able to reorder anything.
///
/// Public so the tests can sign with **this** function rather than a copy of it. A copy is how the
/// two drift: the round-trip tests would keep passing while the real verifier and the real issuer
/// disagreed, which is precisely the failure the frozen TypeScript vector exists to catch.
#[must_use]
pub fn canonical_cert_json(body: &DeviceCertBody) -> String {
    // `to_string` on a `&str` cannot fail, so the fallback is unreachable; it is written rather
    // than unwrapped because a panic in a verifier is a worse failure than a refused certificate.
    let quote = |value: &str| serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned());
    format!(
        r#"{{"userId":{},"deviceId":{},"devicePublicKey":{},"upk":{},"issuedAt":{}}}"#,
        quote(&body.user_id),
        quote(&body.device_id),
        quote(&body.device_public_key),
        quote(&body.upk),
        quote(&body.issued_at),
    )
}

/// A relay-supplied string, made safe to put in a log line.
///
/// Device ids come from the relay, so a hostile or broken one can put a newline, a carriage return
/// or a terminal escape in the middle of what a daemon writes to its log -- forging a line, or
/// corrupting whatever parses the output. Raised in review. Control characters are replaced rather
/// than the value dropped, because the id is the useful part of the message and a mangled one still
/// tells an operator which row to look at.
///
/// Truncated too: an id is a cuid, so anything materially longer is not an id and there is no
/// reason to let the relay decide how much of a log line it gets.
fn loggable(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .take(64)
        .map(|c| if c.is_control() { '\u{fffd}' } else { c })
        .collect();
    cleaned
}

/// The owner's device set, with the keys this machine will not seal to removed.
///
/// [`OwnerAdmission::owner`] is the directory answer to hand on to the grantee map; `lines` is what
/// to write to the log. One function rather than an audit beside a filter, because two of those
/// drift: a report that says "refused" while the filter still seals is worse than either.
#[derive(Debug, Clone)]
pub struct OwnerAdmission {
    /// The directory answer with refused devices dropped. Otherwise the input, unchanged.
    pub owner: MachineOwnerResponse,
    /// What to log about it. Never includes key material — an id and a reason are the whole line.
    pub lines: Vec<String>,
}

/// Decide which of an owner's device keys may be sealed to, and what to say about the rest.
///
/// # A pure function, returning lines rather than emitting them
///
/// The alternative was a method on the forwarder that logged directly, and it would have been
/// untestable without standing up a relay — so the one thing worth asserting (that this reaches the
/// right verdict about a given directory answer) would have gone uncovered. This takes the inputs
/// and answers with the output; the forwarder's only job is to act on what comes back.
///
/// # When an uncertified key is refused, and why it is not simply always
///
/// Every device enrolled before certificates existed has none, and **no backfill is possible** —
/// only a device holding the account root can sign one. So a daemon that refused every uncertified
/// key would, on the day this ships, stop sealing to every device on every account at once. That is
/// not a security posture, it is an outage.
///
/// The rule instead: a certificate that is *present and wrong* is always refused, and a **missing**
/// one is refused only once some other device in the same answer verified. The reasoning is that
/// "no certificate" carries no signal while it describes the whole fleet — it is the normal state,
/// and a relay inserting a row would look exactly like the eleven honest machines beside it. Once
/// one device is validly certified, that account has demonstrably adopted certificates, and an
/// uncertified key sitting beside a certified one is either a machine that has not signed in on a
/// current build (fixed by signing in, which certifies it) or an insertion. Refusing is then the
/// right default, and it is *self-migrating*: no flag day, no per-account setting, and no moment
/// where an operator has to know to turn something on.
///
/// It also cannot lock an account out of its own machine by refusing everything. An all-uncertified
/// answer refuses nothing, and an answer with a certified device keeps at least that one — so the
/// surviving set is empty only when every device is *wrongly* certified, which is the one case where
/// sealing to nothing is the correct answer.
///
/// # What the pin adds
///
/// The relay serves both the certificates and the root they are checked against, so with no pin this
/// only asks the relay whether it agrees with itself. A pin is recorded at enrolment, at a moment an
/// operator chose, and from then on a substituted root is a mismatch rather than the truth. With no
/// pin the checks still run against the relay's claim, because the other verdicts — a certificate
/// for the wrong device, or one that does not verify — are meaningful even from a source that could
/// have chosen the root.
#[must_use]
pub fn admit_owner_devices(
    pinned: Option<&str>,
    machine_id: &str,
    owner: &MachineOwnerResponse,
) -> OwnerAdmission {
    let mut lines = Vec::new();
    let reported = owner.upk.as_deref().unwrap_or_default();
    let pinned = pinned.unwrap_or_default();

    if !pinned.is_empty() && reported.is_empty() {
        // A machine only has a pin because the relay served it one, so a relay that has since
        // stopped reporting a root has regressed or is withholding it. Raised in review: the first
        // version required both to be non-empty and so said nothing here, which is a false negative
        // in the one direction a pin is supposed to cover. Verification still falls back to the
        // pin, which is the safe behaviour -- this reports the state, it does not change it.
        lines.push(format!(
            "relay: this relay reports no owner root, but this machine pinned one at enrolment \
             (machine={machine_id}); certificates are still checked against the pin",
        ));
    } else if !pinned.is_empty() && pinned != reported {
        // The one signal a pin exists to produce. Not "a key changed" — an account's root is
        // immutable, so the relay is either serving a different account's root or has been told to.
        lines.push(format!(
            "relay: the owner root this relay reports is not the one this machine pinned at \
             enrolment (machine={machine_id}); device certificates cannot be trusted until that is \
             explained, and re-enrolling this machine is what re-pins it",
        ));
    }

    // Prefer the pin; fall back to the relay's claim so the other verdicts still mean something on
    // a machine enrolled before the field existed.
    let root = if pinned.is_empty() { reported } else { pinned };
    let unchanged = || OwnerAdmission {
        owner: owner.clone(),
        lines: lines.clone(),
    };
    if root.is_empty() {
        return unchanged();
    }
    /*
     * `None` is a relay too old to list devices at all, and it is left exactly as it is.
     *
     * `grants::devices_of` reads that as "fall back to the single `publicKey`", so replacing it with
     * an empty list would not filter the set -- it would silently drop the owner's only key. A relay
     * that cannot enumerate devices also serves no certificates, so there is nothing here to check.
     */
    let Some(devices) = owner.devices.as_ref() else {
        return unchanged();
    };

    let verdicts: Vec<CertVerdict> = devices
        .iter()
        .map(|device| {
            verify_device_cert(
                root,
                &owner.user_id,
                device.device_id.as_deref(),
                &device.public_key,
                device.cert.as_ref(),
                device.sig.as_deref(),
            )
        })
        .collect();
    // The condition that turns a warning into a refusal: this account has adopted certificates, so
    // a device without one is anomalous rather than ordinary. See the doc comment.
    let any_certified = verdicts.iter().any(|verdict| verdict.accepted());

    let mut admitted = Vec::with_capacity(devices.len());
    for (device, verdict) in devices.iter().zip(&verdicts) {
        let refuse = match verdict {
            CertVerdict::Ok => false,
            CertVerdict::NoCert => any_certified,
            _ => true,
        };
        let id = loggable(device.device_id.as_deref().unwrap_or("<unnamed>"));
        if refuse {
            lines.push(format!(
                "relay: refusing to seal to an owner device key ({}); it will receive no session \
                 keys until it is certified by the account root, which signing in on it does \
                 (machine={machine_id} device={id})",
                verdict.reason(),
            ));
            continue;
        }
        if !verdict.accepted() {
            lines.push(format!(
                "relay: an owner device key is not certified by the account root ({}); sealing to \
                 it anyway, because no device on this account is certified yet \
                 (machine={machine_id} device={id})",
                verdict.reason(),
            ));
        }
        admitted.push(device.clone());
    }

    /*
     * Nothing admitted needs `public_key` cleared as well, and that is not belt-and-braces.
     *
     * `grants::devices_of` takes the legacy fallback on an **empty** list as well as an absent one --
     * a documented decision there, so that an owner served a malformed answer degrades to the
     * pre-#180 single-key shape rather than losing every grant. Left alone, that fallback would seal
     * to `owner.public_key`, which for a modern relay is `devices[0].publicKey` -- the very key just
     * refused. Clearing it hands that fallback the one shape its own doc comment accounts for: a
     * grantee with an empty key, which `seal_key_to` refuses with a line. So "seal to nobody" is
     * expressed in the vocabulary that already exists, at the cost of one more log line per publish.
     *
     * Reachable only when *every* device is wrongly certified: an all-uncertified answer refuses
     * nothing, and an answer with a certified device keeps at least that one.
     */
    let public_key = if admitted.is_empty() && !devices.is_empty() {
        String::new()
    } else {
        owner.public_key.clone()
    };

    OwnerAdmission {
        owner: MachineOwnerResponse {
            devices: Some(admitted),
            public_key,
            ..owner.clone()
        },
        lines,
    }
}

/// Check a device key against the root this daemon pinned at enrolment.
///
/// `device_id` is compared only when the caller has one: `DeviceKey.deviceId` is optional on the
/// wire, and refusing a certificate because the *listing* omitted an id would reject a valid one
/// for a reason that has nothing to do with the account.
#[must_use]
pub fn verify_device_cert(
    pinned_upk: &str,
    user_id: &str,
    device_id: Option<&str>,
    device_public_key: &str,
    cert: Option<&DeviceCertBody>,
    sig: Option<&str>,
) -> CertVerdict {
    let (Some(cert), Some(sig)) = (cert, sig) else {
        return CertVerdict::NoCert;
    };
    if cert.user_id != user_id {
        return CertVerdict::WrongAccount;
    }
    // Before the signature check: a certificate for a different root fails that too, and the less
    // specific answer would win the race to be reported.
    if cert.upk != pinned_upk {
        return CertVerdict::WrongRoot;
    }
    /*
     * The certificate has to be about the key that is actually going to be sealed to. Without this,
     * a relay could serve device A's genuine certificate beside device B's public key, and a
     * verifier checking only the signature would accept it — which is the whole substitution a
     * certificate exists to prevent.
     */
    if cert.device_public_key != device_public_key {
        return CertVerdict::WrongDevice;
    }
    if device_id.is_some_and(|id| cert.device_id != id) {
        return CertVerdict::WrongDevice;
    }

    if verify_detached(
        &b64_encode(canonical_cert_json(cert).as_bytes()),
        sig,
        pinned_upk,
    ) {
        CertVerdict::Ok
    } else {
        CertVerdict::BadSignature
    }
}
