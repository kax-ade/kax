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
//! [`seal_key_to`] converts the grantee's key before sealing, and `cadre_crypto::convert_public_key`
//! is where a small-order point is refused (it returns `None`). Drop that `None` bail and:
//!
//! - a grantee whose registered public key is one of the eight small-order points would get a grant
//!   sealed under a shared secret that is the identity element — i.e. a fixed, publicly derivable
//!   key — and the session key would cross the relay effectively in clear;
//! - nothing errors, nothing logs, and the grant looks exactly like every other grant.
//!
//! **This bail is no longer the last line of defence, and the history is worth keeping.** An
//! independent review of `cadre-crypto` in isolation called `box_seal` the blocker. It was not —
//! the guard was real and it was here — but the shape was wrong: the security property of the
//! whole system was a fact about *this caller* rather than a property of the sealing primitive,
//! and it was one `?` away from being deleted by a refactor that "simplifies the Option away".
//! Issue #144 C7 moved the check inside `cadre_crypto::box_seal` (and `@cadre/crypto`'s `boxSeal`)
//! as well, so a new call site that forgets to convert now gets a
//! `CryptoError::LowOrderRecipientKey` instead of a box anyone can open.
//!
//! Keep the bail here anyway. It is what turns "this grantee's key is unusable" into *no grant
//! published* rather than an error surfaced somewhere further out, and it still has its own test
//! with its own vector rather than being covered incidentally by a happy-path grant test.
//!
//! # Epochs
//!
//! `cadre-archive`'s invariant — *the key that sealed a chunk must be the key wrapped at
//! `(archiveId, chunk.keyId, recipient)`* — has a second half here. A grant carries `keyId`, and
//! the relay's grant table is keyed on it, so a rotation **adds** a grant rather than replacing
//! one: the grantee keeps the older key that still opens the older chunks. Machine-scope grants are
//! epoch `0` and stay there — there is no machine archive to rotate.

use std::collections::{BTreeMap, BTreeSet};

use cadre_crypto::{box_seal, convert_public_key, convert_secret_key, Sealed};
use cadre_protocol::generated::{
    DeviceKey, FrameScope, KeyGrant, MachineOwnerResponse, MachineShareInfo,
};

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
    // THE GUARD. `box_seal` now makes this check too (issue #144 C7), so deleting this line no
    // longer opens the hole — but it does turn "unusable grantee key" from *no grant published*
    // into an error raised further out. Do not replace it with a conversion whose failure is
    // ignored, and do not "simplify" it into `unwrap_or_default`.
    let grantee_curve = convert_public_key(grantee_ed_public_key_b64)?;
    let sender_curve = convert_secret_key(sender_ed_secret_key_b64).ok()?;
    box_seal(key_b64, &grantee_curve, &sender_curve).ok()
}

