// Package password hashes and verifies account passwords, compatibly with the relay.
//
// # Why this is a compatibility problem and not a choice
//
// The relay hashes with `@node-rs/argon2` (`packages/relay/src/password.ts`, one call site,
// `{ algorithm: 2 }` -- argon2id at the Rust crate's defaults) and stores the PHC-encoded
// result in `public."User"."passwordHash"`. §10.1 moves `POST /auth/login` to this service
// without rewriting a single row, so this package does not get to pick a KDF: it has to
// verify **hashes that already exist**, and it has to mint hashes the relay can still verify
// if the cutover is rolled back.
//
// That is why the encoding is hand-written rather than delegated. There is no Go binding to
// the same Rust crate, so the alternative to reproducing the PHC string is a Cgo dependency
// on `libargon2` -- a C library on the login path, in a service whose entire dependency
// argument (see go.mod) is that it takes a driver, a migration runner and a WebSocket
// implementation. `golang.org/x/crypto/argon2` is a pure-Go RFC 9106 implementation and is
// the same primitive the Rust crate implements; what it does not do is parse or print the
// encoding, which is the ~60 lines below.
//
// # The compatibility is measured, not asserted
//
// "Both implement RFC 9106" is the reason to expect agreement, not evidence of it.
// contract_test.go verifies hashes `@node-rs/argon2` actually produced, from a corpus checked
// into `services/api/testdata/password-contract.json`. The reverse direction --
// `@node-rs/argon2` verifying hashes this package produced -- lived in
// `packages/relay/src/password-contract.test.ts` and went with the TypeScript relay. See that
// file's header for what remains of it and why.
//
// # What is deliberately stricter than the relay
//
// The relay's `verifyPassword` is `try { verify(...) } catch { return false }` over whatever
// the column holds, and the Rust crate's parser is what bounds it. This one:
//
//   - refuses argon2d, which `x/crypto` does not implement and the relay has never produced;
//   - refuses version 0x10 (argon2 1.0), which `x/crypto` does not implement either;
//   - refuses parameters outside the bounds below, so a corrupt row cannot turn one
//     unauthenticated login into a multi-gigabyte allocation.
//
// Each of those is a hash that no `@node-rs/argon2` call in this repository can produce, so
// none of them is reachable by a row the relay wrote. They are refusals of the shapes a
// *tampered* column could hold, which is the only way they can be reached at all.
package password

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"golang.org/x/crypto/argon2"
)

// The relay's parameters, which are the Rust `argon2` crate's defaults for argon2id and are
// what `{ algorithm: 2 }` selects. Pinned here as constants rather than read from anywhere,
// and asserted by TestHashUsesTheRelaysParameters, because a hash minted with parameters the
// relay cannot afford is a row that stops verifying if the cutover is rolled back.
const (
	defaultMemoryCost  uint32 = 19456 // KiB
	defaultTimeCost    uint32 = 2
	defaultParallelism uint8  = 1
	defaultSaltLength         = 16
	defaultKeyLength   uint32 = 32
)

// maxMemoryCost bounds the `m=` a *stored* hash may ask for: 128 MiB, about seven times the
// relay's 19 MiB.
//
// The parameters of a verification come from the database and `POST /auth/login` is
// unauthenticated, so without a bound a `passwordHash` reading `m=4294967295` is one request that
// asks this process to allocate 4 TiB. The bound is therefore not a policy about hashing cost;
// it is what keeps a corrupt row from being a remote OOM.
//
// **The number that matters is this times MaxConcurrentHashes**, not this on its own -- 8 x
// 128 MiB = 1 GiB, which is the whole worst case. An earlier version allowed 1 GiB here, which
// made that worst case 8 GiB; raised in review and corrected. The headroom over the relay's
// current cost is deliberate (a deployment may raise `memoryCost` and this must keep verifying
// what it writes) and it is finite for the same reason.
const maxMemoryCost uint32 = 128 << 10

