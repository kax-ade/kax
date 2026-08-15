package accounts

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

/*
`CADRE_BOOTSTRAP_ADMIN_PUBKEY` on this side of the cutover.

The three states the boot path can be in, which are the same three `bootstrap-admin.test.ts`
covers on the relay's side of the same fence:

	holds the generation      -> seeds
	does not hold it          -> BootstrapNotWriter, no error, nothing written
	no write path configured  -> BootstrapNotWriter, no error, and no transaction opened at all

plus the two that are properties of the write rather than of the gate: an account already exists,
and two processes racing to create the first one.
*/

// bootstrapKey is a plausible base64 ed25519 public key. Its content is irrelevant here -- the
// column is TEXT and the shape is config's problem -- but a realistic one keeps the fixtures
// readable next to the relay's.
const bootstrapKey = "qq6l+wKfKrPRZPAaMh7q4ImTVNsUx1i4YuKSNPB0Uw4="

// adminRow is what a caller can observe about the seeded account, read on a plain connection so
// the assertions do not depend on the write path being correct.
type adminRow struct {
	id          string
	displayName string
	isAdmin     bool
	email       sql.NullString
	password    sql.NullString
	deviceKind  string
	deviceName  string
}

func readAdmin(t *testing.T, dsn, publicKey string) (adminRow, bool) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open a verification connection: %v", err)
	}
	defer func() { _ = conn.Close() }()

	var row adminRow
	err = conn.QueryRowContext(context.Background(),
		`SELECT u."id", u."displayName", u."isAdmin", u."email", u."passwordHash", d."kind", d."name"
		   FROM public."Device" d JOIN public."User" u ON u."id" = d."userId"
		  WHERE d."publicKey" = $1`, publicKey).
		Scan(&row.id, &row.displayName, &row.isAdmin, &row.email, &row.password, &row.deviceKind, &row.deviceName)
	if errors.Is(err, sql.ErrNoRows) {
		return adminRow{}, false
	}
	if err != nil {
		t.Fatalf("read the bootstrapped admin: %v", err)
	}
	return row, true
}

func countUsers(t *testing.T, dsn string) int {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open a verification connection: %v", err)
	}
	defer func() { _ = conn.Close() }()
	var users int
	if err := conn.QueryRowContext(context.Background(), `SELECT count(*) FROM public."User"`).Scan(&users); err != nil {
		t.Fatalf("count users: %v", err)
	}
	return users
}

// The case the capability exists for: after the bump, `cadre-api` is the service that may create
// the first admin, and it does -- with the relay's own row shape.
func TestBootstrapSeedsTheFirstAdminWhenThisServiceHoldsTheGeneration(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "boot_seed")

	outcome, userID, err := BootstrapFirstAdmin(ctx, writer, bootstrapKey, "admin")
	if err != nil {
		t.Fatalf("BootstrapFirstAdmin: %v", err)
	}
	if outcome != BootstrapSeeded {
		t.Fatalf("outcome %q, want %q", outcome, BootstrapSeeded)
	}
	if userID == "" {
		t.Fatal("a seeded bootstrap must report the id it created")
	}

	row, found := readAdmin(t, dsn, bootstrapKey)
	if !found {
		t.Fatal("no device holds the bootstrap key, so nothing was enrolled")
	}
	if row.id != userID {
		t.Errorf("the device belongs to user %q, want the reported %q", row.id, userID)
	}
	if !row.isAdmin {
		t.Error("the bootstrapped account is not an admin, which is the whole point of the seed")
	}
	if row.displayName != "admin" {
		t.Errorf("displayName %q, want %q", row.displayName, "admin")
	}
	// The relay's row: key-only, so there is nothing to log in with but the signature.
	if row.email.Valid || row.password.Valid {
		t.Errorf("the bootstrap admin carries email=%v passwordHash=%v; the relay's row has neither",
			row.email, row.password)
	}
	if row.deviceKind != "desktop" || row.deviceName != "legacy" {
		t.Errorf("device is (%q, %q), want (%q, %q) -- the relay hard-codes both and a divergence "+
			"gives the two services different rows for one flow",
			row.deviceKind, row.deviceName, "desktop", "legacy")
	}
}

// The pre-cutover state, and the one every deployment is in today: the relay holds the
// generation, so this service writes nothing -- and says so rather than failing.
func TestBootstrapWritesNothingWhileTheRelayHoldsTheGeneration(t *testing.T) {
	writer, _, _, dsn, ctx := newWriter(t, "boot_refused", 2)

	outcome, userID, err := BootstrapFirstAdmin(ctx, writer, bootstrapKey, "admin")
	if err != nil {
		t.Fatalf("a refused bootstrap must not be an error, and it is: %v", err)
	}
	if outcome != BootstrapNotWriter {
		t.Fatalf("outcome %q, want %q", outcome, BootstrapNotWriter)
	}
	if userID != "" {
		t.Errorf("a refused bootstrap reported user %q; it wrote nothing and must claim nothing", userID)
	}
	if users := countUsers(t, dsn); users != 0 {
		t.Errorf("%d users exist after a refused bootstrap, want 0", users)
	}
}

