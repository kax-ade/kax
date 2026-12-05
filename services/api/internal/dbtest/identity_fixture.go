package dbtest

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"
)

// CreateIdentityTables brings the database to the migration head, which is where `public."User"`,
// `"Device"`, `"RefreshToken"`, `"DeviceAuthRequest"` and `"EmailVerification"` come from
// (migrate.go).
//
// The name is now wider than what it does -- it creates all 23 tables, not five. It is kept
// because it says what the caller wants and every caller is unchanged by the switch from
// transcribed DDL to the real migration; the Seed helpers below are what actually distinguish
// this file from the other three.
//
// The Seed and Read helpers open their own read-write connections rather than borrowing the
// service's pools, because the service's reader is read-only by construction and its writer's
// `search_path` excludes `public` -- both properties under test elsewhere in this suite, and
// neither of which should be relaxed to let a fixture write.
func CreateIdentityTables(t *testing.T, dsn string) {
	t.Helper()
	migrateToHead(t, dsn)
}

// SeedUserAvatar sets the three avatar columns on a user that already exists.
//
// Separate from SeedUser rather than three more parameters on it, because every existing caller
// wants a user without a picture and the trio is all-or-none: a helper that took empty strings
// would be one typo away from writing a row the User_avatar_all_or_none check refuses.
func SeedUserAvatar(t *testing.T, dsn, userID string, data []byte, mime, version string) {
	t.Helper()
	execFixture(t, dsn,
		`UPDATE public."User" SET "avatarData" = $2, "avatarMime" = $3, "avatarVersion" = $4
		   WHERE "id" = $1`,
		"set a user avatar", userID, data, mime, version)
}

