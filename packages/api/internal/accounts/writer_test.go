package accounts

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/lifecycle"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
)

/*
The account write path, and the generation gate in front of it.

Same two kinds of test as internal/recovery's writer suite, and the same one matters most: the
generation is asserted *inside the write's own transaction*, proven by racing a cutover against
an in-flight write rather than by reading the code. A pre-check -- read the generation, then
open a transaction and write -- passes every behavioural test here.
TestAnAccountWriteHoldsTheGenerationForItsWholeTransaction is the one it fails.
*/

const writerTestSchema = "api"

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// newWriter builds a migrated database (so the `writer_generation` row exists), the `public`
// identity fixtures, and a Writer claiming `generation`.
func newWriter(t *testing.T, name string, generation int64) (*Writer, *db.DB, *writergen.Store, string, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: writerTestSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	// Migration 00001 seeds `identity` at generation 1, held by `cadre-relay`.
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	store := writergen.NewStore(writerTestSchema)
	return NewWriter(database.Writer, store, generation), database, store, dsn, ctx
}

// afterTheCutover is the state §10.1 step 5 leaves behind: the identity group bumped to
// `cadre-api`, with a Writer that was configured for it beforehand and never rebuilt.
func afterTheCutover(t *testing.T, name string) (*Writer, *db.DB, string, context.Context) {
	t.Helper()
	writer, database, store, dsn, ctx := newWriter(t, name, 2)
	state, err := store.Bump(ctx, database.Writer, writergen.GroupIdentity, writergen.ServiceAPI)
	if err != nil {
		t.Fatalf("Bump: %v", err)
	}
	if state.Generation != 2 || state.Holder != writergen.ServiceAPI {
		t.Fatalf("the cutover left generation %d held by %q, want 2 held by %q",
			state.Generation, state.Holder, writergen.ServiceAPI)
	}
	return writer, database, dsn, ctx
}

// --- the gate ------------------------------------------------------------------------------

// The default state of the world: the relay holds the generation, so every account write is
// refused -- and refused *before the callback runs at all*, which is what keeps a request this
// service will not serve from reaching a password comparison or a row.
func TestEveryAccountWriteIsRefusedWhileTheRelayHoldsTheGeneration(t *testing.T) {
	writer, _, _, _, ctx := newWriter(t, "acc_refused", 2)

	called := false
	err := writer.Do(ctx, func(context.Context, *Session) error {
		called = true
		return nil
	})
	if !errors.Is(err, ErrNotWriter) {
		t.Fatalf("error is %v, want one wrapping ErrNotWriter", err)
	}
	if called {
		t.Error("the callback ran before the generation was asserted; a refused request must " +
			"not reach a rule, a read or a row")
	}

	var refusal *writergen.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("the refusal itself is not reachable from the error: %v", err)
	}
	if refusal.Verdict != writergen.VerdictAhead {
		t.Errorf("verdict %q, want %q", refusal.Verdict, writergen.VerdictAhead)
	}
	if !refusal.Retryable() {
		t.Error("an `ahead` refusal must be retryable; the bump is what resolves it")
	}
}

func TestAStaleAccountWriterIsRefused(t *testing.T) {
	writer, database, store, _, ctx := newWriter(t, "acc_stale", 2)
	if _, err := store.Bump(ctx, database.Writer, writergen.GroupIdentity, writergen.ServiceAPI); err != nil {
		t.Fatalf("Bump to cadre-api: %v", err)
	}
	// A second bump to the same holder, which §10.1 documents as the way to fence every
	// in-flight writer of a service. A process still claiming 2 is now stale.
	if _, err := store.Bump(ctx, database.Writer, writergen.GroupIdentity, writergen.ServiceAPI); err != nil {
		t.Fatalf("second Bump: %v", err)
	}

	err := writer.Do(ctx, func(context.Context, *Session) error { return nil })
	var refusal *writergen.Refusal
	if !errors.As(err, &refusal) || refusal.Verdict != writergen.VerdictStale {
		t.Fatalf("error is %v, want a `stale` refusal", err)
	}
	if refusal.Retryable() {
		t.Error("a stale writer must not retry; retrying is how it becomes a hot loop")
	}
}

