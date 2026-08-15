//! Key grants: who may open this machine's traffic, and under which epoch.
//!
//! A grant is `box(K → grantee's UPK)` sealed by the **machine's** identity key, posted to the relay
//! as `uplink.key.grant`, stored by it, and pushed to the grantee's own room and nowhere else
//! (`internal/relay/registry.go`: "a grant is addressed to one person, and everyone who can see the
//! machine is a much larger set"). The relay can neither open it nor forge one, because it holds no
//! private key on either side.
//!
//! # The low-order-key guard
//!
//! [`seal_key_to`] is a three-line function and the middle line is the security property of the
//! whole system. `cadre_crypto::box_seal` takes a **curve25519** public key and cannot detect being
//! handed a hostile one — every 32-byte string is a valid Montgomery u-coordinate, so there is no
//! "invalid key" for it to reject. `cadre_crypto::convert_public_key` is where a small-order point
//! is refused (it returns `None`), and this is the production caller that converts a *remote
//! party's* key. Drop the `None` bail and:
//!
//! - a grantee whose registered public key is one of the eight small-order points gets a grant
//!   sealed under a shared secret that is the identity element — i.e. a fixed, publicly derivable
//!   key — and the session key crosses the relay effectively in clear;
//! - nothing errors, nothing logs, and the grant looks exactly like every other grant.
//!
//! An independent review of `cadre-crypto` in isolation called `box_seal` the blocker. It is not:
//! the guard is real, it is here, and it is one `?` away from being deleted by a refactor that
//! "simplifies the Option away". That is why the bail has its own test with its own vector rather
//! than being covered incidentally by a happy-path grant test.
//!
//! # Epochs
//!
//! `cadre-archive`'s invariant — *the key that sealed a chunk must be the key wrapped at
//! `(archiveId, chunk.keyId, recipient)`* — has a second half here. A grant carries `keyId`, and
//! the relay's grant table is keyed on it, so a rotation **adds** a grant rather than replacing
//! one: the grantee keeps the older key that still opens the older chunks. Machine-scope grants are
//! epoch `0` and stay there — there is no machine archive to rotate.

use std::collections::BTreeMap;

use cadre_crypto::{box_seal, convert_public_key, convert_secret_key, Sealed};
use cadre_protocol::generated::{FrameScope, KeyGrant, MachineShareInfo, MachineOwnerResponse};

/// Which key a grant carries.
///
/// A thin newtype over [`FrameScope`] would have done; this exists so a session grant cannot be
/// built without its session id, which the relay would accept and no grantee could use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantScope {
    /// The machine key: machine-scoped frames, and every reply with no session.
    Machine,
    /// One session's key, at one archive epoch.
    Session {
        /// The session the key belongs to.
        session_id: String,
        /// The archive key epoch this key seals for. See the module docs.
        key_id: i64,
    },
}

impl GrantScope {
    fn frame_scope(&self) -> FrameScope {
        match self {
            Self::Machine => FrameScope::Machine,
            Self::Session { .. } => FrameScope::Session,
        }
    }

    fn session_id(&self) -> Option<String> {
        match self {
            Self::Machine => None,
            Self::Session { session_id, .. } => Some(session_id.clone()),
        }
    }

    fn key_id(&self) -> i64 {
        match self {
            Self::Machine => 0,
            Self::Session { key_id, .. } => *key_id,
        }
    }
}

/// Seal `key_b64` to one grantee.
///
/// `grantee_ed_public_key_b64` is the grantee's **ed25519** identity key as the relay stores it;
/// `sender_ed_secret_key_b64` is this machine's ed25519 secret key. Both are converted to
/// curve25519 here, which is the conversion that carries the guard.
///
/// Returns `None` when the grantee's key cannot carry a secret — malformed, the wrong length, not
/// on the curve, or **small order**. `None` is the whole guard: the caller must publish no grant,
/// exactly as `forwarder.ts:446` returns without emitting one.
///
/// # Panics
///
/// Never for well-formed input. The sender's own secret key failing to convert would mean this
/// daemon's identity file is corrupt, which is not a per-grantee condition and is surfaced as
/// `None` too rather than as a panic — a daemon that cannot seal must not seal *something*.
#[must_use]
pub fn seal_key_to(
    key_b64: &str,
    grantee_ed_public_key_b64: &str,
    sender_ed_secret_key_b64: &str,
) -> Option<Sealed> {
    // THE GUARD. `box_seal` below cannot make this check — see the module docs — and this is the
    // only production caller that converts a remote party's key. Do not replace this with a
    // conversion whose failure is ignored, and do not "simplify" it into `unwrap_or_default`.
    let grantee_curve = convert_public_key(grantee_ed_public_key_b64)?;
    let sender_curve = convert_secret_key(sender_ed_secret_key_b64).ok()?;
    box_seal(key_b64, &grantee_curve, &sender_curve).ok()
}

