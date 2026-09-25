package accounts

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

/*
The address-reclaim link (#880): how the owner of an address takes it back from an unconfirmed
sign-up somebody else made with it.

	request   POST /auth/reclaim          -> a link mailed to the address, if an unconfirmed
	                                         account holds it (the answer is the same either way)
	confirm   POST /auth/reclaim/confirm  -> the unconfirmed account is replaced by a confirmed one
	                                         with the clicker's own password

# Why "replace" and not "set the password on it"

The unconfirmed account is deleted and a new one is created, with a new id. Nothing its registrant
attached to it can come along: not a session, not a pending device sign-in, not a confirmation
link, not anything added later that this file does not know about. Editing the row in place would
keep the id, and with it whatever that id already owns; this way, what the owner gets is exactly
what a registration would have given them. An account that *does* own something is refused by the
same RESTRICT foreign keys the expiry sweep relies on, and keeps its address.

# Only ever an unconfirmed account

A confirmed account is never replaced: confirmation is its owner's proof that they hold the
mailbox, and a reclaim link is the same proof again, so there is nothing to decide between them.
Checked when the link is followed, under a row lock, not just when it is mailed.

# The per-address cap

At most ReclaimPerAddressMax links per address in ReclaimWindow, counted from this table. It is on
top of the per-client credential bucket, which cannot stop requests spread over many clients from
filling one mailbox. When the cap is spent the request answers exactly as it always does and sends
nothing.
*/

// ReclaimTTL is how long a reclaim link can be followed. An hour, not the 24 of a confirmation
// link: the person asking is waiting for it.
const ReclaimTTL = time.Hour

// ReclaimWindow and ReclaimPerAddressMax are the per-address cap: three links an hour.
const (
	ReclaimWindow        = time.Hour
	ReclaimPerAddressMax = 3
)

// unverifiedClean is "an unconfirmed account a reclaim may replace", for a `User` aliased `u`: not
// confirmed, and none of the two things that cascade on delete (see unverifiedExpired).
const unverifiedClean = `u."emailVerifiedAt" IS NULL AND u."recoveryPublicKey" IS NULL
	   AND NOT EXISTS (SELECT 1 FROM public."UserRootWrap" w WHERE w."userId" = u."id")`

// ReclaimableAddress is whether a reclaim link should be mailed for this address: exactly one
// account holds it, it is unconfirmed, and the per-address cap is not spent.
//
// Two holders is a pre-00019 case pair, which is an operator's to resolve, as in
// ReleaseExpiredUnverified.
func (s *Session) ReclaimableAddress(ctx context.Context, email string, now time.Time) (bool, error) {
	var holders, clean, recent int
	err := s.tx.QueryRowContext(ctx,
		`SELECT
		   (SELECT count(*) FROM public."User" u WHERE lower(u."email") = lower($1)),
		   (SELECT count(*) FROM public."User" u WHERE lower(u."email") = lower($1) AND `+unverifiedClean+`),
		   (SELECT count(*) FROM public."EmailReclaim" r WHERE r."email" = $1 AND r."createdAt" > $2)`,
		NormalizeEmail(email), now.Add(-ReclaimWindow).UTC()).Scan(&holders, &clean, &recent)
	if err != nil {
		return false, fmt.Errorf("accounts: checking whether an address can be reclaimed: %w", err)
	}
	return holders == 1 && clean == 1 && recent < ReclaimPerAddressMax, nil
}

// CreateEmailReclaim stores one reclaim link, and drops the expired ones.
//
// As with CreateEmailVerification, the caller hashes the token and only the hash arrives here.
func (s *Session) CreateEmailReclaim(ctx context.Context, tokenHash, email string, now time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."EmailReclaim" WHERE "expiresAt" <= $1`, now.UTC()); err != nil {
		return fmt.Errorf("accounts: dropping expired reclaim links: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."EmailReclaim" ("tokenHash", "email", "createdAt", "expiresAt")
		 VALUES ($1, $2, $3, $4)`,
		tokenHash, NormalizeEmail(email), now.UTC(), now.Add(ReclaimTTL).UTC()); err != nil {
		return fmt.Errorf("accounts: creating a reclaim link: %w", err)
	}
	return nil
}

