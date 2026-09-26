package server

import (
	"net/http"
	"strings"
	"testing"
)

// Every workspace is a trusted-relay workspace, and the zero-trust mode is a future feature
// (migration 00021, DESIGN.md §10). These pin both halves: what a workspace reports, and that
// nothing can create a private one -- not the route, and not a write that goes around it.

// TestANewWorkspaceIsTrusted covers the default: a create that names no mode, and one that names
// `trusted`, both answer `trustMode: "trusted"`, and so do the list and the org tree.
func TestANewWorkspaceIsTrusted(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_default", orgHarnessOptions{})
	token := h.token(t, "u_stranger")

	for name, body := range map[string]map[string]any{
		"no trustMode":       {"name": "plain"},
		"trustMode: trusted": {"name": "explicit", "trustMode": "trusted"},
	} {
		got := h.request(t, http.MethodPost, "/workspaces", token, body)
		if got.Code != http.StatusOK {
			t.Fatalf("%s: POST /workspaces answered %d: %s", name, got.Code, got.Body.String())
		}
		if mode := decodeJSON[workspaceInfoResponse](t, got).TrustMode; mode != "trusted" {
			t.Fatalf("%s: the created workspace reports trustMode %q, want trusted", name, mode)
		}
	}

	listed := decodeJSON[[]workspaceInfoResponse](t,
		h.request(t, http.MethodGet, "/workspaces", token, nil))
	tree := decodeJSON[orgTreeResponse](t, h.request(t, http.MethodGet, "/org", token, nil))
	if len(listed) < 2 || len(tree.Workspaces) < 2 {
		t.Fatalf("want at least the two new workspaces in both reads, got %d listed and %d in the tree",
			len(listed), len(tree.Workspaces))
	}
	for _, workspace := range listed {
		if workspace.TrustMode != "trusted" {
			t.Fatalf("GET /workspaces reports %q for %s", workspace.TrustMode, workspace.WorkspaceID)
		}
	}
	for _, workspace := range tree.Workspaces {
		if workspace.TrustMode != "trusted" {
			t.Fatalf("GET /org reports %q for %s", workspace.TrustMode, workspace.WorkspaceID)
		}
	}
}

// TestAPreExistingWorkspaceIsTrusted is the backfill: the harness's seeded workspaces were written
// without naming the column, the way every row that predates 00021 was.
func TestAPreExistingWorkspaceIsTrusted(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_backfill", orgHarnessOptions{})
	got := h.request(t, http.MethodGet, "/workspaces/w1", h.token(t, "u_owner"), nil)
	if got.Code != http.StatusOK {
		t.Fatalf("GET /workspaces/w1 answered %d: %s", got.Code, got.Body.String())
	}
	if mode := decodeJSON[workspaceInfoResponse](t, got).TrustMode; mode != "trusted" {
		t.Fatalf("a seeded workspace reports trustMode %q, want trusted", mode)
	}
}

// TestAPrivateWorkspaceCannotBeCreated is the route refusal: its own 400 and its own string, and no
// row written.
func TestAPrivateWorkspaceCannotBeCreated(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_private", orgHarnessOptions{})
	got := h.request(t, http.MethodPost, "/workspaces", h.token(t, "u_stranger"),
		map[string]any{"name": "secret", "trustMode": "private"})
	if got.Code != http.StatusBadRequest {
		t.Fatalf("a private create answered %d, want 400: %s", got.Code, got.Body.String())
	}
	if !strings.Contains(got.Body.String(), "private workspaces are not available yet") {
		t.Fatalf("the refusal does not say private mode is unavailable: %s", got.Body.String())
	}
	var count int
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT count(*) FROM public."Workspace" WHERE "name" = 'secret'`).Scan(&count); err != nil {
		t.Fatalf("counting workspaces: %v", err)
	}
	if count != 0 {
		t.Fatalf("the refused create still wrote %d workspace rows", count)
	}
}

// TestAnUnknownTrustModeIsABadRequest keeps the vocabulary closed: a value outside
// `WorkspaceTrustMode` is the generic 400, not the "not available yet" one.
func TestAnUnknownTrustModeIsABadRequest(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_unknown", orgHarnessOptions{})
	for _, mode := range []any{"zero-trust", "", 1, nil} {
		got := h.request(t, http.MethodPost, "/workspaces", h.token(t, "u_stranger"),
			map[string]any{"name": "odd", "trustMode": mode})
		if got.Code != http.StatusBadRequest {
			t.Fatalf("trustMode %#v answered %d, want 400: %s", mode, got.Code, got.Body.String())
		}
		if strings.Contains(got.Body.String(), "not available yet") {
			t.Fatalf("trustMode %#v was treated as the planned private mode", mode)
		}
	}
}

// TestTheDatabaseRefusesAPrivateWorkspace is the constraint, for every write path that is not the
// route: an insert and an update both fail.
func TestTheDatabaseRefusesAPrivateWorkspace(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_constraint", orgHarnessOptions{})
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ('w_private', 'x', 'private')`); err == nil {
		t.Fatal("the database accepted a private workspace insert")
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Workspace" SET "trustMode" = 'private' WHERE "id" = 'w1'`); err == nil {
		t.Fatal("the database accepted switching a workspace to private")
	}
	// NULL is not `trusted` either, and a CHECK alone admits it: the NOT NULL is what refuses it,
	// and a NULL row would fail every scan into org.TrustMode.
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ('w_null', 'x', NULL)`); err == nil {
		t.Fatal("the database accepted a workspace with no trust mode")
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Workspace" SET "trustMode" = NULL WHERE "id" = 'w1'`); err == nil {
		t.Fatal("the database accepted clearing a workspace's trust mode")
	}
}
