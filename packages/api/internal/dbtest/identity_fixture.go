package dbtest

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// IdentityDDL creates the three `public` identity tables `cadre-api` reads.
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
`

// CreateIdentityTables applies IdentityDDL to `public` in the given database.
//
// It opens its own read-write connection rather than borrowing the service's pools, because
// the service's reader is read-only by construction and its writer's `search_path` excludes
// `public` -- both of which are properties under test elsewhere in this suite, and neither of
// which should be relaxed to let a fixture write.
func CreateIdentityTables(t *testing.T, dsn string) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := conn.ExecContext(ctx, IdentityDDL); err != nil {
		t.Fatalf("cannot create the identity fixture tables: %v", redact(err, dsn))
	}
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
