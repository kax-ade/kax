package accounts

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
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

# One lock per address

Every reclaim write for an address -- minting a link, following one -- first takes a transaction
advisory lock on the address (LockReclaimAddress). That makes the cap's count-then-insert atomic
across concurrent requests and replicas, and it gives two followed links for one address a single
order, so spending one and then its siblings cannot deadlock against the other doing the same.

The account rows are then locked in the order `GET /auth/verify` locks them -- its
`EmailVerification` rows first, then the `User` row -- so a confirmation and a reclaim racing for
one account wait for each other instead of deadlocking. See ReleaseUnverifiedForReclaim.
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
// confirmed, holding none of the two things that cascade on delete, and named by none of the tables
// that hold an account id without a foreign key (ownsNothingUnreferenced). What is left -- the
// RESTRICT foreign keys -- is the database's call when the delete runs.
const unverifiedClean = `u."emailVerifiedAt" IS NULL AND u."recoveryPublicKey" IS NULL
	   AND NOT EXISTS (SELECT 1 FROM public."ClerkIdentity" c WHERE c."userId" = u."id")
	   AND NOT EXISTS (SELECT 1 FROM public."UserRootWrap" w WHERE w."userId" = u."id")
	   AND ` + ownsNothingUnreferenced

// ownsNothingUnreferenced is "no table that names this account without a foreign key names it", for
// a `User` aliased `u`. A RESTRICT key refuses to delete an account that owns something; these
// tables cannot, so deleting an account they name would leave a share, a key grant, an archive or
// an invite pointing at an id nobody holds. An account that cannot sign in should appear in none
// of them; if it does, it is kept. `DeviceAuthRequest` is not here: every deletion that uses this
// deletes those along with the account (reclaimCredentials, expiryCredentials).
const ownsNothingUnreferenced = `NOT EXISTS (SELECT 1 FROM public."Share" x WHERE x."userId" = u."id")
	   AND NOT EXISTS (SELECT 1 FROM public."KeyGrant" x WHERE x."granteeUserId" = u."id")
	   AND NOT EXISTS (SELECT 1 FROM public."SessionArchive" x WHERE x."ownerUserId" = u."id")
	   AND NOT EXISTS (SELECT 1 FROM public."RecoveryShare" x WHERE x."userId" = u."id")
	   AND NOT EXISTS (SELECT 1 FROM public."WorkspaceInvite" x
	                    WHERE x."createdByUserId" = u."id" OR x."usedByUserId" = u."id")
	   AND NOT EXISTS (SELECT 1 FROM public."Mention" x WHERE x."userId" = u."id" OR x."lastFromUserId" = u."id")`

