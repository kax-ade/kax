package relay

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/jsonx"
)

// ShareManifestDomainPrefix separates owner-signed share-list manifests from every other Ed25519
// signature the account root produces (e.g. device certificates).
const ShareManifestDomainPrefix = "cadre-share-manifest:v1:"

// ErrManifestVersionConflict is returned when a `PUT /machines/{id}/share-manifest` supplies a
// version lower than the stored manifest, or the same version with different bytes.
var ErrManifestVersionConflict = errors.New("relay: share manifest version conflict")

// ShareManifestEntry is one sharee authorized by the machine owner's signed share manifest
// (issues #941, #981). Field declaration order is the canonical JSON wire order.
type ShareManifestEntry struct {
	UserID    string    `json:"userId"`
	Role      ShareRole `json:"role"`
	UPK       string    `json:"upk"`
	ExpiresAt string    `json:"expiresAt,omitempty"`
}

// ShareManifestBody is the canonical signed payload of an owner-signed share-list manifest.
// Field declaration order is the canonical JSON wire order across TS, Rust, and Go.
type ShareManifestBody struct {
	MachineID   string               `json:"machineId"`
	OwnerUserID string               `json:"ownerUserId"`
	OwnerUPK    string               `json:"ownerUpk"`
	Version     int64                `json:"version"`
	IssuedAt    string               `json:"issuedAt"`
	Entries     []ShareManifestEntry `json:"entries"`
}

// SignedShareManifest is the stored and wire-level owner-signed share manifest.
type SignedShareManifest struct {
	Manifest ShareManifestBody `json:"manifest"`
	Sig      string            `json:"sig"`
}

// CanonicalShareManifestBytes produces the exact UTF-8 bytes signed and verified by TypeScript,
// Rust, and Go: `"cadre-share-manifest:v1:"` concatenated with compact JSON (HTML escaping off,
// empty entries encoded as `[]` rather than `null`, fields in declaration order).
func CanonicalShareManifestBytes(body ShareManifestBody) ([]byte, error) {
	if body.Entries == nil {
		body.Entries = []ShareManifestEntry{}
	}
	var buf bytes.Buffer
	buf.WriteString(ShareManifestDomainPrefix)
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(body); err != nil {
		return nil, fmt.Errorf("relay: encoding canonical share manifest: %w", err)
	}
	// json.Encoder.Encode appends a trailing '\n'; strip it to match JSON.stringify / serde_json.
	out := buf.Bytes()
	if len(out) > 0 && out[len(out)-1] == '\n' {
		out = out[:len(out)-1]
	}
	return out, nil
}

// DecodeSignedShareManifest decodes a `PUT /machines/{id}/share-manifest` body using case-sensitive
// jsonx parsing (issue #105).
func DecodeSignedShareManifest(raw []byte) (SignedShareManifest, error) {
	members, err := jsonx.Object(raw)
	if err != nil {
		return SignedShareManifest{}, err
	}
	sig, ok := jsonx.RequiredString(members, "sig", 1)
	if !ok {
		return SignedShareManifest{}, errors.New("missing sig")
	}
	manifestRaw, ok := members["manifest"]
	if !ok {
		return SignedShareManifest{}, errors.New("missing manifest")
	}
	manifestMembers, err := jsonx.Object(manifestRaw)
	if err != nil {
		return SignedShareManifest{}, err
	}
	machineID, ok := jsonx.RequiredString(manifestMembers, "machineId", 1)
	if !ok {
		return SignedShareManifest{}, errors.New("missing machineId")
	}
	ownerUserID, ok := jsonx.RequiredString(manifestMembers, "ownerUserId", 1)
	if !ok {
		return SignedShareManifest{}, errors.New("missing ownerUserId")
	}
	ownerUPK, ok := jsonx.RequiredString(manifestMembers, "ownerUpk", 1)
	if !ok {
		return SignedShareManifest{}, errors.New("missing ownerUpk")
	}
	versionRaw, ok := manifestMembers["version"]
	if !ok {
		return SignedShareManifest{}, errors.New("missing version")
	}
	var version int64
	if err := json.Unmarshal(versionRaw, &version); err != nil || version < 1 {
		return SignedShareManifest{}, errors.New("invalid version")
	}
	// Reject non-integer JSON numbers like 1.5 (json.Unmarshal into int64 already rejects 1.5,
	// and string/null/bool are rejected too).
	issuedAt, ok := jsonx.RequiredString(manifestMembers, "issuedAt", 1)
	if !ok {
		return SignedShareManifest{}, errors.New("missing issuedAt")
	}
	entriesRaw, ok := manifestMembers["entries"]
	if !ok {
		return SignedShareManifest{}, errors.New("missing entries")
	}
	var rawEntries []json.RawMessage
	if err := json.Unmarshal(entriesRaw, &rawEntries); err != nil || rawEntries == nil {
		return SignedShareManifest{}, errors.New("invalid entries")
	}
	entries := make([]ShareManifestEntry, 0, len(rawEntries))
	for _, entryRaw := range rawEntries {
		entryMembers, err := jsonx.Object(entryRaw)
		if err != nil {
			return SignedShareManifest{}, err
		}
		userID, ok := jsonx.RequiredString(entryMembers, "userId", 1)
		if !ok {
			return SignedShareManifest{}, errors.New("missing userId")
		}
		roleStr, ok := jsonx.RequiredString(entryMembers, "role", 1)
		if !ok {
			return SignedShareManifest{}, errors.New("missing role")
		}
		role, validRole := ParseShareRole(roleStr)
		if !validRole {
			return SignedShareManifest{}, fmt.Errorf("invalid share role %q", roleStr)
		}
		upk, ok := jsonx.RequiredString(entryMembers, "upk", 1)
		if !ok {
			return SignedShareManifest{}, errors.New("missing upk")
		}
		var expiresAt string
		if expRaw, present := entryMembers["expiresAt"]; present && string(expRaw) != "null" {
			if err := json.Unmarshal(expRaw, &expiresAt); err != nil || expiresAt == "" {
				return SignedShareManifest{}, errors.New("invalid expiresAt")
			}
		}
		entries = append(entries, ShareManifestEntry{
			UserID:    userID,
			Role:      role,
			UPK:       upk,
			ExpiresAt: expiresAt,
		})
	}
	return SignedShareManifest{
		Manifest: ShareManifestBody{
			MachineID:   machineID,
			OwnerUserID: ownerUserID,
			OwnerUPK:    ownerUPK,
			Version:     version,
			IssuedAt:    issuedAt,
			Entries:     entries,
		},
		Sig: sig,
	}, nil
}

