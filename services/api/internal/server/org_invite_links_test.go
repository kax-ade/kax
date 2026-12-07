package server

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestDecodeInviteLinkCreateRequest(t *testing.T) {
	t.Run("defaults role to member and maxUses to unlimited", func(t *testing.T) {
		body, err := decodeInviteLinkCreateRequest([]byte(`{}`))
		if err != nil || !body.valid() {
			t.Fatalf("unexpected failure: body=%+v err=%v", body, err)
		}
		if body.Role != "member" || body.MaxUses != 0 || body.TTLSeconds != nil {
			t.Fatalf("unexpected defaults: %+v", body)
		}
	})

	t.Run("accepts bounded ttl and maxUses", func(t *testing.T) {
		body, err := decodeInviteLinkCreateRequest([]byte(`{"role":"viewer","maxUses":5,"ttlSeconds":86400}`))
		if err != nil || !body.valid() {
			t.Fatalf("unexpected failure: body=%+v err=%v", body, err)
		}
		if body.Role != "viewer" || body.MaxUses != 5 || body.TTLSeconds == nil || *body.TTLSeconds != 86400 {
			t.Fatalf("unexpected body: %+v", body)
		}
	})

	t.Run("rejects owner role, negative maxUses, zero or over-max ttl", func(t *testing.T) {
		cases := []string{
			`{"role":"owner"}`,
			`{"maxUses":-1}`,
			`{"maxUses":2147483648}`,
			`{"ttlSeconds":0}`,
			`{"ttlSeconds":99999999}`,
		}
		for _, raw := range cases {
			body, err := decodeInviteLinkCreateRequest([]byte(raw))
			if err == nil && body.valid() {
				t.Errorf("expected %q to be rejected, got %+v", raw, body)
			}
		}
	})
}

func TestMultiUseInviteLinkLifecycleEndToEnd(t *testing.T) {
	h := newOrgHarness(t, "org_invite_links_e2e", orgHarnessOptions{})
	ownerTok := h.token(t, "u_owner")
	strangerTok := h.token(t, "u_stranger")
	memberTok := h.token(t, "u_member")

	// Mint a 2-use viewer invite link.
	createRec := h.request(t, http.MethodPost, "/workspaces/w1/invite-links", ownerTok, map[string]any{
		"role":       "viewer",
		"maxUses":    2,
		"ttlSeconds": 3600,
	})
	if createRec.Code != http.StatusOK {
		t.Fatalf("POST invite-links = %d, body=%s", createRec.Code, createRec.Body.String())
	}
	var link workspaceInviteLinkResponse
	if err := json.Unmarshal(createRec.Body.Bytes(), &link); err != nil {
		t.Fatalf("unmarshal link: %v", err)
	}
	if link.MaxUses != 2 || link.UseCount != 0 || link.Role != "viewer" || len(link.Code) != 16 {
		t.Fatalf("unexpected link: %+v", link)
	}

	// First redemption by stranger succeeds and joins w1 as viewer.
	first := h.request(t, http.MethodPost, "/invites/workspace/consume", strangerTok, map[string]any{
		"code": link.Code,
	})
	if first.Code != http.StatusOK {
		t.Fatalf("first consume = %d, body=%s", first.Code, first.Body.String())
	}

	// Second redemption by existing member succeeds without downgrading their role.
	second := h.request(t, http.MethodPost, "/invites/workspace/consume", memberTok, map[string]any{
		"code": link.Code,
	})
	if second.Code != http.StatusOK {
		t.Fatalf("second consume = %d, body=%s", second.Code, second.Body.String())
	}
	var memberWs workspaceInfoResponse
	if err := json.Unmarshal(second.Body.Bytes(), &memberWs); err != nil {
		t.Fatalf("unmarshal second consume: %v", err)
	}
	if memberWs.Role != "member" {
		t.Fatalf("existing member downgraded to %q, want member", memberWs.Role)
	}

	// Third redemption exceeds maxUses=2 -> 400 invalid invite.
	third := h.request(t, http.MethodPost, "/invites/workspace/consume", ownerTok, map[string]any{
		"code": link.Code,
	})
	if third.Code != http.StatusBadRequest {
		t.Fatalf("third consume past maxUses = %d, want 400", third.Code)
	}

	// Listing shows useCount=2 and both redemptions.
	listRec := h.request(t, http.MethodGet, "/workspaces/w1/invite-links", ownerTok, nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET invite-links = %d, body=%s", listRec.Code, listRec.Body.String())
	}
	var listed []workspaceInviteLinkResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listed); err != nil || len(listed) != 1 {
		t.Fatalf("listed = %v (err=%v), want 1", listed, err)
	}
	if listed[0].UseCount != 2 || len(listed[0].Redemptions) != 2 {
		t.Fatalf("unexpected listed link: %+v", listed[0])
	}

	// Cross-workspace revocation is refused (concealed 401).
	crossRevoke := h.request(t, http.MethodDelete, "/workspaces/w2/invite-links/"+link.ID, strangerTok, nil)
	if crossRevoke.Code != http.StatusUnauthorized {
		t.Fatalf("cross-workspace revoke = %d, want 401", crossRevoke.Code)
	}

	// Owner revokes link cleanly.
	revoke := h.request(t, http.MethodDelete, "/workspaces/w1/invite-links/"+link.ID, ownerTok, nil)
	if revoke.Code != http.StatusOK {
		t.Fatalf("owner revoke = %d, body=%s", revoke.Code, revoke.Body.String())
	}
}
