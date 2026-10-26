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
// # Stateless issuance: nothing an anonymous caller can fill (#873)
//
// This store used to keep every issued challenge in one process-wide map, capped at 10,000 and
// answering 503 when full. That cap was the attack: `/auth/challenge` is unauthenticated, so about
// a hundred source addresses could keep the map full, and then every device and machine sign-in
// in the fleet was refused -- machines re-authenticate every access-token TTL, so the fleet went
// offline. A per-address share of the map only moves the number (IPv6 addresses are cheap), and
// any shared pool that issuance writes to has the same shape.
//
// So issuance writes nothing. A challenge id is the challenge itself -- its expiry, its nonce and
// the public key it was issued for -- under an HMAC with a key this process draws at start-up.
// `Create` allocates no state and cannot fail for want of room; `Consume` authenticates the id
// with the MAC, so a caller can present only what this process issued, unaltered.
//
// # Single use still needs memory, and it is bounded by work the caller must do
//
// A challenge is one attempt. That needs a record of the ids already presented, kept until each
// one expires. Unlike the old pending map, an entry is written only by `Consume` -- a
// `POST /auth/verify` carrying an id this process minted and has not expired -- so the set holds
// at most one entry per verify request in the last TTL, and verify requests are what the rate
// limiter already bounds per address.
//
// It is capped anyway (DefaultMaxConsumed), and a full set is **not refused** -- the rule
// internal/ratelimit states for its own map: a bound whose failure mode is "sign-in is off for
// everyone" hands an attacker the switch this package exists to take away. Nor is it purged at
// random, which would let a flood evict an id and make its captured response redeemable again.
// Entries are grouped by the tenth of a second their challenge expires in (groupWidth), and a
// full set evicts its **oldest** groups and raises a floor to the newest one evicted: a challenge
// expiring at or below the floor is refused from then on, as if it had expired early. So an
// evicted id can never be presented again. An honest client's challenge is refused only when the
// set has filled with challenges issued at or after its own, inside its own sign-in's round trip
// -- at the default cap, some 175,000 verifications in about a tenth of a second -- and what that
// costs it is one retry.
//
// Expiry is measured on this process's monotonic clock, from an origin taken at start-up, so
// stepping the wall clock back cannot bring an expired (and forgotten) id back to life.
//
// The MAC key is per process, so what the "In memory" section says about replicas still holds: a
// challenge issued by one process verifies only on that process, and a restart invalidates every
// outstanding one.
//
// # The relay's O(n) sweep is not reproduced
//
// `createChallenge` iterates the whole map on **every** call to evict expired entries. That is
// O(n) per issuance on a route an anonymous caller controls the rate of. Here expired entries leave
// a whole group at a time, at most once per group width, and expiry is always decided from the id
// itself rather than from whether anything was dropped.
package challenge

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// DefaultTTL matches the relay's `challengeTtlMs` default of 60 s.
const DefaultTTL = 60 * time.Second

// DefaultMaxConsumed bounds the set of presented ids, and therefore its memory.
//
// One entry is a 16-byte digest and an expiry, roughly 50 bytes in a Go map, so 200,000 is about
// 10 MB. Entries arrive one per `POST /auth/verify` and leave at their challenge's expiry, so the
// set reaching this size means some 200,000 verify attempts inside one TTL -- two thousand
// addresses at the default global limit of 100 a minute -- which is a flood, not a fleet. See the
// package doc for what a full set does instead of refusing.
const DefaultMaxConsumed = 200_000

// MaxPublicKeyLength bounds the key a caller may ask for a challenge over.
//
// The key is **not** validated -- see Create for why checking its shape would make the route an
// oracle. It travels inside the challenge id, so this bounds the id a caller is handed and has to
// present back, and it is the one property of the key this package checks.
//
// 1 KiB is about twenty times an Ed25519 key's base64 encoding and is not a shape check: nothing
// in that range is refused that any real client sends, and nothing above it is a public key. It
// is a divergence from the relay, which accepts any string and fails the verification later.
const MaxPublicKeyLength = 1024

// ErrPublicKeyTooLong reports a key above MaxPublicKeyLength: the caller's fault, and a 400.
var ErrPublicKeyTooLong = errors.New("challenge: that public key is too long to be one")

