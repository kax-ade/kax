// Package altcha issues and verifies ALTCHA v1 proof-of-work challenges.
//
// # What this buys
//
// `POST /auth/register` is open signup -- `POST /invites` is a 410 tombstone precisely
// because user invites were replaced by it -- so the only thing standing between an
// attacker and a million accounts is the credential rate-limit bucket it shares with
// `/auth/login`. A proof of work makes each account cost CPU time instead of one request.
// It is not a puzzle a human solves; there is nothing to look at but a progress bar.
//
// # Why this is written out rather than imported
//
// `altcha-lib-go` exists. The argument for taking it is the argument go.mod makes for
// `coder/websocket`: RFC 6455 is "a protocol, not a parser", and a bug in the framing is
// reachable by an unauthenticated peer. ALTCHA v1 verification is not that. It is a base64
// decode, a JSON parse, one SHA-256, one HMAC-SHA-256 and two constant-time compares --
// the same shape as the EdDSA signing internal/tokens writes out rather than taking a JOSE
// library for. Importing it would also mean choosing between the `/v2` module path and the
// legacy one, and carrying an Argon2/Scrypt derivation surface this never calls.
//
// The wire format is upstream's, exactly, and altcha_test.go pins the three parts of it
// that are easy to get subtly wrong. Faithfulness is the point: it is what lets the format
// stay interoperable with every other ALTCHA implementation, including the official widget,
// even though the client here brings its own solver.
//
// # What is deliberately different from upstream
//
//   - **Comparisons are constant-time.** Upstream's default `VerifySolution` is `==` on two
//     strings and offers a `Safe` variant; this package only has the safe one, because a
//     verifier's inputs are an attacker's and there is no call site that wants the other.
//   - **Expiry is an error, not an empty struct.** Upstream returns a zero `Payload` and a
//     nil error for an expired salt, so a caller cannot tell expiry from mismatch. These are
//     different things to say to a user -- one means "here is a fresh challenge", the other
//     means "your solution is wrong" -- so they are different errors here.
//   - **Only SHA-256.** Upstream accepts SHA-1 and SHA-512 because the payload names its own
//     algorithm. Honouring that field is a downgrade oracle: the algorithm is not covered by
//     the signature, so accepting SHA-1 on the payload's say-so lets an attacker pick the
//     weakest hash this server implements. One algorithm, chosen by the server.
//
// # What this package does not do
//
// Replay. A solved payload verifies as often as it is submitted until its salt expires,
// which would let an attacker solve once and register freely for the whole window. That is
// prevented one layer up, by consuming the salt in the same transaction that creates the
// account; see internal/server/accounts_writes.go. This package stays a pure function so
// that it can be tested as one, and returns the salt so its caller has something to consume.
package altcha

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Algorithm is the only one issued and the only one accepted. See the package doc.
const Algorithm = "SHA-256"

const (
	// saltBytes is upstream's DefaultSaltLength: 12 random bytes, 24 hex characters. The salt
	// is not a secret and does not need to be one -- it is a nonce, and its job is to make
	// every challenge a different search.
	saltBytes = 12

	// minKeyBytes bounds the HMAC key. The signature is the only thing preventing a client
	// from issuing itself challenges it has already solved, so a key short enough to guess
	// makes the whole exchange decorative.
	minKeyBytes = 32

	// maxSaltLen and maxHexLen bound what Verify will hash. The body is already bounded a
	// layer up, but this package should not depend on that to avoid hashing a megabyte of
	// attacker input -- and that claim was only true of the salt until review pointed out that
	// `sign(key, p.Challenge)` hashes the challenge string too, at whatever length it arrives.
	// Both are hex digests of a known width; anything longer is not a near miss.
	maxSaltLen = 256
	maxHexLen  = 128
)

var (
	// ErrMalformed is a payload that is not a base64 ALTCHA solution at all.
	ErrMalformed = errors.New("altcha: malformed solution")
	// ErrExpired is a well-formed solution to a challenge that has gone stale. It is separate
	// from ErrInvalid because the remedy is different: take a fresh challenge and try again.
	ErrExpired = errors.New("altcha: challenge expired")
	// ErrInvalid is a well-formed, unexpired solution that is wrong -- the number does not
	// produce the challenge, or the challenge was not signed by this server.
	ErrInvalid = errors.New("altcha: incorrect solution")
)

// Challenge is the object handed to a client. The json tags are upstream's v1 field names.
//
// `maxnumber` is lower-case, and that is not a typo to be tidied up. The reference
// implementation spells the *Challenge* field that way (altcha-org/altcha-lib,
// dist/cjs/v1/types.d.ts) and the official widget reads that spelling; `maxNumber` appears
// only as an accepted alias on *ChallengeOptions*, the server-side input struct, which is
// how the camel-case version gets mistaken for the wire name -- upstream's own Go port has
// it wrong. A challenge carrying `maxNumber` is solvable only by a client that already
// knows the bound, which no conforming one does.
type Challenge struct {
	Algorithm string `json:"algorithm"`
	Challenge string `json:"challenge"`
	MaxNumber int64  `json:"maxnumber"`
	Salt      string `json:"salt"`
	Signature string `json:"signature"`
}

