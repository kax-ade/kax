package accounts

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

/*
The email-confirmation token: `EmailVerification`, and the `User."emailVerifiedAt"` stamp that
spending one produces.

Both are transcriptions of `store-prisma.ts`, and the lifecycle is reproduced rather than
redesigned because the two services share the table: a link mailed by the relay before a cutover
is clicked afterwards, and a link mailed by `cadre-api` may be clicked after a rollback. So the
hash, the TTL and the consumption rule all have to be the same on both sides or a cutover
invalidates every link in flight.

	hash        sha256(token), base64url, unpadded  -- hashBearerToken, shared with RefreshToken
	ttl         24 hours                            -- EMAIL_VERIFICATION_TTL_MS (app.ts)
	single use  consumedAt is stamped, never deleted

# Why the row is stamped rather than deleted

A consumed token still exists, so a second click is answered from a row rather than from an
absence -- and the answer is deliberately the *same* either way. See ConsumeEmailVerification.
*/

// EmailVerificationTTL is `EMAIL_VERIFICATION_TTL_MS` (app.ts:160): 24 hours.
//
// A constant on both sides rather than configuration on either, matching the relay. It is
// duplicated across the two services, which is a real cost, and the alternative is worse: a knob
// would let a deployment set two different lifetimes and produce links whose validity depends on
// which service happened to mint them.
const EmailVerificationTTL = 24 * time.Hour

// CreateEmailVerification stores one confirmation token.
//
// The raw token is never passed in: the caller hashes it, mails the raw one, and keeps no copy.
// That is `createEmailVerification`'s contract too, and it is what makes this table useless to
// anyone who reads it.
//
// A collision on `tokenHash` is a collision of 32 bytes of `crypto/rand` and is not a case to
// handle -- the same reasoning CreateRefreshToken states.
func (s *Session) CreateEmailVerification(ctx context.Context, tokenHash, userID string, expiresAt time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."EmailVerification" ("tokenHash", "userId", "expiresAt")
		 VALUES ($1, $2, $3)`,
		tokenHash, userID, expiresAt.UTC()); err != nil {
		return fmt.Errorf("accounts: creating an email verification: %w", err)
	}
	return nil
}

// ConsumeEmailVerification spends a token and returns the account it confirms, or ErrNotFound.
//
// # One statement, where the relay uses a transaction
//
// `store-prisma.ts` reads the row, checks `consumedAt !== null || expiresAt <= now`, and then
// updates -- inside a transaction, which is what makes it safe there. Here the predicate is part
// of the UPDATE, so the check and the write cannot be separated at all: two simultaneous clicks
// on one link produce one `UPDATE ... WHERE "consumedAt" IS NULL` that affects a row and one that
// affects none. Same shape as RevokeRefreshTokenOnce and ConsumeDeviceAuthRequest, and the same
// reason: the answer is authoritative rather than advisory.
//
// `expiresAt > $2` is the relay's `expiresAt.getTime() <= now` inverted, boundary included: a
// token whose expiry is exactly now is spent. Reproduced to the comparison operator, because the
// two services must agree about a link that arrives on the boundary.
//
// # The three failures are one answer, on purpose
//
// Used, expired and unknown all return ErrNotFound and the route turns all three into the relay's
// single `invalid or expired token`. That uniformity is the relay's and it is worth keeping
// rather than "improving": distinguishing them would tell a prober holding a stolen link whether
// it was ever valid, and distinguishing *used* from *unknown* would confirm that an address was
// registered and confirmed.
func (s *Session) ConsumeEmailVerification(ctx context.Context, tokenHash string, now time.Time) (string, error) {
	var userID string
	err := s.tx.QueryRowContext(ctx,
		`UPDATE public."EmailVerification" SET "consumedAt" = $2
		  WHERE "tokenHash" = $1 AND "consumedAt" IS NULL AND "expiresAt" > $2
		 RETURNING "userId"`,
		tokenHash, now.UTC()).Scan(&userID)
	if errors.Is(err, sql.ErrNoRows) {
		// The hash is not quoted into the error: it is the lookup key for a live credential.
		return "", fmt.Errorf("%w: no live email verification with that token", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("accounts: consuming an email verification: %w", err)
	}
	return userID, nil
}

// SetUserEmailVerified stamps `User."emailVerifiedAt"`, which is what lets the account log in.
//
// Unconditional on the current value, matching `setUserEmailVerified`: confirming an
// already-confirmed address moves the timestamp forward and still answers `{ok:true}`. The
// authorization is the token, which ConsumeEmailVerification has already spent; this method
// performs none.
func (s *Session) SetUserEmailVerified(ctx context.Context, userID string, at time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."User" SET "emailVerifiedAt" = $2 WHERE "id" = $1`,
		userID, at.UTC()); err != nil {
		return fmt.Errorf("accounts: stamping emailVerifiedAt: %w", err)
	}
	return nil
}
