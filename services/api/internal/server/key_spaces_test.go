package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
)

// #871: a machine's public key is not a secret, so no account may register it as a device -- or
// the machine's own signature would authenticate as that account and the machine could never get
// a machine token again.
func TestAMachinesKeyCannotBeRegisteredAsADevice(t *testing.T) {
	h := newAccountHarness(t, "acct_machine_key_as_device", harnessOptions{})
	attacker := h.registerAndLogin(t, "attacker@example.com")
	machinePublic, machineSign := testKeyPair(t)
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedMachine(t, h.dsn, "m-1", machinePublic, "box", "u-owner", "w-1")

	register := h.post(t, "/auth/devices", attacker.Token, map[string]any{
		"publicKey": machinePublic, "kind": "desktop", "name": "not really",
	})
	if register.Code != http.StatusConflict {
		t.Errorf("registering a machine's key as a device answered %d, want 409: %s", register.Code, register.Body.String())
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."Device" WHERE "publicKey" = $1`, machinePublic); n != 0 {
		t.Errorf("a device row now holds the machine's key")
	}
	principal := decode[struct {
		Principal principalResponse `json:"principal"`
	}](t, h.verifyResponse(t, machinePublic, machineSign), http.StatusOK).Principal
	if principal.Kind != "machine" || principal.ID != "m-1" {
		t.Errorf("the machine's signature now authenticates as %+v, want machine m-1", principal)
	}
}

// The device flow binds a key too, at the poll. It must refuse a machine's key the same way.
func TestTheDeviceFlowCannotBindAMachinesKey(t *testing.T) {
	h := newAccountHarness(t, "acct_machine_key_device_flow", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-attacker", "Attacker", "attacker@example.com")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedMachine(t, h.dsn, "m-1", "machine-key-in-a-device-flow", "box", "u-owner", "w-1")
	request := seedRequest(t, h, requestSpec{
		status: "approved", userID: "u-attacker", publicKey: "machine-key-in-a-device-flow",
		expiresAt: time.Now().Add(10 * time.Minute),
	})

	got := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": request.deviceCode})
	if got.Code != http.StatusConflict {
		t.Errorf("polling a device flow for a machine's key answered %d, want 409: %s", got.Code, got.Body.String())
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."Device" WHERE "publicKey" = 'machine-key-in-a-device-flow'`); n != 0 {
		t.Errorf("the device flow bound a machine's key to an account")
	}
}

// And the other direction: a device's key cannot be enrolled as a machine.
func TestADevicesKeyCannotBeEnrolledAsAMachine(t *testing.T) {
	h := newOrgHarness(t, "org_device_key_as_machine", orgHarnessOptions{})
	dbtest.SeedDevice(t, h.dsn, "d-victim", "u_stranger", "device-key-of-a-victim", "desktop", "laptop", false)
	dbtest.SeedAuthKey(t, h.dsn, "k-1", hashBearerToken("key-1"), "w1", "u_owner", "member", "one",
		5, 0, time.Now().Add(time.Hour), nil)

	got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		"authKey": "key-1", "publicKey": "device-key-of-a-victim", "name": "box",
	})
	if got.Code != http.StatusConflict {
		t.Errorf("enrolling a device's key as a machine answered %d, want 409: %s", got.Code, got.Body.String())
	}
	if n := h.scalar(t, `SELECT count(*) FROM public."Machine" WHERE "publicKey" = 'device-key-of-a-victim'`); n != 0 {
		t.Errorf("a machine row now holds a device's key")
	}
}

// The guard is structural: an insert that no route checks -- here a raw one, standing in for a
// write path added later -- meets the trigger, in both directions.
func TestTheDatabaseRefusesAKeyInBothTables(t *testing.T) {
	h := newAccountHarness(t, "acct_key_trigger", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "shared-key-a", "cli", "laptop", false)
	dbtest.SeedMachine(t, h.dsn, "m-1", "shared-key-b", "box", "u-1", "w-1")

	_, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId") VALUES ('m-2', 'shared-key-a', 'x', 'u-1')`)
	assertDisjointRefusal(t, "a machine with a device's key", err)
	_, err = h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name") VALUES ('d-2', 'u-1', 'shared-key-b', 'cli', 'x')`)
	assertDisjointRefusal(t, "a device with a machine's key", err)
	_, err = h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Device" SET "publicKey" = 'shared-key-b' WHERE "id" = 'd-1'`)
	assertDisjointRefusal(t, "re-keying a device to a machine's key", err)
}

func assertDisjointRefusal(t *testing.T, what string, err error) {
	t.Helper()
	var pgErr *pgconn.PgError
	if err == nil {
		t.Errorf("%s was accepted", what)
		return
	}
	if !errors.As(err, &pgErr) || pgErr.Code != "23505" || pgErr.ConstraintName != accounts.PrincipalKeyDisjointConstraint {
		t.Errorf("%s was refused with %v, want 23505 on %s", what, err, accounts.PrincipalKeyDisjointConstraint)
	}
}

