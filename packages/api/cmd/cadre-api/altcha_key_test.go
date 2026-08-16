package main

import (
	"bytes"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/altcha"
)

// The empty case, which is the one worth a test.
//
// An unset ALTCHA_HMAC_KEY means the gate is off. Deriving from it would produce a
// well-formed 32-byte key out of nothing but the issuer -- a public string -- so the challenge
// route would come up signing challenges anybody could forge, while looking configured. That
// is strictly worse than the gate being off, and it is a one-character mistake away.
func TestAnUnsetAltchaKeyStaysUnset(t *testing.T) {
	if got := deriveAltchaKey("", "cadre-api"); got != nil {
		t.Fatalf("derived %d bytes from an unset key; the gate must stay off", len(got))
	}
}

func TestAConfiguredAltchaKeyIsBoundToTheIssuer(t *testing.T) {
	const shared = "one-key-copied-into-two-deployments!!"

	production := deriveAltchaKey(shared, "cadre-api")
	staging := deriveAltchaKey(shared, "cadre-api-staging")

	if bytes.Equal(production, staging) {
		t.Error("two issuers produced the same key; a proof would be spendable in both")
	}
	if bytes.Equal(production, []byte(shared)) {
		t.Error("the configured key was passed through unbound")
	}
	if want := altcha.DeriveKey([]byte(shared), "cadre-api"); !bytes.Equal(production, want) {
		t.Error("wire-up does not agree with altcha.DeriveKey")
	}
}
