package accounts

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
)

/*
The reads a write rule depends on, and the writes themselves.

Every gating read below runs on the **write transaction** rather than through
identity.Repository, and that is the point: a rule read on another connection can be stale by
the time the write lands. The relay has exactly that race in several of these routes (it reads
through Prisma, then writes in a separate statement), so this is stricter than what it
reproduces -- in the only direction that is safe, since each of them decides whether the write
happens at all.

# Two columns Prisma would have filled in

  - `id` is `@default(cuid())`, generated *client-side*, so the column has no database default
    and an INSERT omitting it fails. internal/cuid mints it.
  - `createdAt` is omitted so the column's `DEFAULT CURRENT_TIMESTAMP` fills it, which is what
    Prisma does. `lastSeenAt` likewise.

# Timestamps

Prisma maps `DateTime` to `timestamp(3) without time zone` and writes UTC. Every instant passed
in below is therefore converted with `.UTC()` before it is bound, so a process running in a
non-UTC zone cannot write a local wall-clock time into a column every other reader treats as
UTC.
*/

// ErrNotFound reports that a lookup matched no row. Distinct from a query failure so a route
// can tell "no such token" from "the database is unreachable" without inspecting driver errors.
var ErrNotFound = errors.New("accounts: not found")

// ErrEmailTaken reports a unique-key collision on `User.email`.
//
// Returned from CreateUser as well as from the explicit check, because the check and the insert
// are two statements and a concurrent registration can land between them. The relay has that
// race too and answers 500 for the loser; here the collision is mapped onto the same 409 the
// check produces, which is the answer the route already promises and the only one that is true.
var ErrEmailTaken = errors.New("accounts: that email is already registered")

// LoginUser is the projection `POST /auth/login` needs, and nothing more.
//
// `PasswordHash` is here and is deliberately **not** on identity.User -- see that type's
// comment. It is a local of the login handler's transaction, never a field on a type that could
// reach a log line or a JSON response.
type LoginUser struct {
	ID          string
	DisplayName string
	// PasswordHash is null for an account created by machine enrolment or device auth, which
	// has no password at all. The relay treats that as an authentication failure
	// (`user.passwordHash === undefined`), not as an error.
	PasswordHash sql.NullString
	// EmailVerifiedAt is null until the address is confirmed.
	EmailVerifiedAt sql.NullTime
}

// NormalizeEmail is the one spelling an address is stored and compared under (#880): lower case.
//
// The addresses this service accepts are ASCII (validEmail is zod's pattern), so ASCII lower-casing
// is the whole of it. Local parts are case-sensitive in principle and case-insensitive in every
// mail system that matters, and treating `CEO@x` and `ceo@x` as two accounts was a look-alike
// vector rather than a feature.
func NormalizeEmail(address string) string { return strings.ToLower(address) }

// EmailCaseInsensitiveKey is the unique index migration 00019 adds over `lower(email)`.
const EmailCaseInsensitiveKey = "User_email_lower_key"

// byEmailOrder matches an address case-insensitively, preferring an exact match. Two rows can only
// match together for accounts migration 00019 found sharing an address up to case and left alone;
// the caller then refuses to choose unless one of them is spelled exactly as asked.
const byEmailOrder = ` ORDER BY ("email" = $1) DESC, "id" LIMIT 2`

