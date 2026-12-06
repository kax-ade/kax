package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestMultiAccountRestSessionsAndArchivesIsolation is the `cadre-relay` half of the #203 relay
// REST negative test: two distinct accounts on one relay (account A and account B) each hold a
// machine, live session, and transcript archive on the same relay HTTP surface. Account A's user
// token can read its own machine sessions and archive, and cannot list or read account B's
// machines, sessions, keys, or archives.
func TestMultiAccountRestSessionsAndArchivesIsolation(t *testing.T) {
	const (
		acctA = "u-acct-a"
		acctB = "u-acct-b"
		wsA   = "ws-acct-a"
		wsB   = "ws-acct-b"
		machA = "m-acct-a"
		machB = "m-acct-b"
		sessA = "sess-acct-a"
		sessB = "sess-acct-b"
	)

	store := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{
			{ID: machA, OwnerUserID: acctA, WorkspaceID: wsA, Name: "box-a", Shared: true},
			{ID: machB, OwnerUserID: acctB, WorkspaceID: wsB, Name: "box-b", Shared: true},
		},
		Sessions: []FixtureSession{
			{ID: sessA, MachineID: machA},
			{ID: sessB, MachineID: machB},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: wsA, UserID: acctA, Role: RoleOwner},
			{WorkspaceID: wsB, UserID: acctB, Role: RoleOwner},
		},
		Users: []FixtureUser{
			{ID: acctA, DisplayName: "Account A", PublicKey: "pk-acct-a"},
			{ID: acctB, DisplayName: "Account B", PublicKey: "pk-acct-b"},
		},
	})

	archives := newMemoryArchives()
	archives.workspaces[wsA] = WorkspaceArchiveSettings{WorkspaceID: wsA, ArchiveEnabled: true}
	archives.workspaces[wsB] = WorkspaceArchiveSettings{WorkspaceID: wsB, ArchiveEnabled: true}
	archives.recovery[acctA] = "recovery-pk-a"
	archives.recovery[acctB] = "recovery-pk-b"

	if _, err := archives.CreateSessionArchive(context.Background(), CreateArchiveInput{
		SessionID:   sessA,
		WorkspaceID: wsA,
		OwnerUserID: acctA,
		MachineID:   pointer(machA),
		Vendor:      "claude",
	}); err != nil {
		t.Fatalf("seed archive A: %v", err)
	}
	if _, err := archives.CreateSessionArchive(context.Background(), CreateArchiveInput{
		SessionID:   sessB,
		WorkspaceID: wsB,
		OwnerUserID: acctB,
		MachineID:   pointer(machB),
		Vendor:      "claude",
	}); err != nil {
		t.Fatalf("seed archive B: %v", err)
	}

	live := &fakeLiveness{
		up:      map[string]bool{machA: true, machB: true},
		adverts: map[string]MachineAdvertisement{},
	}
	machineRoutes, err := NewMachineRoutes(MachineConfig{
		Store: store, Sessions: store.Registry(), Grants: archives,
		Fences: store.Registry(), Writes: store.Registry(), Verifier: tokenAsPrincipal{},
		Liveness: live, Announce: &recordingAnnouncer{},
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewMachineRoutes: %v", err)
	}

	archiveRoutes, err := NewArchiveRoutes(ArchiveConfig{
		Store: store, Fence: store.Registry(), Archives: archives,
		Verifier: tokenAsPrincipal{}, Emitter: &recordingEmitter{},
		Storage: testStorage(t, "http://127.0.0.1:9000"),
		Logger:  slog.New(slog.DiscardHandler),
		Now:     func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewArchiveRoutes: %v", err)
	}

	mux := http.NewServeMux()
	machineRoutes.register(mux)
	archiveRoutes.register(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	do := func(method, path, token string, body any) (int, string) {
		t.Helper()
		var reader io.Reader = bytes.NewReader(nil)
		if body != nil {
			encoded, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			reader = bytes.NewReader(encoded)
		}
		req, err := http.NewRequest(method, srv.URL+path, reader)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		return resp.StatusCode, string(raw)
	}

	// Account A lists only its own machine and reads its own sessions and archive.
	status, raw := do(http.MethodGet, "/machines", acctA, nil)
	if status != http.StatusOK || !strings.Contains(raw, machA) || strings.Contains(raw, machB) {
		t.Fatalf("GET /machines as A = %d %s, want 200 with %s and without %s", status, raw, machA, machB)
	}
	status, raw = do(http.MethodGet, "/machines/"+machA+"/sessions", acctA, nil)
	if status != http.StatusOK || !strings.Contains(raw, sessA) || strings.Contains(raw, sessB) {
		t.Fatalf("GET /machines/%s/sessions as A = %d %s, want 200 with %s", machA, status, raw, sessA)
	}
	status, raw = do(http.MethodGet, "/archives/"+sessA, acctA, nil)
	if status != http.StatusOK || !strings.Contains(raw, sessA) {
		t.Fatalf("GET /archives/%s as A = %d %s, want 200", sessA, status, raw)
	}

	// Account A cannot read account B's sessions or keys.
	for _, path := range []string{
		"/machines/" + machB + "/sessions",
		"/machines/" + machB + "/keys",
	} {
		status, body := do(http.MethodGet, path, acctA, nil)
		if status != http.StatusUnauthorized {
			t.Errorf("GET %s as A = %d %s, want 401", path, status, body)
		}
	}

	// Account A cannot read, list contents of, mutate, or upload chunks to account B's archive.
	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/archives/" + sessB, nil},
		{http.MethodGet, "/archives/" + sessB + "/contents", nil},
		{http.MethodPatch, "/archives/" + sessB, map[string]any{"status": "complete"}},
		{http.MethodPost, "/archives/" + sessB + "/chunks", map[string]any{"index": 0}},
	} {
		status, body := do(tc.method, tc.path, acctA, tc.body)
		if status != http.StatusNotFound {
			t.Errorf("%s %s as A = %d %s, want 404", tc.method, tc.path, status, body)
		}
	}
}