// ConsumeEmailReclaim spends a reclaim link and returns the address it names, or ErrNotFound for a
// link that was spent, has expired or never existed -- one answer for all three, for the reason
// ConsumeEmailVerification gives. One statement, so two clicks on one link spend it once.
//
// It also spends every other live link for that address: once one of them has been followed, the
// rest are out of date.
func (s *Session) ConsumeEmailReclaim(ctx context.Context, tokenHash string, now time.Time) (string, error) {
	var email string
	err := s.tx.QueryRowContext(ctx,
		`UPDATE public."EmailReclaim" SET "consumedAt" = $2
		  WHERE "tokenHash" = $1 AND "consumedAt" IS NULL AND "expiresAt" > $2
		 RETURNING "email"`,
		tokenHash, now.UTC()).Scan(&email)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: no live reclaim link with that token", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("accounts: consuming a reclaim link: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."EmailReclaim" SET "consumedAt" = $2 WHERE "email" = $1 AND "consumedAt" IS NULL`,
		email, now.UTC()); err != nil {
		return "", fmt.Errorf("accounts: spending the other reclaim links for an address: %w", err)
	}
	return email, nil
}

// ReleaseUnverifiedForReclaim frees an address for its owner, who has just followed a reclaim
// link, and reports whether the address is now free.
//
//   - Nobody holds it: already free (the sign-up expired and was swept, say).
//   - One unconfirmed account holds it and owns nothing: that account is deleted, with its
//     confirmation links, its sessions and its pending device sign-ins.
//   - Anything else -- a confirmed account, a case pair, an account that owns something -- is
//     left exactly as it is, and the address is not free.
//
// The holder is read under `FOR UPDATE`, so a confirmation landing concurrently is serialised
// against this: either it commits first and this sees a confirmed account, or this deletes the
// account first and the confirmation finds nothing to confirm.
func (s *Session) ReleaseUnverifiedForReclaim(ctx context.Context, email string) (bool, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT u."id", `+unverifiedClean+`
		   FROM public."User" u WHERE lower(u."email") = lower($1) LIMIT 2 FOR UPDATE`,
		NormalizeEmail(email))
	if err != nil {
		return false, fmt.Errorf("accounts: reading the holder of an address: %w", err)
	}
	var ids []string
	var clean []bool
	for rows.Next() {
		var id string
		var isClean bool
		if err := rows.Scan(&id, &isClean); err != nil {
			_ = rows.Close()
			return false, fmt.Errorf("accounts: reading the holder of an address: %w", err)
		}
		ids, clean = append(ids, id), append(clean, isClean)
	}
	if err := rows.Close(); err != nil {
		return false, fmt.Errorf("accounts: reading the holder of an address: %w", err)
	}
	switch {
	case len(ids) == 0:
		return true, nil
	case len(ids) == 1 && clean[0]:
		return s.deleteUser(ctx, ids[0], reclaimCredentials)
	default:
		return false, nil
	}
}

// reclaimCredentials is what a reclaim deletes along with the account, beyond its confirmation
// links: every session it holds and every device sign-in waiting on it. An unconfirmed account
// should have neither, since it cannot sign in; deleting them rather than letting them block the
// delete is what makes "any session the registrant held is gone" true without an exception. A
// device, a machine or a workspace is *not* here: those RESTRICT the delete, and the account stays.
var reclaimCredentials = []string{
	`DELETE FROM public."RefreshToken" WHERE "userId" = $1`,
	`DELETE FROM public."DeviceAuthRequest" WHERE "userId" = $1`,
}
