package org

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

/*
The two bearer credentials of the org surface: workspace auth keys and workspace invites.

Both carry preconditions that are **authorization rather than bookkeeping**, and both enforce them
in the store rather than in a handler, because the handler's check and the write are two
statements and a credential is only single-use if the check and the spend are one.
*/

// AuthKey is a row of `public."AuthKey"`: a bearer credential that enrols a machine into a
// workspace and optionally joins its redeemer to that workspace.
type AuthKey struct {
	ID              string
	TokenHash       string
	WorkspaceID     string
	CreatedByUserID string
	Role            Role
	Name            string
	// MaxUses is a bound, and **zero means unlimited** rather than "already spent". Getting that
	// backwards makes the unbounded key the one credential nobody can use.
	MaxUses   int
	Uses      int
	ExpiresAt time.Time
	RevokedAt sql.NullTime
	CreatedAt time.Time
}

// NewAuthKey is one auth key to mint. `TokenHash` is a hash of the credential; the credential
// itself is never persisted by either service.
//
// `Role` is bounded by `RedeemableRole` on the way in (a Zod refusal, matrix class 13) and is not
// re-bounded here -- the re-check that matters happens at *redemption*, in the enrolment handler's
// `isRedeemableRole(authKey.role)`, for the reason IsRedeemable's doc gives.
type NewAuthKey struct {
	TokenHash       string
	WorkspaceID     string
	CreatedByUserID string
	Role            Role
	Name            string
	MaxUses         int
	ExpiresAt       time.Time
}

const authKeyColumns = `"id", "tokenHash", "workspaceId", "createdByUserId", "role", "name", ` +
	`"maxUses", "uses", "expiresAt", "revokedAt", "createdAt"`

func scanAuthKey(row interface{ Scan(...any) error }) (AuthKey, error) {
	var key AuthKey
	err := row.Scan(&key.ID, &key.TokenHash, &key.WorkspaceID, &key.CreatedByUserID, &key.Role,
		&key.Name, &key.MaxUses, &key.Uses, &key.ExpiresAt, &key.RevokedAt, &key.CreatedAt)
	return key, err
}

// Invite is a row of `public."WorkspaceInvite"`. The primary key is the `code`, which is the
// bearer secret itself.
type Invite struct {
	Code            string
	WorkspaceID     string
	Role            Role
	CreatedByUserID string
	ExpiresAt       time.Time
	// UsedByUserID is NULL until redeemed, and that null is the whole of "single-use".
	UsedByUserID sql.NullString
	CreatedAt    time.Time
}

// NewInvite is one invite to mint. The code is not a field: it is generated here and retried on a
// collision, so a caller cannot supply one.
type NewInvite struct {
	WorkspaceID     string
	Role            Role
	CreatedByUserID string
	ExpiresAt       time.Time
}

const inviteColumns = `"code", "workspaceId", "role", "createdByUserId", "expiresAt", ` +
	`"usedByUserId", "createdAt"`

func scanInvite(row interface{ Scan(...any) error }) (Invite, error) {
	var invite Invite
	err := row.Scan(&invite.Code, &invite.WorkspaceID, &invite.Role, &invite.CreatedByUserID,
		&invite.ExpiresAt, &invite.UsedByUserID, &invite.CreatedAt)
	return invite, err
}

// --- reads ----------------------------------------------------------------------------------

// ListAuthKeys lists a workspace's auth keys, oldest first.
//
// Workspace-scoped, matching `store-prisma.ts:2081` -- §C-7 notes that the *read* path was already
// contained and only the write path depended on the handler. RevokeAuthKey now matches it.
func (r *Repository) ListAuthKeys(ctx context.Context, workspaceID string) ([]AuthKey, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+authKeyColumns+` FROM public."AuthKey"
		  WHERE "workspaceId" = $1 ORDER BY "createdAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a workspace's auth keys: %w", err)
	}
	var out []AuthKey
	for rows.Next() {
		key, err := scanAuthKey(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading an auth key: %w", err)
		}
		out = append(out, key)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a workspace's auth keys: %w", err)
	}
	return out, nil
}

// --- auth key writes ------------------------------------------------------------------------

// CreateAuthKey mints an auth key.
func (s *Session) CreateAuthKey(ctx context.Context, key NewAuthKey) (AuthKey, error) {
	id, err := cuid.New()
	if err != nil {
		return AuthKey{}, fmt.Errorf("org: minting an auth key id: %w", err)
	}
	created, err := scanAuthKey(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."AuthKey"
		   ("id", "tokenHash", "workspaceId", "createdByUserId", "role", "name", "maxUses", "expiresAt")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		 RETURNING `+authKeyColumns,
		id, key.TokenHash, key.WorkspaceID, key.CreatedByUserID, key.Role, key.Name,
		key.MaxUses, key.ExpiresAt.UTC()))
	if err != nil {
		return AuthKey{}, fmt.Errorf("org: creating an auth key: %w", err)
	}
	return created, nil
}

