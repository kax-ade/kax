package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

func TestDecodeWorkspaceUpdateRequest(t *testing.T) {
	t.Run("name only preserves backwards compatibility", func(t *testing.T) {
		body, err := decodeWorkspaceUpdateRequest([]byte(`{"name":"Acme"}`))
		if err != nil || !body.valid() {
			t.Fatalf("unexpected failure: body=%+v err=%v", body, err)
		}
		if body.Name == nil || *body.Name != "Acme" {
			t.Fatalf("Name = %v, want Acme", body.Name)
		}
		if body.wantsPublic() {
			t.Fatalf("wantsPublic() = true, want false")
		}
	})

	t.Run("visibility and nullable description", func(t *testing.T) {
		body, err := decodeWorkspaceUpdateRequest([]byte(`{"visibility":"public","description":"Open team"}`))
		if err != nil || !body.valid() || !body.wantsPublic() {
			t.Fatalf("unexpected failure: body=%+v err=%v", body, err)
		}
		if body.Description == nil || *body.Description != "Open team" || body.ClearDescription {
			t.Fatalf("Description mismatch: %+v", body)
		}

		cleared, err := decodeWorkspaceUpdateRequest([]byte(`{"description":null}`))
		if err != nil || !cleared.valid() || !cleared.ClearDescription {
			t.Fatalf("clear description failed: body=%+v err=%v", cleared, err)
		}
	})

	t.Run("rejects empty object, empty name, invalid visibility, and oversized description", func(t *testing.T) {
		cases := []string{
			`{}`,
			`{"name":""}`,
			`{"visibility":"internal"}`,
			`{"description":"` + strings.Repeat("a", maxWorkspaceDescriptionLen+1) + `"}`,
		}
		for _, raw := range cases {
			body, err := decodeWorkspaceUpdateRequest([]byte(raw))
			if err == nil && body.valid() {
				t.Errorf("expected %q to be rejected, got %+v", raw, body)
			}
		}
	})
}

func TestDecodeInvitationCreateRequest(t *testing.T) {
	t.Run("accepts email with default member role", func(t *testing.T) {
		body, err := decodeInvitationCreateRequest([]byte(`{"email":"alice@example.com"}`))
		if err != nil || !body.valid() {
			t.Fatalf("unexpected failure: body=%+v err=%v", body, err)
		}
		if body.Role != "member" || body.Email == nil || *body.Email != "alice@example.com" {
			t.Fatalf("unexpected decoded body: %+v", body)
		}
	})

	t.Run("accepts userId with explicit redeemable role", func(t *testing.T) {
		body, err := decodeInvitationCreateRequest([]byte(`{"userId":"u-1","role":"viewer"}`))
		if err != nil || !body.valid() {
			t.Fatalf("unexpected failure: body=%+v err=%v", body, err)
		}
		if body.Role != "viewer" {
			t.Fatalf("role = %q, want viewer", body.Role)
		}
	})

	t.Run("rejects owner role, both targets, and missing target", func(t *testing.T) {
		cases := []string{
			`{}`,
			`{"email":"a@b.com","userId":"u-1"}`,
			`{"email":"a@b.com","role":"owner"}`,
			`{"email":"a@b.com","role":"superuser"}`,
			`{"email":"   "}`,
		}
		for _, raw := range cases {
			body, err := decodeInvitationCreateRequest([]byte(raw))
			if err == nil && body.valid() {
				t.Errorf("expected %q to be rejected, got %+v", raw, body)
			}
		}
	})
}