// UserForLogin reads one user by email address, password hash included.
//
// Case-insensitive since #880: addresses are stored lower-cased (NormalizeEmail) and compared the
// same way. Of a pre-00019 pair that differs only in case, an exact spelling still finds its own
// account; any other spelling finds neither, rather than one of them.
//
// No row lock: nothing about a login mutates the user row, and locking it would make two
// concurrent logins of one account serialise behind an argon2 verification.
func (s *Session) UserForLogin(ctx context.Context, email string) (LoginUser, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT "id", "displayName", "passwordHash", "emailVerifiedAt", "email" = $1
		   FROM public."User" WHERE lower("email") = lower($1)`+byEmailOrder, email)
	if err != nil {
		return LoginUser{}, fmt.Errorf("accounts: reading a user by email: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var found []LoginUser
	var exact []bool
	for rows.Next() {
		var user LoginUser
		var isExact bool
		if err := rows.Scan(&user.ID, &user.DisplayName, &user.PasswordHash, &user.EmailVerifiedAt, &isExact); err != nil {
			return LoginUser{}, fmt.Errorf("accounts: reading a user by email: %w", err)
		}
		found, exact = append(found, user), append(exact, isExact)
	}
	if err := rows.Err(); err != nil {
		return LoginUser{}, fmt.Errorf("accounts: reading a user by email: %w", err)
	}
	if len(found) == 0 || (len(found) > 1 && !exact[0]) {
		// The address is not quoted into the error: it is personal data and this string may
		// reach a log.
		return LoginUser{}, fmt.Errorf("%w: no user with that email", ErrNotFound)
	}
	return found[0], nil
}

// EmailRegistered is whether any account holds this address, compared case-insensitively (#880).
func (s *Session) EmailRegistered(ctx context.Context, email string) (bool, error) {
	var one int
	err := s.tx.QueryRowContext(ctx,
		`SELECT 1 FROM public."User" WHERE lower("email") = lower($1) LIMIT 1`, email).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("accounts: checking whether an email is registered: %w", err)
	}
	return true, nil
}

// unverifiedExpired is "this unconfirmed sign-up can be let go", for a `User` aliased `u`, with the
// TTL in seconds at $ttl and the current instant (UTC) at $now. All four conditions, because each
// one alone is wrong somewhere:
//
//   - unconfirmed, and past the TTL by `createdAt` -- on the database's clock and in its own zone,
//     since `createdAt` is a zone-less column its default writes in the session zone;
//   - no confirmation link still redeemable, compared exactly as ConsumeEmailVerification compares
//     one. This is the authoritative bound: a link that can still be followed is never cut short,
//     even where a daylight-saving change makes 24 local hours 23 elapsed ones;
//   - no recovery key and no root wrap. Those cascade on delete, so the savepoint in
//     deleteUnverifiedUser would not catch them; an account that can sign in could hold them, one
//     that never could should not, and if it somehow does it is kept;
//   - named by no table that holds an account id without a foreign key (ownsNothingUnreferenced):
//     the savepoint cannot catch those either.
func unverifiedExpired(ttl, now int) string {
	return fmt.Sprintf(`u."emailVerifiedAt" IS NULL AND u."recoveryPublicKey" IS NULL
	   AND NOT EXISTS (SELECT 1 FROM public."ClerkIdentity" c WHERE c."userId" = u."id")
	   AND u."createdAt" <= LOCALTIMESTAMP - make_interval(secs => $%d)
	   AND NOT EXISTS (SELECT 1 FROM public."EmailVerification" v
	                    WHERE v."userId" = u."id" AND v."consumedAt" IS NULL AND v."expiresAt" > $%d)
	   AND NOT EXISTS (SELECT 1 FROM public."UserRootWrap" w WHERE w."userId" = u."id")
	   AND `+ownsNothingUnreferenced, ttl, now)
}

// ReleaseExpiredUnverified deletes the account holding this address if it never confirmed it and
// its confirmation has expired, so the address can be registered again (#880). It reports whether
// it released one.
//
// # Why only once expired, and never a pending one
//
// Until now an unverified sign-up held its address forever: nothing resent, reclaimed or expired
// it, so anybody could register somebody else's address and keep its owner out. Releasing it once
// its link has expired bounds that to the verification TTL.
//
// Releasing a *pending* one would be worse, not better. An attacker's registration replacing the
// owner's pending one mails the owner a link at the very moment they are waiting for one -- and
// following it would confirm the attacker's account, password and all. So a pending registration
// keeps its address until its link expires, exactly as long as it could have been confirmed.
//
// # "Owns nothing" is the database's call
//
// The delete runs under a savepoint, and the tables that can hold something of an account's
// reference `User` with ON DELETE RESTRICT. An unverified account cannot sign in, so it should own
// nothing; if it does -- an operator added it to a workspace, say -- the delete fails, is rolled
// back to the savepoint, and the address stays taken. That holds for RESTRICT tables added later
// too. The two that cascade instead, the recovery key and root wraps, are excluded by
// unverifiedExpired.
func (s *Session) ReleaseExpiredUnverified(ctx context.Context, email string, now time.Time) (bool, error) {
	// Found unlocked, then locked in lockAccountForDeletion's order and re-checked, which is what
	// keeps this from deadlocking against a reclaim or a confirmation of the same account.
	rows, err := s.tx.QueryContext(ctx,
		`SELECT u."id" FROM public."User" u WHERE lower(u."email") = lower($1) LIMIT 2`, email)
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
	// Exactly one holder. Two is a pre-00019 case pair, which is an operator's to resolve.
	if len(ids) != 1 {
		return false, nil
	}
	return s.DeleteExpiredUnverified(ctx, ids[0], now)
}

// DeleteExpiredUnverified is the sweep's half of ReleaseExpiredUnverified: it deletes one account
// if -- re-checked under a row lock -- it is still unconfirmed and expired and owns nothing.
func (s *Session) DeleteExpiredUnverified(ctx context.Context, userID string, now time.Time) (bool, error) {
	expired, found, err := s.lockAccountForDeletion(ctx, userID, unverifiedExpired(2, 3),
		EmailVerificationTTL.Seconds(), now.UTC())
	if err != nil || !found || !expired {
		return false, err
	}
	return s.deleteUnverifiedUser(ctx, userID)
}

// UnverifiedCursor is where a sweep pass has got to, so a run of accounts that cannot be deleted
// is stepped past rather than re-read on every pass. The zero value starts at the beginning.
type UnverifiedCursor struct {
	CreatedAt time.Time
	ID        string
}

// ExpiredUnverifiedUserIDs lists up to limit accounts whose confirmation expired unused, after the
// cursor in (createdAt, id) order, and returns the cursor to continue from.
func (s *Session) ExpiredUnverifiedUserIDs(ctx context.Context, after UnverifiedCursor, now time.Time, limit int) ([]string, UnverifiedCursor, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT u."id", u."createdAt" FROM public."User" u
		  WHERE u."email" IS NOT NULL AND `+unverifiedExpired(1, 2)+`
		    AND (u."createdAt", u."id") > ($3, $4)
		  ORDER BY u."createdAt", u."id" LIMIT $5`,
		EmailVerificationTTL.Seconds(), now.UTC(), after.CreatedAt, after.ID, limit)
	if err != nil {
		return nil, after, fmt.Errorf("accounts: listing expired unverified accounts: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var ids []string
	next := after
	for rows.Next() {
		if err := rows.Scan(&next.ID, &next.CreatedAt); err != nil {
			return nil, after, fmt.Errorf("accounts: listing expired unverified accounts: %w", err)
		}
		ids = append(ids, next.ID)
	}
	return ids, next, rows.Err()
}

// deleteUnverifiedUser removes an account and its confirmation tokens under a savepoint, and
// reports false -- with the transaction still usable -- when a RESTRICT foreign key refuses it.
func (s *Session) deleteUnverifiedUser(ctx context.Context, userID string) (bool, error) {
	return s.deleteUser(ctx, userID, expiryCredentials)
}

// deleteUser is deleteUnverifiedUser with `also` -- statements over the account id at $1 -- run
// first, inside the same savepoint.
func (s *Session) deleteUser(ctx context.Context, userID string, also []string) (bool, error) {
	// Re-read after taking the User lock: an operator may have linked Clerk while
	// the expiry/reclaim predicate was waiting for that lock.
	var linked bool
	if err := s.tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM public."ClerkIdentity" WHERE "userId" = $1)`, userID).Scan(&linked); err != nil {
		return false, err
	}
	if linked {
		return false, nil
	}
	if _, err := s.tx.ExecContext(ctx, `SAVEPOINT release_unverified`); err != nil {
		return false, fmt.Errorf("accounts: releasing an unverified account: %w", err)
	}
	var err error
	for _, statement := range also {
		if _, err = s.tx.ExecContext(ctx, statement, userID); err != nil {
			break
		}
	}
	if err == nil {
		_, err = s.tx.ExecContext(ctx, `DELETE FROM public."EmailVerification" WHERE "userId" = $1`, userID)
	}
	if err == nil {
		_, err = s.tx.ExecContext(ctx, `DELETE FROM public."User" WHERE "id" = $1`, userID)
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" {
		if _, rollbackErr := s.tx.ExecContext(ctx, `ROLLBACK TO SAVEPOINT release_unverified`); rollbackErr != nil {
			return false, fmt.Errorf("accounts: keeping an unverified account that owns something: %w", rollbackErr)
		}
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("accounts: releasing an unverified account: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx, `RELEASE SAVEPOINT release_unverified`); err != nil {
		return false, fmt.Errorf("accounts: releasing an unverified account: %w", err)
	}
	return true, nil
}

// NewUser is one account to create. Mirrors `createUserWithPassword`'s input.
type NewUser struct {
	Email        string
	PasswordHash string
	DisplayName  string
	// EmailVerifiedAt is set when the deployment does not require verification, which is what
	// the relay's `emailVerifiedAt: requireEmailVerification ? undefined : now` expresses. Zero
	// leaves the column NULL.
	EmailVerifiedAt time.Time
}

// CreateUser inserts an account and returns its id.
//
// `isAdmin` is written as `false` explicitly rather than left to the column default, matching
// the relay's `isAdmin: false`: the default is a schema fact this service does not own, and an
// account that came out of a signup route as an admin is not a bug anyone would catch twice.
func (s *Session) CreateUser(ctx context.Context, user NewUser) (string, error) {
	id, err := cuid.New()
	if err != nil {
		return "", fmt.Errorf("accounts: minting a user id: %w", err)
	}
	var verifiedAt any
	if !user.EmailVerifiedAt.IsZero() {
		verifiedAt = user.EmailVerifiedAt.UTC()
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "email", "passwordHash", "displayName", "isAdmin", "emailVerifiedAt")
		 VALUES ($1, $2, $3, $4, false, $5)`,
		id, NormalizeEmail(user.Email), user.PasswordHash, user.DisplayName, verifiedAt); err != nil {
		if isUniqueViolation(err, "User_email_key") || isUniqueViolation(err, EmailCaseInsensitiveKey) {
			return "", fmt.Errorf("%w", ErrEmailTaken)
		}
		return "", fmt.Errorf("accounts: creating a user: %w", err)
	}
	return id, nil
}