// FindAuthKeyByHash reads one auth key by the hash of the credential, **on the write
// transaction**.
//
// On the write transaction because every caller is `POST /enroll/machine`, where the read decides
// whether the enrolment happens: the key is looked up, its revoked/expired/`maxUses` state is
// checked for the 400, and then IncrementAuthKeyUses claims a use. Reading it on another
// connection would let a revocation commit in the gap.
//
// The hash, never the credential, is the lookup key -- `AuthKey` stores only `sha256(authKey)`,
// exactly as `RefreshToken` stores only the hash of a refresh token. It is not quoted into the
// error either, for the same reason.
func (s *Session) FindAuthKeyByHash(ctx context.Context, tokenHash string) (AuthKey, error) {
	key, err := scanAuthKey(s.tx.QueryRowContext(ctx,
		`SELECT `+authKeyColumns+` FROM public."AuthKey" WHERE "tokenHash" = $1`, tokenHash))
	if errors.Is(err, sql.ErrNoRows) {
		return AuthKey{}, fmt.Errorf("%w: no auth key with that hash", ErrNotFound)
	}
	if err != nil {
		return AuthKey{}, fmt.Errorf("org: reading an auth key: %w", err)
	}
	return key, nil
}

// RevokeAuthKey stamps `revokedAt` on a key **belonging to the named workspace**.
//
// # The workspace id is the whole point of this signature
//
// `revokeAuthKey` (`store-prisma.ts:2088`) is `updateMany where: { id }` with no workspace
// predicate. The only thing preventing a manager of workspace A revoking workspace B's key is the
// handler's list-scan at `app.ts:1564`, and §C-7 of the authorization matrix calls that the
// highest-probability porting hole in the whole document: a natural Go repository --
// `RevokeAuthKey(ctx, keyID)` -- reproduces the store faithfully and drops the guard, and the
// resulting method looks complete.
//
// So the predicate carries both ids and the guard cannot be left behind by a handler rewrite.
// TestRevokeAuthKeyRefusesAKeyFromAnotherWorkspace is the fence; it has been watched go red with
// the `"workspaceId"` clause removed.
//
// Reports ErrNotFound for a key that does not exist **and** for a key in another workspace, which
// is one answer for two causes on purpose -- see ErrNotFound's doc and §C-8.
//
// Unconditional on the current value: re-revoking a key moves the timestamp forward and still
// succeeds, matching the relay's `updateMany` and the `{ok:true}` it answers.
func (s *Session) RevokeAuthKey(ctx context.Context, workspaceID, keyID string, at time.Time) error {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."AuthKey" SET "revokedAt" = $3
		  WHERE "id" = $2 AND "workspaceId" = $1`,
		workspaceID, keyID, at.UTC())
	if err != nil {
		return fmt.Errorf("org: revoking an auth key: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("org: revoking an auth key: %w", err)
	}
	if affected == 0 {
		return fmt.Errorf("%w: no auth key %q in workspace %q", ErrNotFound, keyID, workspaceID)
	}
	return nil
}

// IncrementAuthKeyUses claims one use of an auth key, or refuses.
//
// # A single conditional UPDATE, not a read followed by a write
//
// The relay learned this the hard way and its doc records it (`store-prisma.ts:2100`): Postgres
// runs a Prisma interactive transaction at READ COMMITTED, so a read-then-update let two
// concurrent enrolments both observe `uses = 0` and both write `uses = 1` -- a `maxUses: 1`
// credential enrolled two machines, and "single-use" held only for callers who arrived one at a
// time. With the guard in the `WHERE`, the second transaction blocks on the row lock and then
// re-checks its qualification against the committed row, and matches nothing.
//
// This goes one step further than the port it replaces: the relay reads the row first to fold
// `maxUses` into the guard as a literal, which is safe because `maxUses` is immutable, but is
// still a round trip. `("maxUses" = 0 OR "uses" < "maxUses")` compares the two columns in the
// statement, so there is no read at all. Same rule, one statement.
//
// All three preconditions are re-checked here even though the enrolment handler has already
// refused a revoked, expired or spent key for its 400: nothing about this method requires its
// caller to have checked anything, and the check that is not in the statement is not a check.
//
// Reports ErrNotFound when the key does not exist or is not claimable -- one answer, because the
// route answers `400 INVALID_AUTH_KEY` to all four cases and a caller that could tell them apart
// would be able to probe which hashes are real.
func (s *Session) IncrementAuthKeyUses(ctx context.Context, keyID string, now time.Time) (AuthKey, error) {
	key, err := scanAuthKey(s.tx.QueryRowContext(ctx,
		`UPDATE public."AuthKey" SET "uses" = "uses" + 1
		  WHERE "id" = $1
		    AND "revokedAt" IS NULL
		    AND "expiresAt" > $2
		    AND ("maxUses" = 0 OR "uses" < "maxUses")
		 RETURNING `+authKeyColumns, keyID, now.UTC()))
	if errors.Is(err, sql.ErrNoRows) {
		return AuthKey{}, fmt.Errorf("%w: auth key %q is not claimable", ErrNotFound, keyID)
	}
	if err != nil {
		return AuthKey{}, fmt.Errorf("org: claiming a use of an auth key: %w", err)
	}
	return key, nil
}

// --- invite writes --------------------------------------------------------------------------

// inviteAlphabet, inviteCodeLength and inviteCodeAttempts are `packages/relay/src/crypto.ts:6-13`
// and `store-prisma.ts:88`.
//
// 10 characters from a 32-symbol alphabet is ~50 bits: short enough to type, QR-able. The alphabet
// is Crockford-ish -- no `0`, `1`, `8`, `9` -- so a code read aloud or off a screen has no
// confusable pairs. Reproduced exactly rather than improved, because an invite minted by either
// service has to be the same shape of secret while both are running.
const (
	inviteAlphabet     = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	inviteCodeLength   = 10
	inviteCodeAttempts = 5
)

// generateInviteCode mints one code.
//
// `byte % 32` over a 32-symbol alphabet is exactly uniform (256 = 8 x 32), so the modulo bias that
// makes this pattern wrong in general does not apply here. The relay's generator is the same
// expression; if either alphabet ever changes length this stops being true, which is why the
// arithmetic is stated rather than assumed.
func generateInviteCode() (string, error) {
	raw := make([]byte, inviteCodeLength)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("org: reading randomness for an invite code: %w", err)
	}
	code := make([]byte, inviteCodeLength)
	for i, b := range raw {
		code[i] = inviteAlphabet[int(b)%len(inviteAlphabet)]
	}
	return string(code), nil
}

// CreateWorkspaceInvite mints an invite, retrying on a code collision.
//
// # `ON CONFLICT DO NOTHING` is what makes the retry work at all
//
// `store-prisma.ts:1968` catches Prisma's `P2002` and loops. That shape cannot be transcribed
// here: a raised 23505 **aborts the whole Postgres transaction**, so the second attempt would fail
// with "current transaction is aborted" and the loop would be decorative -- and this write shares
// its transaction with whatever else the route is doing. `DO NOTHING` leaves the transaction
// usable and returns no row, which is the same signal without the damage. internal/accounts'
// CreateDevice documents the identical choice for the same reason.
//
// Five attempts against a ~50-bit code space; the loop exists for the birthday case, not the
// exhaustion one, so giving up is a 500 rather than a retry-forever.
func (s *Session) CreateWorkspaceInvite(ctx context.Context, invite NewInvite) (Invite, error) {
	for attempt := 0; attempt < inviteCodeAttempts; attempt++ {
		code, err := s.inviteCode()
		if err != nil {
			return Invite{}, err
		}
		created, err := scanInvite(s.tx.QueryRowContext(ctx,
			`INSERT INTO public."WorkspaceInvite"
			   ("code", "workspaceId", "role", "createdByUserId", "expiresAt")
			 VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT ("code") DO NOTHING
			 RETURNING `+inviteColumns,
			code, invite.WorkspaceID, invite.Role, invite.CreatedByUserID, invite.ExpiresAt.UTC()))
		if errors.Is(err, sql.ErrNoRows) {
			continue // that code is taken; mint another
		}
		if err != nil {
			return Invite{}, fmt.Errorf("org: creating a workspace invite: %w", err)
		}
		return created, nil
	}
	return Invite{}, fmt.Errorf("org: could not mint a unique invite code in %d attempts",
		inviteCodeAttempts)
}

// ConsumeWorkspaceInvite redeems an invite: claims the code, then adds the membership.
//
// # Three rules, in this order, and the order is load-bearing
//
//  1. **The stored role is re-checked against IsRedeemable *before* the claim.** An invite that can
//     never be redeemed must not be burned by refusing it -- otherwise anyone who can guess a code
//     can invalidate an invite they cannot use, and the evidence of a bad row is destroyed. The
//     relay says the same at `store-prisma.ts:1997`.
//  2. **The claim is one conditional UPDATE**, guarded on `usedByUserId IS NULL` and the expiry.
//     That is the whole of single-use: two concurrent redemptions cannot both match, because the
//     second blocks on the row lock and then re-checks against the committed row.
//  3. **The membership never rewrites an existing role.** A `viewer` invite handed to the
//     workspace owner must not demote them: that is a role change performed by whoever holds a
//     bearer secret rather than by a manager calling the route that is allowed to do it.
//
// All of it is on one transaction, so a failure between the claim and the membership leaves the
// code unspent rather than burned-but-ungranted.
//
// Reports ErrNotFound for every refusal -- unknown code, already used, expired, unredeemable role
// -- because the route answers `400 INVALID_INVITE` to all four and telling them apart is an
// oracle over other tenants' invite codes.
func (s *Session) ConsumeWorkspaceInvite(ctx context.Context, code, userID string, now time.Time) (Invite, error) {
	invite, _, _, err := s.ConsumeWorkspaceInviteWithMember(ctx, code, userID, now)
	return invite, err
}

// ConsumeWorkspaceInviteWithMember returns the redeemed invite, the effective membership, and
// whether this redemption created the membership.
func (s *Session) ConsumeWorkspaceInviteWithMember(ctx context.Context, code, userID string, now time.Time) (Invite, WorkspaceMember, bool, error) {
	// The row lock is taken here so the role check and the claim see one state. The relay's
	// non-locking `findUnique` leaves a window in which the role it validated is not the role it
	// redeems.
	var role Role
	err := s.tx.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceInvite" WHERE "code" = $1 FOR UPDATE`, code).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		// The code is not quoted into the error: it is a live bearer secret.
		return Invite{}, WorkspaceMember{}, false, fmt.Errorf("%w: no such invite", ErrNotFound)
	}
	if err != nil {
		return Invite{}, WorkspaceMember{}, false, fmt.Errorf("org: reading a workspace invite: %w", err)
	}
	if !IsRedeemable(role) {
		return Invite{}, WorkspaceMember{}, false, fmt.Errorf("%w: that invite carries a role that may not be redeemed", ErrNotFound)
	}

	invite, err := scanInvite(s.tx.QueryRowContext(ctx,
		`UPDATE public."WorkspaceInvite" SET "usedByUserId" = $2
		  WHERE "code" = $1 AND "usedByUserId" IS NULL AND "expiresAt" > $3
		 RETURNING `+inviteColumns, code, userID, now.UTC()))
	if errors.Is(err, sql.ErrNoRows) {
		return Invite{}, WorkspaceMember{}, false, fmt.Errorf("%w: that invite is spent or expired", ErrNotFound)
	}
	if err != nil {
		return Invite{}, WorkspaceMember{}, false, fmt.Errorf("org: claiming a workspace invite: %w", err)
	}

	member, inserted, err := s.addWorkspaceMemberIfAbsent(ctx, invite.WorkspaceID, userID, invite.Role)
	if err != nil {
		return Invite{}, WorkspaceMember{}, false, err
	}
	return invite, member, inserted, nil
}
