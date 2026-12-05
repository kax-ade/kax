package identity

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// newRepository builds a database with the identity fixture applied and a Repository over the
// read-only pool -- the same wiring main.go uses.
func newRepository(t *testing.T, name string) (*Repository, *db.DB, string, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })

	return NewRepository(database.Reader), database, dsn, ctx
}

// --- reads --------------------------------------------------------------------------------

// The headline: PascalCase tables and camelCase columns are reachable from Go at all. Without
// quoting, Postgres folds the identifiers and this fails with `relation "user" does not exist`.
func TestUserByIDReadsAPrismaPascalCaseTable(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "user_by_id")
	dbtest.SeedUser(t, dsn, "user-1", "Ada Lovelace", "ada@example.com")

	user, err := repo.UserByID(ctx, "user-1")
	if err != nil {
		t.Fatalf("UserByID: %v", err)
	}
	if user.ID != "user-1" {
		t.Errorf("id %q, want \"user-1\"", user.ID)
	}
	// camelCase column: an unquoted "displayName" would have failed as "displayname".
	if user.DisplayName != "Ada Lovelace" {
		t.Errorf("displayName %q, want \"Ada Lovelace\"", user.DisplayName)
	}
	if !user.Email.Valid || user.Email.String != "ada@example.com" {
		t.Errorf("email %+v, want ada@example.com", user.Email)
	}
	if user.IsAdmin {
		t.Error("isAdmin is true for a seeded non-admin")
	}
	if user.CreatedAt.IsZero() {
		t.Error("createdAt did not scan; a timestamp(3) column must reach a time.Time")
	}
}

// A nullable column must not become a zero value that reads as data. An account created by
// machine enrollment has no email at all.
func TestNullableColumnsScanAsNullNotAsEmptyStrings(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "nullable")
	dbtest.SeedUser(t, dsn, "user-noemail", "No Email", "")

	user, err := repo.UserByID(ctx, "user-noemail")
	if err != nil {
		t.Fatalf("UserByID: %v", err)
	}
	if user.Email.Valid {
		t.Errorf("email scanned as valid (%q) for a row with NULL email", user.Email.String)
	}
	if user.EmailVerifiedAt.Valid {
		t.Error("emailVerifiedAt scanned as valid for an unverified account")
	}
	if user.HasRecoveryKey {
		t.Error("HasRecoveryKey is true for a user with no recovery key")
	}
}

// #880: one address whatever its case -- the relay's case-sensitive lookup was a look-alike vector,
// and the relay is gone. (Case pairs from before migration 00019 are covered in internal/db.)
func TestUserByEmailIgnoresCase(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "user_by_email")
	dbtest.SeedUser(t, dsn, "user-2", "Grace Hopper", "grace@example.com")

	for _, address := range []string{"grace@example.com", "GRACE@EXAMPLE.COM"} {
		user, err := repo.UserByEmail(ctx, address)
		if err != nil || user.ID != "user-2" {
			t.Errorf("UserByEmail(%q) = %q, %v; want user-2", address, user.ID, err)
		}
	}
}

// A missing row and an unreachable database must be distinguishable, or a caller cannot tell
// "no such user" from "retry later".
func TestMissingRowsReturnErrNotFound(t *testing.T) {
	repo, _, _, ctx := newRepository(t, "notfound")
	for _, tc := range []struct {
		name string
		call func() error
	}{
		{"user", func() error { _, err := repo.UserByID(ctx, "nope"); return err }},
		{"device", func() error { _, err := repo.DeviceByID(ctx, "nope"); return err }},
		{"device by key", func() error { _, err := repo.DeviceByPublicKey(ctx, "nope"); return err }},
		{"refresh token", func() error { _, err := repo.RefreshTokenByHash(ctx, "nope"); return err }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.call(); !errors.Is(err, ErrNotFound) {
				t.Errorf("error is %v, want ErrNotFound", err)
			}
		})
	}
}

func TestDevicesByUserReturnsRevokedDevicesToo(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "devices")
	dbtest.SeedUser(t, dsn, "user-3", "Device Owner", "devices@example.com")
	dbtest.SeedDevice(t, dsn, "dev-live", "user-3", "pk-live", "cli", "Laptop", false)
	dbtest.SeedDevice(t, dsn, "dev-dead", "user-3", "pk-dead", "desktop", "Old Desktop", true)

	devices, err := repo.DevicesByUser(ctx, "user-3")
	if err != nil {
		t.Fatalf("DevicesByUser: %v", err)
	}
	if len(devices) != 2 {
		t.Fatalf("%d devices, want 2 (revoked devices are returned, not filtered)", len(devices))
	}
	revoked := map[string]bool{}
	for _, device := range devices {
		revoked[device.ID] = device.Revoked()
	}
	want := map[string]bool{"dev-live": false, "dev-dead": true}
	if !reflect.DeepEqual(revoked, want) {
		t.Errorf("revocation state %v, want %v", revoked, want)
	}
}