// deviceColumns is the projection identity.Device scans, in identity.Device's field order, so
// the two packages cannot disagree about what a device row is.
const deviceColumns = `"id", "userId", "publicKey", "kind", "name", "createdAt", "lastSeenAt", "revokedAt"`

func scanDevice(row interface{ Scan(...any) error }) (identity.Device, error) {
	var device identity.Device
	err := row.Scan(&device.ID, &device.UserID, &device.PublicKey, &device.Kind, &device.Name,
		&device.CreatedAt, &device.LastSeenAt, &device.RevokedAt)
	return device, err
}

// LiveDeviceByPublicKey is `findDeviceByPublicKey`: a device with that key that is **not
// revoked**.
//
// The revocation filter is the relay's and is load-bearing on `POST /auth/devices`: without it,
// re-registering a key whose device was revoked would return the revoked row as if it were
// live, and the caller would hold a device id that authenticates nothing.
//
// `FOR UPDATE` on the found row, which the relay does not take: it is what stops two concurrent
// registrations of one public key from both reading "no such device" and both inserting, where
// the second fails the unique index and the caller sees a 500 for a request the first one
// already satisfied. The lock is only taken when a row exists, so the concurrent-insert case is
// still closed by the unique index rather than by this -- see CreateDevice.
func (s *Session) LiveDeviceByPublicKey(ctx context.Context, publicKey string) (identity.Device, error) {
	device, err := scanDevice(s.tx.QueryRowContext(ctx,
		`SELECT `+deviceColumns+` FROM public."Device"
		  WHERE "publicKey" = $1 AND "revokedAt" IS NULL FOR UPDATE`, publicKey))
	if errors.Is(err, sql.ErrNoRows) {
		return identity.Device{}, fmt.Errorf("%w: no live device with that public key", ErrNotFound)
	}
	if err != nil {
		return identity.Device{}, fmt.Errorf("accounts: reading a device by public key: %w", err)
	}
	return device, nil
}

// NewDevice is one device to enrol. Mirrors `createDevice`'s input.
type NewDevice struct {
	UserID    string
	PublicKey string
	Kind      string // "cli" | "desktop" | "web"
	Name      string
}