func TestDecodeJoinRequestBodies(t *testing.T) {
	req, err := decodeJoinRequestCreateRequest([]byte(`{"message":"Hi team"}`))
	if err != nil || !req.valid() || req.Message == nil || *req.Message != "Hi team" {
		t.Fatalf("unexpected join request create decode: %+v err=%v", req, err)
	}
	tooLong, err := decodeJoinRequestCreateRequest([]byte(`{"message":"` + strings.Repeat("x", maxJoinRequestMessageLen+1) + `"}`))
	if err == nil && tooLong.valid() {
		t.Fatalf("expected oversized join request message to be rejected")
	}

	approve, err := decodeJoinRequestDecisionRequest([]byte(`{"decision":"approve"}`))
	if err != nil || !approve.valid() {
		t.Fatalf("expected approve to be valid: %+v err=%v", approve, err)
	}
	deny, err := decodeJoinRequestDecisionRequest([]byte(`{"decision":"deny"}`))
	if err != nil || !deny.valid() {
		t.Fatalf("expected deny to be valid: %+v err=%v", deny, err)
	}
	bad, err := decodeJoinRequestDecisionRequest([]byte(`{"decision":"promote"}`))
	if err == nil && bad.valid() {
		t.Fatalf("expected invalid decision to be rejected")
	}
}

func TestPublicWorkspacesRouteRequiresUserAndReturnsEmptyWhenDisabled(t *testing.T) {
	seed := sha256.Sum256([]byte("cadre-api public workspaces test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	keys, err := auth.NewKeySet(signer.JWKS())
	if err != nil {
		t.Fatalf("NewKeySet: %v", err)
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys:            keys,
		Issuer:          "cadre-api-test",
		UserAudience:    "cadre-relay",
		MachineAudience: "cadre-relay-uplink",
	})
	if err != nil {
		t.Fatalf("NewVerifier: %v", err)
	}
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer:          "cadre-api-test",
		UserAudience:    "cadre-relay",
		MachineAudience: "cadre-relay-uplink",
		AccessTokenTTL:  5 * time.Minute,
	})
	if err != nil {
		t.Fatalf("NewIssuer: %v", err)
	}
	// Dummy pool that never dials; disabled GET /workspaces/public returns [] before touching DB.
	unusedDB, err := sql.Open("pgx", "postgres://unused:unused@127.0.0.1:1/unused")
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	t.Cleanup(func() { _ = unusedDB.Close() })

	handler, err := New(Config{
		Signer: signer,
		Org: &OrgRoutes{
			Verifier:              verifier,
			Org:                   org.NewRepository(unusedDB),
			AllowPublicWorkspaces: false,
		},
	})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}

	// Decision 2 (#999 §1): GET /workspaces/public must require a user token, never anonymous.
	anonReq := httptest.NewRequest(http.MethodGet, "/workspaces/public", nil)
	anonRec := httptest.NewRecorder()
	handler.ServeHTTP(anonRec, anonReq)
	if anonRec.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous GET /workspaces/public = %d, want 401", anonRec.Code)
	}

	// Machine tokens are refused too (RequireUser).
	machineTok, err := issuer.IssueAccessToken(tokens.Principal{
		Kind:          tokens.KindMachine,
		ID:            "m-1",
		KeyThumbprint: machineKeyThumbprint(t, tokens.KindMachine),
	})
	if err != nil {
		t.Fatalf("IssueAccessToken machine: %v", err)
	}
	machReq := httptest.NewRequest(http.MethodGet, "/workspaces/public", nil)
	machReq.Header.Set("Authorization", "Bearer "+machineTok)
	machRec := httptest.NewRecorder()
	handler.ServeHTTP(machRec, machReq)
	if machRec.Code != http.StatusUnauthorized {
		t.Fatalf("machine GET /workspaces/public = %d, want 401", machRec.Code)
	}

	// Authenticated user gets [] when AllowPublicWorkspaces is false, proving literal route
	// precedence over /workspaces/{id} (which would attempt a DB read and fail).
	userTok, err := issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: "u-1"})
	if err != nil {
		t.Fatalf("IssueAccessToken user: %v", err)
	}
	userReq := httptest.NewRequest(http.MethodGet, "/workspaces/public", nil)
	userReq.Header.Set("Authorization", "Bearer "+userTok)
	userRec := httptest.NewRecorder()
	handler.ServeHTTP(userRec, userReq)
	if userRec.Code != http.StatusOK {
		t.Fatalf("authenticated GET /workspaces/public (disabled) = %d, body=%s", userRec.Code, userRec.Body.String())
	}
	if strings.TrimSpace(userRec.Body.String()) != "[]" {
		t.Fatalf("body = %q, want []", userRec.Body.String())
	}

	// Invitation and join-request write routes are mounted behind RequireUser and answer 501 when Writes is nil.
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/workspaces/ws-1/invitations"},
		{http.MethodPost, "/invitations/inv-1/accept"},
		{http.MethodPost, "/invitations/inv-1/decline"},
		{http.MethodPost, "/workspaces/ws-1/join-requests"},
		{http.MethodPatch, "/workspaces/ws-1/join-requests/u-2"},
	} {
		anon := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, anon)
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("anonymous %s %s = %d, want 401", tc.method, tc.path, rec.Code)
		}

		authed := httptest.NewRequest(tc.method, tc.path, nil)
		authed.Header.Set("Authorization", "Bearer "+userTok)
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, authed)
		if rec.Code != http.StatusNotImplemented {
			t.Errorf("unconfigured writes %s %s = %d, want 501", tc.method, tc.path, rec.Code)
		}
	}
}

