package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
)

// # Suspending an account (#747)
//
// The operator's reversible answer to abuse: the account keeps its rows (the evidence, and the
// data of anybody it shares with) and loses the ability to act. Everything it holds is cut:
//
//   - **No new tokens.** Every mint path refuses a suspended user, and a machine whose owner is
//     suspended (internal/server, via lifecycle.Store.Suspended).
//   - **No old access tokens.** The authorization epoch of the user, each of its devices and each of
//     its machines is bumped in the same transaction, so every access token already issued fails
//     against the floor and the relay's revocation watcher drops their sockets -- within the
//     watcher's poll, not at the tokens' expiry.
//   - **No old credentials.** Its refresh tokens are revoked, its pending and approved device
//     sign-ins denied, and its unrevoked auth keys revoked -- otherwise each would outlive the
//     suspension and work again after it (a refresh token), or let another account keep enrolling
//     machines into the suspended account's workspaces (an auth key).
//   - **No daemon keeps it.** The machines it could reach are returned as notices, so the caller
//     tells their daemons its share is revoked: a live peer-to-peer channel does not pass through the
//     relay, so dropping the relay socket alone would not end it.
//
// What survives, and is said where operators read it (deploy/README.md): a TURN credential already
// issued is an HMAC valid until its expiry (TURN_TTL_SECONDS), and a daemon that reconnects during
// the suspension re-derives the account's share -- which the account cannot use, having no token.
//
// Unsuspending only deletes the row. The bumped epochs stay bumped and the revoked credentials stay
// revoked, so nothing issued before the suspension comes back to life: the account signs in again,
// and its shares on other people's machines return when those daemons next reconnect.

// SuspendAccount suspends an account. It reports whether the account was not already suspended;
// suspending twice updates the reason and bumps the epochs again, which is harmless.
func (s *Session) SuspendAccount(ctx context.Context, store *lifecycle.Store, userID, reason, actorUserID string) (bool, AccountNotices, error) {
	var notices AccountNotices
	fresh, err := s.suspendAccount(ctx, store, userID, reason, actorUserID, &notices)
	return fresh, notices, err
}