// CreateDevice inserts a device and returns the stored row.
//
// The row is read back through `RETURNING` rather than reconstructed in Go, because
// `createdAt`, `lastSeenAt` and `revokedAt` are the database's to decide and the response body
// carries all three. Reconstructing them would put a Go clock's idea of "now" in a field a
// later read serves from the column.
//
// A key already held by another row -- a live device the caller's own LiveDeviceByPublicKey did
// not see (a concurrent registration), or a *revoked* device, which `Device_publicKey_key`
// covers because the index has no partial predicate -- is reported as ErrPublicKeyInUse.
//
// # `ON CONFLICT DO NOTHING` rather than letting the constraint fire
//
// The two produce the same answer from this method and *completely different* options for the
// caller. A raised 23505 aborts the transaction: nothing further can be read on it, and
// Session deliberately offers no savepoint to escape that (see writer.go). So the route could
// only answer 409 -- including to the loser of two concurrent registrations of **the caller's
// own key**, which sequentially is a 200 with the existing device. A client retrying a request
// it was unsure about would get a conflict for a device it owns. Found in review.
//
// `DO NOTHING` leaves the transaction usable: it waits for the concurrent inserter to commit,
// inserts nothing, and returns no row -- and the caller can then re-read the winner and decide.
// See registerDevice, which does exactly that.
func (s *Session) CreateDevice(ctx context.Context, device NewDevice) (identity.Device, error) {
	id, err := cuid.New()
	if err != nil {
		return identity.Device{}, fmt.Errorf("accounts: minting a device id: %w", err)
	}
	created, err := scanDevice(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name")
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT ("publicKey") DO NOTHING
		 RETURNING `+deviceColumns,
		id, device.UserID, device.PublicKey, device.Kind, device.Name))
	if errors.Is(err, sql.ErrNoRows) {
		// No row inserted and no row returned: something else holds that key.
		return identity.Device{}, ErrPublicKeyInUse
	}
	if err != nil {
		if isUniqueViolation(err, PrincipalKeyDisjointConstraint) {
			return identity.Device{}, ErrPublicKeyIsMachine
		}
		return identity.Device{}, fmt.Errorf("accounts: creating a device: %w", err)
	}
	return created, nil
}

// PrincipalKeyDisjointConstraint is the name migration 00017's trigger raises its 23505 under when
// a key would be both a device's and a machine's (#871).
const PrincipalKeyDisjointConstraint = "principal_public_key_disjoint"

// ErrPublicKeyIsMachine reports that a device key is already enrolled as a machine (#871). Unlike
// ErrPublicKeyInUse the transaction is aborted -- the trigger raised -- so the caller can only
// answer; there is no winner to re-read.
var ErrPublicKeyIsMachine = errors.New("accounts: that public key is enrolled as a machine")

// MachineHoldsKey reports whether a machine is enrolled with this public key (#871), so a device
// route can refuse the key with a clean 409 before the trigger has to.
func (s *Session) MachineHoldsKey(ctx context.Context, publicKey string) (bool, error) {
	var one int
	err := s.tx.QueryRowContext(ctx,
		`SELECT 1 FROM public."Machine" WHERE "publicKey" = $1`, publicKey).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("accounts: looking a key up among machines: %w", err)
	}
	return true, nil
}

// ErrPublicKeyInUse reports that `Device_publicKey_key` refused the insert.
//
// # The one place this service is deliberately kinder than the relay
//
// `Device_publicKey_key` is a plain unique index with no partial predicate, but
// `findDeviceByPublicKey` filters on `revokedAt IS NULL`. So re-registering the public key of a
// device that was *revoked* passes the relay's existence check, reaches `createDevice`, and
// fails the index -- which Prisma raises as P2002 and Fastify answers **500**.
//
// Reproducing a 500 was considered and rejected. It is not a rule, it is an unhandled error
// path: nothing in the relay decided that re-enrolling a revoked key should fail, and a 500 is
// the answer of code that did not think about it. The route answers 409 with the relay's own
// `DEVICE_KEY_IN_USE` body instead, which is the status the same collision already produces on
// the live-device branch and the only one that tells a client something actionable. Recorded
// here rather than fixed on the TypeScript side, which this slice does not touch.
var ErrPublicKeyInUse = errors.New("accounts: that device public key is already registered")

// OwnDevice locks one of the caller's **live** devices, reporting whether it exists at all.
//
// This is `listDevices(userId).find(d => d.id === id)` reduced to the query it is: the relay
// listed the user's devices and looked for the id, which cannot distinguish "no such device"
// from "somebody else's device" -- and answers **401** for both, so a probe cannot enumerate
// device ids. The reduction keeps that property exactly, because the predicate is a conjunction
// and the single answer is "not yours".
//
// # Revoked devices are excluded, by decision (issue #97)
//
// "Own devices" is asked in six places across the accounts and recovery routes, and they used
// to disagree about whether a revoked device still counts as yours -- five said yes, the
// `/auth/recovery/status` filter said no. Nothing in the source established which was intended,
// so it was **decided** rather than discovered: revocation means one thing, and the safer
// reading is the one where revoking actually removes. Do not restore the unfiltered form from
// the observation that some other check is looser; there is no looser one left.
//
// The consequence here is that `DELETE /auth/devices/:id` is **not idempotent**: re-revoking
// answers 401, the same answer a stranger's device gets, so the two stay indistinguishable and
// a caller still cannot enumerate device ids. The revocation remains visible in
// `GET /auth/devices`, which is unfiltered on purpose -- that is the management view.
//
// `FOR UPDATE`, which the relay's read did not take: without it, a device deleted between the
// existence check and the update turns a 200 into a 500.
func (s *Session) OwnDevice(ctx context.Context, deviceID, userID string) error {
	var id string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."Device"
		  WHERE "id" = $1 AND "userId" = $2 AND "revokedAt" IS NULL FOR UPDATE`,
		deviceID, userID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: no such device for this user", ErrNotFound)
	}
	if err != nil {
		return fmt.Errorf("accounts: reading a device: %w", err)
	}
	return nil
}

// RevokeDevice stamps `revokedAt`.
//
// Unconditional on the current value, matching the relay's `update`. Callers must have taken
// OwnDevice first -- that is the authorization check, and this method performs none. Since
// OwnDevice now excludes revoked devices (#97), the route can no longer reach this method with
// an already-revoked id; the unconditional form is kept so that a future caller with a
// different gate cannot be surprised by a silent no-op.
func (s *Session) RevokeDevice(ctx context.Context, deviceID string, at time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."Device" SET "revokedAt" = $2 WHERE "id" = $1`,
		deviceID, at.UTC()); err != nil {
		return fmt.Errorf("accounts: revoking a device: %w", err)
	}
	return nil
}

// LockAccountForRevocation takes the account row **FOR NO KEY UPDATE**, and a device revocation
// takes it before anything else (#869). Refresh takes the same row FOR SHARE first (LockAccountForRefresh),
// so the two serialise on one lock taken in one order:
//
//   - A refresh in flight when the revocation starts holds the share lock, so the revocation waits
//     for it to commit -- and then its UPDATE sees the successor token the refresh inserted. Without
//     this, a READ COMMITTED UPDATE that started before the refresh committed skips that successor
//     and it survives the revocation, which a thief redeeming in a loop could win on purpose.
//   - Without a common first lock the two paths took token and device rows in opposite orders and
//     could deadlock, rolling the revocation back.
//
// NO KEY UPDATE rather than UPDATE, because FOR UPDATE also conflicts with the FOR KEY SHARE that
// every insert referencing the user takes for its foreign key. A device-flow poll holds the device
// row and then inserts a refresh token, so FOR UPDATE here would deadlock against it; NO KEY UPDATE
// still conflicts with refresh's FOR SHARE, which is the serialisation this exists for.
//
// A missing account is ErrNotFound; the caller's token verified a moment ago, so that is a
// concurrent deletion.
func (s *Session) LockAccountForRevocation(ctx context.Context, userID string) error {
	return s.lockAccount(ctx, userID, "FOR NO KEY UPDATE")
}

// LockAccountForRefresh is LockAccountForRevocation's shared half. Concurrent refreshes of one
// account do not block each other; they only wait for a revocation.
func (s *Session) LockAccountForRefresh(ctx context.Context, userID string) error {
	return s.lockAccount(ctx, userID, "FOR SHARE")
}

func (s *Session) lockAccount(ctx context.Context, userID, mode string) error {
	var one int
	err := s.tx.QueryRowContext(ctx,
		`SELECT 1 FROM public."User" WHERE "id" = $1 `+mode, userID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: no such account", ErrNotFound)
	}
	if err != nil {
		return fmt.Errorf("accounts: locking an account: %w", err)
	}
	return nil
}

// PeekRefreshToken reads a refresh token **without** a lock, so refresh can refuse a dead token
// and take the account lock before the token's (see LockAccountForRevocation). Only what cannot
// change back is decided from it: a token's owner and family never change, and a revoked or
// expired token never becomes live again. Everything else is re-read under RefreshTokenByHash's
// lock.
func (s *Session) PeekRefreshToken(ctx context.Context, tokenHash string) (RefreshToken, error) {
	var token RefreshToken
	err := s.tx.QueryRowContext(ctx,
		`SELECT "userId", "deviceId", "familyId", "expiresAt", "revokedAt"
		   FROM public."RefreshToken" WHERE "tokenHash" = $1`, tokenHash,
	).Scan(&token.UserID, &token.DeviceID, &token.FamilyID, &token.ExpiresAt, &token.RevokedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return RefreshToken{}, fmt.Errorf("%w: no refresh token with that hash", ErrNotFound)
	}
	if err != nil {
		return RefreshToken{}, fmt.Errorf("accounts: reading a refresh token: %w", err)
	}
	return token, nil
}

// RevokeDeviceCredentials is the half of a device revocation that makes it mean something (#869).
//
// In the revoking transaction, after LockAccountForRevocation, OwnDevice (the authorization) and
// RevokeDevice:
//
//   - **Every live refresh token bound to the device** is revoked, so it cannot be rotated into a
//     successor. The device flow binds its tokens, so this is the device's own sign-in.
//   - **Every live unbound refresh token of the account** is revoked too. A password login binds
//     no device, so the refresh token a stolen laptop holds from its sign-in is one of these, and
//     revoking the device would otherwise leave it rotating forever. No client redeems a refresh
//     token today -- the desktop and the CLI re-authenticate with their device key -- so this costs
//     the account's other sign-ins nothing but a token they never use.
//   - **The device's authorization epoch is bumped**, so every access token minted for it (they
//     carry `did` and `dze`) is refused at the next request, and the relay's revocation watcher
//     drops its live sockets.
func (s *Session) RevokeDeviceCredentials(ctx context.Context, store *lifecycle.Store, userID, deviceID string, at time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."RefreshToken" SET "revokedAt" = $3
		  WHERE "revokedAt" IS NULL
		    AND ("deviceId" = $2 OR ("userId" = $1 AND "deviceId" IS NULL))`,
		userID, deviceID, at.UTC()); err != nil {
		return fmt.Errorf("accounts: revoking a device's refresh tokens: %w", err)
	}
	if _, err := store.BumpEpoch(ctx, s.tx,
		lifecycle.Subject{Kind: lifecycle.KindDevice, ID: deviceID},
		lifecycle.ReasonDeviceRevoked, lifecycle.Detail{ActorUserID: userID}); err != nil {
		return fmt.Errorf("accounts: revoking a device's tokens: %w", err)
	}
	return nil
}