// VerifyShareManifest validates every semantic constraint and verifies the owner's Ed25519
// detached signature over the canonical bytes.
//
// `expectedOwnerUPK`, when non-empty, pins the signer to the owner's registered account root
// (`User.recoveryPublicKey`), preventing a signer from substituting an arbitrary keypair.
func VerifyShareManifest(signed SignedShareManifest, expectedMachineID, expectedOwnerUserID, expectedOwnerUPK string) error {
	m := signed.Manifest
	if m.MachineID != expectedMachineID {
		return errors.New("manifest machineId mismatch")
	}
	if m.OwnerUserID != expectedOwnerUserID {
		return errors.New("manifest ownerUserId mismatch")
	}
	if m.OwnerUPK == "" {
		return errors.New("manifest ownerUpk is empty")
	}
	if expectedOwnerUPK != "" && m.OwnerUPK != expectedOwnerUPK {
		return errors.New("manifest ownerUpk does not match owner's account root")
	}
	if m.Version < 1 {
		return errors.New("manifest version must be positive")
	}
	if _, err := time.Parse(time.RFC3339Nano, m.IssuedAt); err != nil {
		return errors.New("manifest issuedAt must be an RFC3339 timestamp")
	}
	seen := make(map[string]struct{}, len(m.Entries))
	for _, entry := range m.Entries {
		if entry.UserID == "" {
			return errors.New("manifest entry userId is empty")
		}
		if entry.UserID == m.OwnerUserID {
			return errors.New("manifest must not list the machine owner as a sharee")
		}
		if _, dup := seen[entry.UserID]; dup {
			return fmt.Errorf("duplicate sharee %q in manifest", entry.UserID)
		}
		seen[entry.UserID] = struct{}{}
		if _, ok := ParseShareRole(string(entry.Role)); !ok {
			return fmt.Errorf("invalid share role %q", entry.Role)
		}
		if _, err := decodeEd25519PublicKey(entry.UPK); err != nil {
			return fmt.Errorf("invalid sharee upk for %q: %w", entry.UserID, err)
		}
		if entry.ExpiresAt != "" {
			if _, err := time.Parse(time.RFC3339Nano, entry.ExpiresAt); err != nil {
				return fmt.Errorf("invalid expiresAt for %q", entry.UserID)
			}
		}
	}
	pub, err := decodeEd25519PublicKey(m.OwnerUPK)
	if err != nil {
		return fmt.Errorf("invalid ownerUpk: %w", err)
	}
	sig, err := base64.StdEncoding.DecodeString(signed.Sig)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return errors.New("invalid signature encoding")
	}
	canonical, err := CanonicalShareManifestBytes(m)
	if err != nil {
		return err
	}
	if !ed25519.Verify(pub, canonical, sig) {
		return errors.New("invalid manifest signature")
	}
	return nil
}

func decodeEd25519PublicKey(b64 string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("not a 32-byte base64 ed25519 public key")
	}
	return ed25519.PublicKey(raw), nil
}