/// Build the `KeyGrant` for one (grantee device, scope, key) triple, or `None` when the device's
/// key is unusable.
///
/// `device` is which of the grantee's machines this box is addressed to, and taking the id and the
/// key together is deliberate: they are two halves of one fact, and a caller that could pass them
/// separately could stamp one device's id on another device's box — a grant nobody can open, stored
/// under a primary key that hides the one that would have worked.
///
/// [`GranteeDevice::device_id`] is what lets a machine seal one box per device without the second
/// overwriting the first: the relay's grant table is keyed on it (`services/api/internal/relay`,
/// issue #180). `None` is the *legacy* row — a grantee the relay described with a bare `publicKey`
/// and no device set — and it is omitted from the wire rather than sent empty, because the schema's
/// minimum length is 1 and the relay reads an absent member as the `""` row every grant written
/// before #180 occupies.
#[must_use]
pub fn build_grant(
    machine_id: &str,
    sender_public_key: &str,
    sender_secret_key: &str,
    grantee_user_id: &str,
    device: &GranteeDevice,
    scope: &GrantScope,
    key_b64: &str,
) -> Option<KeyGrant> {
    let sealed = seal_key_to(key_b64, &device.public_key, sender_secret_key)?;
    Some(KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_user_id: grantee_user_id.to_owned(),
        grantee_device_id: device.device_id.clone(),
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

/// One device a grant may be addressed to: which device, and the ed25519 public key to seal to.
///
/// `device_id` is `None` for a grantee the relay described with a bare `publicKey` and no `devices`
/// — a relay predating issue #180, or the fixture relay's one-device shorthand. It is not a failure
/// mode: such a grantee is sealed to exactly as before, and its grant lands on the legacy row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GranteeDevice {
    /// The relay's id for this device, when it named one.
    pub device_id: Option<String>,
    /// base64 ed25519 public key.
    pub public_key: String,
}

/// Everyone entitled to this machine's keys: the owner plus every relay sharee, **one entry per
/// device**.
///
/// # Why a set of devices rather than a key per user
///
/// Every `cadre login` mints a fresh device keypair, so one person signed in on a laptop and a
/// desktop holds two unrelated private keys. This map used to be `userId -> publicKey`, which meant
/// a machine sealed exactly one box per user; the relay served the *oldest* device's key, so the
/// other machine held a private key that matched nothing, `box_open` failed on every grant, and
/// every command it sent was dropped. That is issue #180, and the relay half of it
/// (`services/api/internal/relay`) now serves the whole live set on both `GET /machines/{id}/owner`
/// and the `share` fan-out. This is the half that uses it: one box per device, each stamped with
/// that device's id so the relay's grant table keeps them apart.
///
/// A `BTreeMap` rather than a `HashMap` so that a hello's grants go out in a stable order. That is
/// not cosmetic: the grants are what a test reads to recover a key, and an order that varied per
/// process would make a failure reproduce only sometimes. Within one user the order is the relay's
/// own — oldest device first — which is likewise stable, because it comes off the wire rather than
/// out of a hash.
#[derive(Clone, Debug, Default)]
pub struct Grantees {
    owner: Option<(String, Vec<GranteeDevice>)>,
    by_user: BTreeMap<String, Vec<GranteeDevice>>,
    /// The relay, in a trusted workspace (issue #980). Kept apart from `by_user` because it is
    /// neither the owner nor a sharee: a share snapshot must never drop it, a `share.revoked` must
    /// never name it, and it takes no role on this machine. See [`Self::set_relay`].
    relay: Option<GranteeDevice>,
}

/// The grantee id a relay-held grant is addressed to (issue #980).
///
/// Reserved: account ids are cuids, which never contain `:`, so no account can hold it, and the
/// relay never serves a row stored under it to a user. See
/// `docs/superpowers/specs/2026-10-26-relay-held-keys-design.md`.
pub const RELAY_GRANTEE_USER_ID: &str = "cadre:relay";

/// What [`Grantees::set_relay`] changed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayChange {
    /// The same relay grantee as before, or still none.
    Unchanged,
    /// A relay grantee is new, or its key changed: every current key must be sealed to it.
    Sealed(GranteeDevice),
    /// The relay grantee is gone: it holds every key published so far, so they must rotate.
    Removed,
    /// The relay's key changed. The old key holds every key published so far -- a replacement is
    /// how an operator retires a compromised one -- so they must rotate, and the rotation reaches
    /// the new key because it is already the grantee.
    Replaced,
}

/// What a [`Grantees::replace_shares`] changed, and therefore what the caller still owes.
///
/// Two halves because a share snapshot moves in both directions at once and each needs a different
/// follow-up: a withdrawn grantee needs their machine-level *role* retracted (issue #103), and a
/// grantee who has **gained a device** needs every current key re-sealed. Returning only the first
/// is what made the pull-only device set silently one-directional — the snapshot updated the map so
/// the next *new* key reached the device, while every key that already existed stayed unreadable.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShareRefresh {
    /// Grantees the relay no longer lists. Their role goes too — see [`Grantees::replace_shares`].
    pub dropped: Vec<String>,
    /// Grantees whose device set is new information, with the devices to seal to.
    pub republish: Vec<(String, Vec<GranteeDevice>)>,
}