// DeviceLive reports whether a device exists and is not revoked, taking a **share lock** on its
// row (#869). For a refresh token bound to a device: the lock orders this read against a
// concurrent revocation, which locks the row FOR UPDATE, so either the revocation committed first
// and this sees it, or it waits for this transaction and its epoch bump then lands above the token
// being minted.
func (s *Session) DeviceLive(ctx context.Context, deviceID string) (bool, error) {
	var revokedAt sql.NullTime
	err := s.tx.QueryRowContext(ctx,
		`SELECT "revokedAt" FROM public."Device" WHERE "id" = $1 FOR SHARE`, deviceID).Scan(&revokedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("accounts: reading a device: %w", err)
	}
	return !revokedAt.Valid, nil
}

// SetDeviceCert stores the account root's signature over a device key.
//
// Callers must have taken OwnDevice first -- that is the authorization, and this performs none, in
// the same division RevokeDevice documents. Ownership is what makes this safe to expose: the
// signature is over a *device* key, and only the account that owns that device has any business
// asserting whose it is.
//
// # Nothing here validates the certificate, and that is not an oversight
//
// The signing key is the user's root, whose secret half this service never receives, so it could
// not verify one if it wanted to -- and a partial check (is it JSON, does it name this device)
// would be worse than none: it would read as validation to every caller while proving nothing
// about the signature, which is the only part that matters. The bytes are stored verbatim for the
// reason migration 00014 gives: a verifier has to hash exactly what the issuer hashed.
//
// Unconditional on any existing value. Re-certifying is ordinary -- a root reset, or a second
// device re-issuing one that was lost -- and refusing a replacement would leave a device stuck
// with a certificate naming a root the account no longer uses.
func (s *Session) SetDeviceCert(ctx context.Context, deviceID, cert, sig string) error {
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."Device" SET "cert" = $2, "certSig" = $3 WHERE "id" = $1`,
		deviceID, cert, sig); err != nil {
		return fmt.Errorf("accounts: storing a device certificate: %w", err)
	}
	return nil
}

// RefreshToken is the projection the refresh flow needs.
type RefreshToken struct {
	UserID    string
	DeviceID  sql.NullString
	FamilyID  string
	ExpiresAt time.Time
	RevokedAt sql.NullTime
}

// NewRefreshToken is one refresh token to store. `TokenHash` is a hash of the credential; the
// credential itself is never persisted by either service. `FamilyID` names the rotation chain;
// leaving it empty starts a new family with a fresh cuid.
type NewRefreshToken struct {
	TokenHash string
	UserID    string
	DeviceID  sql.NullString
	FamilyID  string
	ExpiresAt time.Time
}

// CreateRefreshToken inserts a refresh token.
//
// `RefreshToken` has no `id` column -- `tokenHash` is the primary key -- so unlike every other
// table here there is no cuid to mint for the row itself. When `token.FamilyID` is empty (a fresh
// login rather than a rotation), a new cuid is minted so every sign-in starts its own isolated
// lineage (#95). A hash collision is a collision of 32 bytes of `crypto/rand`, which is not a case
// to handle.
func (s *Session) CreateRefreshToken(ctx context.Context, token NewRefreshToken) error {
	familyID := token.FamilyID
	if familyID == "" {
		var err error
		familyID, err = cuid.New()
		if err != nil {
			return fmt.Errorf("accounts: minting a refresh token family id: %w", err)
		}
	}
	var deviceID any
	if token.DeviceID.Valid {
		deviceID = token.DeviceID.String
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "deviceId", "familyId", "expiresAt")
		 VALUES ($1, $2, $3, $4, $5)`,
		token.TokenHash, token.UserID, deviceID, familyID, token.ExpiresAt.UTC()); err != nil {
		return fmt.Errorf("accounts: creating a refresh token: %w", err)
	}
	return nil
}

