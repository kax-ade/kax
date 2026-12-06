package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// TestMultiAccountRestCheckoutIsolation is the `cadre-api` half of the #203 relay REST negative
// test: two distinct accounts on one relay (account A and account B) each own a workspace, project,
// machine, and checkout. Account A's user token must not observe account B's workspaces, projects,
// or checkouts on `GET /org`, and every direct read/write targeting account B's resources must be
// refused.
func TestMultiAccountRestCheckoutIsolation(t *testing.T) {
	h := newOrgHarness(t, "multi_account_org_isolation", orgHarnessOptions{})

	// Seed two independent accounts on the same relay (same human holding two accounts, or two
	// tenants — the relay intentionally cannot tell them apart).
	dbtest.SeedUser(t, h.dsn, "u_acct_a", "Account A", "acct-a@example.test")
	dbtest.SeedUser(t, h.dsn, "u_acct_b", "Account B", "acct-b@example.test")

	dbtest.SeedWorkspace(t, h.dsn, "ws_acct_a", "Workspace A")
	dbtest.SeedWorkspaceMember(t, h.dsn, "ws_acct_a", "u_acct_a", "owner")
	dbtest.SeedWorkspaceProject(t, h.dsn, "proj_acct_a", "ws_acct_a", "Repo A")
	dbtest.SeedMachine(t, h.dsn, "mach_acct_a", "pk-mach-a", "Box A", "u_acct_a", "ws_acct_a")
	dbtest.SeedCheckout(t, h.dsn, "chk_acct_a", "proj_acct_a", "mach_acct_a", "/work/repo-a", "dp-a")

	dbtest.SeedWorkspace(t, h.dsn, "ws_acct_b", "Workspace B")
	dbtest.SeedWorkspaceMember(t, h.dsn, "ws_acct_b", "u_acct_b", "owner")
	dbtest.SeedWorkspaceProject(t, h.dsn, "proj_acct_b", "ws_acct_b", "Repo B")
	dbtest.SeedMachine(t, h.dsn, "mach_acct_b", "pk-mach-b", "Box B", "u_acct_b", "ws_acct_b")
	dbtest.SeedCheckout(t, h.dsn, "chk_acct_b", "proj_acct_b", "mach_acct_b", "/work/repo-b", "dp-b")

	// Account A's GET /org contains A's checkout and zero bytes naming B's workspace, project,
	// machine, or checkout.
	tokA := h.token(t, "u_acct_a")
	rec := h.request(t, http.MethodGet, "/org", tokA, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /org as account A = %d %s, want 200", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, mustInclude := range []string{"ws_acct_a", "proj_acct_a", "chk_acct_a", "/work/repo-a"} {
		if !strings.Contains(body, mustInclude) {
			t.Errorf("GET /org for account A missing own resource %q: %s", mustInclude, body)
		}
	}
	for _, mustOmit := range []string{"ws_acct_b", "proj_acct_b", "chk_acct_b", "/work/repo-b", "mach_acct_b"} {
		if strings.Contains(body, mustOmit) {
			t.Errorf("GET /org for account A leaked account B's %q: %s", mustOmit, body)
		}
	}

	// Direct reads and writes against account B's workspace, project, and checkout are all refused.
	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/workspaces/ws_acct_b", nil},
		{http.MethodGet, "/projects/proj_acct_b", nil},
		{http.MethodPost, "/projects/proj_acct_b/checkouts", map[string]string{
			"machineId": "mach_acct_b",
			"path":      "/work/intrusion",
		}},
		{http.MethodDelete, "/checkouts/chk_acct_b", nil},
	} {
		r := h.request(t, tc.method, tc.path, tokA, tc.body)
		if r.Code != http.StatusUnauthorized {
			t.Errorf("%s %s as account A = %d %s, want 401", tc.method, tc.path, r.Code, r.Body.String())
		}
	}
}