// A key already in both tables from before the migration authenticates as neither, and the
// startup report lists it.
func TestAKeyInBothTablesFromBeforeTheGuardFailsClosed(t *testing.T) {
	h := newAccountHarness(t, "acct_key_overlap", harnessOptions{})
	public, sign := testKeyPair(t)
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedUser(t, h.dsn, "u-squatter", "Squatter", "squatter@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedMachine(t, h.dsn, "m-1", public, "box", "u-owner", "w-1")
	// Written as a pre-00017 row would have been: with the trigger bypassed.
	withoutTriggers(t, h.dsn, `INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name")
		VALUES ('d-squat', 'u-squatter', '`+public+`', 'desktop', 'x')`)

	if code := h.verifyWith(t, public, sign); code != http.StatusUnauthorized {
		t.Errorf("a key held by a live device and a machine verified (%d), want 401", code)
	}
	overlaps, err := identity.NewRepository(h.database.Reader).PrincipalKeyOverlaps(h.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(overlaps) != 1 || overlaps[0].DeviceID != "d-squat" || overlaps[0].MachineID != "m-1" {
		t.Errorf("the startup report lists %+v, want the one overlap", overlaps)
	}
}

// verifyResponse runs the challenge/verify handshake and returns the verify response.
func (h *accountHarness) verifyResponse(t *testing.T, publicKey string, sign func(string) string) *httptest.ResponseRecorder {
	t.Helper()
	issued := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": publicKey}), http.StatusOK)
	return h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": issued.ChallengeID, "signature": sign(issued.Nonce),
	})
}

// withoutTriggers runs a statement with user triggers off for its session, as a row written before
// a trigger existed would have been.
func withoutTriggers(t *testing.T, dsn, statement string) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	ctx := context.Background()
	single, err := conn.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = single.Close() }()
	if _, err := single.ExecContext(ctx, `SET session_replication_role = replica`); err != nil {
		t.Fatalf("cannot bypass triggers (the test database role must be a superuser): %v", err)
	}
	if _, err := single.ExecContext(ctx, statement); err != nil {
		t.Fatalf("%s: %v", statement, err)
	}
}

// keyProofFor obtains a challenge for a key and signs it, as a client proving it holds the key.
func (h *accountHarness) keyProofFor(t *testing.T, publicKey string, sign func(string) string) map[string]string {
	t.Helper()
	issued := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": publicKey}), http.StatusOK)
	return map[string]string{"challengeId": issued.ChallengeID, "signature": sign(issued.Nonce)}
}

// #871's proof of possession on `POST /auth/devices`: a proof that is sent must prove the key
// being registered, once; and a relay that requires one refuses a registration without it.
func TestRegisteringADeviceChecksItsKeyProof(t *testing.T) {
	h := newAccountHarness(t, "acct_device_key_proof", harnessOptions{})
	logged := h.registerAndLogin(t, "prover@example.com")
	mine, _ := testKeyPair(t)
	other, otherSign := testKeyPair(t)

	register := func(publicKey string, proof any) *httptest.ResponseRecorder {
		body := map[string]any{"publicKey": publicKey, "kind": "desktop", "name": "laptop"}
		if proof != nil {
			body["proof"] = proof
		}
		return h.post(t, "/auth/devices", logged.Token, body)
	}

	wrongKey := h.keyProofFor(t, other, otherSign)
	if got := register(mine, wrongKey); got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "key proof invalid") {
		t.Errorf("a proof for another key answered %d %s, want 400 key proof invalid", got.Code, got.Body.String())
	}
	forged := h.keyProofFor(t, mine, otherSign)
	if got := register(mine, forged); got.Code != http.StatusBadRequest {
		t.Errorf("a proof signed by the wrong key answered %d, want 400", got.Code)
	}
	if got := register(mine, map[string]any{"challengeId": "", "signature": "x"}); got.Code != http.StatusBadRequest {
		t.Errorf("a malformed proof answered %d, want 400", got.Code)
	}
	if got := register(mine, nil); got.Code != http.StatusOK {
		t.Errorf("a registration without a proof, on a relay that does not require one, answered %d", got.Code)
	}

	fresh, freshSign := testKeyPair(t)
	proof := h.keyProofFor(t, fresh, freshSign)
	if got := register(fresh, proof); got.Code != http.StatusOK {
		t.Fatalf("a registration with a valid proof answered %d %s", got.Code, got.Body.String())
	}
	if got := register(fresh, proof); got.Code != http.StatusBadRequest {
		t.Errorf("a replayed proof answered %d, want 400: a challenge is single-use", got.Code)
	}
}

