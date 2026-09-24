package server

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

func (h *accountHarness) rowsWhere(t *testing.T, query string, args ...any) int {
	t.Helper()
	conn, err := sql.Open("pgx", h.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	var n int
	if err := conn.QueryRowContext(context.Background(), query, args...).Scan(&n); err != nil {
		t.Fatalf("count (%s): %v", query, err)
	}
	return n
}

// TestDeletingYourAccountRemovesItAndEveryCredential: through the route, with a real registration
// and login. Afterwards the account's rows are gone, the refresh token it was issued no longer
// refreshes, and the access token it is still holding no longer authenticates -- the epoch bump,
// not the token's expiry, is what ends it.
func TestDeletingYourAccountRemovesItAndEveryCredential(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_self", harnessOptions{})
	logged := h.registerAndLogin(t, "leaving@example.com")
	if code := h.request(t, http.MethodGet, "/auth/devices", logged.Token, nil).Code; code != http.StatusOK {
		t.Fatalf("the fresh token does not authenticate (%d); the test would prove nothing", code)
	}

	recorder := h.request(t, http.MethodDelete, AccountDeletionPath, logged.Token,
		map[string]any{"password": "hunter2-Long-enough"})
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete: %d %s", recorder.Code, recorder.Body.String())
	}

	for what, query := range map[string]string{
		"the account":        `SELECT count(*) FROM public."User" WHERE "id" = $1`,
		"its refresh tokens": `SELECT count(*) FROM public."RefreshToken" WHERE "userId" = $1`,
		"its devices":        `SELECT count(*) FROM public."Device" WHERE "userId" = $1`,
		"its verifications":  `SELECT count(*) FROM public."EmailVerification" WHERE "userId" = $1`,
		"its root wraps":     `SELECT count(*) FROM public."UserRootWrap" WHERE "userId" = $1`,
		"its recovery wraps": `SELECT count(*) FROM public."UserRecoveryWrap" WHERE "userId" = $1`,
		"its memberships":    `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = $1`,
	} {
		if n := h.rowsWhere(t, query, logged.UserID); n != 0 {
			t.Errorf("%s: %d row(s) survived", what, n)
		}
	}
	// Nothing to tell anyone: this account shared nothing.
	if got := h.events.taken(); len(got) != 0 {
		t.Errorf("a deletion that touched nobody else fanned out %v", got)
	}
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": logged.RefreshToken}).Code; code != http.StatusUnauthorized {
		t.Errorf("the deleted account's refresh token answered %d, want 401", code)
	}
	if code := h.request(t, http.MethodGet, "/auth/devices", logged.Token, nil).Code; code != http.StatusUnauthorized {
		t.Errorf("the deleted account's access token still authenticates (%d); the epoch was not bumped", code)
	}
	if code := h.post(t, "/auth/login", "", map[string]any{
		"email": "leaving@example.com", "password": "hunter2-Long-enough",
	}).Code; code != http.StatusUnauthorized {
		t.Errorf("the deleted account can still log in (%d)", code)
	}
	// The address is free again: registering it is a new account, not a resurrection.
	if code := h.post(t, "/auth/register", "", map[string]any{
		"email": "leaving@example.com", "password": "another-Long-passphrase", "displayName": "New",
	}).Code; code != http.StatusOK {
		t.Errorf("the deleted account's address cannot be registered again (%d)", code)
	}
}

// TestDeletionNeedsThePassword: a bearer token alone -- which a leaked log or a compromised
// machine can hand to someone else -- cannot destroy an account that has a password. The refusal
// is 403, not 401, so a client keeps its (valid) token.
func TestDeletionNeedsThePassword(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_password", harnessOptions{})
	logged := h.registerAndLogin(t, "careful@example.com")
	for name, tc := range map[string]struct {
		body any
		want string
	}{
		"no body":        {nil, "password required"},
		"no password":    {map[string]any{}, "password required"},
		"wrong password": {map[string]any{"password": "not-the-password"}, "password incorrect"},
	} {
		recorder := h.request(t, http.MethodDelete, AccountDeletionPath, logged.Token, tc.body)
		if recorder.Code != http.StatusForbidden || !strings.Contains(recorder.Body.String(), tc.want) {
			t.Errorf("%s: %d %s, want 403 %q", name, recorder.Code, recorder.Body.String(), tc.want)
		}
	}
	if code := h.request(t, http.MethodDelete, AccountDeletionPath, logged.Token, map[string]any{"password": 123}).Code; code != http.StatusBadRequest {
		t.Errorf("a non-string password: %d, want 400", code)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, logged.UserID); n != 1 {
		t.Fatalf("a refused deletion deleted the account")
	}
}

