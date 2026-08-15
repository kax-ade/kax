// Package challenge is the sign-a-nonce half of `POST /auth/challenge` + `POST /auth/verify`.
//
// # In memory, like the relay -- and the argument, because it is not obvious
//
// The relay keeps pending challenges in an in-process `Map` with a 60 s TTL (`RelayAuth` in
// `packages/relay/src/auth.ts`). A second service with its own memory means a challenge issued
// by one and verified by the other fails, so the choice of where the state lives is a real one.
// The alternative was a table. It was rejected, and the reason that decided it is not "tables
// are heavier":
//
//   - **A table would put `POST /auth/challenge` behind the writer generation.** Challenges are
//     rows, rows in `public` belong to the fenced identity group or to a new table `cadre-api`
//     would own; either way the route becomes a write. Before the bump, a gated
//     `/auth/challenge` answers 501 -- so device and machine authentication would be *broken by
//     the deploy that was supposed to make the flip survivable*, which is the exact failure this
//     work exists to avoid. In memory, both challenge routes work identically before and after
//     the bump, because neither is a write.
//   - **The route is unauthenticated.** A table turns "anybody who can reach the port" into
//     "anybody who can insert rows", and the defence is then a sweeper, an index and a rate
//     limit rather than a bounded map.
//   - **The window is one client's two consecutive requests, 60 s apart at most.** Nothing about
//     a challenge needs to outlive a process, and a challenge that survives a restart is a
//     credential that survives a restart.
//
// What that costs, stated plainly rather than left to be discovered:
//
//   - **The two services do not share challenges.** `/auth/challenge` and `/auth/verify` must
//     move together, and until they do, whichever service Caddy routes them to must be the same
//     one for both. §3.2's single origin makes that a routing rule rather than a client change.
//   - **Two `cadre-api` replicas do not share them either**, exactly as two relay replicas do
//     not today. A client that hits replica A for the challenge and replica B for the verify is
//     told 401; with a round-robin balancer that is a 50% failure rate. Note that **a retry does
//     not converge**: each attempt is an independent draw over the replicas, so a client
//     retrying is flipping a coin rather than making progress -- it succeeds eventually with
//     probability 1 and it never becomes reliable. Raised in review, and the correction matters,
//     because "the client retries" reads like a mitigation and is not one. **A multi-replica
//     deployment therefore needs session affinity on `/auth/challenge` and `/auth/verify`, or
//     one replica.** The alternative is shared state, which is the table this package declined,
//     and if affinity ever becomes impossible that trade should be revisited rather than
//     patched around.
//
// # The relay's O(n) sweep is not reproduced
//
// `createChallenge` iterates the whole map on **every** call to evict expired entries. That is
// O(n) per issuance on a route an anonymous caller controls the rate of. This sweeps at most
// once per TTL (and once when the map is full), which is the same eviction with the quadratic
// removed: an entry's *observable* lifetime is unchanged, because Consume checks expiry on the
// entry it found rather than trusting that a sweep has run.
package challenge

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"
)

// DefaultTTL matches the relay's `challengeTtlMs` default of 60 s.
const DefaultTTL = 60 * time.Second

// DefaultMaxPending bounds the map.
//
// The relay has no such bound: its map grows until the next `createChallenge` sweeps it, so a
// caller issuing challenges faster than they expire grows the heap without limit. This refuses
// instead, and the refusal is what makes the memory cost of an unauthenticated route a number
// somebody chose. 10,000 pending challenges is ~1 MB and is far above any real handshake rate.
const DefaultMaxPending = 10_000

// ErrTooManyPending reports that the pending map is full. Retryable: entries expire.
var ErrTooManyPending = errors.New("challenge: too many challenges are pending")

// MaxPublicKeyLength bounds the key a caller may ask for a challenge over.
//
// # Why a length limit exists on a value that is otherwise unvalidated
//
// The key is stored verbatim for up to 60 seconds and is **not** validated -- see Create for why
// checking its shape would make the route an oracle. A count-only bound (DefaultMaxPending) then
// bounds the number of entries and not their size: with a 1 MiB request body, 10,000 pending
// challenges is 10 GB of retained heap that an anonymous caller can arrange. Raised in review;
// the "roughly 1 MB" this package used to claim assumed every key was a normal 44-byte one.
//
// 1 KiB is about twenty times an Ed25519 key's base64 encoding and is not a shape check: nothing
// in that range is refused that any real client sends, and nothing above it is a public key. It
// is a divergence from the relay, which accepts any string and fails the verification later --
// accepted deliberately, because the alternative is an unauthenticated memory amplifier.
const MaxPublicKeyLength = 1024

// ErrPublicKeyTooLong reports a key above MaxPublicKeyLength. Distinct from ErrTooManyPending
// because the caller's answer differs: this one is the caller's fault (400) and that one is not
// (503).
var ErrPublicKeyTooLong = errors.New("challenge: that public key is too long to be one")

// b64 is the encoding the relay's `@cadre/crypto` uses: standard alphabet, **padded** (`btoa`).
// A nonce this service emits is decoded by `b64decode` on the client, so the padding is part of
// the contract rather than a formatting preference.
var b64 = base64.StdEncoding