func TestAddressedInvitationsEndToEnd(t *testing.T) {
	h := newOrgHarness(t, "org_invitations_e2e", orgHarnessOptions{})
	ownerTok := h.token(t, "u_owner")
	strangerTok := h.token(t, "u_stranger")
	memberTok := h.token(t, "u_member")

	// Invite stranger by email (case-insensitive).
	rec := h.request(t, http.MethodPost, "/workspaces/w1/invitations", ownerTok, map[string]any{
		"email": "U_STRANGER@example.test",
		"role":  "member",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("create invitation = %d, body=%s", rec.Code, rec.Body.String())
	}
	var inv workspaceInvitationResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &inv); err != nil {
		t.Fatalf("unmarshal invitation: %v", err)
	}
	if inv.InvitedUserID != "u_stranger" || inv.Role != "member" || inv.Status != "pending" {
		t.Fatalf("unexpected invitation: %+v", inv)
	}

	// Duplicate pending invitation is refused with 409.
	dup := h.request(t, http.MethodPost, "/workspaces/w1/invitations", ownerTok, map[string]any{
		"userId": "u_stranger",
		"role":   "viewer",
	})
	if dup.Code != http.StatusConflict {
		t.Fatalf("duplicate invitation = %d, want 409", dup.Code)
	}

	// Pending invitation grants NO membership yet (decision 3: separate table).
	wsRead := h.request(t, http.MethodGet, "/workspaces/w1", strangerTok, nil)
	if wsRead.Code != http.StatusUnauthorized {
		t.Fatalf("unaccepted invitee GET /workspaces/w1 = %d, want 401", wsRead.Code)
	}

	// Stranger sees the invitation on GET /invitations; another user cannot accept it.
	listRec := h.request(t, http.MethodGet, "/invitations", strangerTok, nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /invitations = %d, body=%s", listRec.Code, listRec.Body.String())
	}
	var pending []workspaceInvitationResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &pending); err != nil || len(pending) != 1 {
		t.Fatalf("GET /invitations = %v (err=%v), want 1 item", pending, err)
	}

	hijack := h.request(t, http.MethodPost, "/invitations/"+inv.ID+"/accept", memberTok, nil)
	if hijack.Code != http.StatusUnauthorized {
		t.Fatalf("wrong-user accept = %d, want 401", hijack.Code)
	}

	// Invitee accepts and immediately joins the workspace.
	accept := h.request(t, http.MethodPost, "/invitations/"+inv.ID+"/accept", strangerTok, nil)
	if accept.Code != http.StatusOK {
		t.Fatalf("accept invitation = %d, body=%s", accept.Code, accept.Body.String())
	}
	wsReadAfter := h.request(t, http.MethodGet, "/workspaces/w1", strangerTok, nil)
	if wsReadAfter.Code != http.StatusOK {
		t.Fatalf("accepted invitee GET /workspaces/w1 = %d, want 200", wsReadAfter.Code)
	}
}