// The whole mechanism, measured: a cutover that lands while a write is in flight must make that
// write fail rather than race it.
//
// The write holds the generation row's share lock from its first statement, so the bump's
// exclusive lock waits for the transaction to finish. That is the property; a check performed
// before the transaction, or on the pool, satisfies "the generation was checked" and not this.
func TestAnAccountWriteHoldsTheGenerationForItsWholeTransaction(t *testing.T) {
	writer, database, store, dsn, ctx := newWriter(t, "acc_race", 2)
	if _, err := store.Bump(ctx, database.Writer, writergen.GroupIdentity, writergen.ServiceAPI); err != nil {
		t.Fatalf("Bump to cadre-api: %v", err)
	}

	inside := make(chan struct{})
	release := make(chan struct{})
	writeErr := make(chan error, 1)
	go func() {
		writeErr <- writer.Do(ctx, func(ctx context.Context, session *Session) error {
			if _, err := session.CreateUser(ctx, NewUser{
				Email: "race@example.com", PasswordHash: "x", DisplayName: "Race",
			}); err != nil {
				return err
			}
			close(inside)
			<-release
			return nil
		})
	}()

	<-inside
	bumped := make(chan error, 1)
	go func() {
		_, err := store.Bump(ctx, database.Writer, writergen.GroupIdentity, writergen.ServiceRelay)
		bumped <- err
	}()

	// The bump must not have completed while the write's transaction is open.
	select {
	case err := <-bumped:
		t.Fatalf("the cutover completed while a write was in flight (err=%v); the generation "+
			"row's lock is not held for the write's whole transaction", err)
	case <-time.After(250 * time.Millisecond):
	}

	close(release)
	if err := <-writeErr; err != nil {
		t.Fatalf("the in-flight write failed: %v", err)
	}
	if err := <-bumped; err != nil {
		t.Fatalf("the cutover failed once the write finished: %v", err)
	}

	// And the writer that has been bumped away cannot write again.
	err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		_, err := session.CreateUser(ctx, NewUser{
			Email: "after@example.com", PasswordHash: "x", DisplayName: "After",
		})
		return err
	})
	if !errors.Is(err, ErrNotWriter) {
		t.Fatalf("a bumped-away writer wrote anyway: %v", err)
	}
	assertUserCount(t, dsn, 1)
}

// A callback error rolls the whole transaction back, so a route's 400/403/409 and "nothing was
// written" are the same statement.
func TestACallbackErrorRollsBackEverything(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_rollback")

	sentinel := errors.New("the route refused this")
	err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		if _, err := session.CreateUser(ctx, NewUser{
			Email: "rollback@example.com", PasswordHash: "x", DisplayName: "R",
		}); err != nil {
			return err
		}
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("error is %v, want the callback's own", err)
	}
	assertUserCount(t, dsn, 0)
}

// --- the writes ----------------------------------------------------------------------------

func TestCreateUserWritesTheAccountColumns(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_create_user")

	verifiedAt := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	var userID string
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		userID, err = session.CreateUser(ctx, NewUser{
			Email:           "new@example.com",
			PasswordHash:    "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0c2E$ZGlnZXN0ZGlnZXN0ZGlnZXN0ZGlnZXN0ZGlnZXN0Zg",
			DisplayName:     "New Person",
			EmailVerifiedAt: verifiedAt,
		})
		return err
	}); err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	if userID == "" {
		t.Fatal("CreateUser returned no id; the column has no database default")
	}

	conn := openFixtureConn(t, dsn)
	var (
		email        string
		passwordHash string
		displayName  string
		isAdmin      bool
		verified     sql.NullTime
	)
	if err := conn.QueryRowContext(ctx,
		`SELECT "email", "passwordHash", "displayName", "isAdmin", "emailVerifiedAt"
		   FROM public."User" WHERE "id" = $1`, userID).
		Scan(&email, &passwordHash, &displayName, &isAdmin, &verified); err != nil {
		t.Fatalf("reading the created user: %v", err)
	}
	if email != "new@example.com" || displayName != "New Person" {
		t.Errorf("stored email=%q displayName=%q", email, displayName)
	}
	if isAdmin {
		t.Error("a signup route created an admin account")
	}
	if !verified.Valid || !verified.Time.Equal(verifiedAt) {
		t.Errorf("emailVerifiedAt is %v, want %v", verified, verifiedAt)
	}
}

