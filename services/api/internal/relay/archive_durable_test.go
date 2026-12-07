package relay

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type recordingObjectDeleter struct {
	deleted []string
	err     error
}

func (r *recordingObjectDeleter) DeleteObject(_ context.Context, objectKey string) error {
	if r.err != nil {
		return r.err
	}
	r.deleted = append(r.deleted, objectKey)
	return nil
}

func testSHA256Hex(payload string) string {
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:])
}

func TestRawArchiveLifecycleEncodingDigestAuditAndDelete(t *testing.T) {
	storage, err := NewS3ArchiveStorage(ArchiveS3Config{
		Endpoint:         "http://127.0.0.1:9000",
		Region:           "us-east-1",
		AccessKeyID:      "AKIAIOSFODNN7EXAMPLE",
		SecretAccessKey:  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		Bucket:           "cadre-archives",
		URLTTLSeconds:    300,
		RawURLTTLSeconds: 45,
		SSEAlgorithm:     "AES256",
		Now:              fixedClock("2026-08-15T10:00:00Z"),
	})
	if err != nil {
		t.Fatalf("NewS3ArchiveStorage: %v", err)
	}
	deleter := &recordingObjectDeleter{}

	h := newArchiveHarness(t, true)
	// Make testOwner a workspace owner (required for DELETE /archives/{sessionId}) and keep testAdmin as admin.
	wsStore := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true}},
		Sessions: []FixtureSession{{ID: "s-raw", MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: "owner"},
			{WorkspaceID: testWorkspace, UserID: testAdmin, Role: "admin"},
		},
	})
	h.replaceStore(t, wsStore)
	h.setFence(t, wsStore.Registry())
	h.deps.Storage = storage
	h.deps.ObjectDeleter = deleter
	h.archives.workspaces[testWorkspace] = WorkspaceArchiveSettings{
		WorkspaceID: testWorkspace, ArchiveEnabled: true, ArchiveMode: ArchiveModeRaw,
	}
	// Raw mode must succeed even when owner has NO recovery key (#169 §0).
	delete(h.archives.recovery, testOwner)

	// 1. Create raw archive without owner recovery key.
	status, body := h.call(t, "POST", "/archives", testOwner, map[string]any{
		"sessionId": "s-raw", "workspaceId": testWorkspace, "ownerUserId": testOwner,
		"machineId": testMachine, "vendor": "claude",
	})
	if status != http.StatusOK {
		t.Fatalf("POST /archives raw = %d %v, want 200", status, body)
	}
	if body["archiveMode"] != "raw" {
		t.Errorf("archiveMode = %v, want raw", body["archiveMode"])
	}

	// Claim writer fence at epoch 1.
	_, err = wsStore.Registry().ClaimMachineFence(context.Background(), FenceClaimInput{
		MachineID: testMachine, FenceEpoch: 1, WriterID: "w-1", Now: time.Now(),
	})
	if err != nil {
		t.Fatalf("ClaimMachineFence: %v", err)
	}

	// 2. Register chunk -> bound to encoding=raw and SSE PutHeaders returned.
	status, _, rawBytes := h.callRaw(t, "POST", "/archives/s-raw/chunks", testOwner, map[string]any{
		"index": 0, "expectedKeyId": 0, "fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusOK {
		t.Fatalf("POST /chunks = %d %s, want 200", status, string(rawBytes))
	}
	var reg chunkRegisterResponse
	if err := json.Unmarshal(rawBytes, &reg); err != nil {
		t.Fatalf("decode chunkRegisterResponse: %v", err)
	}
	if reg.Encoding != "raw" {
		t.Errorf("registered encoding = %q, want raw", reg.Encoding)
	}
	if reg.PutHeaders["x-amz-server-side-encryption"] != "AES256" {
		t.Errorf("PutHeaders = %#v, want SSE AES256", reg.PutHeaders)
	}

	// 3. Confirm with mismatched encoding (`sealed` on a `raw` slot) -> 409 encoding_mismatch.
	status, body = h.call(t, "PUT", "/archives/s-raw/chunks/0", testOwner, map[string]any{
		"nonce": "abc", "size": 42, "expectedKeyId": 0, "encoding": "sealed",
		"fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusConflict || body["code"] != "encoding_mismatch" {
		t.Fatalf("mismatched encoding confirm = %d %v, want 409 encoding_mismatch", status, body)
	}

	// 4. Confirm raw without sha256 -> 400 bad request (#169 §4.6).
	status, body = h.call(t, "PUT", "/archives/s-raw/chunks/0", testOwner, map[string]any{
		"nonce": "", "size": 42, "expectedKeyId": 0, "encoding": "raw",
		"fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusBadRequest {
		t.Fatalf("raw confirm without sha256 = %d %v, want 400", status, body)
	}

	// 5. Confirm raw with valid sha256 -> 200.
	digest := testSHA256Hex("hello raw transcript\n")
	status, body = h.call(t, "PUT", "/archives/s-raw/chunks/0", testOwner, map[string]any{
		"nonce": "", "size": 21, "expectedKeyId": 0, "encoding": "raw", "sha256": digest,
		"fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusOK {
		t.Fatalf("raw confirm = %d %v, want 200", status, body)
	}

	// 6. Read contents -> Cache-Control: no-store, raw TTL (45s), zero unwraps, audit row written.
	req, err := http.NewRequest("GET", h.server.URL+"/archives/s-raw/contents", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+testOwner)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /contents: %v", err)
	}
	respBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /contents = %d %s, want 200", resp.StatusCode, string(respBytes))
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	var contents archiveContentsResponse
	if err := json.Unmarshal(respBytes, &contents); err != nil {
		t.Fatalf("decode contents: %v", err)
	}
	if contents.URLTTLSeconds != 45 {
		t.Errorf("urlTtlSeconds = %d, want 45 (lowered raw ceiling)", contents.URLTTLSeconds)
	}
	if len(contents.Chunks) != 1 || contents.Chunks[0].Encoding != "raw" || contents.Chunks[0].SHA256 != digest {
		t.Errorf("unexpected chunks: %+v", contents.Chunks)
	}
	if !strings.Contains(contents.Chunks[0].GetURL, "response-cache-control=private%2C%20no-store") {
		t.Errorf("GetURL missing response-cache-control: %s", contents.Chunks[0].GetURL)
	}
	mintAudited := false
	for _, ev := range h.archives.audit {
		if ev.Action == "contents.mint" && ev.SessionID == "s-raw" && ev.Encoding == "raw" && ev.TTLSeconds == 45 {
			mintAudited = true
		}
	}
	if !mintAudited {
		t.Errorf("expected contents.mint audit event for raw read, got %+v", h.archives.audit)
	}

	// 7. Raw contents mint fails closed if audit write fails (#169 decision 2).
	h.archives.auditErr = errors.New("audit store down")
	status, _ = h.call(t, "GET", "/archives/s-raw/contents", testOwner, nil)
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when raw audit write fails, got %d", status)
	}
	h.archives.auditErr = nil

	// 8. Flip workspace to distributed (archiveEnabled=false): archive freezes read-only;
	// admin (non-owner) cannot delete, owner CAN delete frozen archive and objects are deleted first (#169 §B Q6).
	h.archives.workspaces[testWorkspace] = WorkspaceArchiveSettings{
		WorkspaceID: testWorkspace, ArchiveEnabled: false, ArchiveMode: ArchiveModeRaw,
	}
	status, _ = h.call(t, "DELETE", "/archives/s-raw", testAdmin, nil)
	if status != http.StatusForbidden {
		t.Fatalf("non-owner DELETE = %d, want 403", status)
	}
	status, body = h.call(t, "DELETE", "/archives/s-raw", testOwner, nil)
	if status != http.StatusOK || body["deleted"] != true {
		t.Fatalf("owner DELETE frozen archive = %d %v, want 200 deleted=true", status, body)
	}
	if len(deleter.deleted) != 1 || deleter.deleted[0] != reg.ObjectKey {
		t.Errorf("deleted objects = %v, want [%s]", deleter.deleted, reg.ObjectKey)
	}
}

func TestArchiveWorkspaceQuotaAndMachineDecommission(t *testing.T) {
	h := newArchiveHarness(t, true)
	h.archives.workspaces[testWorkspace] = WorkspaceArchiveSettings{
		WorkspaceID: testWorkspace, ArchiveEnabled: true, ArchiveMode: ArchiveModeEncrypted,
		ArchiveQuotaBytes: 100,
	}
	status, body := h.call(t, "POST", "/archives", testOwner, map[string]any{
		"sessionId": "s-q", "workspaceId": testWorkspace, "ownerUserId": testOwner,
		"machineId": testMachine, "vendor": "claude",
	})
	if status != http.StatusOK {
		t.Fatalf("POST /archives = %d %v", status, body)
	}
	_, _ = h.fence.ClaimMachineFence(context.Background(), FenceClaimInput{
		MachineID: testMachine, FenceEpoch: 1, WriterID: "w-1", Now: time.Now(),
	})
	status, body = h.call(t, "POST", "/archives/s-q/chunks", testOwner, map[string]any{
		"index": 0, "expectedKeyId": 0, "fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusOK {
		t.Fatalf("chunk 0 register = %d %v", status, body)
	}
	// An oversized chunk confirm that exceeds the 100-byte quota must be refused at confirm time.
	status, body = h.call(t, "PUT", "/archives/s-q/chunks/0", testOwner, map[string]any{
		"nonce": "nonce-0", "size": 120, "expectedKeyId": 0, "fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusRequestEntityTooLarge || body["code"] != "archive_quota_exceeded" {
		t.Fatalf("oversized confirm = %d %v, want 413 archive_quota_exceeded", status, body)
	}
	// A 100-byte chunk fits within the 100-byte quota and confirms cleanly.
	status, body = h.call(t, "PUT", "/archives/s-q/chunks/0", testOwner, map[string]any{
		"nonce": "nonce-0", "size": 100, "expectedKeyId": 0, "fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusOK {
		t.Fatalf("chunk 0 confirm = %d %v", status, body)
	}
	// Next chunk registration must be refused with 413 archive_quota_exceeded (#169 §D Q8).
	status, body = h.call(t, "POST", "/archives/s-q/chunks", testOwner, map[string]any{
		"index": 1, "expectedKeyId": 0, "fenceEpoch": 1, "writerId": "w-1",
	})
	if status != http.StatusRequestEntityTooLarge || body["code"] != "archive_quota_exceeded" {
		t.Fatalf("expected 413 archive_quota_exceeded, got %d %v", status, body)
	}

	// Decommission machine -> advances fence and seals active archive s-q as `partial` (#169 §B Q4).
	status, _, raw := h.callRaw(t, "POST", "/machines/"+testMachine+"/decommission", testOwner, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /machines/%s/decommission = %d %s", testMachine, status, string(raw))
	}
	var dec machineDecommissionResponse
	if err := json.Unmarshal(raw, &dec); err != nil {
		t.Fatalf("decode decommission: %v", err)
	}
	if dec.SealedArchives != 1 || dec.FenceEpoch < 2 {
		t.Errorf("unexpected decommission result: %+v", dec)
	}
	row, err := h.archives.FindSessionArchive(context.Background(), "s-q")
	if err != nil || row.Status != ArchivePartial {
		t.Errorf("archive status after decommission = %q (err=%v), want partial", row.Status, err)
	}
}

func TestHealthReporterSurfacesArchiveStorageAndWarnings(t *testing.T) {
	reporter := NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return nil },
		ArchiveStorage: func(context.Context) (DependencyStatus, []string) {
			return DependencyDisabled, []string{"archive enabled on workspace(s) with no archive storage configured"}
		},
	})
	report := reporter.Report(context.Background())
	if report.Status != "degraded" {
		t.Fatalf("Status = %q, want degraded", report.Status)
	}
	if report.Checks.ArchiveStorage != DependencyDisabled {
		t.Errorf("ArchiveStorage = %q, want disabled", report.Checks.ArchiveStorage)
	}
	if len(report.Checks.ArchiveWarnings) != 1 {
		t.Errorf("ArchiveWarnings = %v, want 1 warning", report.Checks.ArchiveWarnings)
	}
}

func TestDeleteArchiveFailsClosedWithoutObjectDeleterWhenObjectsExist(t *testing.T) {
	h := newArchiveHarness(t, true)
	wsStore := NewFixtureStore(Fixture{
		Machines:         []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true}},
		Sessions:         []FixtureSession{{ID: "s-nodelete", MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{{WorkspaceID: testWorkspace, UserID: testOwner, Role: "owner"}},
	})
	h.replaceStore(t, wsStore)
	h.setFence(t, wsStore.Registry())
	if _, err := wsStore.Registry().ClaimMachineFence(context.Background(), FenceClaimInput{
		MachineID: testMachine, FenceEpoch: 1, WriterID: "w-1", Now: time.Now(),
	}); err != nil {
		t.Fatalf("ClaimMachineFence: %v", err)
	}
	h.archives.workspaces[testWorkspace] = WorkspaceArchiveSettings{
		ArchiveEnabled: true,
		ArchiveMode:    ArchiveModeRaw,
	}
	h.deps.ObjectDeleter = nil

	if status, body := h.call(t, "POST", "/archives", testOwner, map[string]any{
		"sessionId": "s-nodelete", "workspaceId": testWorkspace, "ownerUserId": testOwner,
		"machineId": testMachine, "vendor": "claude",
	}); status != http.StatusOK {
		t.Fatalf("create = %d %v", status, body)
	}
	if status, body := h.call(t, "POST", "/archives/s-nodelete/chunks", testOwner, map[string]any{
		"index": 0, "expectedKeyId": 0, "fenceEpoch": 1, "writerId": "w-1",
	}); status != http.StatusOK {
		t.Fatalf("register = %d %v", status, body)
	}

	// Must fail closed with 503 rather than deleting the DB row and orphaning S3 objects.
	status, _ := h.call(t, "DELETE", "/archives/s-nodelete", testOwner, nil)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("DELETE without ObjectDeleter = %d, want 503", status)
	}
	if _, err := h.archives.FindSessionArchive(context.Background(), "s-nodelete"); err != nil {
		t.Fatalf("archive row should still exist after failed delete: %v", err)
	}
}
