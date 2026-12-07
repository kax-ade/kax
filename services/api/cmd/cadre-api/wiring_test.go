package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"github.com/AlayaGear/gear-cadre/services/api/internal/config"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/server"
)

// #995 §2: `POST /auth/challenge` lives on AccountRoutes and `POST /enroll/machine` lives on
// OrgRoutes; both must share one challenge store so a challenge issued by the former is redeemable
// by the latter, and Accounts.RefuseLegacyKeyProof must track server.LegacyKeyProofRefused().
func TestAPIServerSharesOneChallengeStoreAcrossAccountsAndOrg(t *testing.T) {
	cfg := buildAPIServerConfig(apiServerDeps{
		cfg: &config.Config{
			DatabaseSchema:     "api",
			RequireKeyProof:    true,
			RequireEnrollProof: true,
		},
		database: &db.DB{Reader: &sql.DB{}},
	})
	if cfg.Accounts == nil || cfg.Org == nil {
		t.Fatalf("expected both Accounts and Org routes to be configured")
	}
	if cfg.Accounts.Challenges == nil {
		t.Fatal("Accounts.Challenges is nil")
	}
	if cfg.Accounts.Challenges != cfg.Org.Challenges {
		t.Fatal("Accounts.Challenges and Org.Challenges do not share one *challenge.Store")
	}
	if cfg.Accounts.RefuseLegacyKeyProof != server.LegacyKeyProofRefused() || !cfg.Accounts.RefuseLegacyKeyProof {
		t.Fatalf("Accounts.RefuseLegacyKeyProof = %v, want true (floor >= %s)", cfg.Accounts.RefuseLegacyKeyProof, server.KeyBindingProofSince)
	}

	// Prove end-to-end store sharing: a challenge minted through Accounts.Challenges is redeemed
	// once through Org.Challenges with the enroll-machine binding transcript.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(pub)
	issued, err := cfg.Accounts.Challenges.Create(pubB64)
	if err != nil {
		t.Fatalf("Accounts.Challenges.Create: %v", err)
	}
	transcript := challenge.KeyBindingTranscript(challenge.PurposeEnrollMachine, pubB64, issued.Nonce)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(transcript)))
	if gotKey, legacy, ok := cfg.Org.Challenges.ConsumeFor(issued.ChallengeID, sig, challenge.PurposeEnrollMachine, false); !ok || legacy || gotKey != pubB64 {
		t.Fatalf("Org.Challenges.ConsumeFor = (%q, %v, %v), want (%q, false, true)", gotKey, legacy, ok, pubB64)
	}
	// Single-use across the shared store: replaying on Accounts.Challenges fails.
	if _, _, ok := cfg.Accounts.Challenges.ConsumeFor(issued.ChallengeID, sig, challenge.PurposeEnrollMachine, false); ok {
		t.Fatal("replaying a challenge redeemed by Org.Challenges succeeded on Accounts.Challenges")
	}
}