// RefreshTokenByHash reads and **locks** one refresh token.
//
// The lock is what makes rotation single-use under concurrency: two simultaneous redemptions of
// one token would otherwise both read `revokedAt IS NULL`, both pass the freshness check, and
// both mint a successor. The second transaction blocks here and then sees the revocation the
// first committed. See RevokeRefreshTokenOnce for the sequential half of the same rule and for
// the defect (#93) this does not reproduce.
func (s *Session) RefreshTokenByHash(ctx context.Context, tokenHash string) (RefreshToken, error) {
	var token RefreshToken
	err := s.tx.QueryRowContext(ctx,
		`SELECT "userId", "deviceId", "familyId", "expiresAt", "revokedAt"
		   FROM public."RefreshToken" WHERE "tokenHash" = $1 FOR UPDATE`, tokenHash,
	).Scan(&token.UserID, &token.DeviceID, &token.FamilyID, &token.ExpiresAt, &token.RevokedAt)
	if errors.Is(err, sql.ErrNoRows) {
		// The hash is not quoted into the error: it is the lookup key for a live credential.
		return RefreshToken{}, fmt.Errorf("%w: no refresh token with that hash", ErrNotFound)
	}
	if err != nil {
		return RefreshToken{}, fmt.Errorf("accounts: reading a refresh token: %w", err)
	}
	return token, nil
}

// RevokeRefreshTokenOnce revokes a refresh token and reports whether **this call** is what
// revoked it.
//
// # This is the fix for issue #93, and the return value is the whole of it
//
// `store-prisma.ts`'s `revokeRefreshToken` already returns `null` for a row that was already
// revoked -- deliberately, and the comment there says so. `app.ts`'s `POST /auth/refresh` then
// discards that return value, so a stolen refresh token can be redeemed a second time: the
// freshness check reads a row it revoked moments ago on another request, and the revocation
// that should have refused it is a statement whose result nobody looked at.
//
// Here the result is the answer. A caller that gets `false` must refuse the request and revoke
// the token's family (#95, Option A); see `RevokeRefreshTokenFamily` and the refresh handler. The
// `WHERE ... AND "revokedAt" IS NULL` predicate makes the check and the write one statement, so
// the answer is authoritative even without the row lock RefreshTokenByHash takes -- the two
// together are belt and braces, and the belt is this one.
func (s *Session) RevokeRefreshTokenOnce(ctx context.Context, tokenHash string, at time.Time) (bool, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."RefreshToken" SET "revokedAt" = $2
		  WHERE "tokenHash" = $1 AND "revokedAt" IS NULL`,
		tokenHash, at.UTC())
	if err != nil {
		return false, fmt.Errorf("accounts: revoking a refresh token: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("accounts: revoking a refresh token: %w", err)
	}
	return affected == 1, nil
}

// HasLiveTokensInFamily reports whether any row in `familyID` still has `revokedAt IS NULL`.
//
// Unlocked fast-path read used before taking LockAccountForRevocation on a detected replay (#95):
// once a family has zero live committed rows, no in-flight or future rotation can insert a live
// successor into it (a rotation atomically revokes a live parent and inserts its successor in one
// transaction, so every MVCC snapshot while it is in flight sees either the parent or the
// successor as live). Skipping the account lock when this returns false prevents repeated replays
// of an already-dead token from holding the account row locked against real operations.
func (s *Session) HasLiveTokensInFamily(ctx context.Context, familyID string) (bool, error) {
	var exists bool
	if err := s.tx.QueryRowContext(ctx,
		`SELECT EXISTS (
		   SELECT 1 FROM public."RefreshToken" WHERE "familyId" = $1 AND "revokedAt" IS NULL
		 )`, familyID).Scan(&exists); err != nil {
		return false, fmt.Errorf("accounts: checking live tokens in refresh family: %w", err)
	}
	return exists, nil
}

// RevokeRefreshTokenFamily revokes every still-live refresh token in `familyID` and returns how
// many rows were newly revoked (#95, Option A).
//
// Already-revoked rows are left untouched (`AND "revokedAt" IS NULL`) so the original revocation
// timestamp of the replayed ancestor survives as the audit trail. Callers that race against an
// in-flight rotation of a descendant must take LockAccountForRevocation first so this READ
// COMMITTED UPDATE sees any successor that rotation inserts before committing.
func (s *Session) RevokeRefreshTokenFamily(ctx context.Context, familyID string, at time.Time) (int64, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."RefreshToken" SET "revokedAt" = $2
		  WHERE "familyId" = $1 AND "revokedAt" IS NULL`,
		familyID, at.UTC())
	if err != nil {
		return 0, fmt.Errorf("accounts: revoking a refresh token family: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("accounts: revoking a refresh token family: %w", err)
	}
	return affected, nil
}

// The `DeviceAuthRequest.status` vocabulary.
//
// Named constants rather than string literals at the call sites, because the column is bare
// `text` with **no CHECK constraint** -- the vocabulary lives entirely in code, in two services,
// and a typo in one of them is a request that is never redeemable and never reported.
//
// `DeviceAuthConsumed` is the terminal state of a successful redemption, and the reason this is
// a status rather than a DELETE: the relay's poll answers `authorization_pending` for it, so the
// row has to survive to say "already spent" without saying so out loud.
const (
	DeviceAuthPending  = "pending"
	DeviceAuthApproved = "approved"
	DeviceAuthDenied   = "denied"
	DeviceAuthConsumed = "consumed"
)

// DeviceAuthRequest is the projection `POST /auth/device/poll` needs.
//
// `UserID` and `DevicePublicKey` are nullable and both nulls are meaningful: a request has no
// approver until somebody approves it, and `/auth/device/start` makes the device key optional --
// a poll that redeems one of those issues a token bound to no device at all.
type DeviceAuthRequest struct {
	ID              string
	Status          string
	DeviceKind      string
	DevicePublicKey sql.NullString
	RequestedFrom   sql.NullString
	UserAgent       sql.NullString
	UserID          sql.NullString
	CreatedAt       time.Time
	ExpiresAt       time.Time
}