// LockReclaimAddress takes the transaction advisory lock every reclaim write for an address holds
// first. Released at commit or rollback.
func (s *Session) LockReclaimAddress(ctx context.Context, email string) error {
	if _, err := s.tx.ExecContext(ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended('cadre.reclaim:' || $1, 0))`,
		NormalizeEmail(email)); err != nil {
		return fmt.Errorf("accounts: locking an address for a reclaim: %w", err)
	}
	return nil
}

// ReclaimableAddress is whether a reclaim link should be mailed for this address: exactly one
// account holds it, it is unconfirmed and clean, and the per-address cap is not spent. The caller
// holds LockReclaimAddress, which is what makes the cap hold under concurrency.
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

// CreateEmailReclaim stores one reclaim link, and drops up to 200 expired ones.
//
// As with CreateEmailVerification, the caller hashes the token and only the hash arrives here. The
// cleanup is bounded and skips rows another transaction holds, as AltchaSolution's is, so no one
// request pays for a backlog or waits on another's cleanup.
func (s *Session) CreateEmailReclaim(ctx context.Context, tokenHash, email string, now time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."EmailReclaim"
		  WHERE "tokenHash" IN (
		    SELECT "tokenHash" FROM public."EmailReclaim"
		     WHERE "expiresAt" <= $1
		     LIMIT 200
		     FOR UPDATE SKIP LOCKED
		  )`, now.UTC()); err != nil {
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
//
// The address is read first, unlocked, so its LockReclaimAddress can be taken before any link row is
// locked; the spend then re-checks the link under that lock. Without the order, two siblings
// followed at once each lock their own row and then wait on the other's.
func (s *Session) ConsumeEmailReclaim(ctx context.Context, tokenHash string, now time.Time) (string, error) {
	var email string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "email" FROM public."EmailReclaim" WHERE "tokenHash" = $1`, tokenHash).Scan(&email)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: no live reclaim link with that token", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("accounts: reading a reclaim link: %w", err)
	}
	if err := s.LockReclaimAddress(ctx, email); err != nil {
		return "", err
	}
	err = s.tx.QueryRowContext(ctx,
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
// A deleted account's authorization epoch is bumped, in this transaction, so an access token issued
// to it before the reclaim -- one it should never have had -- is refused from the commit on. The
// replacement has a new id, so no such token could reach it anyway.
//
// # Locks, and a confirmation racing this
//
// The holder is found unlocked, then lockAccountForDeletion takes its confirmation links and then
// its `User` row, and the "unconfirmed and clean" test is made again under those locks. Every path
// that deletes or confirms an unconfirmed account takes them in that order -- `GET /auth/verify`
// spends a link and then stamps the account; the expiry paths go through the same helper -- so they
// serialise rather than deadlock. Here that means: either a confirmation commits first and this
// sees a confirmed account and refuses, or this deletes the account first and the confirmation
// finds no link to spend.
func (s *Session) ReleaseUnverifiedForReclaim(ctx context.Context, store *lifecycle.Store, email string) (bool, error) {
	if store == nil {
		return false, errors.New("accounts: a reclaim needs the lifecycle store to revoke the replaced account's tokens")
	}
	rows, err := s.tx.QueryContext(ctx,
		`SELECT u."id" FROM public."User" u WHERE lower(u."email") = lower($1) LIMIT 2`,
		NormalizeEmail(email))
	if err != nil {
		return false, fmt.Errorf("accounts: reading the holder of an address: %w", err)
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return false, fmt.Errorf("accounts: reading the holder of an address: %w", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Close(); err != nil {
		return false, fmt.Errorf("accounts: reading the holder of an address: %w", err)
	}
	switch {
	case len(ids) == 0:
		return true, nil
	case len(ids) > 1:
		// A pre-00019 case pair: an operator's to resolve.
		return false, nil
	}
	userID := ids[0]
	clean, found, err := s.lockAccountForDeletion(ctx, userID, unverifiedClean)
	if err != nil {
		return false, err
	}
	if !found {
		// Deleted between the two reads -- by the sweep, say. Free now; the insert decides.
		return true, nil
	}
	if !clean {
		return false, nil
	}
	deleted, err := s.deleteUser(ctx, userID, reclaimCredentials)
	if err != nil || !deleted {
		return false, err
	}
	if _, err := store.BumpEpoch(ctx, s.tx, lifecycle.Subject{Kind: lifecycle.KindUser, ID: userID},
		lifecycle.ReasonDeleted, lifecycle.Detail{}); err != nil {
		return false, fmt.Errorf("accounts: revoking a replaced account's tokens: %w", err)
	}
	return true, nil
}

// lockAccountForDeletion locks an account's confirmation links and then its `User` row -- the one
// order every path that deletes or confirms an unconfirmed account uses, so none of them deadlocks
// against another -- and evaluates `predicate` (over `u`, extra parameters from $2 on) under those
// locks. found is false when the account is gone.
func (s *Session) lockAccountForDeletion(ctx context.Context, userID, predicate string, args ...any) (holds, found bool, err error) {
	if _, err := s.tx.ExecContext(ctx,
		`SELECT 1 FROM public."EmailVerification" WHERE "userId" = $1 FOR UPDATE`, userID); err != nil {
		return false, false, fmt.Errorf("accounts: locking an account's confirmation links: %w", err)
	}
	err = s.tx.QueryRowContext(ctx,
		`SELECT `+predicate+` FROM public."User" u WHERE u."id" = $1 FOR UPDATE`,
		append([]any{userID}, args...)...).Scan(&holds)
	if errors.Is(err, sql.ErrNoRows) {
		return false, false, nil
	}
	if err != nil {
		return false, false, fmt.Errorf("accounts: locking an account: %w", err)
	}
	return holds, true, nil
}

// reclaimCredentials is what a reclaim deletes along with the account, beyond its confirmation
// links: every session it holds and every device sign-in waiting on it. An unconfirmed account
// should have neither, since it cannot sign in; deleting them rather than letting them block the
// delete is what makes "any session the registrant held is gone" true without an exception. A
// device, a machine or a workspace is *not* here: those RESTRICT the delete, and the account stays.
var reclaimCredentials = []string{
	`DELETE FROM public."RefreshToken" WHERE "userId" = $1`,
	deleteDeviceAuthRequests,
}

// expiryCredentials is what an expiry deletes along with the account beyond its confirmation
// links. Only device sign-ins, which reference the account without a foreign key and would be left
// naming nobody; a session still RESTRICTs the expiry, as it always has.
var expiryCredentials = []string{deleteDeviceAuthRequests}

const deleteDeviceAuthRequests = `DELETE FROM public."DeviceAuthRequest" WHERE "userId" = $1`