func TestDevicesByUserIsEmptyNotNilErrorForAUserWithNone(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "devices_none")
	dbtest.SeedUser(t, dsn, "user-4", "No Devices", "nodev@example.com")

	devices, err := repo.DevicesByUser(ctx, "user-4")
	if err != nil {
		t.Fatalf("DevicesByUser: %v", err)
	}
	if len(devices) != 0 {
		t.Errorf("%d devices, want 0", len(devices))
	}
}

func TestDeviceByPublicKeyFindsTheEnrolledDevice(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "device_by_key")
	dbtest.SeedUser(t, dsn, "user-5", "Key Owner", "keys@example.com")
	dbtest.SeedDevice(t, dsn, "dev-1", "user-5", "ed25519-public-key", "desktop", "Studio", false)

	device, err := repo.DeviceByPublicKey(ctx, "ed25519-public-key")
	if err != nil {
		t.Fatalf("DeviceByPublicKey: %v", err)
	}
	if device.ID != "dev-1" || device.UserID != "user-5" || device.Kind != "desktop" {
		t.Errorf("device %+v is not the seeded one", device)
	}
	if device.Revoked() {
		t.Error("a live device reports as revoked")
	}
}

func TestRefreshTokenReadsAndActiveReflectsRevocationAndExpiry(t *testing.T) {
	repo, _, dsn, ctx := newRepository(t, "refresh")
	dbtest.SeedUser(t, dsn, "user-6", "Token Owner", "tokens@example.com")
	dbtest.SeedDevice(t, dsn, "dev-6", "user-6", "pk-6", "cli", "CLI", false)

	now := time.Now().UTC()
	dbtest.SeedRefreshToken(t, dsn, "hash-live", "user-6", "dev-6", now.Add(24*time.Hour), false)
	dbtest.SeedRefreshToken(t, dsn, "hash-revoked", "user-6", "dev-6", now.Add(24*time.Hour), true)
	dbtest.SeedRefreshToken(t, dsn, "hash-expired", "user-6", "", now.Add(-time.Hour), false)

	for _, tc := range []struct {
		hash       string
		wantActive bool
		wantDevice bool
	}{
		{"hash-live", true, true},
		{"hash-revoked", false, true},
		{"hash-expired", false, false},
	} {
		t.Run(tc.hash, func(t *testing.T) {
			token, err := repo.RefreshTokenByHash(ctx, tc.hash)
			if err != nil {
				t.Fatalf("RefreshTokenByHash: %v", err)
			}
			if got := token.Active(now); got != tc.wantActive {
				t.Errorf("Active = %v, want %v", got, tc.wantActive)
			}
			if token.DeviceID.Valid != tc.wantDevice {
				t.Errorf("deviceId valid = %v, want %v", token.DeviceID.Valid, tc.wantDevice)
			}
			if token.FamilyID == "" {
				t.Errorf("familyId is empty")
			}
		})
	}

	count, err := repo.ActiveRefreshTokensByUser(ctx, "user-6", now)
	if err != nil {
		t.Fatalf("ActiveRefreshTokensByUser: %v", err)
	}
	if count != 1 {
		t.Errorf("%d active tokens, want 1 (one live, one revoked, one expired)", count)
	}
}

// --- read-only enforcement ----------------------------------------------------------------

// Layer 1: the type has no write path. Asserted by reflection over its method set rather than
// by reading the file, so a method added later is caught by a failing test instead of by
// someone noticing.
//
// This is the test the task asks for: it demonstrates the absence of a write path, and it fails
// the moment one is added.
func TestRepositoryExposesNoWriteMethods(t *testing.T) {
	repositoryType := reflect.TypeOf(&Repository{})

	// Every legitimate read method, named explicitly. A new method must be added here
	// deliberately, which is the point: the reviewer of that change has to state that it reads.
	readMethods := map[string]bool{
		"UserByID":                  true,
		"UserByEmail":               true,
		"DeviceByID":                true,
		"DeviceByPublicKey":         true,
		"DevicesByUser":             true,
		"RefreshTokenByHash":        true,
		"ActiveRefreshTokensByUser": true,
		// Reads `public."Machine"`, which is not in the identity group at all -- see the method
		// for why the second half of `POST /auth/verify`'s principal lookup lives here.
		"MachineIDByPublicKey": true,
		// #871's startup report: keys held by both a device and a machine.
		"PrincipalKeyOverlaps": true,
		// #880's startup report: accounts sharing an address up to case.
		"EmailCaseCollisions": true,
	}

	forbiddenPrefixes := []string{
		"Insert", "Create", "Update", "Delete", "Upsert", "Save", "Set", "Write",
		"Revoke", "Exec", "Begin", "Tx", "Rotate", "Consume", "Mark",
	}

	for i := 0; i < repositoryType.NumMethod(); i++ {
		name := repositoryType.Method(i).Name
		if !readMethods[name] {
			t.Errorf("Repository has an undeclared exported method %q. This package is "+
				"read-only for the whole of spec 3 slice A: the relay holds the writer "+
				"generation for the identity group, so a write from here would be a second "+
				"writer. If %q reads, add it to readMethods; if it writes, it does not belong "+
				"in this package.", name, name)
			continue
		}
		for _, prefix := range forbiddenPrefixes {
			if strings.HasPrefix(name, prefix) {
				t.Errorf("method %q looks like a write (prefix %q)", name, prefix)
			}
		}
	}

	// And the pool is not reachable, so a caller cannot borrow it to write.
	for i := 0; i < repositoryType.NumMethod(); i++ {
		method := repositoryType.Method(i)
		for out := 0; out < method.Type.NumOut(); out++ {
			if method.Type.Out(out).String() == "*sql.DB" {
				t.Errorf("method %q hands out the *sql.DB, so a caller can write through it", method.Name)
			}
		}
	}
}