func (s *Session) suspendAccount(ctx context.Context, store *lifecycle.Store, userID, reason, actorUserID string, notices *AccountNotices) (bool, error) {
	if store == nil {
		return false, errors.New("org: SuspendAccount needs the lifecycle store")
	}
	var found string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."User" WHERE "id" = $1 FOR UPDATE`, userID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, fmt.Errorf("%w: %q", ErrAccountNotFound, userID)
	}
	if err != nil {
		return false, fmt.Errorf("org: locking the account to suspend: %w", err)
	}
	fresh, err := store.Suspend(ctx, s.tx, userID, reason)
	if err != nil {
		return false, err
	}
	devices, err := s.idList(ctx, `SELECT "id" FROM public."Device" WHERE "userId" = $1 ORDER BY "id"`, userID)
	if err != nil {
		return false, err
	}
	machines, err := s.idList(ctx, `SELECT "id" FROM public."Machine" WHERE "ownerUserId" = $1 ORDER BY "id"`, userID)
	if err != nil {
		return false, err
	}
	revoked, err := s.reachableMachines(ctx, userID, machines)
	if err != nil {
		return false, err
	}
	notices.RevokedMachines = revoked
	if err := s.steps(ctx, []step{
		{"revoking its refresh tokens",
			`UPDATE public."RefreshToken" SET "revokedAt" = now() WHERE "userId" = $1 AND "revokedAt" IS NULL`,
			[]any{userID}},
		{"denying its device sign-ins",
			`UPDATE public."DeviceAuthRequest" SET "status" = $2
			  WHERE "userId" = $1 AND "status" IN ($3, $4)`,
			[]any{userID, "denied", "pending", "approved"}},
		{"revoking the auth keys it created",
			`UPDATE public."AuthKey" SET "revokedAt" = now() WHERE "createdByUserId" = $1 AND "revokedAt" IS NULL`,
			[]any{userID}},
	}); err != nil {
		return false, err
	}
	detail := lifecycle.Detail{ActorUserID: actorUserID}
	subjects := []lifecycle.Subject{{Kind: lifecycle.KindUser, ID: userID}}
	for _, id := range devices {
		subjects = append(subjects, lifecycle.Subject{Kind: lifecycle.KindDevice, ID: id})
	}
	for _, id := range machines {
		subjects = append(subjects, lifecycle.Subject{Kind: lifecycle.KindMachine, ID: id})
	}
	for _, subject := range subjects {
		if _, err := store.BumpEpoch(ctx, s.tx, subject, lifecycle.ReasonSuspended, detail); err != nil {
			return false, fmt.Errorf("org: revoking %s: %w", subject, err)
		}
	}
	return fresh, nil
}

// reachableMachines are other people's machines an account can reach -- by a direct share or
// through a workspace it is a member of -- whose daemons must be told when it loses access.
func (s *Session) reachableMachines(ctx context.Context, userID string, own []string) ([]string, error) {
	return s.idList(ctx, `
		SELECT DISTINCT id FROM (
		  SELECT s."machineId" AS id FROM public."Share" s WHERE s."userId" = $1
		  UNION
		  SELECT m."id" FROM public."Machine" m
		    JOIN public."WorkspaceMember" wm ON wm."workspaceId" = m."workspaceId"
		   WHERE wm."userId" = $1
		) reachable
		WHERE id <> ALL($2::text[])
		ORDER BY id`, userID, own)
}

// UnsuspendAccount lifts a suspension. It reports whether there was one.
func (s *Session) UnsuspendAccount(ctx context.Context, store *lifecycle.Store, userID string) (bool, error) {
	if store == nil {
		return false, errors.New("org: UnsuspendAccount needs the lifecycle store")
	}
	return store.Unsuspend(ctx, s.tx, userID)
}

// Signup is one account in the operator's listing.
type Signup struct {
	ID            string    `json:"id"`
	Email         string    `json:"email"`
	DisplayName   string    `json:"displayName"`
	CreatedAt     time.Time `json:"createdAt"`
	EmailVerified bool      `json:"emailVerified"`
	Devices       int       `json:"devices"`
	Machines      int       `json:"machines"`
	Suspended     bool      `json:"suspended"`
	SuspendReason string    `json:"suspendReason,omitempty"`
}

// RecentSignups lists accounts created since `since`, newest first, at most `limit`.
func RecentSignups(ctx context.Context, q lifecycle.Querier, store *lifecycle.Store, since time.Time, limit int) ([]Signup, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT u."id", COALESCE(u."email", ''), u."displayName", u."createdAt",
		       u."emailVerifiedAt" IS NOT NULL,
		       (SELECT count(*) FROM public."Device" d WHERE d."userId" = u."id"),
		       (SELECT count(*) FROM public."Machine" m WHERE m."ownerUserId" = u."id"),
		       sus.user_id IS NOT NULL, COALESCE(sus.reason, '')
		  FROM public."User" u
		  LEFT JOIN `+store.SuspensionTable()+` sus ON sus.user_id = u."id"
		 WHERE u."createdAt" >= $1
		 ORDER BY u."createdAt" DESC, u."id"
		 LIMIT $2`, since.UTC(), limit)
	if err != nil {
		return nil, fmt.Errorf("org: listing recent sign-ups: %w", err)
	}
	defer func() { _ = rows.Close() }()
	signups := []Signup{}
	for rows.Next() {
		var signup Signup
		if err := rows.Scan(&signup.ID, &signup.Email, &signup.DisplayName, &signup.CreatedAt,
			&signup.EmailVerified, &signup.Devices, &signup.Machines,
			&signup.Suspended, &signup.SuspendReason); err != nil {
			return nil, fmt.Errorf("org: listing recent sign-ups: %w", err)
		}
		signups = append(signups, signup)
	}
	return signups, rows.Err()
}

// ResolveAccount turns what an operator typed -- an account id or an email address -- into the
// account id. An address is matched case-insensitively (#880), as login matches it, with an exact
// spelling preferred: of two accounts that differ only in case (left by migration 00019 for an
// operator to resolve), any other spelling is refused as ambiguous rather than resolved to one of
// them, so the operator cannot suspend or delete the wrong one.
func ResolveAccount(ctx context.Context, q lifecycle.Querier, idOrEmail string) (string, error) {
	var id string
	query := `SELECT "id" FROM public."User" WHERE "id" = $1`
	if strings.Contains(idOrEmail, "@") {
		// One statement, so the ambiguity check and the answer read the same snapshot. A case pair
		// matched by neither spelling exactly yields no row, which is reported below as not found.
		query = `WITH candidates AS (
		           SELECT "id", "email" = $1 AS exact, count(*) OVER () AS matches
		             FROM public."User" WHERE lower("email") = lower($1))
		         SELECT "id" FROM candidates WHERE matches = 1 OR exact ORDER BY exact DESC LIMIT 1`
	}
	err := q.QueryRowContext(ctx, query, idOrEmail).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: %q", ErrAccountNotFound, idOrEmail)
	}
	if err != nil {
		return "", fmt.Errorf("org: resolving account %q: %w", idOrEmail, err)
	}
	return id, nil
}
