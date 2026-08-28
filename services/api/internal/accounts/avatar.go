package accounts

import (
	"context"
	"fmt"
)

// avatarRowsAffected turns "the UPDATE matched nothing" into ErrNotFound.
//
// Both writes below are `WHERE "id" = $1` with no other predicate, so zero rows means one thing
// only: there is no such user. That is reachable with a live bearer -- a token outlives the account
// deletion that invalidates it by up to its own lifetime -- and answering 200 there would tell a
// client its picture was stored when the next read will 404. The route maps this to 401, the same
// answer revokeDevice gives for the same class of vanished subject.
func avatarRowsAffected(result interface{ RowsAffected() (int64, error) }, what, userID string) error {
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("accounts: %s the avatar of user %q: %w", what, userID, err)
	}
	if affected == 0 {
		return fmt.Errorf("%w: no user %q to hold an avatar", ErrNotFound, userID)
	}
	return nil
}

// WriteUserAvatar stores one person's profile picture, replacing whatever was there.
//
// The trio moves together, which is what `User_avatar_all_or_none` (migration 00010) enforces: bytes
// with no mime cannot be served, and either with no version is a picture no roster can name and
// therefore no client can fetch.
//
// Unconditional on the current value, like SetUserEmailVerified. Re-uploading the same file rewrites
// the row with the same version -- the token is the content hash -- so a retried request is
// idempotent rather than a cache-busting no-op.
//
// The authorization is the caller's own principal and lives in the route: this method takes whatever
// user id it is given, exactly as every other Session method does, and `PUT /auth/avatar` never
// passes anything but `principal.ID`.
func (s *Session) WriteUserAvatar(ctx context.Context, userID string, data []byte, mime, version string) error {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."User"
		    SET "avatarData" = $2, "avatarMime" = $3, "avatarVersion" = $4
		  WHERE "id" = $1`,
		userID, data, mime, version)
	if err != nil {
		return fmt.Errorf("accounts: storing the avatar of user %q: %w", userID, err)
	}
	return avatarRowsAffected(result, "storing", userID)
}

// DeleteUserAvatar clears the trio, reverting the person to their initials.
//
// Idempotent, and deliberately does not report whether a picture was there. "Remove my picture" has
// one desired end state and the caller reaches it either way; distinguishing the two would only give
// a client a reason to branch on something it does not act on.
//
// It *does* report a missing **user**, which is a different question and not an idempotency
// exception: the predicate is the id alone, so zero rows cannot mean "already had none".
func (s *Session) DeleteUserAvatar(ctx context.Context, userID string) error {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."User"
		    SET "avatarData" = NULL, "avatarMime" = NULL, "avatarVersion" = NULL
		  WHERE "id" = $1`,
		userID)
	if err != nil {
		return fmt.Errorf("accounts: clearing the avatar of user %q: %w", userID, err)
	}
	return avatarRowsAffected(result, "clearing", userID)
}