// A zero EmailVerifiedAt leaves the column NULL, which is `emailVerifiedAt: undefined` -- the
// state a deployment requiring verification puts a new account in.
func TestCreateUserLeavesEmailVerifiedAtNullWhenUnset(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_unverified")

	var userID string
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		userID, err = session.CreateUser(ctx, NewUser{
			Email: "unverified@example.com", PasswordHash: "x", DisplayName: "U",
		})
		return err
	}); err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	conn := openFixtureConn(t, dsn)
	var verified sql.NullTime
	if err := conn.QueryRowContext(ctx,
		`SELECT "emailVerifiedAt" FROM public."User" WHERE "id" = $1`, userID).Scan(&verified); err != nil {
		t.Fatalf("reading the created user: %v", err)
	}
	if verified.Valid {
		t.Error("emailVerifiedAt was set for an account that has not verified its address")
	}
}

// The unique index, not just the pre-check: two registrations that interleave must not both
// succeed, and the loser must be told the same thing the pre-check would have told it.
func TestCreateUserReportsADuplicateEmailAsErrEmailTaken(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_dup_email")

	create := func() error {
		return writer.Do(ctx, func(ctx context.Context, session *Session) error {
			_, err := session.CreateUser(ctx, NewUser{
				Email: "dup@example.com", PasswordHash: "x", DisplayName: "D",
			})
			return err
		})
	}
	if err := create(); err != nil {
		t.Fatalf("first CreateUser: %v", err)
	}
	if err := create(); !errors.Is(err, ErrEmailTaken) {
		t.Fatalf("second CreateUser returned %v, want ErrEmailTaken", err)
	}
	assertUserCount(t, dsn, 1)
}

