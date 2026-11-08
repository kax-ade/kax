package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/config"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

const adminTestSchema = "api"

func TestOperatorClerkLinkIsExplicitIdempotentAndCannotBeReassigned(t *testing.T) {
	dsn, env := adminDatabase(t, "admin_clerk_link")
	for range 2 {
		if _, err := admin(t, env, "link-clerk", "-issuer", "https://clerk.alayalab.ai/", "-subject", "user_verified", "fine@example.com"); err != nil {
			t.Fatal(err)
		}
	}
	if got := scalar(t, dsn, `SELECT count(*) FROM public."ClerkIdentity" WHERE issuer='https://clerk.alayalab.ai' AND subject='user_verified' AND "userId"='u-fine'`); got != 1 {
		t.Fatalf("wrong link count: %d", got)
	}
	for _, args := range [][]string{
		{"link-clerk", "-issuer", "https://clerk.alayalab.ai", "-subject", "user_verified", "u-spam"},
		{"link-clerk", "-issuer", "https://clerk.alayalab.ai", "-subject", "another-user", "u-fine"},
		{"link-clerk", "-subject", "user_verified", "u-fine"},
		{"link-clerk", "-issuer", "https://clerk.alayalab.ai", "u-fine"},
	} {
		if _, err := admin(t, env, args...); err == nil {
			t.Fatalf("invalid link accepted: %v", args)
		}
	}
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(context.Background(), `DELETE FROM api.goose_db_version WHERE version_id >= 23`); err != nil {
		t.Fatal(err)
	}
	if _, err := admin(t, env, "link-clerk", "-issuer", "https://clerk.alayalab.ai", "-subject", "user_new", "u-spam"); err == nil || !strings.Contains(err.Error(), "needs 23") {
		t.Fatalf("old schema not refused: %v", err)
	}
}

// adminDatabase is a migrated database with two accounts, and the environment the subcommand
// reads -- only DATABASE_URL and CADRE_API_DB_SCHEMA, deliberately no signing key.
func adminDatabase(t *testing.T, name string) (string, config.Env) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: adminTestSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	_ = database.Close()
	dbtest.SeedUser(t, dsn, "u-spam", "Spammer", "spam@example.com")
	dbtest.SeedUser(t, dsn, "u-fine", "Fine", "fine@example.com")
	dbtest.SeedDevice(t, dsn, "d-spam", "u-spam", "pk-spam", "cli", "bot", false)
	dbtest.SeedMachine(t, dsn, "m-spam", "pk-m-spam", "bot box", "u-spam", "")
	env := map[string]string{config.EnvDatabaseURL: dsn, config.EnvDatabaseSchema: adminTestSchema}
	return dsn, func(name string) string { return env[name] }
}

func admin(t *testing.T, env config.Env, args ...string) (string, error) {
	t.Helper()
	var out bytes.Buffer
	err := runAdmin(args, env, &out)
	return out.String(), err
}

