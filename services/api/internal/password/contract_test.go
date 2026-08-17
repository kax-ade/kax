package password

import (
	"context"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

/*
The cross-language argon2 corpus.

This is the highest-consequence test in the package and the reason the package exists in this
shape rather than "whatever Go's argon2 does". At the identity cutover, `POST /auth/login`
stops being served by the relay and starts being served here, against **hashes the relay
wrote**. If Go's argon2id disagrees with `@node-rs/argon2` about one byte, every existing
account is locked out at the moment of the flip, and the failure is indistinguishable from
"everybody suddenly typed their password wrong".

So compatibility is not argued from "both implement RFC 9106". It is measured, in both
directions, against a file neither side can quietly edit into agreement:

  - `relayHashes` were produced by `@node-rs/argon2` with the relay's own options and are
    checked in. TestGoVerifiesHashesTheRelayProduced below verifies each one, and rejects a
    near-miss password against the same hash so a Verify that returned true unconditionally
    would not pass.
  - `goHashes` are produced by Hash here (regenerate with `-update`). They **were** verified by
    `@node-rs/argon2`, in `packages/relay/src/password-contract.test.ts`, until the TypeScript
    relay was deleted and took that half with it. That direction is the one this file cannot
    test: a Go bug that is *self-consistent* -- a wrong-but-stable KDF -- would round-trip
    through Go perfectly and be rejected by any other implementation.

    Losing it costs nothing operationally, because there is no longer a second implementation
    to disagree with: Go is the only thing that hashes a password. `goHashes` is kept anyway,
    as a **regression corpus against this package's own future**: it is the record of what Hash
    produced on the day it was written, so a change to the encoder that is self-consistent --
    and therefore invisible to every round-trip test -- is caught by the one direction that does
    not go through Hash. Verify these against an independent implementation by hand if the
    encoder is ever touched; PHC is a standard format and any argon2 CLI will read them.

The corpus deliberately carries hashes whose parameters differ from the relay's defaults
(`cheap-params`, `parallelism-4`, `64-byte-output`, `32-byte-salt`, `argon2i`). Nothing in the
database has those parameters today, and that is the point: they exercise the *parser* rather
than the one configuration the relay happens to mint, so a Verify that ignored the encoded
parameters and always recomputed with the defaults -- which would verify every real row
correctly, and quietly stop working the day the relay's cost parameters are raised -- goes red.
*/

const fixtureRelPath = "../../testdata/password-contract.json"

type passwordContract struct {
	Note        string         `json:"note"`
	RelayHashes []contractCase `json:"relayHashes"`
	GoHashes    []contractCase `json:"goHashes"`
}

type contractCase struct {
	Name     string `json:"name"`
	Password string `json:"password"`
	Hash     string `json:"hash"`
}

func loadContract(t *testing.T) passwordContract {
	t.Helper()
	raw, err := os.ReadFile(fixtureRelPath)
	if err != nil {
		t.Fatalf("cannot read %s: %v", fixtureRelPath, err)
	}
	var fixture passwordContract
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("cannot parse %s: %v", fixtureRelPath, err)
	}
	return fixture
}

// TestGoVerifiesHashesTheRelayProduced is the lockout test: every hash `@node-rs/argon2` wrote
// verifies here.
func TestGoVerifiesHashesTheRelayProduced(t *testing.T) {
	fixture := loadContract(t)
	if len(fixture.RelayHashes) == 0 {
		t.Fatal("the corpus has no relay-produced hashes, so it proves nothing")
	}
	for _, testCase := range fixture.RelayHashes {
		t.Run(testCase.Name, func(t *testing.T) {
			if !Verify(context.Background(), testCase.Hash, testCase.Password) {
				t.Errorf("Verify rejected a hash the relay produced for this password (%s)", testCase.Name)
			}
			// The negative half. Without it a Verify returning true unconditionally passes the
			// assertion above, and every password in the fleet becomes optional.
			if Verify(context.Background(), testCase.Hash, testCase.Password+"x") {
				t.Errorf("Verify accepted the wrong password against a relay hash (%s)", testCase.Name)
			}
			if Verify(context.Background(), testCase.Hash, "") {
				t.Errorf("Verify accepted an empty password against a relay hash (%s)", testCase.Name)
			}
		})
	}
}

// TestGoHashesInTheCorpusStillVerifyHere guards the *other* direction's fixture.
//
// `goHashes` are checked by the relay's vitest, which cannot fail this Go suite. Without this,
// a change to Hash that broke the encoding would leave stale hashes in the corpus that only the
// relay's test -- run by a different command, in a different language -- would notice.
func TestGoHashesInTheCorpusStillVerifyHere(t *testing.T) {
	fixture := loadContract(t)
	if len(fixture.GoHashes) == 0 {
		t.Fatal("the corpus has no Go-produced hashes; run `go test ./internal/password -update`")
	}
	for _, testCase := range fixture.GoHashes {
		t.Run(testCase.Name, func(t *testing.T) {
			if !Verify(context.Background(), testCase.Hash, testCase.Password) {
				t.Errorf("Verify rejected a hash this package produced (%s)", testCase.Name)
			}
			if Verify(context.Background(), testCase.Hash, testCase.Password+"x") {
				t.Errorf("Verify accepted the wrong password against a Go hash (%s)", testCase.Name)
			}
		})
	}
}

var updateFixture = flag.Bool("update", false, "rewrite the goHashes half of testdata/password-contract.json")

// TestUpdatePasswordContract rewrites the Go half of the corpus.
//
// The relay half is read and written back unchanged: this test must never be able to make the
// relay's hashes agree with Go's, because "regenerate the fixture" would then be the fix for a
// genuine incompatibility.
func TestUpdatePasswordContract(t *testing.T) {
	if !*updateFixture {
		t.Skip("run with -update to rewrite the Go half of testdata/password-contract.json")
	}
	// A guard on the path, copied from the token contract's: this test writes a file, and a
	// relative path is only as safe as the working directory it is resolved against.
	if !strings.HasSuffix(filepath.ToSlash(filepath.Clean(fixtureRelPath)), "testdata/password-contract.json") {
		t.Fatalf("refusing to write %s", fixtureRelPath)
	}

	fixture := loadContract(t)
	fixture.GoHashes = nil
	for _, testCase := range []contractCase{
		{Name: "go-default", Password: "correct horse battery staple"},
		{Name: "go-default-unicode", Password: "pässwörd-日本語-🔐"},
		{Name: "go-default-200-chars", Password: strings.Repeat("x", 200)},
		{Name: "go-default-8-chars", Password: "hunter22"},
	} {
		hash, err := Hash(context.Background(), testCase.Password)
		if err != nil {
			t.Fatalf("Hash(%s): %v", testCase.Name, err)
		}
		testCase.Hash = hash
		fixture.GoHashes = append(fixture.GoHashes, testCase)
	}

	encoded, err := json.MarshalIndent(fixture, "", "  ")
	if err != nil {
		t.Fatalf("marshal the corpus: %v", err)
	}
	if err := os.WriteFile(fixtureRelPath, append(encoded, '\n'), 0o644); err != nil {
		t.Fatalf("write %s: %v", fixtureRelPath, err)
	}
	t.Logf("rewrote the Go half of %s", fixtureRelPath)
}