func TestEmailRegisteredSeesACommittedAccount(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_email_check")
	dbtest.SeedUser(t, dsn, "u_taken", "Taken", "taken@example.com")

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		taken, err := session.EmailRegistered(ctx, "taken@example.com")
		if err != nil {
			return err
		}
		if !taken {
			t.Error("EmailRegistered missed an existing account")
		}
		free, err := session.EmailRegistered(ctx, "free@example.com")
		if err != nil {
			return err
		}
		if free {
			t.Error("EmailRegistered reported an unused address as taken")
		}
		// Case-sensitive, matching `User_email_key` and the relay's own lookup.
		upper, err := session.EmailRegistered(ctx, "TAKEN@example.com")
		if err != nil {
			return err
		}
		if upper {
			t.Error("EmailRegistered matched a different case; the relay's index does not")
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

func TestUserForLoginCarriesThePasswordHash(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_login_read")
	dbtest.SeedUser(t, dsn, "u_login", "Login Person", "login@example.com")
	execFixture(t, dsn, `UPDATE public."User" SET "passwordHash" = 'stored-hash' WHERE "id" = 'u_login'`)

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		user, err := session.UserForLogin(ctx, "login@example.com")
		if err != nil {
			return err
		}
		if user.ID != "u_login" || user.DisplayName != "Login Person" {
			t.Errorf("read %+v", user)
		}
		if !user.PasswordHash.Valid || user.PasswordHash.String != "stored-hash" {
			t.Errorf("passwordHash is %+v", user.PasswordHash)
		}
		if _, err := session.UserForLogin(ctx, "nobody@example.com"); !errors.Is(err, ErrNotFound) {
			t.Errorf("a missing user returned %v, want ErrNotFound", err)
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

// An account with no password at all -- machine enrolment, device auth -- reads as a null hash
// rather than as an error, which is what makes the relay's `passwordHash === undefined` branch
// an authentication failure instead of a 500.
func TestUserForLoginReportsAPasswordlessAccountAsNull(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_nopass")
	dbtest.SeedUser(t, dsn, "u_nopass", "No Password", "nopass@example.com")

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		user, err := session.UserForLogin(ctx, "nopass@example.com")
		if err != nil {
			return err
		}
		if user.PasswordHash.Valid {
			t.Errorf("passwordHash is %+v, want null", user.PasswordHash)
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

func TestCreateDeviceReturnsTheStoredRow(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_create_device")
	dbtest.SeedUser(t, dsn, "u_dev", "Device Owner", "dev@example.com")

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		device, err := session.CreateDevice(ctx, NewDevice{
			UserID: "u_dev", PublicKey: "pk-1", Kind: "desktop", Name: "laptop",
		})
		if err != nil {
			return err
		}
		if device.ID == "" || device.UserID != "u_dev" || device.PublicKey != "pk-1" ||
			device.Kind != "desktop" || device.Name != "laptop" {
			t.Errorf("stored device is %+v", device)
		}
		// The timestamps come from the column defaults through RETURNING, not from a Go clock.
		if device.CreatedAt.IsZero() || device.LastSeenAt.IsZero() {
			t.Errorf("createdAt=%v lastSeenAt=%v; both have database defaults",
				device.CreatedAt, device.LastSeenAt)
		}
		if device.Revoked() {
			t.Error("a device was created already revoked")
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

// `Device_publicKey_key` has no partial predicate, so a *revoked* device's key still collides.
// The relay answers 500 for that; this reports it as ErrPublicKeyInUse so the route can answer
// the 409 the same collision already produces on the live branch.
func TestCreateDeviceReportsAKeyCollisionEvenWhenTheHolderIsRevoked(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_dev_collide")
	dbtest.SeedUser(t, dsn, "u_c", "Collide", "collide@example.com")
	dbtest.SeedDevice(t, dsn, "d_revoked", "u_c", "pk-taken", "cli", "old", true)

	err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		// The live-device lookup does not see it, which is what makes the collision reachable.
		if _, err := session.LiveDeviceByPublicKey(ctx, "pk-taken"); !errors.Is(err, ErrNotFound) {
			t.Errorf("LiveDeviceByPublicKey saw a revoked device: %v", err)
		}
		_, err := session.CreateDevice(ctx, NewDevice{
			UserID: "u_c", PublicKey: "pk-taken", Kind: "cli", Name: "new",
		})
		return err
	})
	if !errors.Is(err, ErrPublicKeyInUse) {
		t.Fatalf("CreateDevice returned %v, want ErrPublicKeyInUse", err)
	}
}

func TestLiveDeviceByPublicKeyIgnoresRevokedRows(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_live_device")
	dbtest.SeedUser(t, dsn, "u_l", "Live", "live@example.com")
	dbtest.SeedDevice(t, dsn, "d_live", "u_l", "pk-live", "web", "browser", false)
	dbtest.SeedDevice(t, dsn, "d_dead", "u_l", "pk-dead", "cli", "gone", true)

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		device, err := session.LiveDeviceByPublicKey(ctx, "pk-live")
		if err != nil {
			return err
		}
		if device.ID != "d_live" {
			t.Errorf("found %q, want d_live", device.ID)
		}
		if _, err := session.LiveDeviceByPublicKey(ctx, "pk-dead"); !errors.Is(err, ErrNotFound) {
			t.Errorf("a revoked device was returned as live: %v", err)
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

// OwnDevice is the whole of `DELETE /auth/devices/:id`'s authorization, and it must not
// distinguish "no such device" from "somebody else's device" -- both are ErrNotFound, which the
// route answers 401 for, exactly as the relay does.
func TestOwnDeviceRefusesAnotherUsersDeviceTheSameWayAsAMissingOne(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_own_device")
	dbtest.SeedUser(t, dsn, "u_a", "A", "a@example.com")
	dbtest.SeedUser(t, dsn, "u_b", "B", "b@example.com")
	dbtest.SeedDevice(t, dsn, "d_a", "u_a", "pk-a", "cli", "a", false)
	dbtest.SeedDevice(t, dsn, "d_b", "u_b", "pk-b", "cli", "b", false)
	// A revoked device is still "yours": the relay's listDevices has no revocation filter.
	dbtest.SeedDevice(t, dsn, "d_a_dead", "u_a", "pk-a-dead", "cli", "a-dead", true)

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		if err := session.OwnDevice(ctx, "d_a", "u_a"); err != nil {
			t.Errorf("the caller's own device was refused: %v", err)
		}
		if err := session.OwnDevice(ctx, "d_a_dead", "u_a"); err != nil {
			t.Errorf("a revoked device of the caller's was refused: %v", err)
		}
		if err := session.OwnDevice(ctx, "d_b", "u_a"); !errors.Is(err, ErrNotFound) {
			t.Errorf("another user's device returned %v, want ErrNotFound", err)
		}
		if err := session.OwnDevice(ctx, "d_missing", "u_a"); !errors.Is(err, ErrNotFound) {
			t.Errorf("a missing device returned %v, want ErrNotFound", err)
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

func TestRevokeDeviceStampsRevokedAt(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_revoke_device")
	dbtest.SeedUser(t, dsn, "u_r", "R", "r@example.com")
	dbtest.SeedDevice(t, dsn, "d_r", "u_r", "pk-r", "cli", "r", false)

	at := time.Date(2026, 8, 15, 9, 30, 0, 0, time.UTC)
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		return session.RevokeDevice(ctx, "d_r", at)
	}); err != nil {
		t.Fatalf("RevokeDevice: %v", err)
	}

	conn := openFixtureConn(t, dsn)
	var revokedAt sql.NullTime
	if err := conn.QueryRowContext(ctx,
		`SELECT "revokedAt" FROM public."Device" WHERE "id" = 'd_r'`).Scan(&revokedAt); err != nil {
		t.Fatalf("reading the device: %v", err)
	}
	if !revokedAt.Valid || !revokedAt.Time.Equal(at) {
		t.Errorf("revokedAt is %v, want %v", revokedAt, at)
	}
}

func TestCreateRefreshTokenStoresTheHashAndTheDeviceBinding(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_create_refresh")
	dbtest.SeedUser(t, dsn, "u_t", "T", "t@example.com")
	dbtest.SeedDevice(t, dsn, "d_t", "u_t", "pk-t", "cli", "t", false)

	expires := time.Date(2026, 9, 15, 0, 0, 0, 0, time.UTC)
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		if err := session.CreateRefreshToken(ctx, NewRefreshToken{
			TokenHash: "hash-bound", UserID: "u_t",
			DeviceID: sql.NullString{String: "d_t", Valid: true}, ExpiresAt: expires,
		}); err != nil {
			return err
		}
		// An unbound token: `deviceId` is nullable and tokens predating device binding have none.
		return session.CreateRefreshToken(ctx, NewRefreshToken{
			TokenHash: "hash-unbound", UserID: "u_t", ExpiresAt: expires,
		})
	}); err != nil {
		t.Fatalf("CreateRefreshToken: %v", err)
	}

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		bound, err := session.RefreshTokenByHash(ctx, "hash-bound")
		if err != nil {
			return err
		}
		if bound.UserID != "u_t" || !bound.DeviceID.Valid || bound.DeviceID.String != "d_t" {
			t.Errorf("bound token read back as %+v", bound)
		}
		if !bound.ExpiresAt.Equal(expires) {
			t.Errorf("expiresAt is %v, want %v", bound.ExpiresAt, expires)
		}
		if bound.RevokedAt.Valid {
			t.Error("a fresh token is already revoked")
		}
		unbound, err := session.RefreshTokenByHash(ctx, "hash-unbound")
		if err != nil {
			return err
		}
		if unbound.DeviceID.Valid {
			t.Errorf("an unbound token stored deviceId %v", unbound.DeviceID)
		}
		if _, err := session.RefreshTokenByHash(ctx, "no-such-hash"); !errors.Is(err, ErrNotFound) {
			t.Errorf("a missing token returned %v, want ErrNotFound", err)
		}
		return nil
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
}

// The #93 fix, stated as the property the route depends on: revoking answers true exactly once.
//
// The relay's own `revokeRefreshToken` already returns null the second time; the defect is that
// `POST /auth/refresh` discards it. Here the answer is the route's, so this test is what makes a
// stolen token single-use.
func TestRevokeRefreshTokenOnceAnswersTrueExactlyOnce(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "acc_revoke_once")
	dbtest.SeedUser(t, dsn, "u_once", "Once", "once@example.com")
	dbtest.SeedRefreshToken(t, dsn, "hash-once", "u_once", "",
		time.Now().Add(time.Hour).UTC(), false)

	at := time.Date(2026, 8, 15, 10, 0, 0, 0, time.UTC)
	var first, second bool
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		first, err = session.RevokeRefreshTokenOnce(ctx, "hash-once", at)
		return err
	}); err != nil {
		t.Fatalf("first revoke: %v", err)
	}
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		second, err = session.RevokeRefreshTokenOnce(ctx, "hash-once", at.Add(time.Minute))
		return err
	}); err != nil {
		t.Fatalf("second revoke: %v", err)
	}
	if !first {
		t.Error("the first revocation reported that it did not revoke anything")
	}
	if second {
		t.Error("the second revocation reported success; a stolen refresh token is redeemable twice")
	}

	// And the first revocation's timestamp survived: a second UPDATE must not move it, because
	// when the token was revoked is the audit trail for the reuse.
	conn := openFixtureConn(t, dsn)
	var revokedAt sql.NullTime
	if err := conn.QueryRowContext(ctx,
		`SELECT "revokedAt" FROM public."RefreshToken" WHERE "tokenHash" = 'hash-once'`).
		Scan(&revokedAt); err != nil {
		t.Fatalf("reading the token: %v", err)
	}
	if !revokedAt.Valid || !revokedAt.Time.Equal(at) {
		t.Errorf("revokedAt is %v, want the first revocation's %v", revokedAt, at)
	}
}

// A token nobody ever issued answers false rather than an error, which is what lets the refresh
// route treat "unknown" and "already used" as one 401.
func TestRevokeRefreshTokenOnceAnswersFalseForAnUnknownHash(t *testing.T) {
	writer, _, _, ctx := afterTheCutover(t, "acc_revoke_unknown")

	var revoked bool
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		revoked, err = session.RevokeRefreshTokenOnce(ctx, "never-issued", time.Now().UTC())
		return err
	}); err != nil {
		t.Fatalf("Do: %v", err)
	}
	if revoked {
		t.Error("revoking a hash that does not exist reported success")
	}
}