type pending struct {
	publicKey string
	nonce     []byte
	expiresAt time.Time
}

// Store holds the challenges this process has issued and not yet consumed.
//
// Safe for concurrent use. The mutex covers the map and the sweep bookkeeping; every operation
// is O(1) except the sweep, which is amortised to at most one pass per TTL.
type Store struct {
	ttl         time.Duration
	maxPending  int
	now         func() time.Time
	mu          sync.Mutex
	pending     map[string]pending
	lastSweptAt time.Time
}

// Config is the store's policy. Zero values take the defaults.
type Config struct {
	TTL        time.Duration
	MaxPending int
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
}

func New(config Config) *Store {
	ttl := config.TTL
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	maxPending := config.MaxPending
	if maxPending <= 0 {
		maxPending = DefaultMaxPending
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	return &Store{ttl: ttl, maxPending: maxPending, now: now, pending: map[string]pending{}}
}

// Issued is what `POST /auth/challenge` answers: an opaque id and a nonce to sign.
type Issued struct {
	ChallengeID string `json:"challengeId"`
	Nonce       string `json:"nonce"`
}

// Create issues a challenge for a public key.
//
// The public key is **not validated** here, matching the relay: `createChallenge` stores
// whatever string it was given and the verification fails later. Validating it would turn this
// route into an oracle for whether a given key is well formed, and the relay does not.
//
// 32 bytes of `crypto/rand` for the nonce, as the relay uses. An entropy failure is an error
// rather than a degraded nonce: a predictable challenge is a signature an attacker can prepare
// in advance.
func (s *Store) Create(publicKey string) (Issued, error) {
	// The one property of the key this checks, and it is a size and not a shape. See
	// MaxPublicKeyLength.
	if len(publicKey) > MaxPublicKeyLength {
		return Issued{}, ErrPublicKeyTooLong
	}
	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		return Issued{}, fmt.Errorf("challenge: cannot read a nonce: %w", err)
	}
	id, err := newChallengeID()
	if err != nil {
		return Issued{}, err
	}

	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()

	// Amortised, not per-call: see the package doc. The second condition is what keeps the cap
	// from refusing while the map is full of expired entries.
	if now.Sub(s.lastSweptAt) >= s.ttl || len(s.pending) >= s.maxPending {
		s.sweepLocked(now)
	}
	if len(s.pending) >= s.maxPending {
		return Issued{}, ErrTooManyPending
	}

	s.pending[id] = pending{publicKey: publicKey, nonce: nonce, expiresAt: now.Add(s.ttl)}
	return Issued{ChallengeID: id, Nonce: b64.EncodeToString(nonce)}, nil
}

// Consume returns the challenge's public key when the signature over its nonce is valid, and
// **removes the challenge either way**.
//
// Removing on failure as well as on success is the relay's behaviour and is the replay defence:
// a challenge is one attempt. Without it, a captured nonce could be attacked offline and then
// redeemed.
//
// Every failure -- unknown id, expired, undecodable signature, wrong key length, bad signature
// -- is one answer, because the caller turns all of them into a single 401 and a verifier that
// distinguished them would say which part of a forgery was wrong.
func (s *Store) Consume(challengeID, signature string) (string, bool) {
	now := s.now()

	s.mu.Lock()
	issued, found := s.pending[challengeID]
	delete(s.pending, challengeID)
	s.mu.Unlock()

	if !found || !issued.expiresAt.After(now) {
		// `expiresAt <= now` is expired, matching the relay's `challenge.expiresAt <= now`.
		return "", false
	}
	publicKey, err := b64.DecodeString(issued.publicKey)
	if err != nil || len(publicKey) != ed25519.PublicKeySize {
		// The length check is not defensive tidiness: `ed25519.Verify` **panics** on a key of
		// the wrong size, and the key came from an unauthenticated request body.
		return "", false
	}
	rawSignature, err := b64.DecodeString(signature)
	if err != nil || len(rawSignature) != ed25519.SignatureSize {
		return "", false
	}
	if !ed25519.Verify(publicKey, issued.nonce, rawSignature) {
		return "", false
	}
	return issued.publicKey, true
}

// PendingCount is the current map size, for a test and for a future metric. Not a route.
func (s *Store) PendingCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.pending)
}

// sweepLocked drops expired entries. The caller holds the mutex.
func (s *Store) sweepLocked(now time.Time) {
	for id, entry := range s.pending {
		if !entry.expiresAt.After(now) {
			delete(s.pending, id)
		}
	}
	s.lastSweptAt = now
}

// newChallengeID mints the opaque id, in the shape `randomUUID()` produces.
//
// A UUIDv4 rather than a counter or a cuid, for one property: the id is handed to an
// unauthenticated caller and then presented back, so it must carry no information and must not
// be guessable. 122 bits of `crypto/rand` is both.
func newChallengeID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("challenge: cannot read a challenge id: %w", err)
	}
	raw[6] = (raw[6] & 0x0f) | 0x40 // version 4
	raw[8] = (raw[8] & 0x3f) | 0x80 // variant 10
	text := hex.EncodeToString(raw)
	return text[0:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:], nil
}