/// Read a grantee's live device set out of what the relay said about them.
///
/// The fallback is load-bearing in the *other* compatibility direction from `granteeDeviceId`: a
/// relay that predates #180 sends no `devices`, and a daemon that sealed only to `devices` would
/// then seal to nobody at all — a total outage in exchange for fixing the two-device case.
///
/// An **empty** array takes the same fallback, and that is a decision rather than an oversight. The
/// relay never serves one: `readOwner` answers 401 and `createShare`/`announceDerivedRole` emit
/// nothing when a user's live set is empty, and `publicKey` is `devices[0].publicKey`, so
/// `{publicKey: k, devices: []}` is not a shape it can produce. If some future relay did produce
/// it, `publicKey` would have to be `""` by that same derivation, and a grantee with an empty key
/// is refused by [`seal_key_to`]'s conversion with a line. Reading it as "this grantee has no
/// devices" instead would mean an *owner* served a malformed answer gets no grants at all and the
/// machine becomes undrivable by anyone — a worse failure than degrading to the pre-#180 shape.
///
/// Deduplicated by device id, first entry wins. Two entries sharing an id — including two that
/// carry none — would produce two boxes with the same relay primary key, so the second silently
/// replaces the first and which device ends up dark depends on write order. `Device.id` is a
/// primary key and the relay's join filters `id <> ''`, so this is unreachable from the shipping
/// relay; it is here because the failure it prevents is silent and order-dependent, which is the
/// kind of assumption that rots without anyone noticing.
fn devices_of(devices: Option<&Vec<DeviceKey>>, public_key: &str) -> Vec<GranteeDevice> {
    let Some(devices) = devices.filter(|devices| !devices.is_empty()) else {
        return vec![GranteeDevice {
            device_id: None,
            public_key: public_key.to_owned(),
        }];
    };
    let mut seen: BTreeSet<Option<&str>> = BTreeSet::new();
    devices
        .iter()
        .filter(|device| seen.insert(device.device_id.as_deref()))
        .map(|device| GranteeDevice {
            device_id: device.device_id.clone(),
            public_key: device.public_key.clone(),
        })
        .collect()
}

/// The live devices of one sharee, as [`Grantees::admit`] would record them.
///
/// Exposed because admitting a sharee and publishing every current key to them are two steps, and
/// the second needs the same reading of the share the first made — deriving it twice from
/// `MachineShareInfo` in two places is how the fallback in one of them goes stale.
#[must_use]
pub fn share_devices(share: &MachineShareInfo) -> Vec<GranteeDevice> {
    devices_of(share.devices.as_ref(), &share.public_key)
}

/// The live devices of the machine's owner, as [`Grantees::set_owner`] would record them.
///
/// Exposed for the same reason [`share_devices`] is: recording the owner and publishing every
/// current key to them are two steps, and the second needs the same reading of the directory
/// answer the first made. Deriving it twice from [`MachineOwnerResponse`] in two places is how the
/// `devices_of` fallback goes stale in one of them.
#[must_use]
pub fn owner_devices(owner: &MachineOwnerResponse) -> Vec<GranteeDevice> {
    devices_of(owner.devices.as_ref(), &owner.public_key)
}

impl Grantees {
    /// An empty set — before the owner lookup has answered.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record the machine's owner. Always a grantee, and never removed by a share refresh.
    ///
    /// Returns `true` when this is **new information** — a first answer, a transferred machine, or
    /// a changed device set — on exactly the terms [`Self::admit`] returns it for a sharee, and for
    /// the same reason: a device enrolled after the last grant went out has nothing addressed to it
    /// until something re-seals, so the caller has to know whether to republish.
    ///
    /// This used to return `()`, and that was the asymmetry behind the owner's own second machine
    /// listing a roster it could open nothing on. `admit` reported a changed device set and
    /// `admit_sharee` republished on it; the owner path reported nothing and republished never, so
    /// the ordinary case — one human, laptop and desktop, no sharing involved — was the one case
    /// that stayed broken.
    pub fn set_owner(&mut self, owner: &MachineOwnerResponse) -> bool {
        let devices = devices_of(owner.devices.as_ref(), &owner.public_key);
        // The user id is part of the comparison, not just the devices: a transferred machine keeps
        // its device count and must still republish, because the new owner's keys are different.
        let held = self
            .owner
            .as_ref()
            .is_some_and(|(user_id, held)| *user_id == owner.user_id && *held == devices);
        self.owner = Some((owner.user_id.clone(), devices.clone()));
        self.by_user.insert(owner.user_id.clone(), devices);
        !held
    }