// The epoch a minted token carries is read on the write transaction (§4.2), so it cannot be
// mixed with a revocation that commits between the read and the mint.
func TestCurrentEpochReadsTheAuthorizationEpochOnTheWriteTransaction(t *testing.T) {
	writer, database, _, ctx := afterTheCutover(t, "acc_epoch")
	store := lifecycle.NewStore(writerTestSchema)
	subject := lifecycle.Subject{Kind: lifecycle.KindUser, ID: "u_epoch"}

	var epoch int64
	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		epoch, err = session.CurrentEpoch(ctx, store, subject)
		return err
	}); err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	}
	if epoch != 0 {
		t.Errorf("a principal that has never been bumped reads epoch %d, want 0", epoch)
	}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	if _, err := store.BumpEpoch(ctx, tx, subject, lifecycle.ReasonCredentialRotated, lifecycle.Detail{}); err != nil {
		_ = tx.Rollback()
		t.Fatalf("BumpEpoch: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	if err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		var err error
		epoch, err = session.CurrentEpoch(ctx, store, subject)
		return err
	}); err != nil {
		t.Fatalf("CurrentEpoch after the bump: %v", err)
	}
	if epoch != 1 {
		t.Errorf("epoch after one bump is %d, want 1", epoch)
	}
}

// --- structural ----------------------------------------------------------------------------