// Solution is what a verified payload yields: the salt that was solved, and when it stops
// being solvable. Both are for the caller's replay bookkeeping -- the salt identifies the
// challenge, and the expiry says when the record of it may be forgotten.
type Solution struct {
	Salt      string
	ExpiresAt time.Time
}

// payload is the client's half of the exchange, base64-encoded in the request body.
type payload struct {
	Algorithm string `json:"algorithm"`
	Challenge string `json:"challenge"`
	Number    int64  `json:"number"`
	Salt      string `json:"salt"`
	Signature string `json:"signature"`
}

// DeriveKey binds a configured HMAC key to one deployment.
//
// # The problem
//
// A signature covers the challenge digest and nothing else, so two deployments holding the
// same `ALTCHA_HMAC_KEY` accept each other's challenges — and since each keeps its own
// single-use table, one solved proof can be spent once *per deployment* instead of once.
// `.env.example` says to generate a fresh key per deployment; key reuse between a staging and
// a production origin is an ordinary configuration mistake, and documentation does not stop it.
//
// # Why derivation rather than mixing the name into the signed message
//
// The obvious fix is to sign `issuer || digest`. Deriving instead keeps `sign` a function of
// (key, digest) -- the shape the wire format describes and the shape the interoperability
// argument rests on -- and keeps the binding in one place instead of on every verification
// path, where a later call site could forget the argument.
//
// It does **not** make forgetting it loud, and an earlier draft of this comment claimed it
// did: a caller that passed the configured key straight to `NewChallenge` and `Verify` would
// work perfectly and silently restore the sharing. What actually prevents that is that
// internal/config exposes no raw key to pass -- `Config.AltchaHMACKey` is the derived bytes,
// so there is nothing else a wire-up could reach for.
//
// # An empty key stays empty
//
// An unset key means the gate is off. Derived, it would become a well-formed 32-byte key
// computed from nothing but the issuer -- a public string -- so the challenge route would
// come up signing challenges anyone could forge, while looking configured. That is worse than
// either state, so the check is here rather than in a caller: a guard in the caller protects
// the caller that has it.
//
// The output is HMAC-SHA-256, so it is always 32 bytes and always clears minKeyBytes. That
// does not weaken the length rule the configured key is held to: internal/config checks the
// value an operator actually sets, which is the one that can be a placeholder.
//
// Not pair-injective, for completeness: HMAC hashes keys longer than its 64-byte block, so
// `K` and `SHA-256(K)` derive the same key for a long `K`. Reaching that needs the secret
// already, so it costs nothing here.
func DeriveKey(key []byte, issuer string) []byte {
	if len(key) == 0 {
		return nil
	}
	mac := hmac.New(sha256.New, key)
	// A length prefix rather than a separator byte: the issuer is operator-controlled, and
	// prefixing the length is what makes `("ab", "c")` and `("a", "bc")` different inputs
	// without having to argue about which characters an issuer may contain.
	_, _ = fmt.Fprintf(mac, "altcha-deployment:%d:", len(issuer))
	mac.Write([]byte(issuer))
	return mac.Sum(nil)
}

// NewChallenge issues a challenge expiring at the given time.
//
// `entropy` is an argument rather than crypto/rand.Reader so that a test can pin the salt
// and the number; production passes crypto/rand.Reader via NewChallengeFor.
func NewChallenge(key []byte, maxNumber int64, expires time.Time, entropy io.Reader) (Challenge, error) {
	if len(key) < minKeyBytes {
		return Challenge{}, fmt.Errorf("altcha: hmac key is %d bytes, need at least %d", len(key), minKeyBytes)
	}
	if maxNumber <= 0 {
		return Challenge{}, fmt.Errorf("altcha: maxNumber is %d, need a positive search space", maxNumber)
	}

	raw := make([]byte, saltBytes)
	if _, err := io.ReadFull(entropy, raw); err != nil {
		return Challenge{}, fmt.Errorf("altcha: reading salt entropy: %w", err)
	}

	// The expiry travels inside the salt, which is what makes it tamper-evident without a
	// second signature: the salt is an input to the digest, and the digest is what the
	// signature covers. Move the expiry and the digest no longer matches.
	//
	// The trailing "&" is upstream's, and it is load-bearing: without it a salt ending in a
	// parameter value can have another parameter spliced onto it by an attacker who controls
	// nothing else.
	salt := hex.EncodeToString(raw) + "?" + url.Values{
		"expires": {strconv.FormatInt(expires.Unix(), 10)},
	}.Encode() + "&"

	// A uniform draw rather than a modulo, and over [0, maxNumber] inclusive to match
	// upstream's search bound.
	n, err := rand.Int(entropy, big.NewInt(maxNumber+1))
	if err != nil {
		return Challenge{}, fmt.Errorf("altcha: choosing a number: %w", err)
	}

	digest := digestOf(salt, n.Int64())
	return Challenge{
		Algorithm: Algorithm,
		Challenge: digest,
		MaxNumber: maxNumber,
		Salt:      salt,
		Signature: sign(key, digest),
	}, nil
}