    /// Set or clear the relay grantee (issue #980), and say what the caller still owes.
    ///
    /// The caller has already decided the relay is entitled: the relay offered itself for the
    /// workspace this machine's binding was enrolled into. This only records the answer.
    pub fn set_relay(&mut self, relay: Option<GranteeDevice>) -> RelayChange {
        if self.relay == relay {
            return RelayChange::Unchanged;
        }
        let previous = std::mem::replace(&mut self.relay, relay.clone());
        match (previous, relay) {
            (Some(old), Some(new)) if old.public_key != new.public_key => RelayChange::Replaced,
            (_, Some(device)) => RelayChange::Sealed(device),
            (Some(_), None) => RelayChange::Removed,
            (None, None) => RelayChange::Unchanged,
        }
    }

    /// The relay grantee, when there is one.
    #[must_use]
    pub fn relay(&self) -> Option<&GranteeDevice> {
        self.relay.as_ref()
    }

    /// Keep only those of a sharee's held devices that are also in `allowed`. Never the owner's, and
    /// never adds anything.
    pub fn retain_devices(&mut self, user_id: &str, allowed: &[GranteeDevice]) {
        if self.owner_user_id() == Some(user_id) {
            return;
        }
        if let Some(held) = self.by_user.get_mut(user_id) {
            held.retain(|device| allowed.contains(device));
        }
    }

    /// The devices held for one grantee, if they are one.
    #[must_use]
    pub fn devices_of_user(&self, user_id: &str) -> Option<Vec<GranteeDevice>> {
        if user_id == RELAY_GRANTEE_USER_ID {
            return self.relay.clone().map(|device| vec![device]);
        }
        self.by_user.get(user_id).cloned()
    }

    /// The owner's id, once known.
    #[must_use]
    pub fn owner_user_id(&self) -> Option<&str> {
        self.owner.as_ref().map(|(id, _)| id.as_str())
    }

    /// Every sharee user id currently held (excluding the owner and the relay grantee).
    #[must_use]
    pub fn sharee_user_ids(&self) -> Vec<String> {
        self.by_user.keys().cloned().collect()
    }

    /// Admit a sharee. `true` when this is new information — a new user, a **rotated key** for an
    /// existing one, or a **changed device set** (a machine they have just signed in on, or one
    /// they have retired). All three must republish: the first two for the reason they always did,
    /// and the third because a device enrolled after the last grant went out has nothing addressed
    /// to it until something re-seals.
    ///
    /// The comparison is order-sensitive, which is deliberate rather than overlooked: the relay's
    /// join is `ORDER BY createdAt ASC, id ASC` — total, with the id tiebreak added precisely
    /// because `createdAt` is `timestamp(3)` — so the same set cannot come back permuted. If some
    /// future relay did permute it the cost is one redundant republish of the same rows, not a
    /// device that misses a key; normalising here would trade that for losing the relay's own
    /// "oldest device first" ordering, which is the order grants go out in.
    pub fn admit(&mut self, share: &MachineShareInfo) -> bool {
        // The owner's entry comes from `set_owner` alone: a share naming the owner would otherwise
        // overwrite the devices the owner's pin admitted with ones it never checked (issue #924).
        if self.owner_user_id() == Some(share.user_id.as_str())
            || share.user_id == RELAY_GRANTEE_USER_ID
        {
            return false;
        }
        let devices = devices_of(share.devices.as_ref(), &share.public_key);
        if self
            .by_user
            .get(&share.user_id)
            .is_some_and(|held| *held == devices)
        {
            return false;
        }
        self.by_user.insert(share.user_id.clone(), devices);
        true
    }

