package accounts

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

var ErrClerkConflict = errors.New("accounts: Clerk identity conflicts with an existing account")

// ResolveClerk never adopts an account by email: non-verifying relays stamped
// emailVerifiedAt without proving mailbox ownership. A match must be explicitly
// linked after verifying ownership of both identities.
func (s *Session) ResolveClerk(ctx context.Context, issuer string, profile clerk.Profile) (LoginUser, error) {
	if _, err := s.tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, issuer+"\x1f"+profile.Subject); err != nil {
		return LoginUser{}, err
	}
	var user LoginUser
	err := s.tx.QueryRowContext(ctx, `SELECT u.id, u."displayName" FROM public."ClerkIdentity" c
  JOIN public."User" u ON u.id = c."userId" WHERE c.issuer = $1 AND c.subject = $2`, issuer, profile.Subject).Scan(&user.ID, &user.DisplayName)
	if err == nil {
		return user, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return user, err
	}
	id, err := cuid.New()
	if err != nil {
		return user, err
	}
	var email, verified any
	if profile.EmailVerified && profile.Email != "" {
		email, verified = NormalizeEmail(profile.Email), time.Now().UTC()
	}
	name := strings.TrimSpace(profile.Name)
	if name == "" {
		name = "CADRE user"
	}
	_, err = s.tx.ExecContext(ctx, `INSERT INTO public."User" (id, "displayName", email, "emailVerifiedAt", "isAdmin") VALUES ($1, $2, $3, $4, false)`, id, name, email, verified)
	if isUniqueViolation(err, "User_email_key") || isUniqueViolation(err, EmailCaseInsensitiveKey) {
		return user, ErrClerkConflict
	}
	if err != nil {
		return user, err
	}
	if err := s.LinkClerk(ctx, id, issuer, profile.Subject); err != nil {
		return user, err
	}
	return LoginUser{ID: id, DisplayName: name}, nil
}

// LinkClerk is also the operator migration path. A binding cannot be repointed.
func (s *Session) LinkClerk(ctx context.Context, userID, issuer, subject string) error {
	// Serialize with local signup expiry/reclaim before installing a provider binding.
	var lockedID string
	if err := s.tx.QueryRowContext(ctx, `SELECT id FROM public."User" WHERE id=$1 FOR UPDATE`, userID).Scan(&lockedID); err != nil {
		return err
	}
	result, err := s.tx.ExecContext(ctx, `INSERT INTO public."ClerkIdentity" (issuer, subject, "userId") VALUES ($1, $2, $3)
  ON CONFLICT (issuer, subject) DO UPDATE SET subject = EXCLUDED.subject
  WHERE public."ClerkIdentity"."userId" = EXCLUDED."userId"`, issuer, subject, userID)
	if isUniqueViolation(err, "ClerkIdentity_issuer_userId_key") {
		return ErrClerkConflict
	}
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrClerkConflict
	}
	return nil
}
