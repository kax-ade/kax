// Package identity reads the account tables the relay still owns.
//
// # Read-only, and why that is the whole of this slice
//
// §10.1's ownership transfer is "`cadre-api` deploys read-only against it -> verify
// equivalence -> transfer the writer generation". This package is step one. The relay holds
// the writer generation for the `identity` group (seeded by migration 00001), so a write from
// here would not merely be out of scope -- it would be a second writer on a table group that
// has one, which is the exact failure §10.1 exists to prevent.
//
// Read-only is enforced twice, deliberately, at two layers that fail independently:
//
//  1. **No write path in the code.** Every method on Repository is a SELECT. There is no
//     Insert, Update, Delete or Exec, and the type holds a `*sql.DB` it received rather than a
//     DSN it could reopen with different settings.
//  2. **The server refuses writes anyway.** The pool this is constructed with runs
//     `default_transaction_read_only=on` (internal/db.open), so Postgres rejects a write on
//     these sessions with SQLSTATE 25006 regardless of what the Go code asks for. Layer 1 is
//     protected by code review; layer 2 protects against the review that misses something.
//
// # Quoted identifiers
//
// Prisma generates PascalCase table names and camelCase columns, and Postgres folds unquoted
// identifiers to lower case -- so `SELECT id FROM public.User` fails with `relation "user"
// does not exist`, and `SELECT displayName` returns `column "displayname" does not exist`.
// Every table and column below is therefore double-quoted, and the schema is written out as
// `public` rather than left to `search_path`, which internal/db sets to the api-owned schema
// alone and which deliberately does not contain `public`.
//
// Beyond quoting, one mapping matters: Prisma's `DateTime` is `timestamp(3) without time
// zone`, not `timestamptz`. pgx scans it into a `time.Time` with a zero offset, so the values
// are wall-clock instants that must be *treated* as UTC rather than converted; the relay writes
// them as UTC. Nullable columns therefore scan through `sql.NullTime`, and nullable strings
// through `sql.NullString`, rather than into bare values that would silently become the zero
// time or "".
package identity