/// Build the `KeyGrant` for one (grantee, scope, key) triple, or `None` when the grantee's key is
/// unusable.
#[must_use]
pub fn build_grant(
    machine_id: &str,
    sender_public_key: &str,
    sender_secret_key: &str,
    grantee_user_id: &str,
    grantee_public_key: &str,
    scope: &GrantScope,
    key_b64: &str,
) -> Option<KeyGrant> {
    let sealed = seal_key_to(key_b64, grantee_public_key, sender_secret_key)?;
    Some(KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_user_id: grantee_user_id.to_owned(),
        // Stamped so a rotation adds a grant for the new epoch and leaves the grantee's existing
        // one — which still opens the older chunks — in place.
        key_id: Some(scope.key_id()),
        machine_id: machine_id.to_owned(),
        nonce: sealed.nonce,
        scope: scope.frame_scope(),
        sender_public_key: sender_public_key.to_owned(),
        session_id: scope.session_id(),
    })
}

/// Everyone entitled to this machine's keys: the owner plus every relay sharee.
///
/// A `BTreeMap` rather than a `HashMap` so that a hello's grants go out in a stable order. That is
/// not cosmetic: the grants are what a test reads to recover a key, and an order that varied per
/// process would make a failure reproduce only sometimes.
#[derive(Clone, Debug, Default)]
pub struct Grantees {
    owner: Option<(String, String)>,
    by_user: BTreeMap<String, String>,
}

impl Grantees {
    /// An empty set — before the owner lookup has answered.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record the machine's owner. Always a grantee, and never removed by a share refresh.
    pub fn set_owner(&mut self, owner: &MachineOwnerResponse) {
        self.owner = Some((owner.user_id.clone(), owner.public_key.clone()));
        self.by_user.insert(owner.user_id.clone(), owner.public_key.clone());
    }

    /// The owner's id, once known.
    #[must_use]
    pub fn owner_user_id(&self) -> Option<&str> {
        self.owner.as_ref().map(|(id, _)| id.as_str())
    }

    /// Admit a sharee. `true` when this is new information — a new user, or a **rotated key** for
    /// an existing one, which is the case that must republish.
    pub fn admit(&mut self, share: &MachineShareInfo) -> bool {
        if self.by_user.get(&share.user_id).is_some_and(|held| *held == share.public_key) {
            return false;
        }
        self.by_user.insert(share.user_id.clone(), share.public_key.clone());
        true
    }

    /// Replace the sharee set with the relay's current answer, keeping the owner.
    ///
    /// This is what makes a *revoked* share stop receiving rotated keys. `admit` alone only ever
    /// grows the set — it is fed by a live `share` push, which says nothing about removals — so a
    /// republish that did not re-read the list would keep handing new session keys to a user whose
    /// access was withdrawn. `forwarder.test.ts`'s "re-publishes a rotated session key only to
    /// current relay sharees" is exactly this case.
    pub fn replace_shares(&mut self, shares: &[MachineShareInfo]) {
        self.by_user.clear();
        if let Some((user_id, public_key)) = &self.owner {
            self.by_user.insert(user_id.clone(), public_key.clone());
        }
        for share in shares {
            self.by_user.insert(share.user_id.clone(), share.public_key.clone());
        }
    }

    /// Every (userId, ed25519 public key) pair entitled to a key.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.by_user.iter().map(|(user, key)| (user.as_str(), key.as_str()))
    }

    /// How many grantees there are. Bounded by the share list, which is why the per-sender maps
    /// keyed off it are never evicted.
    #[must_use]
    pub fn len(&self) -> usize {
        self.by_user.len()
    }

    /// Whether nobody is entitled yet.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.by_user.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::ShareRole;

    fn share(user: &str, key: &str) -> MachineShareInfo {
        MachineShareInfo {
            display_name: user.to_owned(),
            machine_id: "m-1".to_owned(),
            public_key: key.to_owned(),
            role: ShareRole::Collaborator,
            user_id: user.to_owned(),
        }
    }

    /// A re-announced share with the same key is not news; a **rotated** key is, and must
    /// republish — otherwise a user who re-enrolled with a new device key silently stops being able
    /// to open anything.
    #[test]
    fn admitting_is_idempotent_per_key_but_not_per_user() {
        let mut grantees = Grantees::new();
        assert!(grantees.admit(&share("u-a", "k1")));
        assert!(!grantees.admit(&share("u-a", "k1")));
        assert!(grantees.admit(&share("u-a", "k2")));
    }

    /// The owner survives a share refresh that does not mention them, and a withdrawn sharee does
    /// not.
    #[test]
    fn replacing_shares_keeps_the_owner_and_drops_a_withdrawn_sharee() {
        let mut grantees = Grantees::new();
        grantees.set_owner(&MachineOwnerResponse {
            display_name: "Owner".to_owned(),
            public_key: "owner-key".to_owned(),
            user_id: "u-owner".to_owned(),
        });
        assert!(grantees.admit(&share("u-gone", "k1")));
        grantees.replace_shares(&[share("u-stays", "k2")]);
        let held: Vec<&str> = grantees.iter().map(|(user, _)| user).collect();
        assert_eq!(held, vec!["u-owner", "u-stays"]);
    }
}