// The other bounds a stored hash is held to. All of them admit every hash `@node-rs/argon2` can
// produce at any plausible configuration; they exist to bound work and allocation.
const (
	// 64 passes, against the relay's 2. Time cost is linear in CPU, so an unbounded `t=` is the
	// same denial of service as an unbounded `m=` with the memory left out.
	maxTimeCost  uint32 = 64
	minSaltBytes        = 8
	maxSaltBytes        = 1 << 10
	minKeyBytes         = 16
	maxKeyBytes         = 1 << 10
	// maxEncodedFieldLength bounds the *encoded* salt and digest before either is decoded, so a
	// column holding a megabyte of base64 is refused rather than decoded and then measured.
	// 4/3 of maxKeyBytes, rounded up, which admits every field the length bounds above accept.
	maxEncodedFieldLength = (maxKeyBytes*4)/3 + 4
)

// b64 is the PHC alphabet: standard base64, **unpadded**. Not base64url -- a real hash carries
// `+` and `/`, so decoding with the URL alphabet silently fails on roughly half of them.
var b64 = base64.RawStdEncoding

// MaxConcurrentHashes bounds how many argon2 computations run at once.
//
// # Why a bound exists here and not in the relay
//
// One hash at the relay's parameters allocates 19 MiB and holds it for the whole computation.
// `POST /auth/register`, `POST /auth/login` and `POST /auth/refresh` are **unauthenticated**,
// and `net/http` serves every accepted connection on its own goroutine with no concurrency
// limit -- so without a bound, N simultaneous logins is N x 19 MiB of live heap, and a few
// hundred is an OOM kill produced by nothing more privileged than a TCP connection.
//
// The relay does not need this because Fastify's global limiter (`max: 100` a minute) sits in
// front of every route it serves. `cadre-api` has no limiter, and §3.2's shared origin does not
// promise one either: Caddy's rate limiting is deployment configuration, and a memory bound
// that depends on a reverse proxy being configured a particular way is not a bound.
//
// 8 is chosen as "more than any real login rate needs, small enough that the worst case is
// 152 MiB at the relay's cost and 1 GiB at the largest cost maxMemoryCost admits". Excess
// callers wait rather than fail, and wait only until their own request context is cancelled --
// so a flood degrades into latency and then into dropped connections, which is what a queue is
// for, instead of into a restart.
//
// # It must stay below the database pool's size, and that is not a coincidence
//
// The gated routes hash **inside** a write transaction, which holds a share lock on the
// `writer_generation` row -- so a request queued for a hashing slot is a request holding that
// lock and making an operator's cutover bump wait behind it. The queue is bounded by the pool,
// not by this: at most `db.DefaultMaxOpenConns` transactions can be open at once, so at most
// that many callers can be waiting here, and the excess over MaxConcurrentHashes is what a bump
// waits for. With 8 < 10 that excess is two hashes, about 80 ms.
//
// Raised in review as an unbounded cutover delay; it is bounded, but only by a constant in
// another package, so TestTheHashingBoundStaysBelowTheDatabasePoolSize asserts the relationship
// rather than leaving it to whoever next tunes the pool.
const MaxConcurrentHashes = 8

// hashSlots is the semaphore. A buffered channel rather than `golang.org/x/sync/semaphore`
// because acquire-or-context is four lines and this package should not grow a dependency to
// express them.
var hashSlots = make(chan struct{}, MaxConcurrentHashes)

// acquire takes a slot, or gives up when the caller's context ends.
//
// Context-aware rather than a plain blocking send: a client that has already hung up must not
// be able to keep a goroutine parked waiting for memory it will never use, which is how a
// bounded resource turns into an unbounded queue in front of it.
func acquire(ctx context.Context) error {
	select {
	case hashSlots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func release() { <-hashSlots }

// Hash produces an encoded argon2id hash of a password, in the relay's format and with the
// relay's parameters.
//
// The salt is 16 bytes of `crypto/rand`, as the Rust crate's default is. An error here means
// the system entropy source failed, which is not a condition to degrade around: returning a
// deterministic salt would produce a hash that looks fine and shares a salt with every other
// account created during the outage.
//
// The context bounds the *wait for a hashing slot*, not the hashing itself -- argon2 is a tight
// CPU loop with no cancellation point, so once started it runs to completion. That is the
// honest guarantee and it is the one that matters: what must be bounded is the number of
// 19 MiB allocations in flight, not the 40 ms each of them takes.
func Hash(ctx context.Context, plain string) (string, error) {
	if err := acquire(ctx); err != nil {
		return "", fmt.Errorf("password: cannot start hashing: %w", err)
	}
	defer release()

	salt := make([]byte, defaultSaltLength)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("password: cannot read a random salt: %w", err)
	}
	digest := argon2.IDKey([]byte(plain), salt,
		defaultTimeCost, defaultMemoryCost, defaultParallelism, defaultKeyLength)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, defaultMemoryCost, defaultTimeCost, defaultParallelism,
		b64.EncodeToString(salt), b64.EncodeToString(digest)), nil
}