func TestARelayThatRequiresAKeyProofRefusesARegistrationWithout(t *testing.T) {
	h := newAccountHarness(t, "acct_device_key_proof_required", harnessOptions{requireKeyProof: true})
	logged := h.registerAndLogin(t, "strict@example.com")
	public, sign := testKeyPair(t)

	got := h.post(t, "/auth/devices", logged.Token, map[string]any{"publicKey": public, "kind": "desktop", "name": "laptop"})
	if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "key proof required") {
		t.Errorf("a registration without a proof answered %d %s, want 400 key proof required", got.Code, got.Body.String())
	}
	got = h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": public, "kind": "desktop", "name": "laptop", "proof": h.keyProofFor(t, public, sign),
	})
	if got.Code != http.StatusOK {
		t.Errorf("a registration with a valid proof answered %d %s", got.Code, got.Body.String())
	}

	start := func(body map[string]any) *httptest.ResponseRecorder {
		return h.post(t, "/auth/device/start", "", body)
	}
	cliPublic, cliSign := testKeyPair(t)
	if got := start(map[string]any{"deviceKind": "cli", "devicePublicKey": cliPublic}); got.Code != http.StatusBadRequest {
		t.Errorf("a device flow for a key with no proof answered %d, want 400", got.Code)
	}
	if got := start(map[string]any{"deviceKind": "cli", "devicePublicKey": cliPublic,
		"proof": h.keyProofFor(t, cliPublic, cliSign)}); got.Code != http.StatusOK {
		t.Errorf("a device flow with a valid proof answered %d %s", got.Code, got.Body.String())
	}
	if got := start(map[string]any{"deviceKind": "cli", "devicePublicKey": cliPublic,
		"proof": h.keyProofFor(t, public, sign)}); got.Code != http.StatusBadRequest {
		t.Errorf("a device flow proving another key answered %d, want 400", got.Code)
	}
	if got := start(map[string]any{"deviceKind": "cli", "proof": h.keyProofFor(t, cliPublic, cliSign)}); got.Code != http.StatusBadRequest {
		t.Errorf("a proof with no key answered %d, want 400", got.Code)
	}
	// A device flow with no key at all binds nothing, so it needs no proof.
	if got := start(map[string]any{"deviceKind": "cli"}); got.Code != http.StatusOK {
		t.Errorf("a keyless device flow answered %d, want 200", got.Code)
	}
}

// A pre-00017 overlap fails closed even when the device is revoked: a revoked row is no evidence of
// who holds the key, so the machine does not win by default either.
func TestAKeyInBothTablesFailsClosedEvenWhenTheDeviceIsRevoked(t *testing.T) {
	h := newAccountHarness(t, "acct_key_overlap_revoked", harnessOptions{})
	public, sign := testKeyPair(t)
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedUser(t, h.dsn, "u-squatter", "Squatter", "squatter@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedMachine(t, h.dsn, "m-1", public, "box", "u-owner", "w-1")
	withoutTriggers(t, h.dsn, `INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name", "revokedAt")
		VALUES ('d-squat', 'u-squatter', '`+public+`', 'desktop', 'x', now())`)

	if code := h.verifyWith(t, public, sign); code != http.StatusUnauthorized {
		t.Errorf("a key held by a revoked device and a machine verified (%d), want 401", code)
	}
}

// aliasOf spells a canonical base64 Ed25519 key differently, in a way encoding/base64 still decodes
// to the same key: a line break in the middle.
func aliasOf(publicKey string) string { return publicKey[:20] + "\r\n" + publicKey[20:] }

// One key, one spelling: a binding route refuses a non-canonical spelling of a key, so a device and a
// machine cannot hold the same key under two spellings that the string-comparing guard tells apart.
func TestABindingRouteRefusesANonCanonicalSpellingOfAKey(t *testing.T) {
	h := newAccountHarness(t, "acct_key_alias", harnessOptions{})
	logged := h.registerAndLogin(t, "alias@example.com")
	public, _ := testKeyPair(t)

	got := h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": aliasOf(public), "kind": "desktop", "name": "laptop",
	})
	if got.Code != http.StatusBadRequest {
		t.Errorf("registering a non-canonical spelling answered %d, want 400: %s", got.Code, got.Body.String())
	}
	got = h.post(t, "/auth/device/start", "", map[string]any{"deviceKind": "cli", "devicePublicKey": aliasOf(public)})
	if got.Code != http.StatusBadRequest {
		t.Errorf("a device flow for a non-canonical spelling answered %d, want 400: %s", got.Code, got.Body.String())
	}
	if got := h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": public, "kind": "desktop", "name": "laptop",
	}); got.Code != http.StatusOK {
		t.Errorf("the canonical spelling answered %d, want 200: %s", got.Code, got.Body.String())
	}
}