    /// Replace the sharee set with the relay's current answer, keeping the owner.
    ///
    /// This is what makes a *revoked* share stop receiving rotated keys. `admit` alone only ever
    /// grows the set — it is fed by a live `share` push, which says nothing about removals — so a
    /// republish that did not re-read the list would keep handing new session keys to a user whose
    /// access was withdrawn. `forwarder.test.ts`'s "re-publishes a rotated session key only to
    /// current relay sharees" is exactly this case.
    ///
    /// It prunes *devices* on the same terms, and for the same reason: the replacement takes the
    /// relay's current device set wholesale, so a device the relay no longer lists — revoked, or
    /// simply gone — stops being sealed to from the next refresh, exactly as a withdrawn user does.
    ///
    /// **Returns a [`ShareRefresh`]**, whose `dropped` half exists because pruning the key map is
    /// only half of a revocation (issue #103): their machine-level *role* has to go too, and that
    /// lives in the manager rather than here. Leaving it behind is the half-fix the issue was filed
    /// about. Its `republish` half is the mirror obligation in the other direction — a grantee who
    /// has gained a device since the last snapshot needs every *existing* key re-sealed, not just
    /// the next one to be minted.
    ///
    /// `live` names users a `share`/`share.revoked` push spoke about **while this snapshot was in
    /// flight**, and they are skipped in both directions. The list is read over HTTP and carries no
    /// revision, so it can be stale either way — re-admitting a user revoked mid-fetch, or revoking
    /// one granted mid-fetch. There is no version to compare, but there is an ordering fact that
    /// needs none: an event delivered after the request was issued is strictly newer than the
    /// snapshot that request returns.
    pub fn replace_shares(
        &mut self,
        shares: &[MachineShareInfo],
        live: &BTreeSet<&str>,
    ) -> ShareRefresh {
        let listed: BTreeSet<&str> = shares.iter().map(|share| share.user_id.as_str()).collect();
        let owner = self.owner_user_id().map(str::to_owned);
        let dropped: Vec<String> = self
            .by_user
            .keys()
            .filter(|user| {
                Some(user.as_str()) != owner.as_deref()
                    && !listed.contains(user.as_str())
                    && !live.contains(user.as_str())
            })
            .cloned()
            .collect();
        for user in &dropped {
            self.by_user.remove(user);
        }
        let mut republish = Vec::new();
        for share in shares {
            // See `admit`: never the owner's entry.
            if live.contains(share.user_id.as_str())
                || owner.as_deref() == Some(share.user_id.as_str())
                || share.user_id == RELAY_GRANTEE_USER_ID
            {
                continue;
            }
            let devices = devices_of(share.devices.as_ref(), &share.public_key);
            // Only a grantee **already held** whose device set has moved, which is narrower than
            // "differs from what is in the map" in the one case that matters: a share appearing
            // here for the first time is not this function's to publish to. `admit_sharee` handles
            // a pushed share and `announce` handles a connect, and `republish_session_key` calls
            // this and *then* republishes — so treating a first sighting as a republish sealed every
            // key twice on that path. Caught by `tests/grants.rs`'s
            // `a_rotated_key_reaches_current_sharees_and_not_a_withdrawn_one`, which counts.
            //
            // A snapshot that restates what is already held reports nothing either way, which is
            // what keeps an idle poll silent instead of re-sealing every key once a minute.
            let held = self.by_user.get(&share.user_id);
            if held.is_some() && held != Some(&devices) {
                republish.push((share.user_id.clone(), devices.clone()));
            }
            self.by_user.insert(share.user_id.clone(), devices);
        }
        // The owner is a grantee by ownership, so a share list that does not mention them — the
        // usual case — must not remove them.
        if let Some((user_id, devices)) = &self.owner {
            self.by_user
                .entry(user_id.clone())
                .or_insert_with(|| devices.clone());
        }
        ShareRefresh { dropped, republish }
    }

    /// Drop a grantee, so no *further* key is sealed to them (issue #103).
    ///
    /// `true` when they were one. Keys already published cannot be unpublished, which is why the
    /// relay stops routing their frames at the same moment; this is the second line, not the only
    /// one.
    ///
    /// **The machine owner is never revocable here.** Their access comes from ownership rather than
    /// from a share, they are seeded in by [`Self::set_owner`] at start, and applying a revocation
    /// naming them would lock the machine's own user out of it on a relay bug or a spoofed event.
    pub fn revoke(&mut self, user_id: &str) -> bool {
        // Nor is the relay grantee: it is set from the owner lookup alone (see `set_relay`), so a
        // share event naming it is a forgery or a bug, never a revocation.
        if self.owner_user_id() == Some(user_id) || user_id == RELAY_GRANTEE_USER_ID {
            return false;
        }
        self.by_user.remove(user_id).is_some()
    }