// Layer 2: the server refuses a write on this pool even if layer 1 were breached. Proven by
// attempting the writes directly on the very pool the Repository holds, which is the only way
// to demonstrate the guarantee is the pool's and not the Go code's.
func TestTheRepositorysPoolIsReadOnlyAtTheServer(t *testing.T) {
	repo, _, _, ctx := newRepository(t, "repo_readonly")

	// Reach the pool the way only a test in the same package can, to attack it directly.
	pool := repo.reader

	var readOnly string
	if err := pool.QueryRowContext(ctx, `SHOW default_transaction_read_only`).Scan(&readOnly); err != nil {
		t.Fatalf("SHOW default_transaction_read_only: %v", err)
	}
	if readOnly != "on" {
		t.Fatalf("the repository's pool has default_transaction_read_only=%q, want \"on\"; "+
			"layer 2 of the read-only guarantee is absent", readOnly)
	}

	for _, tc := range []struct{ name, statement string }{
		{"insert a user", `INSERT INTO public."User" ("id", "displayName") VALUES ('x', 'X')`},
		{"update a user", `UPDATE public."User" SET "isAdmin" = true`},
		{"delete a device", `DELETE FROM public."Device"`},
		{"revoke a token", `UPDATE public."RefreshToken" SET "revokedAt" = now()`},
		{"add a column", `ALTER TABLE public."User" ADD COLUMN "sneaky" TEXT`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := pool.ExecContext(ctx, tc.statement); err == nil {
				t.Errorf("the pool executed %q; Postgres must refuse every write on this "+
					"session, because the relay still holds the identity writer generation",
					tc.statement)
			}
		})
	}
}

// An explicit transaction is the obvious way around a per-statement guard, so it is checked
// too: `default_transaction_read_only` applies to explicit transactions as well.
func TestWritesInAnExplicitTransactionAreAlsoRefused(t *testing.T) {
	repo, _, _, ctx := newRepository(t, "repo_readonly_tx")

	tx, err := repo.reader.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "displayName") VALUES ('tx', 'TX')`); err == nil {
		t.Error("an INSERT inside an explicit transaction on the read-only pool succeeded")
	}
}

// The second half of `POST /auth/verify`'s principal lookup: a public key that is no device's
// may still be a machine's, and answering 401 for it would log out every uplink at the cutover.
func TestMachineIDByPublicKeyResolvesTheOtherPrincipalSpace(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "machine_by_public_key")
	dbtest.CreateIdentityTables(t, dsn)
	// `Machine` references `User` and `Workspace`, so both fixtures are needed before it.
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	repo := NewRepository(database.Reader)

	dbtest.SeedUser(t, dsn, "owner-1", "Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, dsn, "ws-1", "Workspace")
	dbtest.SeedMachine(t, dsn, "machine-1", "machine-public-key", "build box", "owner-1", "ws-1")

	id, err := repo.MachineIDByPublicKey(ctx, "machine-public-key")
	if err != nil {
		t.Fatalf("MachineIDByPublicKey: %v", err)
	}
	if id != "machine-1" {
		t.Errorf("resolved %q, want \"machine-1\"", id)
	}
	if _, err := repo.MachineIDByPublicKey(ctx, "no-such-key"); !errors.Is(err, ErrNotFound) {
		t.Errorf("an unknown key returned %v, want ErrNotFound", err)
	}
	// The error must not quote the key: it is a credential-shaped value from a request body.
	_, err = repo.MachineIDByPublicKey(ctx, "secret-looking-key")
	if err != nil && strings.Contains(err.Error(), "secret-looking-key") {
		t.Errorf("the error quotes the public key it was given: %v", err)
	}
}

// NewRepository must not silently accept a nil pool and fail later on first use.
func TestNewRepositoryRejectsANilPool(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Error("NewRepository(nil) did not panic; the failure would surface on the first query instead")
		}
	}()
	NewRepository(nil)
}