func scalar(t *testing.T, dsn, query string, args ...any) int {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	var n int
	if err := conn.QueryRowContext(context.Background(), query, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return n
}

// TestAnOperatorCanSuspendAndDeleteWithoutSQL is #747's acceptance item: list who signed up, stop
// one, see it stopped, lift it, and delete it -- one command each, by email or id.
func TestAnOperatorCanSuspendAndDeleteWithoutSQL(t *testing.T) {
	dsn, env := adminDatabase(t, "admin_cli")

	out, err := admin(t, env, "signups")
	if err != nil {
		t.Fatalf("signups: %v", err)
	}
	for _, want := range []string{"spam@example.com", "fine@example.com", "2 account(s)"} {
		if !strings.Contains(out, want) {
			t.Errorf("signups does not show %q:\n%s", want, out)
		}
	}

	if _, err := admin(t, env, "suspend", "-reason", "spam wave", "spam@example.com"); err != nil {
		t.Fatalf("suspend: %v", err)
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM api.account_suspension WHERE user_id = 'u-spam' AND reason = 'spam wave'`); n != 1 {
		t.Fatalf("no suspension row")
	}
	for _, principal := range [][2]string{{"user", "u-spam"}, {"device", "d-spam"}, {"machine", "m-spam"}} {
		if n := scalar(t, dsn, `SELECT count(*) FROM api.authorization_epoch WHERE principal_kind = $1 AND principal_id = $2`,
			principal[0], principal[1]); n != 1 {
			t.Errorf("suspend did not revoke %s %s", principal[0], principal[1])
		}
	}
	// Suspending again without a reason keeps the recorded one: re-revoking must not erase evidence.
	if _, err := admin(t, env, "suspend", "u-spam"); err != nil {
		t.Fatalf("re-suspend: %v", err)
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM api.account_suspension WHERE user_id = 'u-spam' AND reason = 'spam wave'`); n != 1 {
		t.Fatalf("re-suspending without -reason erased the recorded reason")
	}
	out, _ = admin(t, env, "signups", "-json")
	if !strings.Contains(out, `"suspended": true`) || !strings.Contains(out, `"suspendReason": "spam wave"`) {
		t.Errorf("signups -json does not show the suspension:\n%s", out)
	}

	out, err = admin(t, env, "unsuspend", "u-spam")
	if err != nil || !strings.Contains(out, "unsuspended") {
		t.Fatalf("unsuspend: %v %s", err, out)
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM api.account_suspension`); n != 0 {
		t.Fatalf("unsuspend left the row")
	}

	if _, err := admin(t, env, "delete", "spam@example.com"); err == nil || !strings.Contains(err.Error(), "-yes") {
		t.Fatalf("delete without -yes: %v, want a refusal naming -yes", err)
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM public."User" WHERE "id" = 'u-spam'`); n != 1 {
		t.Fatalf("delete without -yes deleted the account")
	}
	if out, err := admin(t, env, "delete", "-yes", "spam@example.com"); err != nil || !strings.Contains(out, "deleted u-spam") {
		t.Fatalf("delete -yes: %v %s", err, out)
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM public."User" WHERE "id" = 'u-spam'`); n != 0 {
		t.Fatalf("the account survived delete -yes")
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM public."User" WHERE "id" = 'u-fine'`); n != 1 {
		t.Fatalf("deleting one account removed another")
	}
}

func TestTheAdminCommandRefusesWhatItCannotDo(t *testing.T) {
	_, env := adminDatabase(t, "admin_cli_refusals")
	for name, args := range map[string][]string{
		"no command":       {},
		"unknown command":  {"ban"},
		"no account":       {"suspend"},
		"two accounts":     {"suspend", "a@example.com", "b@example.com"},
		"unknown account":  {"suspend", "nobody@example.com"},
		"a zero limit":     {"signups", "-limit", "0"},
		"a negative since": {"signups", "-since", "-1h"},
		"a flag after":     {"delete", "spam@example.com", "-yes"},
		"another's flag":   {"suspend", "-yes", "spam@example.com"},
	} {
		if _, err := admin(t, env, args...); err == nil {
			t.Errorf("%s (%v) was accepted", name, args)
		}
	}
	if err := runAdmin([]string{"signups"}, func(string) string { return "" }, &bytes.Buffer{}); err == nil ||
		!strings.Contains(err.Error(), config.EnvDatabaseURL) {
		t.Errorf("no DATABASE_URL: %v, want a refusal naming it", err)
	}
}

// TestAnOperatorDeletionTellsTheRelay: `admin delete` sends the same notices the route does, over
// the org bus, and waits for them -- a CLI that exited with them still queued would leave the
// daemons of the machines the account could reach holding it in their share lists.
func TestAnOperatorDeletionTellsTheRelay(t *testing.T) {
	redisURL := strings.TrimSpace(os.Getenv(config.EnvRedisURL))
	if redisURL == "" {
		t.Skip(config.EnvRedisURL + " is not set, so the org-bus half of admin delete is not exercised. " +
			"Set it to a Redis this test may write to; it uses a fresh random prefix.")
	}
	dsn, baseEnv := adminDatabase(t, "admin_cli_notices")
	random := make([]byte, 6)
	_, _ = rand.Read(random)
	prefix := "cadre-test-admin-" + hex.EncodeToString(random) + ":"
	env := func(name string) string {
		switch name {
		case config.EnvRedisURL:
			return redisURL
		case config.EnvRedisPrefix:
			return prefix
		}
		return baseEnv(name)
	}
	dbtest.SeedWorkspace(t, dsn, "w-team", "Team")
	dbtest.SeedWorkspaceMember(t, dsn, "w-team", "u-fine", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w-team", "u-spam", "member")
	dbtest.SeedMachine(t, dsn, "m-team", "pk-team", "team box", "u-fine", "w-team")

	listener, err := relay.NewRedis(context.Background(), relay.RedisConfig{URL: redisURL, Prefix: prefix, NodeID: "test-listener"})
	if err != nil {
		t.Fatalf("redis: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	received := make(chan relay.OrgMessage, 8)
	ready := make(chan struct{})
	go func() {
		_ = listener.SubscribeOrg(ctx, func(message relay.OrgMessage) { received <- message }, func() { close(ready) })
	}()
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		t.Fatal("the test subscriber never became ready")
	}

	// A suspension cuts what does not pass through the relay: the machine's daemon is told the
	// account's share is revoked.
	if out, err := admin(t, env, "suspend", "u-spam"); err != nil || !strings.Contains(out, "sent 1 notice(s)") {
		t.Fatalf("suspend: %v\n%s", err, out)
	}
	select {
	case message := <-received:
		if message.Kind != relay.OrgKindShareRevoked || message.Revoked == nil ||
			message.Revoked.MachineID != "m-team" || message.Revoked.UserID != "u-spam" {
			t.Fatalf("suspend published %+v, want share.revoked m-team/u-spam", message)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("suspend published nothing on the org bus")
	}

	out, err := admin(t, env, "delete", "-yes", "u-spam")
	if err != nil || !strings.Contains(out, "sent 2 notice(s)") {
		t.Fatalf("delete: %v\n%s", err, out)
	}
	kinds := map[string]bool{}
	for len(kinds) < 2 {
		select {
		case message := <-received:
			kinds[message.Kind] = true
		case <-time.After(5 * time.Second):
			t.Fatalf("only %v arrived on the org bus, want an org event and a share revocation", kinds)
		}
	}
	if !kinds[relay.OrgKindOrg] || !kinds[relay.OrgKindShareRevoked] {
		t.Fatalf("kinds %v, want %q and %q", kinds, relay.OrgKindOrg, relay.OrgKindShareRevoked)
	}
}

// Without a bus the deletion still happens, and the operator is told the daemons were not.
func TestAnOperatorDeletionWithoutABusSaysSo(t *testing.T) {
	dsn, env := adminDatabase(t, "admin_cli_no_bus")
	dbtest.SeedWorkspace(t, dsn, "w-team", "Team")
	dbtest.SeedWorkspaceMember(t, dsn, "w-team", "u-fine", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w-team", "u-spam", "member")
	out, err := admin(t, env, "delete", "-yes", "u-spam")
	if err == nil || !strings.Contains(err.Error(), "were not sent") || adminExitCode(err) != exitPartial {
		t.Fatalf("delete without a bus: %v (exit %d)\n%s, want exit %d naming the unsent notices", err, adminExitCode(err), out, exitPartial)
	}
	if !strings.Contains(out, "deleted u-spam") {
		t.Fatalf("the deletion itself did not happen:\n%s", out)
	}
}

// TestAnOperatorCanBringAnAccountBackUnderItsMachineQuota: the remedy the quota's refusal points at
// -- list the account's machines, remove one -- without SQL.
func TestAnOperatorCanBringAnAccountBackUnderItsMachineQuota(t *testing.T) {
	dsn, env := adminDatabase(t, "admin_cli_machines")
	dbtest.SeedSession(t, dsn, "s-spam", "m-spam", "")
	dbtest.SeedShare(t, dsn, "m-spam", "u-fine", "viewer")

	out, err := admin(t, env, "machines", "spam@example.com")
	if err != nil || !strings.Contains(out, "m-spam") || !strings.Contains(out, "1 machine(s)") {
		t.Fatalf("machines: %v\n%s", err, out)
	}
	if _, err := admin(t, env, "remove-machine", "m-spam"); err == nil || !strings.Contains(err.Error(), "-yes") {
		t.Fatalf("remove-machine without -yes: %v", err)
	}
	if _, err := admin(t, env, "remove-machine", "-yes", "m-nope"); err == nil || !strings.Contains(err.Error(), "no machine") {
		t.Fatalf("remove-machine of an unknown id: %v", err)
	}
	if out, err := admin(t, env, "remove-machine", "-yes", "m-spam"); err != nil || !strings.Contains(out, "removed machine m-spam") {
		t.Fatalf("remove-machine: %v\n%s", err, out)
	}
	for what, query := range map[string]string{
		"the machine": `SELECT count(*) FROM public."Machine" WHERE "id" = 'm-spam'`,
		"its session": `SELECT count(*) FROM public."Session" WHERE "machineId" = 'm-spam'`,
		"its share":   `SELECT count(*) FROM public."Share" WHERE "machineId" = 'm-spam'`,
	} {
		if n := scalar(t, dsn, query); n != 0 {
			t.Errorf("%s survived remove-machine", what)
		}
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM api.authorization_epoch WHERE principal_kind = 'machine' AND principal_id = 'm-spam'`); n != 1 {
		t.Errorf("remove-machine did not revoke the machine's token")
	}
	if n := scalar(t, dsn, `SELECT count(*) FROM public."User" WHERE "id" = 'u-spam'`); n != 1 {
		t.Errorf("removing a machine removed its owner")
	}
}