// DeviceAuthRequestByCodeHash reads and **locks** the request a device code names.
//
// `FOR UPDATE`, which the relay's `findDeviceAuthRequestByCodeHash` does not take. Over there the
// find and the consume are separate transactions and the consume re-checks the status inside its
// own; here the lock makes the whole poll -- read, decide, consume, enrol, issue -- one atomic
// decision, so two polls arriving together cannot both read `approved`. The second blocks and
// then sees `consumed`, which is the `authorization_pending` answer the relay gives it anyway.
//
// The hash is the lookup key, never the code: `DeviceAuthRequest` stores only
// `sha256(deviceCode)`, exactly as `RefreshToken` stores only the hash of a refresh token.
//
// # One observable difference the lock creates, and why it is wanted
//
// A poll that arrives *while* an approval is committing blocks here, and then -- under READ
// COMMITTED, where a locking read re-reads the row it waited for -- sees `approved` and redeems
// immediately. The relay's non-locking read takes its snapshot before the approval commits and
// answers `authorization_pending`, so its client waits out another poll interval. Raised in
// review as an undocumented behavioural divergence, and it is: this one is a round trip faster
// and never wrong, since it only ever redeems a state that has actually committed.
func (s *Session) DeviceAuthRequestByCodeHash(ctx context.Context, codeHash string) (DeviceAuthRequest, error) {
	var request DeviceAuthRequest
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id", "status", "deviceKind", "devicePublicKey", "requestedFrom", "userAgent", "userId", "createdAt", "expiresAt"
		   FROM public."DeviceAuthRequest" WHERE "deviceCodeHash" = $1 FOR UPDATE`, codeHash,
	).Scan(&request.ID, &request.Status, &request.DeviceKind,
		&request.DevicePublicKey, &request.RequestedFrom, &request.UserAgent,
		&request.UserID, &request.CreatedAt, &request.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		// The hash is not quoted into the error: it is the lookup key for a live credential.
		return DeviceAuthRequest{}, fmt.Errorf("%w: no device auth request with that code", ErrNotFound)
	}
	if err != nil {
		return DeviceAuthRequest{}, fmt.Errorf("accounts: reading a device auth request: %w", err)
	}
	return request, nil
}

// NewDeviceAuthRequest is one device-authorization request to mint. An empty DevicePublicKey
// stores NULL, which is a `/auth/device/start` that carried no key -- the branch whose redemption
// issues a token bound to no device at all.
type NewDeviceAuthRequest struct {
	DeviceCodeHash  string
	UserCode        string
	DeviceKind      string
	DevicePublicKey string
	RequestedFrom   string
	UserAgent       string
	ExpiresAt       time.Time
}

// CreateDeviceAuthRequest inserts a pending request, **retrying on a `userCode` collision**.
//
// # A retry the relay does not have
//
// `createDeviceAuthRequest` (`store-prisma.ts:2148`) has none, while `createWorkspaceInvite` right
// beside it retries five times on `P2002` for exactly this reason. `userCode` is 8 symbols over a
// 32-character alphabet and the column is unique, so a collision is rare -- and its failure mode
// over there is a **500 on an unauthenticated route** rather than a second code. §C-12 of the
// authorization matrix flags it and leaves the retry policy to the port; this is the policy.
//
// `ON CONFLICT DO NOTHING` rather than catching the 23505, for the reason CreateDevice and
// org.CreateWorkspaceInvite both give: a raised unique violation aborts the whole Postgres
// transaction, so a loop that caught it would fail on its second attempt with "current transaction
// is aborted" and be decorative.
// The *retry* itself is the caller's, because the caller owns the generator and has to return the
// code it settled on; what this method owes is a distinguishable "that code is taken".
func (s *Session) CreateDeviceAuthRequest(ctx context.Context, request NewDeviceAuthRequest) (DeviceAuthRequest, error) {
	id, err := cuid.New()
	if err != nil {
		return DeviceAuthRequest{}, fmt.Errorf("accounts: minting a device auth request id: %w", err)
	}
	var publicKey any
	if request.DevicePublicKey != "" {
		publicKey = request.DevicePublicKey
	}
	var requestedFrom any
	if request.RequestedFrom != "" {
		requestedFrom = request.RequestedFrom
	}
	var userAgent any
	if request.UserAgent != "" {
		userAgent = request.UserAgent
	}
	var created DeviceAuthRequest
	err = s.tx.QueryRowContext(ctx,
		`INSERT INTO public."DeviceAuthRequest"
		   ("id", "deviceCodeHash", "userCode", "status", "deviceKind", "devicePublicKey", "requestedFrom", "userAgent", "expiresAt")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		 ON CONFLICT ("userCode") DO NOTHING
		 RETURNING "id", "status", "deviceKind", "devicePublicKey", "requestedFrom", "userAgent", "userId", "createdAt", "expiresAt"`,
		id, request.DeviceCodeHash, request.UserCode, DeviceAuthPending, request.DeviceKind,
		publicKey, requestedFrom, userAgent, request.ExpiresAt.UTC()).
		Scan(&created.ID, &created.Status, &created.DeviceKind,
			&created.DevicePublicKey, &created.RequestedFrom, &created.UserAgent,
			&created.UserID, &created.CreatedAt, &created.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return DeviceAuthRequest{}, ErrUserCodeTaken
	}
	if err != nil {
		return DeviceAuthRequest{}, fmt.Errorf("accounts: creating a device auth request: %w", err)
	}
	return created, nil
}

// ErrUserCodeTaken reports a `userCode` collision, so the handler can mint another and retry.
//
// A distinct sentinel rather than a generic error because the two outcomes need different actions:
// this one is retryable and everything else is a 500.
var ErrUserCodeTaken = errors.New("accounts: that device auth user code is already in use")

// DeviceAuthRequestByUserCode reads and **locks** the request a user code names.
//
// `FOR UPDATE`, which the relay's `findUnique` does not take, so that the approval below is one
// atomic decision rather than a check followed by an act. The relay re-checks inside its own
// transaction instead; the lock makes the re-check authoritative rather than hopeful.
func (s *Session) DeviceAuthRequestByUserCode(ctx context.Context, userCode string) (DeviceAuthRequest, error) {
	var request DeviceAuthRequest
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id", "status", "deviceKind", "devicePublicKey", "requestedFrom", "userAgent", "userId", "createdAt", "expiresAt"
		   FROM public."DeviceAuthRequest" WHERE "userCode" = $1 FOR UPDATE`, userCode,
	).Scan(&request.ID, &request.Status, &request.DeviceKind,
		&request.DevicePublicKey, &request.RequestedFrom, &request.UserAgent,
		&request.UserID, &request.CreatedAt, &request.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		// The code is not quoted into the error: it is a live credential, and one an attacker
		// guesses rather than steals.
		return DeviceAuthRequest{}, fmt.Errorf("%w: no device auth request with that user code", ErrNotFound)
	}
	if err != nil {
		return DeviceAuthRequest{}, fmt.Errorf("accounts: reading a device auth request: %w", err)
	}
	return request, nil
}