// Session must not hand its transaction to anybody: the assertion is only in force inside the
// transaction Do opened, so a method returning it would be a way to write without one.
func TestSessionExposesNoTransaction(t *testing.T) {
	sessionType := reflect.TypeOf(&Session{})
	txType := reflect.TypeOf((*sql.Tx)(nil))
	for i := range sessionType.NumMethod() {
		method := sessionType.Method(i)
		for out := range method.Type.NumOut() {
			if method.Type.Out(out) == txType {
				t.Errorf("Session.%s returns a *sql.Tx; the generation assertion can then be "+
					"escaped by writing on it outside Do", method.Name)
			}
		}
	}
}

// --- helpers -------------------------------------------------------------------------------

func openFixtureConn(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func execFixture(t *testing.T, dsn, statement string) {
	t.Helper()
	if _, err := openFixtureConn(t, dsn).Exec(statement); err != nil {
		t.Fatalf("fixture statement failed: %v", err)
	}
}

func assertUserCount(t *testing.T, dsn string, want int) {
	t.Helper()
	var count int
	if err := openFixtureConn(t, dsn).QueryRow(`SELECT count(*) FROM public."User"`).Scan(&count); err != nil {
		t.Fatalf("counting users: %v", err)
	}
	if count != want {
		t.Errorf("the User table holds %d rows, want %d", count, want)
	}
}
