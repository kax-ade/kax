package challenge

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// keyPair mints an Ed25519 pair encoded the way a client presents it: standard, padded base64,
// which is what `@cadre/crypto`'s `b64` produces.
func keyPair(t *testing.T) (publicKey string, sign func(nonce string) string) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return base64.StdEncoding.EncodeToString(public), func(nonce string) string {
		raw, err := base64.StdEncoding.DecodeString(nonce)
		if err != nil {
			t.Fatalf("the nonce this store issued is not standard base64: %v", err)
		}
		return base64.StdEncoding.EncodeToString(ed25519.Sign(private, raw))
	}
}

func TestASignedChallengeResolvesToItsPublicKey(t *testing.T) {
	store := New(Config{})
	publicKey, sign := keyPair(t)

	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	resolved, ok := store.Consume(issued.ChallengeID, sign(issued.Nonce))
	if !ok || resolved != publicKey {
		t.Fatalf("Consume returned (%q, %v), want (%q, true)", resolved, ok, publicKey)
	}
}

// One attempt per challenge, success or failure. Both halves matter: replay of a *successful*
// verify would be a second token from one signature, and retry after a *failed* one would turn
// a captured nonce into an offline target that stays redeemable.
func TestAChallengeIsConsumedByEitherOutcome(t *testing.T) {
	store := New(Config{})
	publicKey, sign := keyPair(t)

	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	signature := sign(issued.Nonce)
	if _, ok := store.Consume(issued.ChallengeID, signature); !ok {
		t.Fatal("the first verification failed")
	}
	if _, ok := store.Consume(issued.ChallengeID, signature); ok {
		t.Error("a challenge was redeemed twice")
	}

	failed, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, ok := store.Consume(failed.ChallengeID, "not-a-signature"); ok {
		t.Fatal("a garbage signature verified")
	}
	if _, ok := store.Consume(failed.ChallengeID, sign(failed.Nonce)); ok {
		t.Error("a challenge survived a failed attempt, so it can be attacked offline and then used")
	}
}

func TestAnExpiredChallengeIsRefused(t *testing.T) {
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := New(Config{TTL: time.Minute, Now: func() time.Time { return now }})
	publicKey, sign := keyPair(t)

	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	signature := sign(issued.Nonce)

	// Exactly at the TTL is expired: the relay's test is `expiresAt <= now`.
	now = now.Add(time.Minute)
	if _, ok := store.Consume(issued.ChallengeID, signature); ok {
		t.Error("a challenge verified at exactly its expiry; the relay refuses that")
	}
}

// The signature is checked against the *challenge's* key, not against whatever the caller would
// like. Without this, holding any key would authenticate as any other.
func TestASignatureFromAnotherKeyIsRefused(t *testing.T) {
	store := New(Config{})
	publicKey, _ := keyPair(t)
	_, signAsSomebodyElse := keyPair(t)

	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, ok := store.Consume(issued.ChallengeID, signAsSomebodyElse(issued.Nonce)); ok {
		t.Error("a signature by an unrelated key resolved to the challenge's public key")
	}
}

// Every one of these reaches `ed25519.Verify`, which **panics** on a key or signature of the
// wrong length -- and both arrive in an unauthenticated request body.
func TestMalformedInputsAreRefusedRatherThanPanicking(t *testing.T) {
	for _, testCase := range []struct {
		name      string
		publicKey string
		signature string
	}{
		{"unknown id", base64.StdEncoding.EncodeToString(make([]byte, 32)), "AAAA"},
		{"public key is not base64", "!!!not base64!!!", "AAAA"},
		{"public key is too short", base64.StdEncoding.EncodeToString([]byte("short")), "AAAA"},
		{"public key is too long", base64.StdEncoding.EncodeToString(make([]byte, 64)), "AAAA"},
		{"empty public key", "", ""},
		{"signature is not base64", base64.StdEncoding.EncodeToString(make([]byte, 32)), "!!!"},
		{"signature is the wrong length", base64.StdEncoding.EncodeToString(make([]byte, 32)),
			base64.StdEncoding.EncodeToString(make([]byte, 32))},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			store := New(Config{})
			issued, err := store.Create(testCase.publicKey)
			if err != nil {
				t.Fatalf("Create: %v", err)
			}
			if _, ok := store.Consume(issued.ChallengeID, testCase.signature); ok {
				t.Error("a malformed challenge verified")
			}
			// And an id that was never issued.
			if _, ok := store.Consume("00000000-0000-4000-8000-000000000000", testCase.signature); ok {
				t.Error("an unissued challenge id verified")
			}
		})
	}
}