func TestPublicWorkspaceJoinRequestAndCompositionGuard(t *testing.T) {
	h := newOrgHarness(t, "org_public_ws_guard", orgHarnessOptions{
		allowPublicWorkspaces: true,
		joinRequestCooldown:   time.Hour,
	})
	// Give stranger a live device so share fan-out runs on approval.
	dbtest.SeedDevice(t, h.dsn, "d_stranger", "u_stranger", "pk-stranger", "cli", "laptop", false)
	// Adversarially set m1's role grid to grant viewer -> write (#999 §1 decision 4).
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO public."MachineRolePolicy" ("machineId", "workspaceRole", "permission")
		 VALUES ('m1', 'viewer', 'write')
		 ON CONFLICT ("machineId", "workspaceRole") DO UPDATE SET "permission" = 'write'`); err != nil {
		t.Fatalf("seeding permissive viewer grid: %v", err)
	}

	ownerTok := h.token(t, "u_owner")
	strangerTok := h.token(t, "u_stranger")

	// Mark w1 public with a description.
	patch := h.request(t, http.MethodPatch, "/workspaces/w1", ownerTok, map[string]any{
		"visibility":  "public",
		"description": "Open collaboration",
	})
	if patch.Code != http.StatusOK {
		t.Fatalf("PATCH /workspaces/w1 public = %d, body=%s", patch.Code, patch.Body.String())
	}

	// Stranger discovers w1 via GET /workspaces/public (no projects exposed).
	pubRec := h.request(t, http.MethodGet, "/workspaces/public", strangerTok, nil)
	if pubRec.Code != http.StatusOK {
		t.Fatalf("GET /workspaces/public = %d, body=%s", pubRec.Code, pubRec.Body.String())
	}
	if strings.Contains(pubRec.Body.String(), "Project One") {
		t.Fatalf("GET /workspaces/public leaked project names: %s", pubRec.Body.String())
	}

	// Stranger requests to join, admin approves -> viewer membership, NEVER collaborator share.
	reqRec := h.request(t, http.MethodPost, "/workspaces/w1/join-requests", strangerTok, map[string]any{
		"message": "Please let me observe",
	})
	if reqRec.Code != http.StatusOK {
		t.Fatalf("POST join-requests = %d, body=%s", reqRec.Code, reqRec.Body.String())
	}
	h.events.taken()

	approve := h.request(t, http.MethodPatch, "/workspaces/w1/join-requests/u_stranger", ownerTok, map[string]any{
		"decision": "approve",
	})
	if approve.Code != http.StatusOK {
		t.Fatalf("approve join request = %d, body=%s", approve.Code, approve.Body.String())
	}

	// Verify composition guard: emitted share MUST be observer, NEVER collaborator.
	events := h.events.taken()
	for _, ev := range events {
		if strings.Contains(ev, "collaborator") {
			t.Fatalf("composition guard violated: public workspace join approval emitted collaborator share: %v", events)
		}
	}
	// Verify effective workspace role is viewer.
	wsAfter := h.request(t, http.MethodGet, "/workspaces/w1", strangerTok, nil)
	if wsAfter.Code != http.StatusOK {
		t.Fatalf("approved joiner GET /workspaces/w1 = %d", wsAfter.Code)
	}
	var wsInfo workspaceInfoResponse
	if err := json.Unmarshal(wsAfter.Body.Bytes(), &wsInfo); err != nil {
		t.Fatalf("unmarshal workspace info: %v", err)
	}
	if wsInfo.Role != "viewer" {
		t.Fatalf("approved public-workspace joiner role = %q, want viewer", wsInfo.Role)
	}
}