// NewChallengeFor is NewChallenge with the process's entropy source.
func NewChallengeFor(key []byte, maxNumber int64, expires time.Time) (Challenge, error) {
	return NewChallenge(key, maxNumber, expires, rand.Reader)
}

// Verify decides whether an encoded payload is a correct, unexpired solution to a challenge
// this server signed.
//
// The order of the checks is deliberate. Cheap structural refusals come first, then expiry,
// then the two cryptographic checks -- and of those, the signature is checked before the
// digest is trusted for anything, so that an unsigned challenge is refused as forgery rather
// than as arithmetic.
func Verify(encoded string, key []byte, now time.Time) (Solution, error) {
	if len(key) < minKeyBytes {
		return Solution{}, fmt.Errorf("altcha: hmac key is %d bytes, need at least %d", len(key), minKeyBytes)
	}

	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil {
		return Solution{}, ErrMalformed
	}
	var p payload
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(&p); err != nil {
		return Solution{}, ErrMalformed
	}
	// One value and nothing after it. A decoder that stops at the first object accepts
	// `{...}{...}` and `{...}garbage`, which is a second reading of the same bytes and not
	// something a conforming client ever sends.
	if decoder.More() {
		return Solution{}, ErrMalformed
	}
	if p.Algorithm != Algorithm || p.Number < 0 ||
		p.Salt == "" || len(p.Salt) > maxSaltLen ||
		p.Challenge == "" || len(p.Challenge) > maxHexLen ||
		p.Signature == "" || len(p.Signature) > maxHexLen {
		return Solution{}, ErrMalformed
	}

	// Signature, then digest, then expiry -- and that order is the argument, not a preference.
	//
	// The expiry is not signed. It lives in the salt, and what makes it *ours* is a chain: the
	// signature proves this server issued `challenge`, and the digest proves `salt` is the salt
	// that produces `challenge`. Only once both hold is anything read out of that salt a fact
	// about a challenge we issued rather than a number the client chose.
	//
	// So the salt is not even *parsed* until both comparisons pass. An earlier draft checked
	// them in this order but read the expiry above, which made the paragraph true of the
	// checks and false of the code -- the sort of gap that survives until someone reorders the
	// lines on the strength of the comment. An attacker who edits `expires` to the far future
	// changes the salt, changes the digest, and never reaches the parse at all.
	if subtle.ConstantTimeCompare([]byte(sign(key, p.Challenge)), []byte(p.Signature)) != 1 {
		return Solution{}, ErrInvalid
	}
	if subtle.ConstantTimeCompare([]byte(digestOf(p.Salt, p.Number)), []byte(p.Challenge)) != 1 {
		return Solution{}, ErrInvalid
	}

	expiresAt, err := saltExpiry(p.Salt)
	if err != nil {
		return Solution{}, err
	}
	if !now.Before(expiresAt) {
		return Solution{}, ErrExpired
	}

	return Solution{Salt: p.Salt, ExpiresAt: expiresAt}, nil
}

// digestOf is the work: the hex SHA-256 of the final salt, delimiter and all, concatenated
// with the decimal number. Both halves of that sentence are places an implementation can
// drift from the format without any of its own tests noticing.
func digestOf(salt string, number int64) string {
	sum := sha256.Sum256([]byte(salt + strconv.FormatInt(number, 10)))
	return hex.EncodeToString(sum[:])
}

// sign is the HMAC over the hex challenge *string's* bytes rather than over the raw digest.
// Upstream does it this way and interoperability depends on matching it.
func sign(key []byte, digest string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(digest))
	return hex.EncodeToString(mac.Sum(nil))
}

// saltExpiry reads the expiry the salt carries. A salt without one is refused rather than
// treated as never expiring, which is the failure this would otherwise have: a challenge
// that works forever is a proof of work performed once.
func saltExpiry(salt string) (time.Time, error) {
	_, query, found := strings.Cut(salt, "?")
	if !found {
		return time.Time{}, ErrMalformed
	}
	params, err := url.ParseQuery(strings.TrimSuffix(query, "&"))
	if err != nil {
		return time.Time{}, ErrMalformed
	}
	raw := params.Get("expires")
	if raw == "" {
		return time.Time{}, ErrMalformed
	}
	unix, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return time.Time{}, ErrMalformed
	}
	return time.Unix(unix, 0), nil
}
