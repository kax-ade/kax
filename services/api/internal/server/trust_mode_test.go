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

// TestAPrivateWorkspaceCanBeCreated verifies migration 00031 + POST /workspaces (#981):
// a user can create a `private` workspace, it is reported as `private` in GET /workspaces and
// GET /org, and it cannot be made `visibility: "public"`.
func TestAPrivateWorkspaceCanBeCreated(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_private", orgHarnessOptions{allowPublicWorkspaces: true})
	token := h.token(t, "u_stranger")
	got := h.request(t, http.MethodPost, "/workspaces", token,
		map[string]any{"name": "secret", "trustMode": "private"})
	if got.Code != http.StatusOK {
		t.Fatalf("a private create answered %d, want 200: %s", got.Code, got.Body.String())
	}
	created := decodeJSON[workspaceInfoResponse](t, got)
	if created.TrustMode != "private" {
		t.Fatalf("created workspace reports trustMode %q, want private", created.TrustMode)
	}

	listed := decodeJSON[[]workspaceInfoResponse](t,
		h.request(t, http.MethodGet, "/workspaces", token, nil))
	var found bool
	for _, ws := range listed {
		if ws.WorkspaceID == created.WorkspaceID {
			found = true
			if ws.TrustMode != "private" {
				t.Fatalf("GET /workspaces reports %q for private workspace, want private", ws.TrustMode)
			}
		}
	}
	if !found {
		t.Fatalf("created private workspace %s missing from GET /workspaces", created.WorkspaceID)
	}

	// Private workspaces cannot be made public (#981).
	pub := h.request(t, http.MethodPatch, "/workspaces/"+created.WorkspaceID, token,
		map[string]any{"visibility": "public"})
	if pub.Code != http.StatusBadRequest {
		t.Fatalf("PATCH visibility=public on private workspace answered %d, want 400: %s", pub.Code, pub.Body.String())
	}
	if !strings.Contains(pub.Body.String(), "private workspaces cannot be public") {
		t.Fatalf("unexpected error body: %s", pub.Body.String())
	}
}

// TestEnrollMachineRequirePrivateConsent verifies POST /enroll/machine (#981):
// `requirePrivate: true` answers 409 before spending the auth key on a trusted workspace, and
// succeeds returning `trustMode: "private"` on a private workspace.
func TestEnrollMachineRequirePrivateConsent(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_enroll_consent", orgHarnessOptions{})
	ownerToken := h.token(t, "u_owner")

	// Mint a single-use key for the seeded trusted workspace w1.
	minted := decodeJSON[struct {
		AuthKey string `json:"authKey"`
	}](t, h.request(t, http.MethodPost, "/workspaces/w1/auth-keys", ownerToken, map[string]any{
		"name": "single-use", "role": "member", "maxUses": 1,
	}))

	// Enrolling with requirePrivate: true against a trusted workspace fails 409 and does NOT spend the key.
	refused := h.request(t, http.MethodPost, "/enroll/machine", ownerToken, map[string]any{
		"authKey":        minted.AuthKey,
		"publicKey":      "pk-consent-1",
		"name":           "box-1",
		"requirePrivate": true,
	})
	if refused.Code != http.StatusConflict {
		t.Fatalf("requirePrivate on trusted workspace answered %d, want 409: %s", refused.Code, refused.Body.String())
	}
	if !strings.Contains(refused.Body.String(), "trusted workspace requires consent") {
		t.Fatalf("unexpected 409 body: %s", refused.Body.String())
	}

	// Re-submitting the SAME single-use key without requirePrivate succeeds and reports trustMode: "trusted".
	accepted := h.request(t, http.MethodPost, "/enroll/machine", ownerToken, map[string]any{
		"authKey":   minted.AuthKey,
		"publicKey": "pk-consent-1",
		"name":      "box-1",
	})
	if accepted.Code != http.StatusOK {
		t.Fatalf("consented enroll on trusted workspace answered %d, want 200: %s", accepted.Code, accepted.Body.String())
	}
	if resp := decodeJSON[enrollMachineResponse](t, accepted); resp.TrustMode != "trusted" {
		t.Fatalf("trusted enroll returned trustMode %q, want trusted", resp.TrustMode)
	}

	// Now create a private workspace and enroll with requirePrivate: true -> succeeds immediately!
	priv := decodeJSON[workspaceInfoResponse](t, h.request(t, http.MethodPost, "/workspaces", ownerToken,
		map[string]any{"name": "ZeroTrust", "trustMode": "private"}))
	privKey := decodeJSON[struct {
		AuthKey string `json:"authKey"`
	}](t, h.request(t, http.MethodPost, "/workspaces/"+priv.WorkspaceID+"/auth-keys", ownerToken, map[string]any{
		"name": "priv-key", "role": "member", "maxUses": 1,
	}))
	privEnroll := h.request(t, http.MethodPost, "/enroll/machine", ownerToken, map[string]any{
		"authKey":        privKey.AuthKey,
		"publicKey":      "pk-consent-priv",
		"name":           "priv-box",
		"requirePrivate": true,
	})
	if privEnroll.Code != http.StatusOK {
		t.Fatalf("requirePrivate on private workspace answered %d, want 200: %s", privEnroll.Code, privEnroll.Body.String())
	}
	if resp := decodeJSON[enrollMachineResponse](t, privEnroll); resp.TrustMode != "private" {
		t.Fatalf("private enroll returned trustMode %q, want private", resp.TrustMode)
	}
}

// TestAnUnknownTrustModeIsABadRequest keeps the vocabulary closed: a value outside
// `WorkspaceTrustMode` is the generic 400.
func TestAnUnknownTrustModeIsABadRequest(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_unknown", orgHarnessOptions{})
	for _, mode := range []any{"zero-trust", "", 1, nil} {
		got := h.request(t, http.MethodPost, "/workspaces", h.token(t, "u_stranger"),
			map[string]any{"name": "odd", "trustMode": mode})
		if got.Code != http.StatusBadRequest {
			t.Fatalf("trustMode %#v answered %d, want 400: %s", mode, got.Code, got.Body.String())
		}
	}
}

// TestTheDatabaseEnforcesTrustModeInvariants checks the constraints and immutability trigger on
// `Workspace."trustMode"` (migration 00031, #981).
func TestTheDatabaseEnforcesTrustModeInvariants(t *testing.T) {
	h := newOrgHarness(t, "trust_mode_constraint", orgHarnessOptions{})
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ('w_private', 'x', 'private')`); err != nil {
		t.Fatalf("the database refused a valid private workspace insert: %v", err)
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Workspace" SET "trustMode" = 'trusted' WHERE "id" = 'w_private'`); err == nil {
		t.Fatal("the database accepted downgrading a private workspace to trusted")
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Workspace" SET "trustMode" = 'private' WHERE "id" = 'w1'`); err == nil {
		t.Fatal("the database accepted switching a trusted workspace to private")
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Workspace" SET "visibility" = 'public' WHERE "id" = 'w_private'`); err == nil {
		t.Fatal("the database accepted making a private workspace public")
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ('w_bad', 'x', 'zero-trust')`); err == nil {
		t.Fatal("the database accepted an unknown trustMode")
	}
	// NULL is not valid either: NOT NULL refuses it.
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ('w_null', 'x', NULL)`); err == nil {
		t.Fatal("the database accepted a workspace with no trust mode")
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."Workspace" SET "trustMode" = NULL WHERE "id" = 'w1'`); err == nil {
		t.Fatal("the database accepted clearing a workspace's trust mode")
	}
}