// TestASoleOwnerIsToldWhichWorkspacesBlockTheDeletion: the 409 names them, so the refusal is
// something the person can act on.
func TestASoleOwnerIsToldWhichWorkspacesBlockTheDeletion(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_sole_owner", harnessOptions{})
	logged := h.registerAndLogin(t, "owner@example.com")
	dbtest.SeedUser(t, h.dsn, "u-colleague", "Colleague", "colleague@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-team", "Team")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-team", logged.UserID, "owner")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-team", "u-colleague", "member")

	recorder := h.request(t, http.MethodDelete, AccountDeletionPath, logged.Token,
		map[string]any{"password": "hunter2-Long-enough"})
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status %d %s, want 409", recorder.Code, recorder.Body.String())
	}
	body := decode[struct {
		Workspaces []struct{ ID, Name string } `json:"workspaces"`
	}](t, recorder, http.StatusConflict)
	if len(body.Workspaces) != 1 || body.Workspaces[0].ID != "w-team" || body.Workspaces[0].Name != "Team" {
		t.Fatalf("the refusal names %+v, want w-team/Team", body.Workspaces)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, logged.UserID); n != 1 {
		t.Fatalf("a refused deletion deleted the account")
	}
	if got := h.events.taken(); len(got) != 0 {
		t.Fatalf("a refused deletion fanned out %v", got)
	}
}

// TestADeletionTellsTheDaemonsAndTheWorkspaceItLeft: a member of a shared workspace, with a share
// on another person's machine. After the deletion that machine's daemon is told the account's
// share is revoked, and the workspace's remaining members that the membership changed -- what
// removing a member sends, so no daemon keeps a deleted account in its share list.
func TestADeletionTellsTheDaemonsAndTheWorkspaceItLeft(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_notices", harnessOptions{})
	logged := h.registerAndLogin(t, "member@example.com")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-team", "Team")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-team", "u-owner", "owner")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-team", logged.UserID, "member")
	dbtest.SeedMachine(t, h.dsn, "m-team", "pk-team", "team box", "u-owner", "w-team")
	dbtest.SeedMachine(t, h.dsn, "m-personal", "pk-personal", "owner's laptop", "u-owner", "")
	dbtest.SeedShare(t, h.dsn, "m-personal", logged.UserID, "viewer")

	if code := h.request(t, http.MethodDelete, AccountDeletionPath, logged.Token,
		map[string]any{"password": "hunter2-Long-enough"}).Code; code != http.StatusOK {
		t.Fatalf("delete: %d", code)
	}
	got := strings.Join(h.events.taken(), "\n")
	for _, want := range []string{
		"org:member.changed:w-team:u-owner",
		"share.revoked:m-personal:" + logged.UserID,
		"share.revoked:m-team:" + logged.UserID,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("the fan-out is missing %q; got:\n%s", want, got)
		}
	}
}

// TestAnAdministratorIsDeletedByAnOperatorNotByAToken: a bootstrap admin signs in by key and has
// no password, so a token would be the whole proof -- and deleting the last admin is not
// something a leaked token should be able to do.
func TestAnAdministratorIsDeletedByAnOperatorNotByAToken(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_admin", harnessOptions{})
	adminID := dbtest.SeedUser(t, h.dsn, "u-admin", "Admin", "admin@example.com")
	if _, err := h.database.Writer.ExecContext(h.ctx, `UPDATE public."User" SET "isAdmin" = true WHERE "id" = $1`, adminID); err != nil {
		t.Fatal(err)
	}
	recorder := h.request(t, http.MethodDelete, AccountDeletionPath, h.userToken(t, adminID), nil)
	if recorder.Code != http.StatusConflict || !strings.Contains(recorder.Body.String(), "operator") {
		t.Fatalf("status %d %s, want 409 naming the operator", recorder.Code, recorder.Body.String())
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, adminID); n != 1 {
		t.Fatalf("an admin was deleted by a token")
	}
}

func TestDeletionRequiresAUserToken(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_anon", harnessOptions{})
	if code := h.request(t, http.MethodDelete, AccountDeletionPath, "", nil).Code; code != http.StatusUnauthorized {
		t.Fatalf("an anonymous deletion answered %d, want 401", code)
	}
}

func TestDeletionIsNotServedWithoutAWriter(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_501", harnessOptions{writesUnconfigured: true})
	token := h.userToken(t, dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com"))
	if code := h.request(t, http.MethodDelete, AccountDeletionPath, token, nil).Code; code != http.StatusNotImplemented {
		t.Fatalf("status %d, want 501", code)
	}
}
