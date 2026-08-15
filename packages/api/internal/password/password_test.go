package password

import (
	"strings"
	"testing"
)

func TestHashRoundTrips(t *testing.T) {
	encoded, err := Hash("correct horse battery staple")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if !strings.HasPrefix(encoded, "$argon2id$v=19$") {
		t.Errorf("Hash produced %q, which is not the encoding the relay writes", encoded)
	}
	if !Verify(encoded, "correct horse battery staple") {
		t.Error("Verify rejected the password that was just hashed")
	}
	if Verify(encoded, "correct horse battery stapl") {
		t.Error("Verify accepted a near-miss password")
	}
}

// TestHashUsesTheRelaysParameters pins the encoded cost line.
//
// Not cosmetic: a Go-minted hash with parameters `@node-rs/argon2` cannot afford (a memory cost
// above the relay's) would be a row the relay could no longer verify after a rollback of the
// cutover, which is the failure mode this whole slice exists to keep off the table.
func TestHashUsesTheRelaysParameters(t *testing.T) {
	encoded, err := Hash("hunter2-Long-enough")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	const want = "$argon2id$v=19$m=19456,t=2,p=1$"
	if !strings.HasPrefix(encoded, want) {
		t.Errorf("Hash produced %q; the relay's parameters are %q", encoded, want)
	}
}

func TestHashIsSalted(t *testing.T) {
	first, err := Hash("samepass1")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	second, err := Hash("samepass1")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if first == second {
		t.Error("two hashes of one password are identical, so the salt is not random")
	}
	if !Verify(first, "samepass1") || !Verify(second, "samepass1") {
		t.Error("a salted hash did not verify")
	}
}

// TestVerifyRejectsMalformedEncodings is the "never panic, never accept" table.
//
// Every entry is something a corrupt or hostile `passwordHash` column could hold. The relay's
// verifyPassword wraps its call in try/catch and answers false; this answers false too, and the
// consequence of getting it wrong is not a 500 but an authentication bypass -- so the empty
// hash, the empty digest and the truncated forms are all here.
func TestVerifyRejectsMalformedEncodings(t *testing.T) {
	for _, testCase := range []struct {
		name    string
		encoded string
	}{
		{"empty", ""},
		{"not an encoding", "hunter2"},
		{"bcrypt", "$2b$12$K3JNi5xVBQZJ8hVQ0BvhzeYFqXqZ9ZKQnZqZ8hVQ0BvhzeYFqXqZ9"},
		{"no leading dollar", "argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"too few fields", "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA"},
		{"too many fields", "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA$extra"},
		{"unknown variant", "$argon2x$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"argon2d", "$argon2d$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"version 16", "$argon2id$v=16$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"no version field", "$argon2id$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"unknown parameter", "$argon2id$v=19$m=19456,t=2,p=1,keyid=Zm9v$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"missing parallelism", "$argon2id$v=19$m=19456,t=2$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"parameters out of order", "$argon2id$v=19$t=2,m=19456,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"padded base64", "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="},
		{"base64url salt", "$argon2id$v=19$m=19456,t=2,p=1$AAAA-AAAAAAAAAAA_AAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"empty salt", "$argon2id$v=19$m=19456,t=2,p=1$$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"empty digest", "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$"},
		{"salt too short", "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"digest too short", "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAA"},
		{"zero time cost", "$argon2id$v=19$m=19456,t=0,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"zero parallelism", "$argon2id$v=19$m=19456,t=2,p=0$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"memory below 8*p", "$argon2id$v=19$m=1,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"memory cost overflows uint32", "$argon2id$v=19$m=4294967296,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"negative time cost", "$argon2id$v=19$m=19456,t=-2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"leading plus on a number", "$argon2id$v=19$m=+19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"parallelism above 255", "$argon2id$v=19$m=19456,t=2,p=256$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
		{"memory cost that would allocate 16 GiB", "$argon2id$v=19$m=16777216,t=1,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			// Runs the real password too: a parser that failed *open* would accept anything.
			if Verify(testCase.encoded, "hunter2-Long-enough") {
				t.Errorf("Verify accepted a malformed hash: %q", testCase.encoded)
			}
			if Verify(testCase.encoded, "") {
				t.Errorf("Verify accepted a malformed hash with an empty password: %q", testCase.encoded)
			}
		})
	}
}

// TestVerifyRejectsATamperedDigest is the one-bit case: a hash whose digest was edited must
// fail even though every structural check passes.
func TestVerifyRejectsATamperedDigest(t *testing.T) {
	encoded, err := Hash("hunter2-Long-enough")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	cut := strings.LastIndex(encoded, "$")
	digest := encoded[cut+1:]
	flipped := "B"
	if digest[0] == 'B' {
		flipped = "C"
	}
	tampered := encoded[:cut+1] + flipped + digest[1:]
	if Verify(tampered, "hunter2-Long-enough") {
		t.Error("Verify accepted a hash whose digest was edited")
	}
}

// TestMaxMemoryCostIsBelowTheAllocationATamperedRowCouldAskFor states the bound in a place a
// change to it has to pass through.
//
// The `m=` field is read from the database. If a row's `passwordHash` were ever corrupted or
// written by something other than the relay, an unbounded `m` is a single failed login that
// asks Go to allocate that many kibibytes -- an OOM kill triggered by an anonymous request to
// `POST /auth/login`. The relay has no such bound because the Rust crate imposes its own; this
// states one, well above anything a real deployment would configure.
func TestMaxMemoryCostIsBelowTheAllocationATamperedRowCouldAskFor(t *testing.T) {
	const oneGiBInKiB = 1 << 20
	if maxMemoryCost > oneGiBInKiB {
		t.Errorf("maxMemoryCost is %d KiB, which lets one login allocate more than 1 GiB", maxMemoryCost)
	}
	if maxMemoryCost < defaultMemoryCost {
		t.Errorf("maxMemoryCost %d is below the relay's own memory cost %d, so real hashes fail",
			maxMemoryCost, defaultMemoryCost)
	}
}
