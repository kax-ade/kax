package challenge

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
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

// #873: issuance holds nothing, so no volume of challenges -- the old pending cap was 10,000, and
// ~100 addresses kept it full -- stops the next caller from being issued one and verifying it.
func TestNoVolumeOfIssuedChallengesRefusesTheNextCaller(t *testing.T) {
	store := New(Config{})
	for i := range 20_000 {
		if _, err := store.Create("flood-key"); err != nil {
			t.Fatalf("Create %d: %v", i, err)
		}
	}
	publicKey, sign := keyPair(t)
	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("a fresh caller was refused a challenge after a flood: %v", err)
	}
	if _, ok := store.Consume(issued.ChallengeID, sign(issued.Nonce)); !ok {
		t.Error("a fresh caller's challenge did not verify after a flood")
	}
}

// The id is the challenge, so it has to be unforgeable: an altered id, an id from another process
// (another MAC key), and one that is not an id at all are each refused.
func TestAChallengeIdCannotBeForgedOrAltered(t *testing.T) {
	store := New(Config{})
	publicKey, sign := keyPair(t)
	otherKey, signAsOther := keyPair(t)

	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	payload, mac, _ := strings.Cut(issued.ChallengeID, ".")
	raw, err := idEncoding.DecodeString(payload)
	if err != nil {
		t.Fatalf("the id's payload does not decode: %v", err)
	}

	// Swap the key the challenge was issued for, keeping the MAC: the caller would now be asking
	// the store to accept a signature by a key of its choosing.
	swapped := append(append([]byte{}, raw[:payloadHeader]...), otherKey...)
	if _, ok := store.Consume(idEncoding.EncodeToString(swapped)+"."+mac, signAsOther(issued.Nonce)); ok {
		t.Error("an id re-keyed to another public key verified")
	}
	// Push the expiry out.
	extended := append([]byte{}, raw...)
	extended[1] ^= 0x7f
	if _, ok := store.Consume(idEncoding.EncodeToString(extended)+"."+mac, sign(issued.Nonce)); ok {
		t.Error("an id with an altered expiry verified")
	}
	// Minted by another process.
	elsewhere, err := New(Config{}).Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, ok := store.Consume(elsewhere.ChallengeID, sign(elsewhere.Nonce)); ok {
		t.Error("an id minted under another MAC key verified")
	}
	for _, junk := range []string{"", ".", "no-dot", issued.ChallengeID + "x", "." + mac, payload + "."} {
		if _, ok := store.Consume(junk, sign(issued.Nonce)); ok {
			t.Errorf("the junk id %q verified", junk)
		}
	}
	// And none of that spent the real one: only a presentation of *this* id does.
	if _, ok := store.Consume(issued.ChallengeID, sign(issued.Nonce)); !ok {
		t.Error("the untouched id no longer verifies")
	}
}

// The consumed set is bounded, and a full one neither refuses sign-in nor forgets an id in a way
// that makes it redeemable again (#873 review): it evicts its oldest expiry groups and refuses
// anything at or below them.
func TestAFullConsumedSetEvictsWithoutRefusingSignInOrReopeningReplay(t *testing.T) {
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	store := New(Config{MaxConsumed: 64, Now: func() time.Time { return now }})
	publicKey, sign := keyPair(t)

	// A real sign-in first, whose signed response an attacker has somehow captured.
	early, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	earlySignature := sign(early.Nonce)
	if _, ok := store.Consume(early.ChallengeID, earlySignature); !ok {
		t.Fatal("the first sign-in did not verify")
	}

	// Then a flood of garbage verifications, spread over the next few seconds, overflowing the cap.
	for range 1_000 {
		now = now.Add(5 * time.Millisecond)
		issued, err := store.Create("flood-key")
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		store.Consume(issued.ChallengeID, "garbage")
	}
	if count := store.ConsumedCount(); count > 64 {
		t.Errorf("the consumed set holds %d entries, above its cap of 64", count)
	}

	// The captured response has been evicted from the set, and must still not verify.
	if _, ok := store.Consume(early.ChallengeID, earlySignature); ok {
		t.Error("a consumed challenge verified again after the flood evicted it")
	}
	// And a caller arriving after the flood signs in.
	now = now.Add(time.Second)
	fresh, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, ok := store.Consume(fresh.ChallengeID, sign(fresh.Nonce)); !ok {
		t.Error("a fresh caller could not verify once the consumed set was full")
	}
}