// SeedUser inserts one user and returns its id. Enough for the read tests; anything richer
// belongs in the test that needs it.
func SeedUser(t *testing.T, dsn, id, displayName, email string) string {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// A nullable email is passed as a typed nil so the column stores NULL rather than "".
	var emailValue any
	if email != "" {
		emailValue = email
	}
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "displayName", "email", "isAdmin") VALUES ($1, $2, $3, false)`,
		id, displayName, emailValue); err != nil {
		t.Fatalf("cannot seed user %q: %v", id, redact(err, dsn))
	}
	return id
}

// SeedDevice inserts one device for a user.
func SeedDevice(t *testing.T, dsn, id, userID, publicKey, kind, name string, revoked bool) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var revokedAt any
	if revoked {
		revokedAt = time.Now().UTC()
	}
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name", "revokedAt")
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		id, userID, publicKey, kind, name, revokedAt); err != nil {
		t.Fatalf("cannot seed device %q: %v", id, redact(err, dsn))
	}
}

// SeedDeviceAuthRequest inserts one device-authorization request in whatever state a test needs.
//
// Every field is a parameter, including `status` and `expiresAt`, because the poll route's whole
// behaviour is a function of those two and a helper that only produced valid states could not
// express the cases that matter -- an approved request that has expired, or one whose status is a
// word the vocabulary does not contain.
//
// An empty `userID` or `devicePublicKey` stores NULL: the first is what every unapproved request
// looks like, and the second is a `/auth/device/start` that carried no key, which is the branch
// that issues a token bound to no device.
func SeedDeviceAuthRequest(t *testing.T, dsn, id, deviceCodeHash, userCode, status, deviceKind,
	devicePublicKey, userID string, expiresAt time.Time,
) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."DeviceAuthRequest"
		   ("id", "deviceCodeHash", "userCode", "status", "deviceKind", "devicePublicKey",
		    "userId", "expiresAt")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		"seed a device auth request",
		id, deviceCodeHash, userCode, status, deviceKind,
		nullable(devicePublicKey), nullable(userID), expiresAt.UTC())
}

// SeedRefreshToken inserts one refresh token for a user, letting the table default assign a
// unique familyId.
func SeedRefreshToken(t *testing.T, dsn, tokenHash, userID, deviceID string, expiresAt time.Time, revoked bool) {
	t.Helper()
	SeedRefreshTokenWithFamily(t, dsn, tokenHash, userID, deviceID, "", expiresAt, revoked)
}

// SeedRefreshTokenWithFamily inserts one refresh token for a user in a specific rotation family.
// When familyID is empty, the column's DEFAULT assigns a fresh unique family id.
func SeedRefreshTokenWithFamily(t *testing.T, dsn, tokenHash, userID, deviceID, familyID string, expiresAt time.Time, revoked bool) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var device any
	if deviceID != "" {
		device = deviceID
	}
	var revokedAt any
	if revoked {
		revokedAt = time.Now().UTC()
	}
	if familyID == "" {
		if _, err := conn.ExecContext(ctx,
			`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "deviceId", "expiresAt", "revokedAt")
			 VALUES ($1, $2, $3, $4, $5)`,
			tokenHash, userID, device, expiresAt, revokedAt); err != nil {
			t.Fatalf("cannot seed refresh token: %v", redact(err, dsn))
		}
		return
	}
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "deviceId", "familyId", "expiresAt", "revokedAt")
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		tokenHash, userID, device, familyID, expiresAt, revokedAt); err != nil {
		t.Fatalf("cannot seed refresh token: %v", redact(err, dsn))
	}
}

// SeedEmailVerification inserts one email-confirmation token in whatever state a test needs.
//
// `expiresAt` and `consumedAt` are both parameters, because the route's whole behaviour is a
// function of those two: a helper that only produced live tokens could not express the used and
// expired cases, which are the ones that must be indistinguishable from an unknown token.
//
// A zero `consumedAt` stores NULL, which is what an unspent token looks like.
func SeedEmailVerification(t *testing.T, dsn, tokenHash, userID string, expiresAt, consumedAt time.Time) {
	t.Helper()
	var consumed any
	if !consumedAt.IsZero() {
		consumed = consumedAt.UTC()
	}
	execFixture(t, dsn,
		`INSERT INTO public."EmailVerification" ("tokenHash", "userId", "expiresAt", "consumedAt")
		 VALUES ($1, $2, $3, $4)`,
		"seed an email verification",
		tokenHash, userID, expiresAt.UTC(), consumed)
}

// EmailVerificationRow is what a test can observe about a token after a route has touched it.
type EmailVerificationRow struct {
	UserID     string
	ExpiresAt  time.Time
	ConsumedAt sql.NullTime
	Found      bool
}

// ReadEmailVerification reads one token row on a plain connection, so an assertion about
// single-use consumption does not depend on the write path it is checking.
func ReadEmailVerification(t *testing.T, dsn, tokenHash string) EmailVerificationRow {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var row EmailVerificationRow
	err = conn.QueryRowContext(ctx,
		`SELECT "userId", "expiresAt", "consumedAt" FROM public."EmailVerification" WHERE "tokenHash" = $1`,
		tokenHash).Scan(&row.UserID, &row.ExpiresAt, &row.ConsumedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return EmailVerificationRow{}
	}
	if err != nil {
		t.Fatalf("cannot read the email verification: %v", redact(err, dsn))
	}
	row.Found = true
	return row
}

// CountEmailVerifications is how a test asserts that a refused register wrote nothing.
func CountEmailVerifications(t *testing.T, dsn string) int {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var rows int
	if err := conn.QueryRowContext(ctx, `SELECT count(*) FROM public."EmailVerification"`).Scan(&rows); err != nil {
		t.Fatalf("cannot count email verifications: %v", redact(err, dsn))
	}
	return rows
}

// ReadUserEmailVerifiedAt reports whether an account's address has been confirmed.
func ReadUserEmailVerifiedAt(t *testing.T, dsn, userID string) sql.NullTime {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var verifiedAt sql.NullTime
	if err := conn.QueryRowContext(ctx,
		`SELECT "emailVerifiedAt" FROM public."User" WHERE "id" = $1`, userID).Scan(&verifiedAt); err != nil {
		t.Fatalf("cannot read emailVerifiedAt for %q: %v", userID, redact(err, dsn))
	}
	return verifiedAt
}