// b64 is the encoding the relay's `@cadre/crypto` uses: standard alphabet, **padded** (`btoa`).
// A nonce this service emits is decoded by `b64decode` on the client, so the padding is part of
// the contract rather than a formatting preference.
var b64 = base64.StdEncoding

// idEncoding spells the two halves of a challenge id: URL-safe and unpadded, so an id survives a
// query string or a log line unchanged, and Strict, so trailing bits are refused. Strict still
// skips CR and LF, which Consume refuses before decoding. Neither is load-bearing for single use
// -- the consumed set keys on the decoded MAC, so every spelling of one id is one attempt -- but an
// id then has exactly one accepted spelling, which is the simpler thing to reason about.
var idEncoding = base64.RawURLEncoding.Strict()

// idVersion is the first byte of every payload, so a later change of layout is refused as a
// wrong version rather than misparsed.
const idVersion byte = 1

// nonceSize is the relay's 32 bytes of `crypto/rand`.
const nonceSize = 32

// groupWidth is how finely the consumed set groups entries by expiry: the unit it evicts in, and
// so the window inside which a flood can shorten an honest challenge's life. A tenth of a second
// keeps that window below a sign-in's round trip while leaving at most TTL/groupWidth (600) groups.
const groupWidth = 100 * time.Millisecond

// payloadHeader is the version byte, the expiry (nanoseconds after the store's origin), and the
// nonce; the public key is the rest of the payload.
const payloadHeader = 1 + 8 + nonceSize

// Store issues and consumes challenges. Safe for concurrent use.
//
// It holds no issued challenge: see the package doc. The mutex covers only the consumed set.
type Store struct {
	ttl         time.Duration
	maxConsumed int
	now         func() time.Time
	key         []byte
	// origin is the instant expiries are measured from. Taken with a monotonic reading, so
	// `now().Sub(origin)` does not move when the wall clock is stepped.
	origin time.Time

	mu sync.Mutex
	// consumed maps each presented id's digest to the expiry group it is filed under, and groups
	// holds each group's digests, so a whole group can leave at once.
	consumed map[[16]byte]int64
	groups   map[int64][][16]byte
	// floor is the newest expiry group evicted to make room; a challenge expiring in it or
	// earlier is refused. -1 until the first eviction.
	floor int64
	// droppedAt is when expired groups were last dropped, so that runs once per group width.
	droppedAt time.Duration
}

// Config is the store's policy. Zero values take the defaults.
type Config struct {
	TTL         time.Duration
	MaxConsumed int
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
}

// New builds a store with a fresh MAC key. It panics if the system's entropy source fails, which
// is the one failure no caller could answer: a predictable MAC key is a forgeable challenge.
func New(config Config) *Store {
	ttl := config.TTL
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	maxConsumed := config.MaxConsumed
	if maxConsumed <= 0 {
		maxConsumed = DefaultMaxConsumed
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic(fmt.Sprintf("challenge: cannot read a MAC key: %v", err))
	}
	return &Store{
		ttl: ttl, maxConsumed: maxConsumed, now: now, key: key, origin: now(),
		consumed: map[[16]byte]int64{}, groups: map[int64][][16]byte{}, floor: -1,
	}
}

// Issued is what `POST /auth/challenge` answers: an opaque id and a nonce to sign.
type Issued struct {
	ChallengeID string `json:"challengeId"`
	Nonce       string `json:"nonce"`
}

// Create issues a challenge for a public key. It writes nothing: the id carries the challenge.
//
// The public key is **not validated** here, matching the relay: `createChallenge` stores
// whatever string it was given and the verification fails later. Validating it would turn this
// route into an oracle for whether a given key is well formed, and the relay does not.
//
// 32 bytes of `crypto/rand` for the nonce, as the relay uses. An entropy failure is an error
// rather than a degraded nonce: a predictable challenge is a signature an attacker can prepare
// in advance.
func (s *Store) Create(publicKey string) (Issued, error) {
	if len(publicKey) > MaxPublicKeyLength {
		return Issued{}, ErrPublicKeyTooLong
	}
	payload := make([]byte, payloadHeader, payloadHeader+len(publicKey))
	payload[0] = idVersion
	binary.BigEndian.PutUint64(payload[1:9], uint64(s.elapsed(s.now())+s.ttl))
	nonce := payload[9:payloadHeader]
	if _, err := rand.Read(nonce); err != nil {
		return Issued{}, fmt.Errorf("challenge: cannot read a nonce: %w", err)
	}
	payload = append(payload, publicKey...)
	id := idEncoding.EncodeToString(payload) + "." + idEncoding.EncodeToString(s.mac(payload))
	return Issued{ChallengeID: id, Nonce: b64.EncodeToString(nonce)}, nil
}