// No `CADRE_API_IDENTITY_WRITER_GENERATION` at all, which is what a deployment that has not been
// configured for the cutover looks like. Same answer, and no transaction is opened.
func TestBootstrapIsANoOpWithNoWriterConfigured(t *testing.T) {
	outcome, userID, err := BootstrapFirstAdmin(context.Background(), nil, bootstrapKey, "admin")
	if err != nil {
		t.Fatalf("an unconfigured bootstrap must not be an error, and it is: %v", err)
	}
	if outcome != BootstrapNotWriter || userID != "" {
		t.Fatalf("outcome %q / user %q, want %q / \"\"", outcome, userID, BootstrapNotWriter)
	}
}

// The steady state: an account exists, so the seed is skipped. This is what makes it safe for
// both services to hold the variable and for either to boot first.
func TestBootstrapDoesNothingOnceAnAccountExists(t *testing.T) {
	writer, _, dsn, ctx := afterTheCutover(t, "boot_present")
	dbtest.SeedUser(t, dsn, "existing-user", "Somebody", "somebody@e.co")

	outcome, userID, err := BootstrapFirstAdmin(ctx, writer, bootstrapKey, "admin")
	if err != nil {
		t.Fatalf("BootstrapFirstAdmin: %v", err)
	}
	if outcome != BootstrapAlreadyPresent || userID != "" {
		t.Fatalf("outcome %q / user %q, want %q / \"\"", outcome, userID, BootstrapAlreadyPresent)
	}
	if users := countUsers(t, dsn); users != 1 {
		t.Errorf("%d users after a skipped bootstrap, want the 1 that was already there", users)
	}
	if _, found := readAdmin(t, dsn, bootstrapKey); found {
		t.Error("the bootstrap key was enrolled on a deployment that already had an account; the " +
			"seed must be the empty-table case only")
	}
}

// Two replicas booting at once, which is the case the relay answers with SERIALIZABLE and a retry
// loop and this answers with `Device_publicKey_key`.
//
// # The phantom is constructed, not hoped for
//
// Simply launching goroutines does not test this. Under READ COMMITTED each `count(*)` takes a
// fresh snapshot, so a slightly-late second attempt sees the first's committed row, answers
// `already present`, and the interesting path never runs -- measured: with that shape, replacing
// the device insert with `ON CONFLICT DO NOTHING` (the mutation this case exists to catch) still
// passed. So the window is held open deliberately: the winner's transaction is *pinned* after it
// has written both rows and before it commits, and the loser is started into that window. Its
// `count(*)` then genuinely sees zero.
//
// # What is being asserted
//
// Not "one of them errors". That the database ends up with **exactly one admin and exactly one
// device**, and that the loser's half-written `User` went away with its transaction. `ON CONFLICT
// DO NOTHING` on the device insert -- which `CreateDevice` uses, for a reason that does not apply
// here -- would leave an orphan admin with no device: an account nobody can authenticate as,
// occupying the slot the real admin needed.
func TestConcurrentBootstrapsLeaveExactlyOneAdmin(t *testing.T) {
	writer, database, dsn, ctx := afterTheCutover(t, "boot_race")

	written := make(chan struct{}) // the winner has inserted both rows and has not committed
	release := make(chan struct{}) // ... and may now commit
	winner := make(chan error, 1)  // its Do result
	loserOutcome := make(chan BootstrapOutcome, 1)
	loserErr := make(chan error, 1)

	go func() {
		winner <- writer.Do(ctx, func(ctx context.Context, session *Session) error {
			if _, err := session.BootstrapAdmin(ctx, bootstrapKey, "admin"); err != nil {
				return err
			}
			close(written)
			<-release
			return nil
		})
	}()

	<-written
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		outcome, _, err := BootstrapFirstAdmin(ctx, writer, bootstrapKey, "admin")
		loserOutcome <- outcome
		loserErr <- err
	}()

	// The loser is inside its transaction, has counted zero, has inserted its own `User`, and is
	// now blocked on the winner's uncommitted device row. Waiting for the *lock* rather than for a
	// duration is what keeps this from being a sleep that passes for the wrong reason.
	waitForBlockedInsert(t, database.Writer)
	close(release)

	if err := <-winner; err != nil {
		t.Fatalf("the winning bootstrap failed: %v", err)
	}
	wg.Wait()
	if err := <-loserErr; err != nil {
		t.Fatalf("the losing bootstrap must report an outcome rather than an error: %v", err)
	}
	if outcome := <-loserOutcome; outcome != BootstrapRaced {
		t.Errorf("the loser reported %q, want %q", outcome, BootstrapRaced)
	}

	if users := countUsers(t, dsn); users != 1 {
		t.Errorf("%d users after two racing bootstraps, want 1. A loser that left its `User` behind "+
			"has created an admin account with no device, which nobody can authenticate as.", users)
	}
	row, found := readAdmin(t, dsn, bootstrapKey)
	if !found {
		t.Fatal("no admin holds the bootstrap key after the race")
	}
	if !row.isAdmin {
		t.Error("the surviving account is not an admin")
	}
}

// waitForBlockedInsert waits until some backend in this database is waiting on a lock.
//
// Asked of Postgres (`pg_stat_activity.wait_event_type`) rather than inferred from a sleep: the
// test above is only meaningful if the loser really did reach the unique index while the winner
// still held it, and a timer cannot tell that from a loser that has not started yet.
func waitForBlockedInsert(t *testing.T, pool *sql.DB) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		var blocked int
		if err := pool.QueryRowContext(context.Background(),
			`SELECT count(*) FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&blocked); err != nil {
			t.Fatalf("probe pg_stat_activity: %v", err)
		}
		if blocked > 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for the second bootstrap to block on the winner's device row; the " +
		"race this test is built around did not happen, so it proves nothing")
}
