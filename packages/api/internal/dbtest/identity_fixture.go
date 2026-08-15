package dbtest

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"
)

// IdentityDDL creates the five `public` identity tables `cadre-api` reads and writes.
//
// # Why hand-written DDL and not Prisma
//
// Prisma is deliberately not run against a test database here. Doing so would mean the Go
// suite invoking a Node toolchain and a 19-migration history to test three SELECTs, and --
// the real objection -- Prisma resolves `DATABASE_URL` from `packages/relay/.env`, which on
// this machine points at the live `cadre` database. A test harness that shells out to
// `prisma migrate` is one environment-variable mistake away from migrating a live database.
//
// # Fidelity
//
// Transcribed from `packages/relay/prisma/schema.prisma` and verified column by column
// against the live `cadre` database's `information_schema.columns` on 2026-08-15: the
// PascalCase table and camelCase column names Prisma generates, `text` for every string,
// `timestamp(3) without time zone` for every DateTime (Prisma's default mapping -- *not*
// timestamptz), and the same nullability and defaults.
//
// This is a fixture for reads, so it carries the columns, keys and the two FKs that make the
// referential shape realistic, and omits the indexes -- an index changes a query plan, not a
// result, and asserting on plans is not what these tests are for.
//
// If the relay's schema drifts from this, the identity tests keep passing while the real
// query breaks. That is a real limitation of any fixture, and the reason §10.1 puts a
// "verify equivalence" step against the actual database between the read-only deploy and the
// writer transfer.
const IdentityDDL = `
CREATE TABLE "User" (
  "id"                TEXT NOT NULL,
  "displayName"       TEXT NOT NULL,
  "isAdmin"           BOOLEAN NOT NULL DEFAULT false,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "email"             TEXT,
  "emailVerifiedAt"   TIMESTAMP(3),
  "passwordHash"      TEXT,
  "recoveryCodeWrap"  TEXT,
  "recoveryPublicKey" TEXT,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

CREATE TABLE "Device" (
  "id"         TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "publicKey"  TEXT NOT NULL,
  "kind"       TEXT NOT NULL,
  "name"       TEXT NOT NULL,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt"  TIMESTAMP(3),
  CONSTRAINT "Device_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Device_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "Device_publicKey_key" ON "Device"("publicKey");

CREATE TABLE "RefreshToken" (
  "tokenHash" TEXT NOT NULL,
  "userId"    TEXT NOT NULL,
  "deviceId"  TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RefreshToken_pkey" PRIMARY KEY ("tokenHash"),
  CONSTRAINT "RefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

-- The email-confirmation token, written by ` + "`POST /auth/register`" + ` in a verifying deployment and
-- spent by ` + "`GET /auth/verify?token=`" + `.
--
-- **The token itself is never stored.** ` + "`tokenHash`" + ` is the primary key and it is
-- ` + "`sha256(token)`" + ` base64url -- the same treatment ` + "`RefreshToken`" + ` and
-- ` + "`DeviceAuthRequest`" + ` give their credentials, and the reason a dump of this table hands nobody
-- an account.
--
-- ` + "`consumedAt`" + ` is what makes a link single-use, and it is nullable because "spent" and "never
-- issued" have to be different rows: a consumed token still exists so a second click is answered
-- from a row rather than from an absence.
CREATE TABLE "EmailVerification" (
  "tokenHash"  TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "expiresAt"  TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  CONSTRAINT "EmailVerification_pkey" PRIMARY KEY ("tokenHash"),
  CONSTRAINT "EmailVerification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

-- The device-authorization grant's state, read and consumed by ` + "`POST /auth/device/poll`" + `.
--
-- **No foreign key on "userId", and that is the live schema rather than a thin fixture.** The
-- column is a bare nullable TEXT: NULL until an approval stamps it, and never constrained to an
-- account that exists. Same unenforced cross-row reference RecoveryDDL documents for
-- "RecoveryShare", and the reason the poll route reads the approver's id and writes rows keyed
-- by it without the database vouching for either.
--
-- "status" is likewise bare text with no CHECK, so "pending" | "approved" | "denied" |
-- "consumed" is a vocabulary the code holds and the schema does not -- which is what lets a test
-- seed a status outside it and check that the route does not treat it as approved.
CREATE TABLE "DeviceAuthRequest" (
  "id"              TEXT NOT NULL,
  "deviceCodeHash"  TEXT NOT NULL,
  "userCode"        TEXT NOT NULL,
  "status"          TEXT NOT NULL,
  "deviceKind"      TEXT NOT NULL,
  "devicePublicKey" TEXT,
  "userId"          TEXT,
  "expiresAt"       TIMESTAMP(3) NOT NULL,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeviceAuthRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DeviceAuthRequest_deviceCodeHash_key" ON "DeviceAuthRequest"("deviceCodeHash");
CREATE UNIQUE INDEX "DeviceAuthRequest_userCode_key" ON "DeviceAuthRequest"("userCode");
`

// CreateIdentityTables applies IdentityDDL to `public` in the given database, **or does nothing
// when real-schema mode has already created those tables from the relay's own migrations**
// (realschema.go).
//
// It opens its own read-write connection rather than borrowing the service's pools, because
// the service's reader is read-only by construction and its writer's `search_path` excludes
// `public` -- both of which are properties under test elsewhere in this suite, and neither of
// which should be relaxed to let a fixture write.
func CreateIdentityTables(t *testing.T, dsn string) {
	t.Helper()
	createFixtureTables(t, dsn, IdentityDDL, "create the identity fixture tables")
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

// SeedRefreshToken inserts one refresh token for a user.
func SeedRefreshToken(t *testing.T, dsn, tokenHash, userID, deviceID string, expiresAt time.Time, revoked bool) {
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
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "deviceId", "expiresAt", "revokedAt")
		 VALUES ($1, $2, $3, $4, $5)`,
		tokenHash, userID, device, expiresAt, revokedAt); err != nil {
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