// Consume returns the challenge's public key when the signature over its nonce is valid, and
// **uses the challenge up either way**. It is the sign-in check (`POST /auth/verify`): the signature
// is over the bare nonce bytes. A binding route uses ConsumeFor instead, whose transcript is never a
// bare nonce, so neither signature verifies as the other (#995 §2).
//
// Using it up on failure as well as on success is the relay's behaviour and is the replay defence:
// a challenge is one attempt. Without it, a captured nonce could be attacked offline and then
// redeemed.
//
// Every failure -- an id this process did not issue, expired, already presented, undecodable
// signature, wrong key length, bad signature -- is one answer, because the caller turns all of
// them into a single 401 and a verifier that distinguished them would say which part of a forgery
// was wrong.
func (s *Store) Consume(challengeID, signature string) (string, bool) {
	redeemed, ok := s.redeem(challengeID, signature)
	if !ok || !ed25519.Verify(redeemed.publicKey, redeemed.nonce, redeemed.signature) {
		return "", false
	}
	return redeemed.publicKeyText, true
}

// KeyBindingPrefix is the domain prefix of a key-binding proof (#995 §2). One literal per language,
// each pinned by a test against the same transcript: `packages/transport/src/relay-client.ts`
// (`KEY_BINDING_PREFIX`) and `crates/cadre-cli/src/verbs/pair.rs` (`KEY_BINDING_PREFIX`).
const KeyBindingPrefix = "cadre-key-binding:v1:"

// The purposes a key is bound for, one per binding route.
const (
	PurposeDeviceRegister = "device-register" // POST /auth/devices
	PurposeDeviceStart    = "device-start"    // POST /auth/device/start
	PurposeEnrollMachine  = "enroll-machine"  // POST /enroll/machine
)

// KeyBindingTranscript is `cadre-key-binding:v1:<purpose>:<publicKey>:<nonce>`, signed as UTF-8.
// `nonce` is the base64 string `POST /auth/challenge` returned, exactly as returned.
func KeyBindingTranscript(purpose, publicKey, nonce string) string {
	return KeyBindingPrefix + purpose + ":" + publicKey + ":" + nonce
}

// ConsumeFor is Consume for a key-binding proof (#995 §2): the signature must be over
// KeyBindingTranscript for `purpose`, and the challenge is used up either way.
//
// When `acceptLegacy` is true a signature over the bare nonce -- what every client before #995
// sent -- is accepted as a fallback, and `legacy` reports that it was. That is the compatibility
// window; the caller logs it and turns it off at the floor raise.
func (s *Store) ConsumeFor(challengeID, signature, purpose string, acceptLegacy bool) (publicKey string, legacy bool, ok bool) {
	redeemed, ok := s.redeem(challengeID, signature)
	if !ok {
		return "", false, false
	}
	transcript := KeyBindingTranscript(purpose, redeemed.publicKeyText, b64.EncodeToString(redeemed.nonce))
	if ed25519.Verify(redeemed.publicKey, []byte(transcript), redeemed.signature) {
		return redeemed.publicKeyText, false, true
	}
	if acceptLegacy && ed25519.Verify(redeemed.publicKey, redeemed.nonce, redeemed.signature) {
		return redeemed.publicKeyText, true, true
	}
	return "", false, false
}

// redeemed is a challenge that was authentic, unexpired and not presented before, with the
// signature decoded and every length checked -- everything but the signature's verification.
type redeemed struct {
	nonce         []byte
	publicKeyText string
	publicKey     ed25519.PublicKey
	signature     []byte
}