func TestMachineEnrolmentRefusesANonCanonicalSpellingOfAKey(t *testing.T) {
	h := newOrgHarness(t, "org_machine_key_alias", orgHarnessOptions{})
	dbtest.SeedAuthKey(t, h.dsn, "k-1", hashBearerToken("key-1"), "w1", "u_owner", "member", "one",
		5, 0, time.Now().Add(time.Hour), nil)
	public, _ := testKeyPair(t)

	got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		"authKey": "key-1", "publicKey": aliasOf(public), "name": "box",
	})
	if got.Code != http.StatusBadRequest {
		t.Errorf("enrolling a non-canonical spelling answered %d, want 400: %s", got.Code, got.Body.String())
	}
}

// The startup report compares decoded keys, so a legacy pair holding one key under two spellings is
// reported rather than hidden by the string comparison the trigger (and every index) makes.
func TestTheOverlapReportSeesTwoSpellingsOfOneKey(t *testing.T) {
	h := newAccountHarness(t, "acct_key_overlap_alias", harnessOptions{})
	public, _ := testKeyPair(t)
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedMachine(t, h.dsn, "m-1", public, "box", "u-owner", "w-1")
	dbtest.SeedDevice(t, h.dsn, "d-alias", "u-owner", aliasOf(public), "desktop", "x", false)
	dbtest.SeedDevice(t, h.dsn, "d-other", "u-owner", "not-a-key", "desktop", "y", false)

	overlaps, err := identity.NewRepository(h.database.Reader).PrincipalKeyOverlaps(h.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(overlaps) != 1 || overlaps[0].DeviceID != "d-alias" || overlaps[0].MachineID != "m-1" || !overlaps[0].Aliased {
		t.Errorf("the startup report lists %+v, want d-alias/m-1 only, marked aliased", overlaps)
	}
}

// And /auth/verify refuses the alias, so of a legacy pair holding one key under two spellings only
// the canonical row authenticates: the alias is not a second principal for the same key.
func TestVerifyRefusesANonCanonicalSpellingOfAKey(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_alias", harnessOptions{})
	public, sign := testKeyPair(t)
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedMachine(t, h.dsn, "m-1", public, "box", "u-owner", "w-1")
	dbtest.SeedDevice(t, h.dsn, "d-alias", "u-owner", aliasOf(public), "desktop", "x", false)

	if code := h.verifyWith(t, aliasOf(public), sign); code != http.StatusUnauthorized {
		t.Errorf("a signature over the aliased spelling verified (%d), want 401", code)
	}
	principal := decode[struct {
		Principal principalResponse `json:"principal"`
	}](t, h.verifyResponse(t, public, sign), http.StatusOK).Principal
	if principal.Kind != "machine" || principal.ID != "m-1" {
		t.Errorf("the canonical spelling authenticates as %+v, want machine m-1", principal)
	}
}

// The advisory lock is what makes the trigger's check race-free: a machine insert of a key that an
// uncommitted device insert holds waits for it, then sees it. Without the lock it would look, see
// nothing (the device row is not committed), and commit a second owner of the key.
func TestConcurrentDeviceAndMachineInsertsOfOneKeyCannotBothCommit(t *testing.T) {
	h := newAccountHarness(t, "acct_key_race", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")

	deviceTx, err := h.database.Writer.BeginTx(h.ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = deviceTx.Rollback() }()
	if _, err := deviceTx.ExecContext(h.ctx,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name") VALUES ('d-1', 'u-1', 'raced-key', 'cli', 'x')`); err != nil {
		t.Fatal(err)
	}

	machineDone := make(chan error, 1)
	go func() {
		_, err := h.database.Writer.ExecContext(h.ctx,
			`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId") VALUES ('m-1', 'raced-key', 'x', 'u-1')`)
		machineDone <- err
	}()
	select {
	case err := <-machineDone:
		t.Fatalf("the machine insert finished (%v) while the device insert of its key was uncommitted; want it to wait", err)
	case <-time.After(300 * time.Millisecond):
	}
	if err := deviceTx.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-machineDone:
		assertDisjointRefusal(t, "a machine racing a device for one key", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the machine insert never finished")
	}
}

// And the lock only works where each statement sees what committed before it, so the trigger refuses
// a snapshot-per-transaction level rather than let a future caller reopen the race silently.
func TestTheKeySpaceTriggerRefusesRepeatableRead(t *testing.T) {
	h := newAccountHarness(t, "acct_key_isolation", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")

	tx, err := h.database.Writer.BeginTx(h.ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	_, err = tx.ExecContext(h.ctx,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name") VALUES ('d-1', 'u-1', 'rr-key', 'cli', 'x')`)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "0A000" {
		t.Errorf("a device insert under REPEATABLE READ answered %v, want 0A000", err)
	}
}