import (
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrNotFound is returned when a lookup matches no row. Distinct from a query failure so a
// caller can tell "no such user" from "the database is unreachable" without inspecting driver
// errors.
var ErrNotFound = errors.New("identity: not found")

// User is a row of `public."User"`.
//
// PasswordHash is deliberately absent. This package exists to read identity for verification
// and equivalence checking, and a struct that carries the Argon2 hash is a struct that ends up
// in a log line or a JSON response one refactor later. Nothing in this slice needs it; the
// method that will need it (password verification, a later slice) can select it into a local
// without it becoming a field on a shared type.
type User struct {
	ID          string
	DisplayName string
	IsAdmin     bool
	CreatedAt   time.Time
	// Email is nullable in the schema: an account created by machine enrollment has none.
	Email sql.NullString
	// EmailVerifiedAt is null until the address is confirmed.
	EmailVerifiedAt sql.NullTime
	// HasRecoveryKey reports whether `recoveryPublicKey` is set, without carrying the key
	// itself or the `recoveryCodeWrap` blob -- which the relay cannot open either.
	HasRecoveryKey bool
}

// Device is a row of `public."Device"`.
type Device struct {
	ID         string
	UserID     string
	PublicKey  string
	Kind       string // "cli" | "desktop" | "web"
	Name       string
	CreatedAt  time.Time
	LastSeenAt time.Time
	// RevokedAt is null for a live device. A revoked device's row is retained, so callers
	// must check this rather than assume presence means valid.
	RevokedAt sql.NullTime
	// Cert is the canonical JSON body the account root signed over this device key, and CertSig
	// its detached signature. Opaque here: neither is parsed or validated server-side, for the
	// reason every key-material column in this schema is opaque.
	//
	// Both null for every device enrolled before migration 00014, and there is no backfill --
	// only a device holding the account root can sign one. Absent therefore means *uncertified*,
	// which is not the same as invalid, and consumers say which one they mean.
	Cert    sql.NullString
	CertSig sql.NullString
}

// Revoked reports whether the device has been revoked.
func (d Device) Revoked() bool { return d.RevokedAt.Valid }

// RefreshToken is a row of `public."RefreshToken"`.
//
// TokenHash is the primary key and is what the relay stores -- the token itself is never
// persisted, so this is a hash, not a credential that could be replayed.
type RefreshToken struct {
	TokenHash string
	UserID    string
	// DeviceID is nullable: tokens predating device binding have none. Note there is no
	// foreign key on this column in the live database, so a non-null value is not a guarantee
	// that the device row still exists (see the cross-boundary constraint inventory, class B).
	DeviceID  sql.NullString
	FamilyID  string
	ExpiresAt time.Time
	RevokedAt sql.NullTime
	CreatedAt time.Time
}

// Active reports whether the token is neither revoked nor expired at the given instant.
func (t RefreshToken) Active(at time.Time) bool {
	return !t.RevokedAt.Valid && t.ExpiresAt.After(at)
}

// Repository reads the identity tables. Construct with NewRepository.
//
// The field is unexported and there is no method that returns it, so a caller cannot reach the
// underlying pool to issue a write through this type.
type Repository struct {
	reader *sql.DB
}

// NewRepository wraps a read-only pool.
//
// The pool must be the read-only one (internal/db.DB.Reader). Passing the writer would still
// produce a repository that never writes -- layer 1 holds -- but would forfeit layer 2, so the
// call site in main.go passes Reader and this doc says why.
func NewRepository(reader *sql.DB) *Repository {
	if reader == nil {
		panic("identity.NewRepository: a read-only *sql.DB is required")
	}
	return &Repository{reader: reader}
}

// userColumns is written once so every user query selects the same set in the same order, and
// a column added to one query cannot be forgotten in another.
const userColumns = `"id", "displayName", "isAdmin", "createdAt", "email", "emailVerifiedAt", ` +
	`("recoveryPublicKey" IS NOT NULL)`

func scanUser(row interface{ Scan(...any) error }) (User, error) {
	var user User
	err := row.Scan(&user.ID, &user.DisplayName, &user.IsAdmin, &user.CreatedAt,
		&user.Email, &user.EmailVerifiedAt, &user.HasRecoveryKey)
	return user, err
}

// UserByID reads one user.
func (r *Repository) UserByID(ctx context.Context, id string) (User, error) {
	user, err := scanUser(r.reader.QueryRowContext(ctx,
		`SELECT `+userColumns+` FROM public."User" WHERE "id" = $1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, fmt.Errorf("%w: user %q", ErrNotFound, id)
	}
	if err != nil {
		return User{}, fmt.Errorf("identity: reading user %q: %w", id, err)
	}
	return user, nil
}

// UserByEmail reads one user by email address, compared case-insensitively (#880) with an exact
// spelling preferred. Of two accounts that differ only in case (possible only from before migration
// 00019), a spelling that matches neither exactly finds neither, rather than an arbitrary one.
func (r *Repository) UserByEmail(ctx context.Context, email string) (User, error) {
	// One statement, so the ambiguity check and the answer read the same snapshot: two queries
	// could see a case twin disappear between them and answer the other one.
	user, err := scanUser(r.reader.QueryRowContext(ctx,
		`WITH candidates AS (
		   SELECT *, "email" = $1 AS exact, count(*) OVER () AS matches
		     FROM public."User" WHERE lower("email") = lower($1))
		 SELECT `+userColumns+` FROM candidates
		  WHERE matches = 1 OR exact ORDER BY exact DESC LIMIT 1`, email))
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, fmt.Errorf("%w: no user with that email", ErrNotFound)
	}
	if err != nil {
		// The address is not quoted into the error: it is personal data, and this string may
		// reach a log.
		return User{}, fmt.Errorf("identity: reading user by email: %w", err)
	}
	return user, nil
}

// MachineIDByPublicKey resolves a machine's public key to its id.
//
// # Why a machine lookup lives in a package called identity
//
// `Machine` is **not** in the `identity` table group and does not flip with it -- the relay owns
// it outright, and this is a read across that boundary. It is here because of the caller:
// `POST /auth/verify` resolves one signed challenge against two principal spaces, devices and
// machines, and answers 401 only when neither matches. Splitting the second lookup into another
// package would put the two halves of a single authentication rule in two places, which is how
// one of them acquires a filter the other does not have.
//
// No revocation filter and no lease check, matching `findMachineByPublicKey`: a machine's
// credential is its key, and whether that machine may still *do* anything is §4.3's epoch floor
// and the fence, both applied after the token is minted rather than before.
//
// Only the id is selected. Every other column of `Machine` -- the fence epoch, the workspace,
// the owner -- belongs to the relay's lattice, and a projection that read them here would be a
// second reader of state the relay mutates.
func (r *Repository) MachineIDByPublicKey(ctx context.Context, publicKey string) (string, error) {
	var id string
	err := r.reader.QueryRowContext(ctx,
		`SELECT "id" FROM public."Machine" WHERE "publicKey" = $1`, publicKey).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: no machine with that public key", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("identity: reading a machine by public key: %w", err)
	}
	return id, nil
}

// KeyOverlap is one public key held by both a device and a machine (#871).
type KeyOverlap struct {
	DeviceID      string
	DeviceUserID  string
	DeviceRevoked bool
	MachineID     string
	// Aliased is true when the two rows spell the key differently. `/auth/verify` refuses a
	// non-canonical spelling, so such a pair is not refused for both: the canonical row keeps
	// authenticating, and the other is inert until deleted.
	Aliased bool
}

// PrincipalKeyOverlaps lists every key held by both a device and a machine. Migration 00017 stops
// new ones; this is how an operator learns of any written before it, which `/auth/verify` refuses
// rather than resolving and which only a person can decide between.
//
// Keys are compared **decoded**, not as strings: `encoding/base64` accepts several spellings of one
// Ed25519 key (CR/LF, non-zero trailing bits), each of which verifies as it, and a string join would
// miss a device and a machine that hold the same key under two of them. A value that does not
// decode to a key is compared as written. Both tables are read whole, which is fine at startup for
// the sizes this service runs at.
func (r *Repository) PrincipalKeyOverlaps(ctx context.Context) ([]KeyOverlap, error) {
	type machineKey struct{ id, stored string }
	machines := map[string][]machineKey{}
	machineRows, err := r.reader.QueryContext(ctx, `SELECT "id", "publicKey" FROM public."Machine" ORDER BY "id"`)
	if err != nil {
		return nil, fmt.Errorf("identity: listing machine keys: %w", err)
	}
	defer func() { _ = machineRows.Close() }()
	for machineRows.Next() {
		var id, key string
		if err := machineRows.Scan(&id, &key); err != nil {
			return nil, fmt.Errorf("identity: listing machine keys: %w", err)
		}
		machines[principalKeyIdentity(key)] = append(machines[principalKeyIdentity(key)], machineKey{id, key})
	}
	if err := machineRows.Err(); err != nil {
		return nil, fmt.Errorf("identity: listing machine keys: %w", err)
	}
	_ = machineRows.Close()

	deviceRows, err := r.reader.QueryContext(ctx,
		`SELECT "id", "userId", "revokedAt" IS NOT NULL, "publicKey" FROM public."Device" ORDER BY "id"`)
	if err != nil {
		return nil, fmt.Errorf("identity: listing device keys: %w", err)
	}
	defer func() { _ = deviceRows.Close() }()
	var overlaps []KeyOverlap
	for deviceRows.Next() {
		var o KeyOverlap
		var key string
		if err := deviceRows.Scan(&o.DeviceID, &o.DeviceUserID, &o.DeviceRevoked, &key); err != nil {
			return nil, fmt.Errorf("identity: listing device keys: %w", err)
		}
		for _, machine := range machines[principalKeyIdentity(key)] {
			o.MachineID, o.Aliased = machine.id, machine.stored != key
			overlaps = append(overlaps, o)
		}
	}
	return overlaps, deviceRows.Err()
}

// principalKeyIdentity is what two stored keys must share to be the same key: the canonical
// encoding of the decoded Ed25519 key, or the string itself when it does not decode to one.
func principalKeyIdentity(stored string) string {
	raw, err := base64.StdEncoding.DecodeString(stored)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return "raw:" + stored
	}
	return "key:" + base64.StdEncoding.EncodeToString(raw)
}

// EmailCaseCollisions lists the accounts that share an address up to case (#880): each inner
// slice is one address's account ids. Migration 00019 lower-cases every other address and leaves
// these as they are -- merging accounts is not a migration's decision -- so this is how an operator
// learns there is one to make. Ids only: the addresses are personal data.
func (r *Repository) EmailCaseCollisions(ctx context.Context) ([][]string, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT array_to_string(array_agg("id" ORDER BY "createdAt"), ',') FROM public."User"
		  WHERE "email" IS NOT NULL GROUP BY lower("email") HAVING count(*) > 1 ORDER BY 1`)
	if err != nil {
		return nil, fmt.Errorf("identity: listing email case collisions: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var groups [][]string
	for rows.Next() {
		var joined string
		if err := rows.Scan(&joined); err != nil {
			return nil, fmt.Errorf("identity: listing email case collisions: %w", err)
		}
		groups = append(groups, strings.Split(joined, ","))
	}
	return groups, rows.Err()
}

const deviceColumns = `"id", "userId", "publicKey", "kind", "name", "createdAt", "lastSeenAt", "revokedAt", "cert", "certSig"`

func scanDevice(row interface{ Scan(...any) error }) (Device, error) {
	var device Device
	err := row.Scan(&device.ID, &device.UserID, &device.PublicKey, &device.Kind, &device.Name,
		&device.CreatedAt, &device.LastSeenAt, &device.RevokedAt, &device.Cert, &device.CertSig)
	return device, err
}

// DeviceByID reads one device.
func (r *Repository) DeviceByID(ctx context.Context, id string) (Device, error) {
	device, err := scanDevice(r.reader.QueryRowContext(ctx,
		`SELECT `+deviceColumns+` FROM public."Device" WHERE "id" = $1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, fmt.Errorf("%w: device %q", ErrNotFound, id)
	}
	if err != nil {
		return Device{}, fmt.Errorf("identity: reading device %q: %w", id, err)
	}
	return device, nil
}

// DeviceByPublicKey reads one device by its public key, the lookup a challenge/verify flow
// needs.
func (r *Repository) DeviceByPublicKey(ctx context.Context, publicKey string) (Device, error) {
	device, err := scanDevice(r.reader.QueryRowContext(ctx,
		`SELECT `+deviceColumns+` FROM public."Device" WHERE "publicKey" = $1`, publicKey))
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, fmt.Errorf("%w: no device with that public key", ErrNotFound)
	}
	if err != nil {
		return Device{}, fmt.Errorf("identity: reading device by public key: %w", err)
	}
	return device, nil
}

// DevicesByUser lists a user's devices, revoked ones included, newest first.
//
// Revoked devices are returned rather than filtered out because the caller's question differs
// by route -- an audit view wants them, an auth check does not -- and a repository that
// silently drops rows makes the second caller's bug invisible. Use Device.Revoked to filter.
//
// **Every caller that is asking an authorization question must filter** (issue #97): a revoked
// device is not one of the user's devices for the purpose of any ownership gate. The one caller
// that keeps the whole list is `GET /auth/devices`, which reports revocation rather than acting
// on it.
func (r *Repository) DevicesByUser(ctx context.Context, userID string) ([]Device, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+deviceColumns+` FROM public."Device" WHERE "userId" = $1 ORDER BY "createdAt" DESC, "id"`,
		userID)
	if err != nil {
		return nil, fmt.Errorf("identity: listing devices for user %q: %w", userID, err)
	}
	defer func() { _ = rows.Close() }()

	var devices []Device
	for rows.Next() {
		device, err := scanDevice(rows)
		if err != nil {
			return nil, fmt.Errorf("identity: scanning a device for user %q: %w", userID, err)
		}
		devices = append(devices, device)
	}
	// Checked explicitly: rows.Next returning false is ambiguous between "done" and "failed",
	// and without this a truncated result set reads as a short list.
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("identity: listing devices for user %q: %w", userID, err)
	}
	return devices, nil
}

const refreshTokenColumns = `"tokenHash", "userId", "deviceId", "familyId", "expiresAt", "revokedAt", "createdAt"`

// RefreshTokenByHash reads one refresh token by its hash.
func (r *Repository) RefreshTokenByHash(ctx context.Context, tokenHash string) (RefreshToken, error) {
	var token RefreshToken
	err := r.reader.QueryRowContext(ctx,
		`SELECT `+refreshTokenColumns+` FROM public."RefreshToken" WHERE "tokenHash" = $1`, tokenHash,
	).Scan(&token.TokenHash, &token.UserID, &token.DeviceID, &token.FamilyID, &token.ExpiresAt,
		&token.RevokedAt, &token.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		// The hash is not quoted into the error. It is the lookup key for a live credential,
		// and an error message is the wrong place for it.
		return RefreshToken{}, fmt.Errorf("%w: no refresh token with that hash", ErrNotFound)
	}
	if err != nil {
		return RefreshToken{}, fmt.Errorf("identity: reading a refresh token: %w", err)
	}
	return token, nil
}

// ActiveRefreshTokensByUser counts a user's usable refresh tokens.
//
// Exists for the equivalence check of §10.1: comparing this against the relay's own count for
// the same user is a cheap way to prove both services read the same rows the same way before
// the writer generation moves.
func (r *Repository) ActiveRefreshTokensByUser(ctx context.Context, userID string, at time.Time) (int, error) {
	var count int
	if err := r.reader.QueryRowContext(ctx,
		`SELECT count(*) FROM public."RefreshToken"
		 WHERE "userId" = $1 AND "revokedAt" IS NULL AND "expiresAt" > $2`,
		userID, at).Scan(&count); err != nil {
		return 0, fmt.Errorf("identity: counting active refresh tokens for user %q: %w", userID, err)
	}
	return count, nil
}