// redeem authenticates and uses up a challenge, and decodes what its verification needs.
func (s *Store) redeem(challengeID, signature string) (redeemed, bool) {
	if strings.ContainsAny(challengeID, "\r\n") {
		return redeemed{}, false
	}
	encodedPayload, encodedMAC, found := strings.Cut(challengeID, ".")
	if !found {
		return redeemed{}, false
	}
	payload, err := idEncoding.DecodeString(encodedPayload)
	if err != nil || len(payload) < payloadHeader || payload[0] != idVersion {
		return redeemed{}, false
	}
	presentedMAC, err := idEncoding.DecodeString(encodedMAC)
	if err != nil || !hmac.Equal(presentedMAC, s.mac(payload)) {
		return redeemed{}, false
	}
	// Authentic from here on: every byte below was written by Create.
	expiresAt := time.Duration(binary.BigEndian.Uint64(payload[1:9]))
	now := s.elapsed(s.now())
	if expiresAt <= now {
		// `expiresAt <= now` is expired, matching the relay's `challenge.expiresAt <= now`.
		return redeemed{}, false
	}
	if !s.markConsumed(presentedMAC, expiresAt, now) {
		return redeemed{}, false
	}

	nonce := payload[9:payloadHeader]
	publicKeyText := string(payload[payloadHeader:])
	publicKey, err := b64.DecodeString(publicKeyText)
	if err != nil || len(publicKey) != ed25519.PublicKeySize {
		// The length check is not defensive tidiness: `ed25519.Verify` **panics** on a key of
		// the wrong size, and the key came from an unauthenticated request body.
		return redeemed{}, false
	}
	rawSignature, err := b64.DecodeString(signature)
	if err != nil || len(rawSignature) != ed25519.SignatureSize {
		return redeemed{}, false
	}
	return redeemed{nonce: nonce, publicKeyText: publicKeyText, publicKey: publicKey, signature: rawSignature}, true
}

// ConsumedCount is the size of the consumed set, for a test and for a future metric. Not a route.
func (s *Store) ConsumedCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.consumed)
}

func (s *Store) mac(payload []byte) []byte {
	m := hmac.New(sha256.New, s.key)
	m.Write(payload)
	return m.Sum(nil)
}

// elapsed is how far t is past the store's origin, on the monotonic clock when t has a reading.
func (s *Store) elapsed(t time.Time) time.Duration { return t.Sub(s.origin) }

// markConsumed records an id as presented, and reports false if it already was -- or if its
// expiry group has been evicted, which is the same thing for an id that might have been.
//
// Keyed on the MAC: it is a PRF of a payload that contains a fresh nonce, so it identifies one
// issuance, and 16 of its bytes are as unique as all 32 for this purpose.
func (s *Store) markConsumed(mac []byte, expiresAt, now time.Duration) bool {
	var digest [16]byte
	copy(digest[:], mac)
	group := int64(expiresAt / groupWidth)

	s.mu.Lock()
	defer s.mu.Unlock()
	if now-s.droppedAt >= groupWidth {
		s.dropExpiredLocked(now)
	}
	if group <= s.floor {
		return false
	}
	if _, seen := s.consumed[digest]; seen {
		return false
	}
	if len(s.consumed) >= s.maxConsumed {
		s.evictOldestLocked()
		if group <= s.floor {
			return false
		}
	}
	s.consumed[digest] = group
	s.groups[group] = append(s.groups[group], digest)
	return true
}

// dropExpiredLocked forgets every group whose span has wholly passed: an id in it is refused as
// expired on its own, so remembering it buys nothing. At most TTL/groupWidth groups exist, and
// this runs at most once per group width. The caller holds the mutex.
func (s *Store) dropExpiredLocked(now time.Duration) {
	for group, digests := range s.groups {
		if time.Duration(group+1)*groupWidth <= now {
			s.forgetLocked(group, digests)
		}
	}
	s.droppedAt = now
}

// evictOldestLocked makes room in a set full of live entries by forgetting its oldest groups until
// it is at seven eighths of the cap, and raises the floor to the newest group forgotten, so no id
// in them can be presented again. The caller holds the mutex.
func (s *Store) evictOldestLocked() {
	target := s.maxConsumed * 7 / 8
	for len(s.consumed) > target && len(s.groups) > 0 {
		oldest := int64(-1)
		for group := range s.groups {
			if oldest == -1 || group < oldest {
				oldest = group
			}
		}
		s.forgetLocked(oldest, s.groups[oldest])
		if oldest > s.floor {
			s.floor = oldest
		}
	}
}

func (s *Store) forgetLocked(group int64, digests [][16]byte) {
	for _, digest := range digests {
		delete(s.consumed, digest)
	}
	delete(s.groups, group)
}