// Verify reports whether a plaintext password matches an encoded hash.
//
// A bool rather than `(bool, error)`, matching the relay's `verifyPassword`: every failure --
// unparsable encoding, unsupported variant, wrong password -- is the same answer to the caller,
// because a login route that distinguished them would tell an attacker which accounts have
// hashes it cannot read. The distinction has no caller and the flattening removes any way for
// one to grow.
//
// The comparison is `subtle.ConstantTimeCompare`. The relay's Rust crate compares in constant
// time too; a `==` here would leak the digest one byte at a time to anyone who can time a login,
// which is a downgrade smuggled in by a port.
//
// A cancelled context also answers false, and that is the same flattening: the caller whose
// context ended is a request that is already gone, and the alternative -- a distinguishable
// "could not check" -- is a third answer for a route that has two.
func Verify(ctx context.Context, encoded, plain string) bool {
	params, salt, digest, err := decode(encoded)
	if err != nil {
		return false
	}
	// After the parse, so a malformed hash is refused without ever taking a slot: a corrupt
	// column must not be a way to queue behind the memory bound.
	if err := acquire(ctx); err != nil {
		return false
	}
	defer release()

	var computed []byte
	switch params.variant {
	case variantID:
		computed = argon2.IDKey([]byte(plain), salt,
			params.timeCost, params.memoryCost, params.parallelism, uint32(len(digest)))
	case variantI:
		computed = argon2.Key([]byte(plain), salt,
			params.timeCost, params.memoryCost, params.parallelism, uint32(len(digest)))
	default:
		return false
	}
	return subtle.ConstantTimeCompare(computed, digest) == 1
}

// variant is the argon2 flavour named by the encoding's first field.
type variant int

const (
	// The zero value, so a variant nothing parsed into is none of the ones below.
	_ variant = iota
	// variantID is argon2id, the only one the relay writes and the only one Hash produces.
	variantID
	// variantI is argon2i, verified but never produced.
	//
	// `x/crypto` implements it, and accepting it costs one branch. That is worth having for
	// the same reason the whole package exists: the failure being defended against is "a hash
	// in the database that this service cannot verify", and argon2i is the one other variant
	// `@node-rs/argon2` can emit. argon2d is *not* here -- `x/crypto` does not implement it,
	// so there is nothing to fall back to and pretending otherwise would mean shipping a third
	// argon2.
	variantI
)

type argonParams struct {
	variant     variant
	memoryCost  uint32
	timeCost    uint32
	parallelism uint8
}

