package loadgen

import (
	"crypto/ed25519"
	"crypto/sha256"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// The token claims a harness relay is configured to accept. Deliberately not production's values:
// a relay configured for the harness must not accept a production token, and a production relay
// must not accept a harness token -- different issuer and audiences make both refusals automatic.
const (
	Issuer          = "cadre-loadgen"
	UserAudience    = "cadre-relay-loadgen"
	MachineAudience = "cadre-relay-uplink-loadgen"
)

// Identity is the signing key and the machine enrolment key a run mints its credentials from.
//
// Derived from fixed sentences rather than generated, so that `cadre-loadgen prepare` can write a
// relay's JWKS once and a later `cadre-loadgen run -url` can mint tokens that relay accepts. These
// keys protect nothing: they are published in this source file, and the issuer and audiences above
// keep them from meaning anything to a real deployment.
type Identity struct {
	issuer *tokens.Issuer
	jwks   tokens.JWKS
	// One enrolment key for every machine. The relay checks that the proof's key matches the
	// token's `cnf.jkt` and that the signature verifies, so the per-handshake cost is identical
	// whether the machines share a key or not.
	machinePrivate ed25519.PrivateKey
	machinePublic  string
	machineJKT     string
}

// NewIdentity builds the harness identity.
func NewIdentity() (*Identity, error) {
	seed := sha256.Sum256([]byte("cadre-loadgen token signer -- not a secret"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		return nil, fmt.Errorf("loadgen: cannot build a signer: %w", err)
	}
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer: Issuer, UserAudience: UserAudience, MachineAudience: MachineAudience,
		// Long enough for any sweep; a token that expired mid-run would read as a relay failure.
		AccessTokenTTL: 12 * time.Hour,
	})
	if err != nil {
		return nil, fmt.Errorf("loadgen: cannot build an issuer: %w", err)
	}
	machineSeed := sha256.Sum256([]byte("cadre-loadgen machine enrolment key -- not a secret"))
	private := ed25519.NewKeyFromSeed(machineSeed[:])
	public, _ := private.Public().(ed25519.PublicKey)
	encoded := tokens.MachineKeyEncoding.EncodeToString(public)
	jkt, err := tokens.KeyThumbprint(encoded)
	if err != nil {
		return nil, fmt.Errorf("loadgen: cannot thumbprint the machine key: %w", err)
	}
	return &Identity{
		issuer: issuer, jwks: signer.JWKS(),
		machinePrivate: private, machinePublic: encoded, machineJKT: jkt,
	}, nil
}

// JWKS is the key set a relay must trust to accept this identity's tokens.
func (i *Identity) JWKS() tokens.JWKS { return i.jwks }

func (i *Identity) userToken(id string) (string, error) {
	return i.issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: id})
}

func (i *Identity) machineToken(id string) (string, error) {
	return i.issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindMachine, ID: id, KeyThumbprint: i.machineJKT})
}

// proof signs the relay's challenge the way pop.go verifies it: over
// `cadre-relay-pop:v1:<machineID>:<nonce>`.
func (i *Identity) proof(machineID, nonce string) (publicKey, signature string) {
	transcript := []byte("cadre-relay-pop:v1:" + machineID + ":" + nonce)
	sig := ed25519.Sign(i.machinePrivate, transcript)
	return i.machinePublic, tokens.MachineKeyEncoding.EncodeToString(sig)
}
