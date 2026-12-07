//! Owner-signed share-list manifest verification and monotonic version persistence (issues #941, #981).
//!
//! In a `private` workspace, the relay's share list is untrusted for authorization: a hostile relay
//! could add an attacker's account as a sharee and the daemon would pin that attacker's root on
//! first contact. An owner-signed share manifest closes that hole by requiring the machine owner's
//! pinned account root (`ownerUpk`) to sign the complete list of authorized sharees, their roles,
//! and their account root public keys (`upk`) at a monotonically increasing `version`.
//!
//! Omitting a sharee from a newer version revokes them. Persisting the highest accepted version per
//! binding prevents a hostile relay from replaying an older manifest to re-admit a revoked sharee.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Mutex;

use cadre_crypto::{b64_encode, verify_detached};
use cadre_protocol::generated::{
    ShareManifestBody, ShareManifestEntry, ShareRole, SignedShareManifest,
};

/// Domain-separation prefix prepended to the canonical manifest JSON before signing.
pub const SHARE_MANIFEST_DOMAIN_PREFIX: &str = "cadre-share-manifest:v1:";

/// Canonical UTF-8 bytes signed by the machine owner's account root (`usk`).
///
/// Assembled member by member in `ShareManifestBody`'s declaration order (matching Go's
/// `CanonicalShareManifestBytes` and TypeScript's `canonicalShareManifestBytes`), with only the
/// individual scalar values escaped by `serde_json` so key ordering can never drift.
#[must_use]
pub fn canonical_share_manifest_bytes(body: &ShareManifestBody) -> Vec<u8> {
    let j = |s: &str| serde_json::to_string(s).expect("JSON string escaping is infallible");
    let mut out = String::with_capacity(256);
    out.push_str(SHARE_MANIFEST_DOMAIN_PREFIX);
    out.push_str("{\"machineId\":");
    out.push_str(&j(&body.machine_id));
    out.push_str(",\"ownerUserId\":");
    out.push_str(&j(&body.owner_user_id));
    out.push_str(",\"ownerUpk\":");
    out.push_str(&j(&body.owner_upk));
    out.push_str(",\"version\":");
    out.push_str(&body.version.to_string());
    out.push_str(",\"issuedAt\":");
    out.push_str(&j(&body.issued_at));
    out.push_str(",\"entries\":[");
    for (idx, entry) in body.entries.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let role = match entry.role {
            ShareRole::Collaborator => "collaborator",
            ShareRole::Observer => "observer",
        };
        out.push_str("{\"userId\":");
        out.push_str(&j(&entry.user_id));
        out.push_str(",\"role\":");
        out.push_str(&j(role));
        out.push_str(",\"upk\":");
        out.push_str(&j(&entry.upk));
        if let Some(expires_at) = &entry.expires_at {
            if !expires_at.is_empty() {
                out.push_str(",\"expiresAt\":");
                out.push_str(&j(expires_at));
            }
        }
        out.push('}');
    }
    out.push_str("]}");
    out.into_bytes()
}

/// Why a signed share manifest was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShareManifestError {
    /// Manifest names a different machine id than this binding's machine.
    WrongMachine,
    /// Manifest names a different owner user id than this machine's owner.
    WrongOwner,
    /// Manifest was signed under a different root than this machine's pinned owner root.
    WrongOwnerRoot,
    /// Manifest version is non-positive or older than the highest accepted version (rollback).
    VersionRollback {
        /// Version claimed by the incoming manifest.
        got: i64,
        /// Highest version already accepted for this binding.
        min: i64,
    },
    /// Same version as already accepted, but carrying different bytes (equivocation).
    VersionConflict,
    /// Manifest lists the machine owner as a sharee or repeats a sharee user id.
    InvalidEntries(&'static str),
    /// Detached Ed25519 signature did not verify under the pinned owner root.
    BadSignature,
}

impl std::fmt::Display for ShareManifestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WrongMachine => write!(f, "manifest targets a different machine"),
            Self::WrongOwner => write!(f, "manifest names a different owner"),
            Self::WrongOwnerRoot => write!(f, "manifest root does not match pinned owner root"),
            Self::VersionRollback { got, min } => {
                write!(
                    f,
                    "manifest version {got} is older than accepted version {min}"
                )
            }
            Self::VersionConflict => {
                write!(
                    f,
                    "manifest version collides with different previously accepted content"
                )
            }
            Self::InvalidEntries(reason) => write!(f, "manifest entries invalid: {reason}"),
            Self::BadSignature => write!(f, "manifest signature did not verify against owner root"),
        }
    }
}