// decode parses a PHC-encoded argon2 hash: `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<digest>`.
//
// Written as an exact-shape parser rather than a tolerant one. Every deviation is refused,
// including ones a lenient reader would happily accept -- reordered parameters, a `keyid`
// field, base64 padding, the URL alphabet -- because the inputs are a column, the outputs feed
// an authentication decision, and "roughly this shape" is how a parser ends up agreeing that
// two different strings are one hash.
func decode(encoded string) (argonParams, []byte, []byte, error) {
	// SplitN with the leading empty field: a valid encoding begins with '$', so `fields[0]`
	// must be empty and anything else (a bcrypt hash, a bare word) fails here.
	fields := strings.Split(encoded, "$")
	if len(fields) != 6 || fields[0] != "" {
		return argonParams{}, nil, nil, errors.New("password: not a PHC-encoded argon2 hash")
	}

	var params argonParams
	switch fields[1] {
	case "argon2id":
		params.variant = variantID
	case "argon2i":
		params.variant = variantI
	default:
		// argon2d included: see variantI.
		return argonParams{}, nil, nil, fmt.Errorf("password: unsupported argon2 variant %q", fields[1])
	}

	// The version field is required. Its absence means argon2 1.0 (version 0x10) under the PHC
	// convention, which `x/crypto` does not implement -- so an absent field and `v=16` are the
	// same refusal rather than a silent recomputation at the wrong version, which would produce
	// a digest that never matches and an unexplainable login failure.
	version, err := parsePrefixed(fields[2], "v=")
	if err != nil || version != argon2.Version {
		return argonParams{}, nil, nil, fmt.Errorf("password: unsupported argon2 version %q", fields[2])
	}

	costs := strings.Split(fields[3], ",")
	if len(costs) != 3 {
		return argonParams{}, nil, nil, fmt.Errorf("password: %q is not m,t,p", fields[3])
	}
	memoryCost, err := parsePrefixed(costs[0], "m=")
	if err != nil {
		return argonParams{}, nil, nil, err
	}
	timeCost, err := parsePrefixed(costs[1], "t=")
	if err != nil {
		return argonParams{}, nil, nil, err
	}
	parallelism, err := parsePrefixed(costs[2], "p=")
	if err != nil {
		return argonParams{}, nil, nil, err
	}
	// The order is pinned to m,t,p -- the only order any argon2 implementation emits -- so a
	// reordered string is refused rather than accepted as an equivalent spelling of one hash.
	switch {
	case memoryCost > uint64(maxMemoryCost), timeCost > uint64(maxTimeCost), parallelism > 255:
		return argonParams{}, nil, nil, errors.New("password: argon2 parameters are out of range")
	case timeCost < 1, parallelism < 1:
		return argonParams{}, nil, nil, errors.New("password: argon2 parameters are out of range")
	case memoryCost < 8*parallelism:
		// RFC 9106's own floor. `x/crypto` silently raises `m` to it instead of refusing, so
		// without this a hash claiming `m=1` would be verified at `m=8` -- two encodings that
		// are not the same hash treated as if they were.
		return argonParams{}, nil, nil, errors.New("password: argon2 memory cost is below 8*p")
	}
	params.memoryCost = uint32(memoryCost)
	params.timeCost = uint32(timeCost)
	params.parallelism = uint8(parallelism)

	// Measured before decoding, not after: decoding first would allocate proportionally to a
	// value that is about to be rejected. Raised in review.
	if len(fields[4]) > maxEncodedFieldLength || len(fields[5]) > maxEncodedFieldLength {
		return argonParams{}, nil, nil, errors.New("password: encoded salt or digest is too long")
	}
	salt, err := b64.DecodeString(fields[4])
	if err != nil {
		return argonParams{}, nil, nil, fmt.Errorf("password: undecodable salt: %w", err)
	}
	digest, err := b64.DecodeString(fields[5])
	if err != nil {
		return argonParams{}, nil, nil, fmt.Errorf("password: undecodable digest: %w", err)
	}
	if len(salt) < minSaltBytes || len(salt) > maxSaltBytes {
		return argonParams{}, nil, nil, errors.New("password: salt length is out of range")
	}
	if len(digest) < minKeyBytes || len(digest) > maxKeyBytes {
		return argonParams{}, nil, nil, errors.New("password: digest length is out of range")
	}
	return params, salt, digest, nil
}

// parsePrefixed reads `m=19456` and friends: the prefix must be present and the value must be
// a bare run of digits.
func parsePrefixed(field, prefix string) (uint64, error) {
	if !strings.HasPrefix(field, prefix) {
		return 0, fmt.Errorf("password: expected %q in %q", prefix, field)
	}
	return parseUint(strings.TrimPrefix(field, prefix))
}

// parseUint accepts a bare run of decimal digits and nothing else.
//
// Stricter than `strconv.ParseUint` on purpose: that accepts `+19456`, and in base 0 it would
// accept `0x4c00` and `19_456` as well. Every argon2 implementation emits plain decimal, so
// anything else is a second spelling of one hash -- and two spellings that decode to one value
// is how a lookup key stops being a key.
func parseUint(text string) (uint64, error) {
	if text == "" {
		return 0, errors.New("password: missing numeric field")
	}
	for _, r := range text {
		if r < '0' || r > '9' {
			return 0, fmt.Errorf("password: %q is not a decimal number", text)
		}
	}
	value, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("password: %q is not a decimal number: %w", text, err)
	}
	return value, nil
}