    /// Whether `user_id` is entitled to keys here right now: the owner, or a current grantee.
    #[must_use]
    pub fn holds(&self, user_id: &str) -> bool {
        if user_id == RELAY_GRANTEE_USER_ID {
            return self.relay.is_some();
        }
        self.by_user.contains_key(user_id)
    }

    /// Every (userId, device) pair entitled to a key — **one item per device**, so a caller that
    /// seals once per item reaches all of a user's signed-in machines rather than the first.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &GranteeDevice)> {
        self.by_user
            .iter()
            .flat_map(|(user, devices)| devices.iter().map(move |device| (user.as_str(), device)))
            .chain(
                self.relay
                    .iter()
                    .map(|device| (RELAY_GRANTEE_USER_ID, device)),
            )
    }

    /// How many grantees there are — **users**, not devices. Bounded by the share list, which is
    /// why the per-sender maps keyed off it are never evicted.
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
            devices: None,
            display_name: user.to_owned(),
            machine_id: "m-1".to_owned(),
            public_key: key.to_owned(),
            role: ShareRole::Collaborator,
            user_id: user.to_owned(),
            upk: None,
        }
    }

    /// The same share, described the way a #180-aware relay describes it: `publicKey` is the oldest
    /// device and `devices` is the whole live set.
    fn share_with_devices(user: &str, devices: &[(&str, &str)]) -> MachineShareInfo {
        MachineShareInfo {
            devices: Some(
                devices
                    .iter()
                    .map(|(id, key)| DeviceKey {
                        device_id: Some((*id).to_owned()),
                        public_key: (*key).to_owned(),
                        // Uncertified, which is what every device looked like before certificates
                        // and what these tests are about -- the grantee set, not the verification.
                        cert: None,
                        sig: None,
                    })
                    .collect(),
            ),
            public_key: devices
                .first()
                .map_or_else(String::new, |(_, key)| (*key).to_owned()),
            ..share(user, "")
        }
    }

    fn held(grantees: &Grantees) -> Vec<(String, Option<String>, String)> {
        grantees
            .iter()
            .map(|(user, device)| {
                (
                    user.to_owned(),
                    device.device_id.clone(),
                    device.public_key.clone(),
                )
            })
            .collect()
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
            relay_grantee: None,
            devices: None,
            upk: None,
            display_name: "Owner".to_owned(),
            public_key: "owner-key".to_owned(),
            user_id: "u-owner".to_owned(),
        });
        assert!(grantees.admit(&share("u-gone", "k1")));
        let refreshed = grantees.replace_shares(&[share("u-stays", "k2")], &BTreeSet::new());
        let users: Vec<String> = held(&grantees)
            .into_iter()
            .map(|(user, _, _)| user)
            .collect();
        assert_eq!(users, vec!["u-owner", "u-stays"]);
        // Reported, because their *role* has to be retracted too and that is not this type's to do.
        assert_eq!(refreshed.dropped, vec!["u-gone".to_owned()]);
        // A grantee seen here for the *first* time is not a republish: `admit_sharee` and `announce`
        // own first admission, and `republish_session_key` publishes right after calling this.
        assert!(refreshed.republish.is_empty(), "{:?}", refreshed.republish);
    }

    /// The owner is never dropped by a revocation, whichever door it arrives through.
    ///
    /// Their access comes from ownership rather than from a share, so a relay bug or a spoofed
    /// `share.revoked` naming them would otherwise lock the machine's own user out of it.
    #[test]
    fn the_owner_cannot_be_revoked() {
        let mut grantees = Grantees::new();
        grantees.set_owner(&MachineOwnerResponse {
            relay_grantee: None,
            devices: None,
            upk: None,
            display_name: "Owner".to_owned(),
            public_key: "owner-key".to_owned(),
            user_id: "u-owner".to_owned(),
        });
        assert!(!grantees.revoke("u-owner"));
        assert_eq!(
            held(&grantees),
            vec![("u-owner".to_owned(), None, "owner-key".to_owned())]
        );
        // ...and a sharee is.
        assert!(grantees.admit(&share("u-a", "k1")));
        assert!(grantees.revoke("u-a"));
        assert!(
            !grantees.revoke("u-a"),
            "a second revocation is not new information"
        );
        assert_eq!(
            held(&grantees),
            vec![("u-owner".to_owned(), None, "owner-key".to_owned())]
        );
    }

    /// A user a live push spoke about mid-fetch keeps what the push established, in **both**
    /// directions.
    ///
    /// The snapshot is unversioned, so without this a reconciliation that started before the event
    /// would undo it: re-admitting a user revoked mid-fetch, or dropping one granted mid-fetch.
    #[test]
    fn a_live_change_during_a_fetch_outranks_the_snapshot_it_races() {
        let mut grantees = Grantees::new();
        // Granted mid-fetch, so absent from the list the fetch returns. Must survive.
        assert!(grantees.admit(&share("u-fresh", "k-fresh")));
        // Revoked mid-fetch, so still *present* in the list the fetch returns. Must not come back.
        let refreshed = grantees.replace_shares(
            &[share("u-fresh", "k-stale"), share("u-revoked", "k-old")],
            &["u-fresh", "u-revoked"].into_iter().collect(),
        );
        assert_eq!(
            refreshed,
            ShareRefresh::default(),
            "a live-named user is not reconciled"
        );
        assert_eq!(
            held(&grantees),
            vec![("u-fresh".to_owned(), None, "k-fresh".to_owned())]
        );
    }

    /// A relay that says nothing about devices still gets a grantee, sealed to the one key it named
    /// and stamped with no device id.
    ///
    /// The compatibility floor in the direction nobody looks at: a daemon that only understood
    /// `devices` would seal to *nobody* against a relay that predates #180, trading a two-device
    /// bug for a total outage.
    #[test]
    fn a_relay_that_names_no_devices_still_yields_one_grantee() {
        let mut grantees = Grantees::new();
        assert!(grantees.admit(&share("u-a", "k1")));
        assert_eq!(
            held(&grantees),
            vec![("u-a".to_owned(), None, "k1".to_owned())]
        );
    }

    /// One user, two devices: both are entitled, in the relay's order, each with its own id.
    ///
    /// This is issue #180 at the level of the set. With `by_user: BTreeMap<String, String>` the
    /// second device is not merely mis-ordered, it is absent — there is nowhere to put it.
    #[test]
    fn every_device_of_one_user_is_entitled() {
        let mut grantees = Grantees::new();
        assert!(grantees.admit(&share_with_devices(
            "u-a",
            &[("d-laptop", "k1"), ("d-desk", "k2")]
        )));
        assert_eq!(
            held(&grantees),
            vec![
                (
                    "u-a".to_owned(),
                    Some("d-laptop".to_owned()),
                    "k1".to_owned()
                ),
                ("u-a".to_owned(), Some("d-desk".to_owned()), "k2".to_owned()),
            ]
        );
    }

    /// A newly enrolled device is news, and so is a retired one — both must republish, and a
    /// re-announcement of the same set must not.
    #[test]
    fn admitting_notices_a_device_appearing_and_disappearing() {
        let mut grantees = Grantees::new();
        assert!(grantees.admit(&share_with_devices("u-a", &[("d-laptop", "k1")])));
        assert!(!grantees.admit(&share_with_devices("u-a", &[("d-laptop", "k1")])));
        assert!(grantees.admit(&share_with_devices(
            "u-a",
            &[("d-laptop", "k1"), ("d-desk", "k2")]
        )));
        assert!(grantees.admit(&share_with_devices("u-a", &[("d-laptop", "k1")])));
        // ...and the reduced set is what is *held*, not merely what was reported as news. An
        // implementation that returned true and kept both would pass every assertion above while
        // handing the retired machine every rotated key. (Raised by an independent review.)
        assert_eq!(
            held(&grantees),
            vec![(
                "u-a".to_owned(),
                Some("d-laptop".to_owned()),
                "k1".to_owned()
            )]
        );
    }

    /// Two entries sharing a device id collapse to the first.
    ///
    /// Unreachable from the shipping relay -- `Device.id` is a primary key and the join filters
    /// `id <> ''` -- and fenced anyway, because the failure it prevents is silent: two boxes with
    /// the same relay primary key mean the second replaces the first, so which of the grantee's
    /// machines ends up dark depends on write order. Both spellings of the collision are covered:
    /// a repeated id, and two entries carrying none. (Raised by an independent review.)
    #[test]
    fn devices_sharing_an_id_collapse_rather_than_racing_for_one_row() {
        let mut grantees = Grantees::new();
        assert!(grantees.admit(&share_with_devices("u-a", &[("d-1", "k1"), ("d-1", "k2")])));
        assert_eq!(
            held(&grantees),
            vec![("u-a".to_owned(), Some("d-1".to_owned()), "k1".to_owned())]
        );

        let mut unnamed = share("u-b", "k1");
        unnamed.devices = Some(vec![
            DeviceKey {
                device_id: None,
                public_key: "k1".to_owned(),
                cert: None,
                sig: None,
            },
            DeviceKey {
                device_id: None,
                public_key: "k2".to_owned(),
                cert: None,
                sig: None,
            },
        ]);
        assert!(grantees.admit(&unnamed));
        assert_eq!(
            held(&grantees)
                .into_iter()
                .filter(|(user, _, _)| user == "u-b")
                .collect::<Vec<_>>(),
            vec![("u-b".to_owned(), None, "k1".to_owned())]
        );
    }

    /// An empty `devices` takes the same fallback an absent one does.
    ///
    /// The relay cannot produce `{publicKey: k, devices: []}` -- see `devices_of` -- and reading it
    /// as "no devices" would leave a machine whose *owner* was described that way publishing no
    /// grants at all, which is a worse failure than degrading to the pre-#180 shape.
    #[test]
    fn an_empty_device_list_degrades_to_the_scalar_rather_than_to_nobody() {
        let mut grantees = Grantees::new();
        let mut empty = share("u-a", "k1");
        empty.devices = Some(Vec::new());
        assert!(grantees.admit(&empty));
        assert_eq!(
            held(&grantees),
            vec![("u-a".to_owned(), None, "k1".to_owned())]
        );
    }

    /// A refresh prunes a *device* the relay no longer lists, not only a withdrawn user.
    ///
    /// `admit` only ever grows, so without this a device revoked at the relay would keep receiving
    /// every rotated session key for as long as the daemon stayed up — the same silent
    /// over-sharing `replace_shares` exists to stop, one level down.
    #[test]
    fn replacing_shares_drops_a_device_the_relay_no_longer_lists() {
        let mut grantees = Grantees::new();
        assert!(grantees.admit(&share_with_devices(
            "u-a",
            &[("d-laptop", "k1"), ("d-gone", "k2")]
        )));
        grantees.replace_shares(
            &[share_with_devices("u-a", &[("d-laptop", "k1")])],
            &BTreeSet::new(),
        );
        assert_eq!(
            held(&grantees),
            vec![(
                "u-a".to_owned(),
                Some("d-laptop".to_owned()),
                "k1".to_owned()
            )]
        );
    }

    /// The owner's device set is read the same way a sharee's is.
    #[test]
    fn the_owner_is_entitled_on_every_device_the_relay_serves() {
        let mut grantees = Grantees::new();
        grantees.set_owner(&MachineOwnerResponse {
            relay_grantee: None,
            devices: Some(vec![
                DeviceKey {
                    device_id: Some("d-1".to_owned()),
                    public_key: "k1".to_owned(),
                    cert: None,
                    sig: None,
                },
                DeviceKey {
                    device_id: Some("d-2".to_owned()),
                    public_key: "k2".to_owned(),
                    cert: None,
                    sig: None,
                },
            ]),
            display_name: "Owner".to_owned(),
            public_key: "k1".to_owned(),
            user_id: "u-owner".to_owned(),
            upk: None,
        });
        // ...and survives a refresh that does not mention them, with both devices intact.
        grantees.replace_shares(&[], &BTreeSet::new());
        assert_eq!(
            held(&grantees),
            vec![
                (
                    "u-owner".to_owned(),
                    Some("d-1".to_owned()),
                    "k1".to_owned()
                ),
                (
                    "u-owner".to_owned(),
                    Some("d-2".to_owned()),
                    "k2".to_owned()
                ),
            ]
        );
    }
}