// DeviceAuthRequestByUserCodeReadOnly reads a device-authorization request without taking a row
// lock, for `POST /auth/device/inspect` so viewing the consent prompt never blocks approval or poll.
func (s *Session) DeviceAuthRequestByUserCodeReadOnly(ctx context.Context, userCode string) (DeviceAuthRequest, error) {
	var request DeviceAuthRequest
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id", "status", "deviceKind", "devicePublicKey", "requestedFrom", "userAgent", "userId", "createdAt", "expiresAt"
		   FROM public."DeviceAuthRequest" WHERE "userCode" = $1`, userCode,
	).Scan(&request.ID, &request.Status, &request.DeviceKind,
		&request.DevicePublicKey, &request.RequestedFrom, &request.UserAgent,
		&request.UserID, &request.CreatedAt, &request.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return DeviceAuthRequest{}, fmt.Errorf("%w: no device auth request with that user code", ErrNotFound)
	}
	if err != nil {
		return DeviceAuthRequest{}, fmt.Errorf("accounts: reading a device auth request: %w", err)
	}
	return request, nil
}

// ApproveDeviceAuthRequest binds an approver to a pending request and reports whether **this call**
// is what approved it.
//
// The same shape as ConsumeDeviceAuthRequest and RevokeRefreshTokenOnce: the status and expiry
// guards are in the `WHERE`, so the check and the write are one statement. The handler's identical
// pre-check is advisory -- `approveDeviceAuthRequest`'s own doc says the store's is authoritative,
// and a caller that gets `false` must not report success.
// DenyDeviceAuthRequest refuses a pending request, and is `ApproveDeviceAuthRequest`'s twin in
// every respect but the status it writes.
//
// It records **no** `userId`. Approving names the account the device is being let into, because
// the code that follows mints a token for exactly that account; denying grants nothing, so
// storing who pressed the button would keep an account id against a request that was refused for
// no reason the protocol needs. `poll` answers `{"status":"denied"}` and carries nothing else.
//
// The `status = pending` and `expiresAt > now` predicates are the same, for the same reason: a
// second press must not re-decide a request, and an expired one is already answered by expiry.
// Both are in the UPDATE's WHERE rather than a preceding SELECT, so two concurrent presses cannot
// both be told they won.
func (s *Session) DenyDeviceAuthRequest(ctx context.Context, id string, now time.Time) (bool, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."DeviceAuthRequest" SET "status" = $3
		  WHERE "id" = $1 AND "status" = $4 AND "expiresAt" > $2`,
		id, now.UTC(), DeviceAuthDenied, DeviceAuthPending)
	if err != nil {
		return false, fmt.Errorf("accounts: denying a device auth request: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("accounts: denying a device auth request: %w", err)
	}
	return affected == 1, nil
}

func (s *Session) ApproveDeviceAuthRequest(ctx context.Context, id, userID string, now time.Time) (bool, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."DeviceAuthRequest" SET "status" = $4, "userId" = $3
		  WHERE "id" = $1 AND "status" = $5 AND "expiresAt" > $2`,
		id, now.UTC(), userID, DeviceAuthApproved, DeviceAuthPending)
	if err != nil {
		return false, fmt.Errorf("accounts: approving a device auth request: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("accounts: approving a device auth request: %w", err)
	}
	return affected == 1, nil
}

// ConsumeDeviceAuthRequest spends a grant and reports whether **this call** is what spent it.
//
// The same shape as RevokeRefreshTokenOnce and for the same reason: the predicate makes the check
// and the write one statement, so the answer is authoritative rather than advisory. A caller that
// gets `false` must not issue anything -- see the poll handler, which does not.
//
// `expiresAt > $2` is re-checked here even though the caller has already refused an expired
// request, matching `consumeDeviceAuthRequest`'s own re-check. Redundant under the row lock
// DeviceAuthRequestByCodeHash takes, and kept because it is the statement that is true on its own
// terms: nothing about this method requires its caller to have checked anything.
func (s *Session) ConsumeDeviceAuthRequest(ctx context.Context, id string, now time.Time) (bool, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."DeviceAuthRequest" SET "status" = $3
		  WHERE "id" = $1 AND "status" = $4 AND "expiresAt" > $2`,
		id, now.UTC(), DeviceAuthConsumed, DeviceAuthApproved)
	if err != nil {
		return false, fmt.Errorf("accounts: consuming a device auth request: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("accounts: consuming a device auth request: %w", err)
	}
	return affected == 1, nil
}

// CurrentEpoch is the principal's authorization epoch (§4.3), read on the write transaction.
//
// On the write transaction rather than on the reader pool, and that is §4.2's rule rather than
// a preference: "all claims plus `aze` are read in a single repeatable-read transaction, so a
// token can never mix a new workspace role with a stale share". A token minted by `POST
// /auth/login` is minted inside the same transaction that wrote its refresh token, so reading
// the epoch anywhere else would open exactly that window -- a revocation committing between the
// epoch read and the mint produces a token that is already below the floor, or worse, one that
// is above a floor that no longer exists.
//
// The store is passed in rather than held on Session because the schema name is configuration
// and this package has no other reason to know it.
func (s *Session) CurrentEpoch(ctx context.Context, store *lifecycle.Store, subject lifecycle.Subject) (int64, error) {
	return store.CurrentEpoch(ctx, s.tx, subject)
}

// Suspended reports whether the account is suspended (#747), read on the write transaction the
// mint happens in, for CurrentEpoch's reason: a suspension committing between a separate read and
// the mint would let one token through.
func (s *Session) Suspended(ctx context.Context, store *lifecycle.Store, userID string) (bool, error) {
	return store.Suspended(ctx, s.tx, lifecycle.KindUser, userID)
}

// isUniqueViolation reports whether an error is SQLSTATE 23505 on a named constraint.
//
// The constraint name is checked, not just the SQLSTATE: `User` and `Device` each carry more
// than one unique index in the live schema, and mapping every 23505 on a table onto one
// route-level answer is how an unrelated constraint starts reporting "email already registered".
func isUniqueViolation(err error, constraint string) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return false
	}
	return pgErr.Code == "23505" && pgErr.ConstraintName == constraint
}