impl std::error::Error for ShareManifestError {}

/// A verified owner-signed share-list manifest held by a private-workspace forwarder.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedShareManifest {
    /// Monotonic version number.
    pub version: i64,
    /// Exact canonical bytes that verified, for idempotent same-version checks.
    pub canonical_bytes: Vec<u8>,
    /// Detached signature that verified.
    pub sig: String,
    /// Authorized sharees indexed by `user_id`.
    pub entries: BTreeMap<String, ShareManifestEntry>,
}

impl VerifiedShareManifest {
    /// Look up one sharee, returning `None` when absent or when `expires_at` is in the past.
    #[must_use]
    pub fn active_entry(&self, user_id: &str, now_rfc3339: &str) -> Option<&ShareManifestEntry> {
        let entry = self.entries.get(user_id)?;
        if let Some(expires_at) = &entry.expires_at {
            if !expires_at.is_empty() && expires_at.as_str() <= now_rfc3339 {
                return None;
            }
        }
        Some(entry)
    }

    /// Every sharee user id currently authorized and non-expired at `now_rfc3339`.
    #[must_use]
    pub fn active_user_ids(&self, now_rfc3339: &str) -> BTreeSet<String> {
        self.entries
            .iter()
            .filter_map(|(uid, entry)| {
                if let Some(expires_at) = &entry.expires_at {
                    if !expires_at.is_empty() && expires_at.as_str() <= now_rfc3339 {
                        return None;
                    }
                }
                Some(uid.clone())
            })
            .collect()
    }
}

/// Cap a relay-reported share role to the owner-signed role so a hostile relay cannot escalate an
/// observer to a collaborator.
#[must_use]
pub fn cap_share_role(relay_role: ShareRole, manifest_role: ShareRole) -> ShareRole {
    match (relay_role, manifest_role) {
        (ShareRole::Collaborator, ShareRole::Collaborator) => ShareRole::Collaborator,
        _ => ShareRole::Observer,
    }
}

/// Verify an owner-signed share manifest against this machine's pinned owner root, persisted
/// monotonic high-water mark, and optional in-memory current manifest.
///
/// # Errors
///
/// Returns a [`ShareManifestError`] naming the exact check that failed.
pub fn verify_share_manifest(
    signed: &SignedShareManifest,
    expected_machine_id: &str,
    expected_owner_user_id: Option<&str>,
    pinned_owner_upk: &str,
    persisted: Option<&AcceptedManifestMark>,
    current: Option<&VerifiedShareManifest>,
) -> Result<VerifiedShareManifest, ShareManifestError> {
    let m = &signed.manifest;
    let min_version = persisted.map_or(0, |mark| mark.version);
    if m.machine_id != expected_machine_id {
        return Err(ShareManifestError::WrongMachine);
    }
    if let Some(owner_id) = expected_owner_user_id {
        if m.owner_user_id != owner_id {
            return Err(ShareManifestError::WrongOwner);
        }
    }
    if m.owner_upk != pinned_owner_upk {
        return Err(ShareManifestError::WrongOwnerRoot);
    }
    if m.version < 1 || m.version < min_version {
        return Err(ShareManifestError::VersionRollback {
            got: m.version,
            min: min_version.max(1),
        });
    }
    let mut entries = BTreeMap::new();
    for entry in &m.entries {
        if entry.user_id.is_empty() || entry.upk.is_empty() {
            return Err(ShareManifestError::InvalidEntries("empty userId or upk"));
        }
        if entry.user_id == m.owner_user_id {
            return Err(ShareManifestError::InvalidEntries("owner listed as sharee"));
        }
        if entries
            .insert(entry.user_id.clone(), entry.clone())
            .is_some()
        {
            return Err(ShareManifestError::InvalidEntries(
                "duplicate sharee userId",
            ));
        }
    }

    let canonical = canonical_share_manifest_bytes(m);
    let canonical_b64 = b64_encode(&canonical);
    if !verify_detached(&canonical_b64, &signed.sig, pinned_owner_upk) {
        return Err(ShareManifestError::BadSignature);
    }

    if let Some(mark) = persisted {
        if m.version == mark.version
            && (mark.canonical_b64.as_deref() != Some(canonical_b64.as_str())
                || mark.sig.as_deref() != Some(signed.sig.as_str()))
        {
            return Err(ShareManifestError::VersionConflict);
        }
    }

    if let Some(prev) = current {
        if m.version == prev.version
            && (canonical != prev.canonical_bytes || signed.sig != prev.sig)
        {
            return Err(ShareManifestError::VersionConflict);
        }
    }

    Ok(VerifiedShareManifest {
        version: m.version,
        canonical_bytes: canonical,
        sig: signed.sig.clone(),
        entries,
    })
}