// The bound the relay does not have. An unauthenticated caller must not be able to grow this
// map without limit, and the refusal has to be an error the route can answer 503 to rather than
// a silent eviction of somebody else's live challenge.
func TestCreateRefusesOnceThePendingMapIsFull(t *testing.T) {
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := New(Config{TTL: time.Minute, MaxPending: 4, Now: func() time.Time { return now }})

	for i := range 4 {
		if _, err := store.Create("key"); err != nil {
			t.Fatalf("Create %d: %v", i, err)
		}
	}
	if _, err := store.Create("key"); !errors.Is(err, ErrTooManyPending) {
		t.Fatalf("the fifth Create returned %v, want ErrTooManyPending", err)
	}

	// And it recovers on its own: the entries expire, the next Create sweeps, and the store is
	// usable again without an operator.
	now = now.Add(2 * time.Minute)
	if _, err := store.Create("key"); err != nil {
		t.Fatalf("Create after the pending challenges expired: %v", err)
	}
	if count := store.PendingCount(); count != 1 {
		t.Errorf("the store holds %d challenges after the sweep, want 1", count)
	}
}

// The sweep is amortised rather than per-call (the relay's is O(n) on every issuance), so this
// pins the property that makes that safe: expiry is decided by Consume, not by whether a sweep
// happened to run.
func TestAnUnsweptExpiredChallengeIsStillRefused(t *testing.T) {
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := New(Config{TTL: time.Minute, Now: func() time.Time { return now }})
	publicKey, sign := keyPair(t)

	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	signature := sign(issued.Nonce)

	now = now.Add(time.Hour)
	// Nothing has called Create since, so no sweep has run and the entry is still in the map.
	if count := store.PendingCount(); count != 1 {
		t.Fatalf("the expired entry was swept by something; this test no longer tests what it names")
	}
	if _, ok := store.Consume(issued.ChallengeID, signature); ok {
		t.Error("an expired but unswept challenge verified")
	}
}

func TestChallengeIdsAndNoncesAreUnpredictable(t *testing.T) {
	store := New(Config{})
	uuidShape := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

	ids := map[string]bool{}
	nonces := map[string]bool{}
	for range 64 {
		issued, err := store.Create("key")
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		if !uuidShape.MatchString(issued.ChallengeID) {
			t.Fatalf("challenge id %q is not the UUIDv4 shape randomUUID() produces", issued.ChallengeID)
		}
		if ids[issued.ChallengeID] {
			t.Fatalf("a challenge id repeated: %q", issued.ChallengeID)
		}
		if nonces[issued.Nonce] {
			t.Fatalf("a nonce repeated: %q", issued.Nonce)
		}
		// Padded standard base64 of 32 bytes: 44 characters ending in '='. The client decodes
		// with `atob`, so the alphabet and the padding are contract, not formatting.
		if len(issued.Nonce) != 44 || !strings.HasSuffix(issued.Nonce, "=") {
			t.Fatalf("nonce %q is not padded standard base64 of 32 bytes", issued.Nonce)
		}
		ids[issued.ChallengeID] = true
		nonces[issued.Nonce] = true
	}
}

// The store is reachable from every request goroutine, so its concurrency is a property rather
// than an assumption. Run under -race, this is where a missing lock shows up.
func TestConcurrentIssueAndVerify(t *testing.T) {
	store := New(Config{})
	publicKey, sign := keyPair(t)

	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 16 {
				issued, err := store.Create(publicKey)
				if err != nil {
					t.Errorf("Create: %v", err)
					return
				}
				if _, ok := store.Consume(issued.ChallengeID, sign(issued.Nonce)); !ok {
					t.Error("a challenge issued by this goroutine did not verify")
					return
				}
			}
		}()
	}
	wg.Wait()
	if count := store.PendingCount(); count != 0 {
		t.Errorf("%d challenges leaked", count)
	}
}

// The bound the count-only cap does not give. `publicKey` is stored verbatim and unvalidated for
// the whole TTL, so without a length limit `DefaultMaxPending` bounds the number of entries and
// not their size: 10,000 megabyte keys is 10 GB of retained heap an anonymous caller can arrange.
// Found in review.
func TestCreateRefusesAPublicKeyThatCannotBeOne(t *testing.T) {
	store := New(Config{})

	atTheLimit := strings.Repeat("A", MaxPublicKeyLength)
	if _, err := store.Create(atTheLimit); err != nil {
		t.Fatalf("a key at exactly the limit was refused: %v", err)
	}
	if _, err := store.Create(atTheLimit + "A"); !errors.Is(err, ErrPublicKeyTooLong) {
		t.Fatalf("a key one byte over the limit returned %v, want ErrPublicKeyTooLong", err)
	}
	// Distinct from the full-map refusal, because the caller's answer differs: this one is a 400
	// and that one is a 503.
	if errors.Is(ErrPublicKeyTooLong, ErrTooManyPending) {
		t.Error("the two refusals are the same error, so the route cannot answer them differently")
	}
	// A real key is nowhere near the limit -- this is a size bound, not a shape check.
	if MaxPublicKeyLength < 44 {
		t.Error("the limit is below a base64 Ed25519 public key, so it refuses real clients")
	}
}