// Expiry is an offset on the monotonic clock from the store's origin, not a wall-clock instant, so
// stepping the wall clock back cannot revive an id that expired and was forgotten (#873 review).
// Go cannot fake a wall-clock step under a fixed monotonic reading, so this pins the property that
// provides it: what the id carries is the offset, measured from a `time.Now()` taken at start-up.
func TestAChallengeCarriesItsExpiryAsAMonotonicOffset(t *testing.T) {
	store := New(Config{TTL: time.Minute})
	if store.origin.Round(0) == store.origin {
		t.Fatal("the store's origin has no monotonic reading, so wall-clock steps move its expiries")
	}
	issued, err := store.Create("key")
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	payload, _, _ := strings.Cut(issued.ChallengeID, ".")
	raw, err := idEncoding.DecodeString(payload)
	if err != nil {
		t.Fatal(err)
	}
	expiry := time.Duration(binary.BigEndian.Uint64(raw[1:9]))
	if expiry < time.Minute || expiry > time.Minute+10*time.Second {
		t.Errorf("the id carries expiry %v; want the TTL past a just-taken origin, not a timestamp", expiry)
	}
}

// An id has one accepted spelling: CR/LF, which Strict base64 would otherwise skip, is refused.
func TestAChallengeIdWithALineBreakIsRefused(t *testing.T) {
	store := New(Config{})
	publicKey, sign := keyPair(t)
	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, ok := store.Consume(issued.ChallengeID[:10]+"\n"+issued.ChallengeID[10:], sign(issued.Nonce)); ok {
		t.Error("an id with a line break in it verified")
	}
}

// Expiry is decided by Consume from the id, not by whether a sweep happened to run.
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
	// Expiry is read from the id itself, not from any state a sweep maintains.
	if _, ok := store.Consume(issued.ChallengeID, signature); ok {
		t.Error("an expired challenge verified")
	}
	if count := store.ConsumedCount(); count != 0 {
		t.Errorf("an expired id was recorded as consumed (%d); it is refused on its own", count)
	}
}

func TestChallengeIdsAndNoncesAreUnpredictable(t *testing.T) {
	store := New(Config{})
	idShape := regexp.MustCompile(`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$`)

	ids := map[string]bool{}
	nonces := map[string]bool{}
	for range 64 {
		issued, err := store.Create("key")
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		if !idShape.MatchString(issued.ChallengeID) {
			t.Fatalf("challenge id %q is not a URL-safe payload and a 32-byte MAC", issued.ChallengeID)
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
	if count := store.ConsumedCount(); count != 16*16 {
		t.Errorf("the consumed set holds %d ids, want one per verification (256)", count)
	}
}

// The key travels inside the id, so its length bounds what an anonymous caller is handed and has
// to present back.
func TestCreateRefusesAPublicKeyThatCannotBeOne(t *testing.T) {
	store := New(Config{})

	atTheLimit := strings.Repeat("A", MaxPublicKeyLength)
	if _, err := store.Create(atTheLimit); err != nil {
		t.Fatalf("a key at exactly the limit was refused: %v", err)
	}
	if _, err := store.Create(atTheLimit + "A"); !errors.Is(err, ErrPublicKeyTooLong) {
		t.Fatalf("a key one byte over the limit returned %v, want ErrPublicKeyTooLong", err)
	}
	// A real key is nowhere near the limit -- this is a size bound, not a shape check.
	if MaxPublicKeyLength < 44 {
		t.Error("the limit is below a base64 Ed25519 public key, so it refuses real clients")
	}
}