/// Persisted high-water mark for the highest accepted owner-signed share manifest.
///
/// Storing the canonical bytes and signature alongside `version` closes same-version equivocation
/// across daemon restarts: after restart, a different owner-signed manifest at the same version
/// is rejected with [`ShareManifestError::VersionConflict`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedManifestMark {
    /// Highest accepted manifest version number (`>= 1`).
    pub version: i64,
    /// Base64-encoded canonical manifest bytes (`canonical_share_manifest_bytes`) for `version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_b64: Option<String>,
    /// Owner root Ed25519 signature over `canonical_b64` for `version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sig: Option<String>,
}

impl AcceptedManifestMark {
    /// Build a persisted mark from a freshly verified manifest.
    #[must_use]
    pub fn from_verified(verified: &VerifiedShareManifest) -> Self {
        Self {
            version: verified.version,
            canonical_b64: Some(b64_encode(&verified.canonical_bytes)),
            sig: Some(verified.sig.clone()),
        }
    }
}

/// Persisted monotonic high-water mark for accepted share manifest versions, one per binding.
///
/// Prevents a hostile relay from replaying an older valid owner-signed manifest or substituting a
/// conflicting manifest at the same version after a daemon restart.
pub trait ShareManifestVersionStore: Send + Sync {
    /// Highest accepted manifest mark so far (`None` when no manifest has been accepted yet).
    fn get(&self) -> Option<AcceptedManifestMark>;
    /// Record an accepted manifest mark monotonically (only advances when `mark.version` is
    /// strictly greater than any stored mark, or populates missing digest for the same version).
    fn record(&self, mark: AcceptedManifestMark) -> AcceptedManifestMark;
}

/// Process-local manifest version store, used by default in tests and embedders without disk state.
#[derive(Debug, Default)]
pub struct MemoryManifestVersions {
    mark: Mutex<Option<AcceptedManifestMark>>,
}

impl MemoryManifestVersions {
    /// Starts empty (no manifest accepted yet).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

impl ShareManifestVersionStore for MemoryManifestVersions {
    fn get(&self) -> Option<AcceptedManifestMark> {
        self.mark
            .lock()
            .expect("manifest version mutex poisoned")
            .clone()
    }

    fn record(&self, mark: AcceptedManifestMark) -> AcceptedManifestMark {
        let mut guard = self.mark.lock().expect("manifest version mutex poisoned");
        let should_replace = match guard.as_ref() {
            None => true,
            Some(prev) => mark.version > prev.version,
        };
        if should_replace {
            *guard = Some(mark);
        }
        guard.clone().expect("mark just initialized")
    }
}

static FILE_MEMORY: Mutex<BTreeMap<PathBuf, AcceptedManifestMark>> = Mutex::new(BTreeMap::new());

/// File-backed monotonic manifest version store, one JSON file per binding.
#[derive(Debug)]
pub struct FileManifestVersions {
    path: PathBuf,
    log: fn(&str),
}

impl FileManifestVersions {
    /// Keep this binding's high-water manifest mark in `path`.
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            log: |line| eprintln!("{line}"),
        }
    }

    fn load_disk(&self) -> Option<AcceptedManifestMark> {
        let text = std::fs::read_to_string(&self.path).ok()?;
        let trimmed = text.trim();
        if let Ok(mark) = serde_json::from_str::<AcceptedManifestMark>(trimmed) {
            return (mark.version > 0).then_some(mark);
        }
        // Backward-compat: legacy plain integer file (no canonical digest recorded).
        serde_json::from_str::<i64>(trimmed)
            .ok()
            .filter(|v| *v > 0)
            .map(|version| AcceptedManifestMark {
                version,
                canonical_b64: None,
                sig: None,
            })
    }

    fn write_disk(&self, mark: &AcceptedManifestMark) {
        let written = (|| -> std::io::Result<()> {
            if let Some(parent) = self.path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let json = serde_json::to_string(mark).map_err(std::io::Error::other)?;
            let temp = self
                .path
                .with_extension(format!("json.{}.tmp", std::process::id()));
            if let Err(err) = std::fs::write(&temp, format!("{json}\n"))
                .and_then(|()| std::fs::rename(&temp, &self.path))
            {
                let _ = std::fs::remove_file(&temp);
                return Err(err);
            }
            Ok(())
        })();
        if let Err(err) = written {
            (self.log)(&format!(
                "[cadred:relay] could not persist share manifest version in {} ({err}); holding in memory",
                self.path.display()
            ));
        }
    }
}

impl ShareManifestVersionStore for FileManifestVersions {
    fn get(&self) -> Option<AcceptedManifestMark> {
        let mut all = FILE_MEMORY
            .lock()
            .expect("manifest version memory mutex poisoned");
        let disk = self.load_disk();
        match (all.get(&self.path).cloned(), disk) {
            (Some(mem), Some(d)) if d.version > mem.version => {
                all.insert(self.path.clone(), d.clone());
                Some(d)
            }
            (Some(mem), _) => Some(mem),
            (None, Some(d)) => {
                all.insert(self.path.clone(), d.clone());
                Some(d)
            }
            (None, None) => None,
        }
    }

    fn record(&self, mark: AcceptedManifestMark) -> AcceptedManifestMark {
        let mut all = FILE_MEMORY
            .lock()
            .expect("manifest version memory mutex poisoned");
        let disk = self.load_disk();
        let best_existing = match (all.get(&self.path).cloned(), disk.clone()) {
            (Some(mem), Some(d)) => Some(if d.version > mem.version { d } else { mem }),
            (Some(mem), None) => Some(mem),
            (None, Some(d)) => Some(d),
            (None, None) => None,
        };
        let next = match best_existing {
            Some(prev) if prev.version >= mark.version => prev,
            _ => mark,
        };
        let should_write = disk.as_ref().is_none_or(|d| next.version > d.version);
        all.insert(self.path.clone(), next.clone());
        if should_write {
            self.write_disk(&next);
        }
        next
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_crypto::sign_detached;

    #[test]
    fn golden_vector_matches_go_and_typescript() {
        // Same deterministic 32-byte seed (0x07) used in Go's share_manifest_test.go and TS's
        // share-manifest.test.ts.
        const OWNER_UPK: &str = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";
        const SHAREE_UPK: &str = "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=";
        const SIG: &str =
            "UcRSqpvMCSVEOWeQWfVPPin63ctfxrQkgtTzjoKXIv545xzQ1U/S3/64Ocj23g5GWg69ODABp9Rqh+CxB7msBg==";

        let body = ShareManifestBody {
            machine_id: "m-1".to_owned(),
            owner_user_id: "u-owner".to_owned(),
            owner_upk: OWNER_UPK.to_owned(),
            version: 1,
            issued_at: "2026-12-08T00:00:00.000Z".to_owned(),
            entries: vec![ShareManifestEntry {
                user_id: "u-sharee".to_owned(),
                role: ShareRole::Observer,
                upk: SHAREE_UPK.to_owned(),
                expires_at: None,
            }],
        };
        let signed = SignedShareManifest {
            manifest: body,
            sig: SIG.to_owned(),
        };
        let verified =
            verify_share_manifest(&signed, "m-1", Some("u-owner"), OWNER_UPK, None, None)
                .expect("golden vector from Go must verify identically in Rust");
        assert_eq!(verified.version, 1);
        assert_eq!(verified.entries["u-sharee"].role, ShareRole::Observer);
        assert_eq!(verified.entries["u-sharee"].upk, SHAREE_UPK);
    }

    #[test]
    fn rejects_rollback_tampering_and_wrong_root() {
        let owner = cadre_crypto::generate_signing_key_pair();
        let sharee = cadre_crypto::generate_signing_key_pair();
        let make = |version: i64, entries: Vec<ShareManifestEntry>| {
            let body = ShareManifestBody {
                machine_id: "m-1".to_owned(),
                owner_user_id: "u-owner".to_owned(),
                owner_upk: owner.public_key.clone(),
                version,
                issued_at: "2026-12-08T00:00:00.000Z".to_owned(),
                entries,
            };
            let sig = sign_detached(
                &b64_encode(&canonical_share_manifest_bytes(&body)),
                &owner.secret_key,
            )
            .expect("sign");
            SignedShareManifest {
                manifest: body,
                sig,
            }
        };

        let v2 = make(
            2,
            vec![ShareManifestEntry {
                user_id: "u-2".to_owned(),
                role: ShareRole::Collaborator,
                upk: sharee.public_key.clone(),
                expires_at: Some("2027-01-01T00:00:00.000Z".to_owned()),
            }],
        );
        let verified_v2 =
            verify_share_manifest(&v2, "m-1", Some("u-owner"), &owner.public_key, None, None)
                .expect("v2 valid");
        let mark_v2 = AcceptedManifestMark::from_verified(&verified_v2);
        assert!(verified_v2
            .active_entry("u-2", "2026-12-08T00:00:00.000Z")
            .is_some());
        assert!(verified_v2
            .active_entry("u-2", "2027-01-01T00:00:00.000Z")
            .is_none());

        // Rollback to v1 is rejected once persisted mark is v2.
        let v1 = make(1, vec![]);
        assert_eq!(
            verify_share_manifest(
                &v1,
                "m-1",
                Some("u-owner"),
                &owner.public_key,
                Some(&mark_v2),
                Some(&verified_v2)
            ),
            Err(ShareManifestError::VersionRollback { got: 1, min: 2 })
        );

        // Tampering fails signature verification.
        let mut tampered = v2.clone();
        tampered.manifest.version = 3;
        assert_eq!(
            verify_share_manifest(
                &tampered,
                "m-1",
                Some("u-owner"),
                &owner.public_key,
                Some(&mark_v2),
                Some(&verified_v2)
            ),
            Err(ShareManifestError::BadSignature)
        );

        // Wrong owner root fails before signature check.
        assert_eq!(
            verify_share_manifest(&v2, "m-1", Some("u-owner"), &sharee.public_key, None, None),
            Err(ShareManifestError::WrongOwnerRoot)
        );

        // Conflicting valid manifest at the same version is rejected even across restart (current = None).
        let equivocating_v2 = make(2, vec![]);
        assert_eq!(
            verify_share_manifest(
                &equivocating_v2,
                "m-1",
                Some("u-owner"),
                &owner.public_key,
                Some(&mark_v2),
                None,
            ),
            Err(ShareManifestError::VersionConflict)
        );
        // Re-delivering the identical v2 manifest across restart succeeds.
        assert!(verify_share_manifest(
            &v2,
            "m-1",
            Some("u-owner"),
            &owner.public_key,
            Some(&mark_v2),
            None,
        )
        .is_ok());
    }

    #[test]
    fn file_manifest_versions_is_monotonic_and_persists_digest_across_reloads() {
        let dir = std::env::temp_dir().join(format!(
            "cadre-manifest-ver-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("b-1.json");
        let store = FileManifestVersions::new(&path);
        assert_eq!(store.get(), None);
        let m3 = AcceptedManifestMark {
            version: 3,
            canonical_b64: Some("Y2Fub24z".to_owned()),
            sig: Some("c2lnMw==".to_owned()),
        };
        let m1 = AcceptedManifestMark {
            version: 1,
            canonical_b64: Some("Y2Fub24x".to_owned()),
            sig: Some("c2lnMQ==".to_owned()),
        };
        assert_eq!(store.record(m3.clone()), m3);
        assert_eq!(store.record(m1), m3);
        // Simulate process restart by dropping the in-memory cache entry and reading from disk.
        FILE_MEMORY.lock().unwrap().remove(&path);
        let store2 = FileManifestVersions::new(&path);
        assert_eq!(store2.get(), Some(m3));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
