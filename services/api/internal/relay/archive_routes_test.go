package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// The nine routes, driven over real HTTP against an in-memory store.
//
// # Why an in-memory store here and Postgres next door
//
// What this file tests is the *route*: which verdict, which body, which object key. What
// archive_pgstore_test.go tests is the SQL and the isolation, which only a real server can answer.
// Splitting them keeps this file fast enough to hold the whole decision surface -- and keeps the
// Postgres file focused on the two properties that are about transactions rather than about HTTP.
//
// The headline case is TestAFencedWriterCannotAddressTheHolders Chunk, which is spec 1c's defect
// stated as a test. Everything else here is a verdict table.

// ---- an in-memory ArchiveStore ----

// memoryArchives is an ArchiveStore held in maps.
//
// It is **not** a second implementation of the transactional rules: RegisterArchiveChunk's epoch
// compare is a mutex here, which is trivially atomic and proves nothing about Postgres. That is
// deliberate and is the same posture FixtureRegistryStore takes toward the fence -- a fixture that
// quietly stood in for a serializable transaction would be the worst kind of green. The
// serializable half is proved in archive_pgstore_test.go against a real server.
type memoryArchives struct {
	mu         sync.Mutex
	workspaces map[string]WorkspaceArchiveSettings
	recovery   map[string]string
	archives   map[string]SessionArchive // by session id
	chunks     map[string]map[int]ArchiveChunk
	projs      map[string]map[int]ArchiveProjection
	wraps      map[string]ArchiveKeyWrap
	grants     map[string][]KeyGrant
	audit      []ArchiveAuditEvent
	auditErr   error
	nextID     int
	// recoveryErr, when set, makes the recovery-key read fail rather than answer "there is none".
	// The two must not produce the same response; see TestAnArchiveStoreFailureIsNotAVerdict.
	recoveryErr error
}

func newMemoryArchives() *memoryArchives {
	return &memoryArchives{
		workspaces: map[string]WorkspaceArchiveSettings{},
		recovery:   map[string]string{},
		archives:   map[string]SessionArchive{},
		chunks:     map[string]map[int]ArchiveChunk{},
		projs:      map[string]map[int]ArchiveProjection{},
		wraps:      map[string]ArchiveKeyWrap{},
		grants:     map[string][]KeyGrant{},
	}
}

func (m *memoryArchives) FindWorkspaceArchiveSettings(_ context.Context, workspaceID string) (WorkspaceArchiveSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	settings, ok := m.workspaces[workspaceID]
	if !ok {
		return WorkspaceArchiveSettings{}, fmt.Errorf("%w: workspace %q", ErrNotFound, workspaceID)
	}
	return settings, nil
}

func (m *memoryArchives) FindUserRecoveryPublicKey(_ context.Context, userID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.recoveryErr != nil {
		return "", m.recoveryErr
	}
	key, ok := m.recovery[userID]
	if !ok {
		return "", fmt.Errorf("%w: user %q", ErrNotFound, userID)
	}
	return key, nil
}

func (m *memoryArchives) CreateSessionArchive(_ context.Context, input CreateArchiveInput) (SessionArchive, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing, ok := m.archives[input.SessionID]; ok {
		return existing, nil
	}
	m.nextID++
	row := SessionArchive{
		ID: fmt.Sprintf("a-%d", m.nextID), SessionID: input.SessionID, WorkspaceID: input.WorkspaceID,
		OwnerUserID: input.OwnerUserID, MachineID: input.MachineID, Vendor: input.Vendor,
		Status: ArchiveActive, ParentSessionID: input.ParentSessionID,
		CreatedAt: 1, UpdatedAt: 1,
	}
	m.archives[input.SessionID] = row
	return row, nil
}

func (m *memoryArchives) FindSessionArchive(_ context.Context, sessionID string) (SessionArchive, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.archives[sessionID]
	if !ok {
		return SessionArchive{}, fmt.Errorf("%w: archive for session %q", ErrNotFound, sessionID)
	}
	return row, nil
}

func (m *memoryArchives) UpdateSessionArchiveStatus(_ context.Context, archiveID string, status SessionArchiveStatus) (SessionArchive, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for sessionID, row := range m.archives {
		if row.ID != archiveID {
			continue
		}
		row.Status = status
		m.archives[sessionID] = row
		return row, nil
	}
	return SessionArchive{}, fmt.Errorf("%w: archive %q", ErrNotFound, archiveID)
}

func (m *memoryArchives) IncrementArchiveKeyID(_ context.Context, archiveID string, _ *string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for sessionID, row := range m.archives {
		if row.ID != archiveID {
			continue
		}
		row.CurrentKeyID++
		m.archives[sessionID] = row
		return row.CurrentKeyID, nil
	}
	return 0, fmt.Errorf("%w: archive %q", ErrNotFound, archiveID)
}

func (m *memoryArchives) RegisterArchiveChunk(_ context.Context, input RegisterChunkInput) (ArchiveChunk, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if input.ExpectedKeyID != nil {
		current, ok := m.currentKeyLocked(input.ArchiveID)
		if !ok || current != *input.ExpectedKeyID {
			return ArchiveChunk{}, ErrArchiveKeyEpochChanged
		}
	}
	slots, ok := m.chunks[input.ArchiveID]
	if !ok {
		slots = map[int]ArchiveChunk{}
		m.chunks[input.ArchiveID] = slots
	}
	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	if existing, ok := slots[input.Index]; ok {
		if existing.Confirmed {
			return existing, nil
		}
		existing.KeyID = input.KeyID
		existing.ObjectKey = input.ObjectKey
		existing.FenceEpoch = input.FenceEpoch
		existing.Encoding = encoding
		slots[input.Index] = existing
		return existing, nil
	}
	chunk := ArchiveChunk{
		ArchiveID: input.ArchiveID, Index: input.Index,
		KeyID: input.KeyID, ObjectKey: input.ObjectKey,
		FenceEpoch: input.FenceEpoch, Encoding: encoding,
	}
	slots[input.Index] = chunk
	return chunk, nil
}

func (m *memoryArchives) currentKeyLocked(archiveID string) (int, bool) {
	for _, row := range m.archives {
		if row.ID == archiveID {
			return row.CurrentKeyID, true
		}
	}
	return 0, false
}

func (m *memoryArchives) ConfirmArchiveChunk(_ context.Context, input ConfirmChunkInput) (ArchiveChunk, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	slots := m.chunks[input.ArchiveID]
	chunk, ok := slots[input.Index]
	if !ok {
		return ArchiveChunk{}, fmt.Errorf("%w: chunk %d", ErrNotFound, input.Index)
	}
	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	fenceMatch := input.FenceEpoch == nil || (chunk.FenceEpoch != nil && *chunk.FenceEpoch == *input.FenceEpoch)
	encodingMatch := chunk.Encoding == "" || chunk.Encoding == encoding
	if !chunk.Confirmed && (input.ExpectedKeyID == nil || chunk.KeyID == *input.ExpectedKeyID) && fenceMatch && encodingMatch {
		chunk.Nonce = input.Nonce
		chunk.Size = input.Size
		chunk.SHA256 = input.SHA256
		chunk.Confirmed = true
		slots[input.Index] = chunk
		for sid, a := range m.archives {
			if a.ID == input.ArchiveID {
				a.ChunkCount++
				a.TotalBytes += int64(input.Size)
				m.archives[sid] = a
				break
			}
		}
	}
	return chunk, nil
}

func (m *memoryArchives) ListArchiveChunks(_ context.Context, archiveID string) ([]ArchiveChunk, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	chunks := []ArchiveChunk{}
	for _, chunk := range m.chunks[archiveID] {
		chunks = append(chunks, chunk)
	}
	sort.Slice(chunks, func(i, j int) bool {
		if chunks[i].KeyID != chunks[j].KeyID {
			return chunks[i].KeyID < chunks[j].KeyID
		}
		return chunks[i].Index < chunks[j].Index
	})
	return chunks, nil
}

func (m *memoryArchives) RegisterArchiveProjection(_ context.Context, input RegisterProjectionInput) (ArchiveProjection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if input.ExpectedKeyID != nil {
		current, ok := m.currentKeyLocked(input.ArchiveID)
		if !ok || current != *input.ExpectedKeyID {
			return ArchiveProjection{}, ErrArchiveKeyEpochChanged
		}
	}
	slots, ok := m.projs[input.ArchiveID]
	if !ok {
		slots = map[int]ArchiveProjection{}
		m.projs[input.ArchiveID] = slots
	}
	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	if existing, ok := slots[input.Revision]; ok {
		if existing.Confirmed {
			return existing, nil
		}
		existing.KeyID = input.KeyID
		existing.ObjectKey = input.ObjectKey
		existing.FenceEpoch = input.FenceEpoch
		existing.Encoding = encoding
		existing.CoversBytes = input.CoversBytes
		slots[input.Revision] = existing
		return existing, nil
	}
	projection := ArchiveProjection{
		ArchiveID: input.ArchiveID, Revision: input.Revision,
		KeyID: input.KeyID, ObjectKey: input.ObjectKey,
		FenceEpoch: input.FenceEpoch, Encoding: encoding, CoversBytes: input.CoversBytes,
	}
	slots[input.Revision] = projection
	return projection, nil
}

func (m *memoryArchives) ConfirmArchiveProjection(_ context.Context, input ConfirmProjectionInput) (ArchiveProjection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	slots := m.projs[input.ArchiveID]
	projection, ok := slots[input.Revision]
	if !ok {
		return ArchiveProjection{}, fmt.Errorf("%w: projection %d", ErrNotFound, input.Revision)
	}
	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	fenceMatch := input.FenceEpoch == nil || (projection.FenceEpoch != nil && *projection.FenceEpoch == *input.FenceEpoch)
	encodingMatch := projection.Encoding == "" || projection.Encoding == encoding
	if !projection.Confirmed && (input.ExpectedKeyID == nil || projection.KeyID == *input.ExpectedKeyID) && fenceMatch && encodingMatch {
		projection.Nonce = input.Nonce
		projection.Size = input.Size
		projection.SHA256 = input.SHA256
		projection.Confirmed = true
		slots[input.Revision] = projection
	}
	return projection, nil
}

func (m *memoryArchives) RecordArchiveAuditEvent(_ context.Context, event ArchiveAuditEvent) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.auditErr != nil {
		return m.auditErr
	}
	m.audit = append(m.audit, event)
	return nil
}

func (m *memoryArchives) WorkspaceArchiveBytes(_ context.Context, workspaceID string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var total int64
	for _, a := range m.archives {
		if a.WorkspaceID == workspaceID {
			total += a.TotalBytes
		}
	}
	return total, nil
}

func (m *memoryArchives) ListWorkspaceArchivesWithEncodings(_ context.Context, workspaceID string) ([]SessionArchive, map[string]archiveEncodingFlags, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []SessionArchive
	flags := map[string]archiveEncodingFlags{}
	for _, a := range m.archives {
		if a.WorkspaceID != workspaceID {
			continue
		}
		out = append(out, a)
		var f archiveEncodingFlags
		for _, c := range m.chunks[a.ID] {
			if !c.Confirmed {
				continue
			}
			if c.Encoding == EncodingRaw {
				f.HasRaw = true
			} else {
				f.HasSealed = true
			}
		}
		flags[a.ID] = f
	}
	return out, flags, nil
}

func (m *memoryArchives) DeleteSessionArchiveByID(_ context.Context, archiveID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for sid, a := range m.archives {
		if a.ID == archiveID {
			delete(m.archives, sid)
			delete(m.chunks, archiveID)
			delete(m.projs, archiveID)
			return true, nil
		}
	}
	return false, nil
}

func (m *memoryArchives) SealActiveMachineArchives(_ context.Context, machineID string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for sid, a := range m.archives {
		if a.MachineID != nil && *a.MachineID == machineID && a.Status == ArchiveActive {
			a.Status = ArchivePartial
			m.archives[sid] = a
			n++
		}
	}
	return n, nil
}

func (m *memoryArchives) ListArchiveProjections(_ context.Context, archiveID string) ([]ArchiveProjection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	projections := []ArchiveProjection{}
	for _, projection := range m.projs[archiveID] {
		projections = append(projections, projection)
	}
	sort.Slice(projections, func(i, j int) bool { return projections[i].Revision < projections[j].Revision })
	return projections, nil
}

func wrapKey(archiveID string, recipient ArchiveKeyWrapRecipient, keyID int) string {
	return fmt.Sprintf("%s\x00%s\x00%d", archiveID, recipient, keyID)
}

func (m *memoryArchives) UpsertArchiveKeyWrap(_ context.Context, input UpsertKeyWrapInput) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.wraps[wrapKey(input.ArchiveID, input.Recipient, input.KeyID)] = ArchiveKeyWrap(input)
	return nil
}

func (m *memoryArchives) FindArchiveKeyWrap(_ context.Context, archiveID string, recipient ArchiveKeyWrapRecipient, keyID int) (ArchiveKeyWrap, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	wrap, ok := m.wraps[wrapKey(archiveID, recipient, keyID)]
	if !ok {
		return ArchiveKeyWrap{}, fmt.Errorf("%w: key wrap", ErrNotFound)
	}
	return wrap, nil
}

func (m *memoryArchives) ListKeyGrants(_ context.Context, machineID, granteeUserID string) ([]KeyGrant, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.grants[machineID+"\x00"+granteeUserID], nil
}

// ---- the harness ----

// tokenAsPrincipal is the verifier every case here uses: the bearer token *is* the user id, so a
// test says who is calling by saying so. The gate itself -- bearer parsing, the machine-kind
// refusal, the 401 body -- is auth.RequireUserFrom's and is tested in internal/auth.
type tokenAsPrincipal struct{}

func (tokenAsPrincipal) Verify(_ context.Context, token string) (auth.Principal, error) {
	if token == "" || strings.HasPrefix(token, "machine:") {
		return auth.Principal{Kind: tokens.KindMachine, ID: strings.TrimPrefix(token, "machine:")}, nil
	}
	if token == "invalid" {
		return auth.Principal{}, errors.New("no")
	}
	// `user@device` names the device a user token was minted for, the `did` a real token carries.
	if user, device, ok := strings.Cut(token, "@"); ok {
		return auth.Principal{Kind: tokens.KindUser, ID: user, DeviceID: device}, nil
	}
	return auth.Principal{Kind: tokens.KindUser, ID: token}, nil
}

type recordedEvent struct {
	MachineID   string
	WorkspaceID string
	Name        string
	Payload     any
}

type recordingEmitter struct {
	mu     sync.Mutex
	events []recordedEvent
}

func (e *recordingEmitter) emitArchiveEvent(_ context.Context, machineID, workspaceID, name string, payload any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, recordedEvent{MachineID: machineID, WorkspaceID: workspaceID, Name: name, Payload: payload})
}

func (e *recordingEmitter) seen(name string) []recordedEvent {
	e.mu.Lock()
	defer e.mu.Unlock()
	var found []recordedEvent
	for _, event := range e.events {
		if event.Name == name {
			found = append(found, event)
		}
	}
	return found
}

type archiveHarness struct {
	// deps is the live wiring, so a case can break one dependency after the routes are mounted --
	// which is the only way to reach the store-failure paths through real HTTP.
	deps     *archiveDeps
	server   *httptest.Server
	store    *FixtureStore
	archives *memoryArchives
	fence    *FixtureRegistryStore
	emitter  *recordingEmitter
	storage  ArchiveStorage
}

// testAdmin and testWorkspace join server_test.go's principals rather than replacing them: these
// cases run in the same package and share `testOwner`, `testStranger`, `testMachine` and
// `testSession` with it, so a reader comparing the two files is looking at one world.
const (
	testAdmin     = "u-admin"
	testWorkspace = "ws-1"
)

// newArchiveHarness builds a relay whose archive plane is mounted over an in-memory store, with one
// workspace that has archiving on, one machine in it, and one session on that machine.
func newArchiveHarness(t *testing.T, withStorage bool) *archiveHarness {
	t.Helper()
	store := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true}},
		Sessions: []FixtureSession{{ID: testSession, MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: "member"},
			{WorkspaceID: testWorkspace, UserID: testAdmin, Role: "admin"},
		},
	})
	archives := newMemoryArchives()
	archives.workspaces[testWorkspace] = WorkspaceArchiveSettings{
		WorkspaceID: testWorkspace, ArchiveEnabled: true, OrgRecoveryPublicKey: pointer("org-pk"),
	}
	archives.recovery[testOwner] = "owner-pk"
	archives.recovery[testAdmin] = "admin-pk"

	harness := &archiveHarness{store: store, archives: archives, fence: store.Registry(), emitter: &recordingEmitter{}}
	if withStorage {
		harness.storage = testStorage(t, "http://127.0.0.1:9000")
	}
	routes, err := NewArchiveRoutes(ArchiveConfig{
		Store: store, Fence: store.Registry(), Archives: archives,
		Verifier: tokenAsPrincipal{}, Emitter: harness.emitter, Storage: harness.storage,
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(0, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewArchiveRoutes: %v", err)
	}
	harness.deps = routes.deps
	mux := http.NewServeMux()
	routes.register(mux)
	harness.server = httptest.NewServer(mux)
	t.Cleanup(harness.server.Close)
	return harness
}

// replaceStore swaps the lattice under a mounted route, for the cases that need a read to fail.
func (h *archiveHarness) replaceStore(t *testing.T, store Store) {
	t.Helper()
	h.deps.Store = store
}

// setFence swaps the fence reader under a mounted route.
func (h *archiveHarness) setFence(t *testing.T, fence archiveFence) {
	t.Helper()
	h.deps.Fence = fence
}

// call issues one authenticated request and decodes the JSON body.
func (h *archiveHarness) call(t *testing.T, method, path, token string, body any) (int, map[string]any) {
	t.Helper()
	status, _, raw := h.callRaw(t, method, path, token, body)
	decoded := map[string]any{}
	_ = json.Unmarshal(raw, &decoded)
	return status, decoded
}

// callRaw is call without the decode: the status, the content type, and the exact bytes.
//
// One case needs those rather than a decoded map. "These two refusals are the same answer" is a
// claim about what went over the wire, and comparing decoded maps would normalise away key order
// and framing -- so a body that had grown a distinguishing field could still compare equal.
func (h *archiveHarness) callRaw(t *testing.T, method, path, token string, body any) (int, string, []byte) {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("encoding the request: %v", err)
		}
		reader = bytes.NewReader(encoded)
	} else {
		reader = bytes.NewReader(nil)
	}
	request, err := http.NewRequest(method, h.server.URL+path, reader)
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := h.server.Client().Do(request)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = response.Body.Close() }()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("reading the response to %s %s: %v", method, path, err)
	}
	return response.StatusCode, response.Header.Get("Content-Type"), raw
}

// createArchive is the state every write case starts from.
func (h *archiveHarness) createArchive(t *testing.T, machineID *string) map[string]any {
	t.Helper()
	body := map[string]any{
		"sessionId": testSession, "workspaceId": testWorkspace,
		"ownerUserId": testOwner, "vendor": "claude",
	}
	if machineID != nil {
		body["machineId"] = *machineID
	}
	status, created := h.call(t, http.MethodPost, "/archives", testOwner, body)
	if status != http.StatusOK {
		t.Fatalf("POST /archives = %d: %v", status, created)
	}
	return created
}

// claim raises the fence mark the only way anything may: an uplink claim.
func (h *archiveHarness) claim(t *testing.T, epoch int, writerID string) {
	t.Helper()
	if _, err := h.fence.ClaimMachineFence(context.Background(), FenceClaimInput{
		MachineID: testMachine, FenceEpoch: epoch, WriterID: writerID, Now: time.Unix(0, 0).UTC(),
	}); err != nil {
		t.Fatalf("claiming the fence: %v", err)
	}
}

// ---- the headline ----

// Spec 1c's defect, stated as a test.
//
// # What used to happen
//
// The object key was deterministic in `(sessionId, keyId, index)` and carried no epoch. A presigned
// PUT stays valid for its whole TTL whatever the writer lease does afterwards, so a writer that
// registered a chunk and *then* lost the lease still held a URL addressing exactly the object the
// new writer would write. Its late upload replaced the ciphertext the holder's confirmed row points
// at. Refusing that writer's `confirm` does not undo an object write, and the relay never reads
// ciphertext, so the damage surfaced only at restore.
//
// # What this asserts
//
// Writer A holds the lease at epoch 1 and registers chunk 0. The fence advances to epoch 2 under
// writer B. B registers **the same chunk index**, and the two object keys differ -- so A's
// still-valid presigned URL cannot address B's object.
//
// # Mutation check
//
// Drop `FenceEpoch` from the ChunkObjectKeyInput in registerChunk (or the `e%d-` segment from
// chunkObjectKey) and this goes red on the "addressed the same object" line, because both writers
// then compute `ws/ws-1/sess/s-1/0-0.bin`.
func TestAFencedWriterCannotAddressTheHoldersChunk(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))

	// 1. Writer A holds the lease at epoch 1 and registers chunk 0.
	harness.claim(t, 1, "writer-a")
	status, first := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
		map[string]any{"index": 0, "fenceEpoch": 1, "writerId": "writer-a"})
	if status != http.StatusOK {
		t.Fatalf("writer A's registration = %d: %v", status, first)
	}
	firstKey, _ := first["objectKey"].(string)
	firstURL, _ := first["putUrl"].(string)
	if firstKey != "ws/ws-1/sess/s-1/0-e1-0.bin" {
		t.Fatalf("writer A addressed %q", firstKey)
	}

	// 2. The fence advances: writer B starts on the second host and its uplink claims epoch 2.
	harness.claim(t, 2, "writer-b")

	// A is now terminally fenced on the data routes, which is the *other* half of the fix and is
	// not sufficient on its own: A already holds a presigned URL.
	status, refused := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
		map[string]any{"index": 0, "fenceEpoch": 1, "writerId": "writer-a"})
	if status != http.StatusConflict || refused["code"] != "identity_fenced" {
		t.Fatalf("the superseded writer was answered %d %v", status, refused)
	}

	// 3. B registers the same chunk index.
	status, second := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
		map[string]any{"index": 0, "fenceEpoch": 2, "writerId": "writer-b"})
	if status != http.StatusOK {
		t.Fatalf("writer B's registration = %d: %v", status, second)
	}
	secondKey, _ := second["objectKey"].(string)
	secondURL, _ := second["putUrl"].(string)

	if firstKey == secondKey {
		t.Fatalf("both writers addressed the same object (%q); writer A's still-valid presigned "+
			"PUT can overwrite writer B's chunk", firstKey)
	}
	if secondKey != "ws/ws-1/sess/s-1/0-e2-0.bin" {
		t.Errorf("writer B addressed %q", secondKey)
	}
	// And the *URLs* differ in the path, not merely in the signature: the object key is what a
	// leaked URL reaches, so two identical paths under different signatures would still collide.
	if pathOf(t, firstURL) == pathOf(t, secondURL) {
		t.Fatalf("both presigned URLs address %q", pathOf(t, firstURL))
	}
}

func pathOf(t *testing.T, raw string) string {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("%q is not a URL: %v", raw, err)
	}
	return parsed.Path
}

// The other half of the same property: where no fence resolves, the **pre-F1 key shape** is kept.
//
// An archive whose objects were uploaded under `0-0.bin` must keep being addressed at `0-0.bin`, or
// its ciphertext becomes unreachable. So the epoch segment appears exactly when a lease was
// compared against and never as a default.
func TestAnArchiveWithNoResolvableFenceKeepsTheLegacyKeyShape(t *testing.T) {
	harness := newArchiveHarness(t, true)
	// No machineId persisted, and the archive's session is one the fixture does not know, so no
	// machine identity resolves at all -- checkWriterLease's first fail-open.
	harness.archives.archives["s-legacy"] = SessionArchive{
		ID: "a-legacy", SessionID: "s-legacy", WorkspaceID: testWorkspace,
		OwnerUserID: testOwner, Vendor: VendorClaude, Status: ArchiveActive,
	}
	// A live fence exists for the workspace's machine, so this is not "no fences anywhere".
	harness.claim(t, 4, "writer-a")

	status, registered := harness.call(t, http.MethodPost, "/archives/s-legacy/chunks", testOwner,
		map[string]any{"index": 0})
	if status != http.StatusOK {
		t.Fatalf("registering against a pre-T4 archive = %d: %v", status, registered)
	}
	if key, _ := registered["objectKey"].(string); key != "ws/ws-1/sess/s-legacy/0-0.bin" {
		t.Fatalf("a pre-T4 archive addressed %q, want the pre-F1 shape", key)
	}
}

// Reads use the **stored** key, never a recomputed one.
//
// This is what makes already-uploaded chunks survive a key-shape change: a chunk written before the
// epoch segment existed is still fetched from where it actually is.
func TestContentsPresignTheStoredObjectKey(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)

	// A chunk at a legacy address, confirmed, exactly as one uploaded before the epoch segment
	// existed would be on disk.
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{0: {
		ArchiveID: archiveID, Index: 0, KeyID: 0,
		ObjectKey: "ws/ws-1/sess/s-1/0-0.bin", Nonce: "n", Size: 9, Confirmed: true,
	}}

	status, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if status != http.StatusOK {
		t.Fatalf("GET contents = %d: %v", status, contents)
	}
	chunks, _ := contents["chunks"].([]any)
	if len(chunks) != 1 {
		t.Fatalf("contents returned %d chunks", len(chunks))
	}
	entry, _ := chunks[0].(map[string]any)
	getURL, _ := entry["getUrl"].(string)
	if want := "/cadre-archives/ws/ws-1/sess/s-1/0-0.bin"; pathOf(t, getURL) != want {
		t.Fatalf("the presigned GET addresses %q, want the stored key %q", pathOf(t, getURL), want)
	}
}

// ---- the verdict table ----

func TestTheChunkRoutesRefuseWhatRoutesTSRefuses(t *testing.T) {
	t.Run("a confirmed chunk is not re-registered", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0})
		if status != http.StatusOK {
			t.Fatalf("the first registration = %d", status)
		}
		status, _ = harness.call(t, http.MethodPut, "/archives/"+testSession+"/chunks/0", testOwner,
			map[string]any{"nonce": "n", "size": 12})
		if status != http.StatusOK {
			t.Fatalf("the confirmation = %d", status)
		}
		// Re-registering a sealed slot would overwrite ciphertext that is already encrypted under
		// the epoch the row carries.
		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0})
		if status != http.StatusConflict || body["code"] != "chunk_already_confirmed" {
			t.Fatalf("re-registering a confirmed chunk = %d %v", status, body)
		}
	})

	t.Run("a stale expectedKeyId is refused", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/rotate-key", testOwner,
			map[string]any{})
		if status != http.StatusOK {
			t.Fatalf("rotate-key = %d", status)
		}
		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0, "expectedKeyId": 0})
		if status != http.StatusConflict || body["code"] != "key_epoch_changed" {
			t.Fatalf("a stale epoch = %d %v", status, body)
		}
	})

	t.Run("a confirmation whose slot was re-stamped is refused", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		created := harness.createArchive(t, pointer(testMachine))
		archiveID, _ := created["id"].(string)
		harness.archives.chunks[archiveID] = map[int]ArchiveChunk{0: {
			ArchiveID: archiveID, Index: 0, KeyID: 3, ObjectKey: "ws/ws-1/sess/s-1/3-0.bin",
		}}
		status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/chunks/0", testOwner,
			map[string]any{"nonce": "n", "size": 12, "expectedKeyId": 0})
		if status != http.StatusConflict || body["code"] != "key_epoch_changed" {
			t.Fatalf("a confirmation against a re-stamped slot = %d %v", status, body)
		}
	})

	t.Run("a lease that has not been claimed is refused as not-established", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		harness.claim(t, 2, "writer-a")
		// Ahead of the mark: a second host whose uplink is partitioned. Allowing it would let it
		// write alongside the holder for as long as the partition lasts.
		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0, "fenceEpoch": 9, "writerId": "writer-c"})
		if status != http.StatusConflict || body["code"] != "lease_not_established" {
			t.Fatalf("an unclaimed lease = %d %v", status, body)
		}
		// And presenting nothing at all, once the identity has been claimed.
		status, body = harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0})
		if status != http.StatusConflict || body["code"] != "lease_not_established" {
			t.Fatalf("no lease at all = %d %v", status, body)
		}
	})

	t.Run("an archive that is not active refuses writes", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		status, _ := harness.call(t, http.MethodPatch, "/archives/"+testSession, testOwner,
			map[string]any{"status": "complete"})
		if status != http.StatusOK {
			t.Fatalf("PATCH = %d", status)
		}
		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0})
		if status != http.StatusConflict || body["error"] != "bad request" {
			t.Fatalf("registering against a completed archive = %d %v", status, body)
		}
	})

	t.Run("a workspace with archiving off refuses writes", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		settings := harness.archives.workspaces[testWorkspace]
		settings.ArchiveEnabled = false
		harness.archives.workspaces[testWorkspace] = settings

		for _, call := range []struct {
			method, path string
			body         any
		}{
			{http.MethodPost, "/archives/" + testSession + "/chunks", map[string]any{"index": 0}},
			{http.MethodPut, "/archives/" + testSession + "/chunks/0", map[string]any{"nonce": "n", "size": 1}},
			{http.MethodPatch, "/archives/" + testSession, map[string]any{"status": "complete"}},
		} {
			status, body := harness.call(t, call.method, call.path, testOwner, call.body)
			if status != http.StatusForbidden || body["error"] != "archive disabled for workspace" {
				t.Errorf("%s %s = %d %v", call.method, call.path, status, body)
			}
		}
	})
}

// A relay with no object store serves seven routes and refuses the two that mint URLs, which is the
// deployment `deps.archive === undefined` expresses.
func TestARelayWithNoObjectStoreRefusesOnlyTheURLRoutes(t *testing.T) {
	harness := newArchiveHarness(t, false)
	harness.createArchive(t, pointer(testMachine))

	for _, call := range []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/archives/" + testSession + "/chunks", map[string]any{"index": 0}},
		{http.MethodGet, "/archives/" + testSession + "/contents", nil},
	} {
		status, body := harness.call(t, call.method, call.path, testOwner, call.body)
		if status != http.StatusConflict || body["error"] != "archive storage not configured" {
			t.Errorf("%s %s = %d %v", call.method, call.path, status, body)
		}
	}
	// The metadata half still works, which is the point of serving it at all.
	if status, _ := harness.call(t, http.MethodGet, "/archives/"+testSession, testOwner, nil); status != http.StatusOK {
		t.Errorf("GET /archives = %d with no object store", status)
	}
}

func TestTheArchiveRoutesAuthorize(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))

	// A user in nothing sees nothing, on every route -- and is told nothing either: the producing
	// machine does not admit them, so every route answers the 404 a missing archive gets (#139).
	for _, call := range []struct {
		method, path string
		body         any
		want         int
	}{
		{http.MethodGet, "/archives/" + testSession, nil, http.StatusNotFound},
		{http.MethodGet, "/archives/" + testSession + "/contents", nil, http.StatusNotFound},
		{http.MethodPatch, "/archives/" + testSession, map[string]any{"status": "failed"}, http.StatusNotFound},
		{http.MethodPost, "/archives/" + testSession + "/chunks", map[string]any{"index": 0}, http.StatusNotFound},
		{http.MethodPost, "/archives/" + testSession + "/keywraps",
			map[string]any{"recipient": "owner", "boxed": "b", "nonce": "n", "senderPublicKey": "p"},
			http.StatusNotFound},
	} {
		if status, body := harness.call(t, call.method, call.path, testStranger, call.body); status != call.want {
			t.Errorf("%s %s as a stranger = %d %v, want %d", call.method, call.path, status, body, call.want)
		}
	}

	// No credential at all is 401, and a *machine* credential is refused with the same 401 -- the
	// archive routes authenticate as the user, and a machine token acting as its owner here would
	// be a confused deputy.
	if status, _ := harness.call(t, http.MethodGet, "/archives/"+testSession, "", nil); status != http.StatusUnauthorized {
		t.Errorf("a machine credential = %d, want 401", status)
	}
	if status, _ := harness.call(t, http.MethodGet, "/archives/"+testSession, "invalid", nil); status != http.StatusUnauthorized {
		t.Errorf("an invalid token = %d, want 401", status)
	}

	// An ordinary workspace member is not entitled to write *another user's* transcript archive,
	// even though CanWrite would admit them: they could otherwise pre-confirm the owner's next
	// chunk index or mark the archive complete.
	harness.store.fixture.WorkspaceMembers = append(harness.store.fixture.WorkspaceMembers,
		FixtureMember{WorkspaceID: testWorkspace, UserID: "u-colleague", Role: "member"})
	status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", "u-colleague",
		map[string]any{"index": 0})
	if status != http.StatusForbidden {
		t.Errorf("a workspace member writing another user's archive = %d %v", status, body)
	}
	// A manager may, which is the rule the keywraps route already applied.
	if status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testAdmin,
		map[string]any{"index": 1}); status != http.StatusOK {
		t.Errorf("an admin writing the archive = %d", status)
	}
}

// A rotation *adds* a wrap rather than replacing one, so a reader who held the key across the
// rotation can still open the chunks written before it.
func TestContentsHandBackOneUnwrapPerEpochTheChunksSpan(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)

	deposit := func(keyID int, boxed string) {
		t.Helper()
		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testOwner,
			map[string]any{"keyId": keyID, "recipient": "owner", "boxed": boxed, "nonce": "n", "senderPublicKey": "p"})
		if status != http.StatusOK {
			t.Fatalf("depositing a wrap at epoch %d = %d %v", keyID, status, body)
		}
	}
	deposit(0, "boxed-at-0")
	deposit(1, "boxed-at-1")

	// One confirmed chunk under each epoch.
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{
		0: {ArchiveID: archiveID, Index: 0, KeyID: 0, ObjectKey: "k0", Nonce: "n", Size: 1, Confirmed: true},
		1: {ArchiveID: archiveID, Index: 1, KeyID: 1, ObjectKey: "k1", Nonce: "n", Size: 1, Confirmed: true},
	}

	status, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if status != http.StatusOK {
		t.Fatalf("GET contents = %d: %v", status, contents)
	}
	unwraps, _ := contents["unwraps"].([]any)
	boxed := []string{}
	for _, raw := range unwraps {
		entry, _ := raw.(map[string]any)
		if entry["kind"] == "owner" {
			value, _ := entry["boxed"].(string)
			boxed = append(boxed, value)
		}
	}
	if len(boxed) != 2 || boxed[0] != "boxed-at-0" || boxed[1] != "boxed-at-1" {
		t.Fatalf("owner unwraps = %v, want one per epoch the chunks span", boxed)
	}
}

func TestRotationAfterWorkspaceMoveStaysWithTheArchive(t *testing.T) {
	for _, source := range []string{"recorded machine", "legacy session lookup"} {
		t.Run(source, func(t *testing.T) {
			harness := newArchiveHarness(t, true)
			harness.createArchive(t, pointer(testMachine))
			if source == "legacy session lookup" {
				harness.archives.mu.Lock()
				archive := harness.archives.archives[testSession]
				archive.MachineID = nil
				harness.archives.archives[testSession] = archive
				harness.archives.mu.Unlock()
			}

			fixture := harness.store.fixture
			fixture.Machines = []FixtureMachine{fixture.Machines[0]}
			fixture.Machines[0].WorkspaceID = "ws-moved"
			fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testStranger, Role: ShareObserver}}
			harness.replaceStore(t, NewFixtureStore(fixture))

			path := "/archives/" + testSession
			status, body := harness.call(t, http.MethodGet, path, testAdmin, nil)
			if status != http.StatusOK || body["workspaceId"] != testWorkspace {
				t.Fatalf("read retained archive = %d %v", status, body)
			}
			if status, body := harness.call(t, http.MethodGet, path+"/contents", testAdmin, nil); status != http.StatusOK {
				t.Fatalf("read retained archive contents = %d %v", status, body)
			}
			if status, body := harness.call(t, http.MethodGet, path+"/contents", testStranger, nil); status != http.StatusOK {
				t.Fatalf("read retained contents through a machine share = %d %v", status, body)
			}

			status, body = harness.call(t, http.MethodPost, path+"/rotate-key", testAdmin,
				map[string]any{"operationId": "archive-rotation"})
			if status != http.StatusOK || body["newKeyId"] != float64(1) {
				t.Fatalf("rotate retained archive = %d %v", status, body)
			}
			if rotations := harness.emitter.seen("session.rotate-key"); len(rotations) != 0 {
				t.Fatalf("retained archive rotation reached a moved machine: %+v", rotations)
			}
		})
	}
}

// The two REST-side bridges reach the target machine's uplink and nothing else.
func TestForkAndRotateReachTheMachinesUplink(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))

	status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/rotate-key", testOwner,
		map[string]any{"operationId": "op-1"})
	if status != http.StatusOK || body["newKeyId"] != float64(1) {
		t.Fatalf("rotate-key = %d %v", status, body)
	}
	rotations := harness.emitter.seen("session.rotate-key")
	if len(rotations) != 1 || rotations[0].MachineID != testMachine || rotations[0].WorkspaceID != testWorkspace {
		t.Fatalf("rotate-key emitted %+v", rotations)
	}

	status, body = harness.call(t, http.MethodPost, "/archives/"+testSession+"/fork", testOwner,
		map[string]any{"targetMachineId": testMachine, "newSessionId": "s-fork", "cwd": "/repo"})
	if status != http.StatusOK || body["newSessionId"] != "s-fork" {
		t.Fatalf("fork = %d %v", status, body)
	}
	forks := harness.emitter.seen("session.fork")
	if len(forks) != 1 || forks[0].MachineID != testMachine || forks[0].WorkspaceID != testWorkspace {
		t.Fatalf("fork emitted %+v", forks)
	}
	event, _ := forks[0].Payload.(sessionForkEvent)
	if event.ParentSessionID != testSession || event.Vendor != "claude" || event.WorkspaceID != testWorkspace {
		t.Errorf("the fork event carried %+v", event)
	}

	// A new session id that already names a session is refused: a daemon told to resume into it
	// would either be refused locally or adopt someone else's.
	status, body = harness.call(t, http.MethodPost, "/archives/"+testSession+"/fork", testOwner,
		map[string]any{"targetMachineId": testMachine, "newSessionId": testSession})
	if status != http.StatusConflict || body["error"] != "newSessionId already in use" {
		t.Errorf("a colliding fork = %d %v", status, body)
	}
}

// The bodies are decoded the way zod decodes them, which on this plane matters most for the writer
// lease: a `null` must not read as "no lease presented" and then be served leniently.
func TestArchiveBodiesAreValidatedLikeTheirSchemas(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))

	for name, body := range map[string]any{
		"a null fenceEpoch":        map[string]any{"index": 0, "fenceEpoch": nil, "writerId": "w"},
		"a zero fenceEpoch":        map[string]any{"index": 0, "fenceEpoch": 0, "writerId": "w"},
		"a fractional index":       map[string]any{"index": 1.5},
		"a negative index":         map[string]any{"index": -1},
		"a string index":           map[string]any{"index": "0"},
		"an empty writerId":        map[string]any{"index": 0, "fenceEpoch": 1, "writerId": ""},
		"a case-shifted member":    map[string]any{"Index": 0},
		"a negative expectedKeyId": map[string]any{"index": 0, "expectedKeyId": -1},
	} {
		if status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner, body); status != http.StatusBadRequest {
			t.Errorf("%s = %d, want 400", name, status)
		}
	}

	// A zero-byte chunk has nothing to decrypt, and `size` is `.positive()`.
	if status, _ := harness.call(t, http.MethodPut, "/archives/"+testSession+"/chunks/0", testOwner,
		map[string]any{"nonce": "n", "size": 0}); status != http.StatusBadRequest {
		t.Errorf("a zero-size confirmation was accepted")
	}
	// rotate-key is the one route whose body may be absent entirely.
	if status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/rotate-key", testOwner, nil); status != http.StatusOK {
		t.Errorf("rotate-key with no body was refused")
	}
}

// A store failure is 500, never a denial and never a 200 with a field quietly nulled.
//
// Every case here was a defect an independent review found in the first version of this port, and
// each has the same shape: an outage answered as though it were a verdict. On this plane that is
// worse than it sounds -- a daemon told 403 has been told it may not archive this session and
// stops, and a client told `ownerRecoveryPublicKey: null` has been told the owner cannot recover
// the archive.
func TestAnArchiveStoreFailureIsNotAVerdict(t *testing.T) {
	t.Run("a lattice read that fails does not deny", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		harness.replaceStore(t, brokenStore{})

		status, body := harness.call(t, http.MethodGet, "/archives/"+testSession, testOwner, nil)
		if status != http.StatusInternalServerError {
			t.Fatalf("a lattice outage answered %d %v, want 500", status, body)
		}
	})

	t.Run("an unreadable recovery key is not a null one", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		harness.archives.recoveryErr = errors.New("postgres is unreachable")

		status, body := harness.call(t, http.MethodGet, "/archives/"+testSession, testOwner, nil)
		if status != http.StatusInternalServerError {
			t.Fatalf("an unreadable recovery key answered %d %v, want 500", status, body)
		}
	})

	t.Run("an unreadable fence does not admit a write", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		harness.claim(t, 2, "writer-a")
		harness.setFence(t, brokenFence{})

		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/chunks", testOwner,
			map[string]any{"index": 0, "fenceEpoch": 2, "writerId": "writer-a"})
		if status != http.StatusInternalServerError {
			t.Fatalf("an unreadable fence answered %d %v, want 500 rather than a lease verdict", status, body)
		}
	})
}

// `POST /archives` is the one route that distinguishes a workspace that is gone from one with
// archiving off, because the caller named the workspace and can be told it does not exist.
func TestCreatingAnArchiveInAMissingWorkspaceIs404(t *testing.T) {
	harness := newArchiveHarness(t, true)
	status, body := harness.call(t, http.MethodPost, "/archives", testOwner, map[string]any{
		"sessionId": "s-nowhere", "workspaceId": "ws-gone",
		"ownerUserId": testOwner, "vendor": "claude",
	})
	if status != http.StatusNotFound || body["error"] != "not found" {
		t.Fatalf("creating in a missing workspace = %d %v, want 404 not found", status, body)
	}

	// And an owner with no recovery key is 412 rather than an archive nobody could ever open.
	harness.archives.workspaces["ws-empty"] = WorkspaceArchiveSettings{WorkspaceID: "ws-empty", ArchiveEnabled: true}
	harness.store.fixture.WorkspaceMembers = append(harness.store.fixture.WorkspaceMembers,
		FixtureMember{WorkspaceID: "ws-empty", UserID: testOwner, Role: "member"})
	status, body = harness.call(t, http.MethodPost, "/archives", testOwner, map[string]any{
		"sessionId": "s-no-recovery", "workspaceId": "ws-empty",
		"ownerUserId": testOwner, "vendor": "claude",
	})
	if status != http.StatusOK {
		t.Fatalf("a workspace with a recovery-holding owner = %d %v", status, body)
	}
	delete(harness.archives.recovery, testOwner)
	status, body = harness.call(t, http.MethodPost, "/archives", testOwner, map[string]any{
		"sessionId": "s-no-recovery-2", "workspaceId": "ws-empty",
		"ownerUserId": testOwner, "vendor": "claude",
	})
	if status != http.StatusPreconditionFailed || body["error"] != "session owner has no recovery key" {
		t.Fatalf("an owner with no recovery key = %d %v, want 412", status, body)
	}
}

// `POST /archives` authorizes on the body's `workspaceId` and the store keys on its `sessionId`, so
// the row that comes back need not be the one the caller proved anything about.
//
// # What used to happen
//
// `CreateSessionArchive` inserts `ON CONFLICT ("sessionId") DO NOTHING` and re-reads the row that
// won, and that re-read has no workspace predicate. So a caller who may write in workspace A named
// a `sessionId` archived in workspace B and was handed B's row: its `id`, `ownerUserId`,
// `machineId`, `chunkCount` and `currentKeyId`. The *write* was always safe -- `DO NOTHING` -- but
// the response was metadata disclosure plus a confirmation oracle, and session ids travel in
// routing metadata rather than being secrets.
//
// # What this asserts
//
// The refusal is the **same answer** the route already gives when there is nothing to be found:
// the same status, the same response bytes, the same content type, and not one field of the other
// workspace's row. Compared against a live 404 from the same handler rather than against a literal,
// so a change to either answer that separates them fails here.
//
// # What this deliberately does not assert
//
// That a caller cannot tell an *occupied* session id from a free one. They can: a free id is 200
// and this is 404, which is what a create-if-absent on a globally unique column costs. The route's
// comment says so, and closing it needs a schema or a §9.1 change rather than a response tweak.
//
// # Mutation check
//
// Drop the `row.WorkspaceID != input.WorkspaceID` guard from createArchive and the subtest goes red
// on the status line with 200 and B's archive id in the body.
func TestCreatingAnArchiveCannotReadAnotherWorkspacesRow(t *testing.T) {
	// The victim: an archive in a workspace the caller is a member of nothing in, with every field
	// that would be worth stealing set to something recognisable.
	victim := SessionArchive{
		ID: "a-victim", SessionID: "s-victim", WorkspaceID: "ws-other",
		OwnerUserID: "u-victim", MachineID: pointer("m-victim"), Vendor: VendorCodex,
		Status: ArchiveActive, CurrentKeyID: 7, ChunkCount: 12, TotalBytes: 4096,
		CreatedAt: 1, UpdatedAt: 2,
	}

	t.Run("a foreign session id is answered as though nothing were there", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.archives.archives[victim.SessionID] = victim

		status, contentType, raw := harness.callRaw(t, http.MethodPost, "/archives", testOwner, map[string]any{
			"sessionId": victim.SessionID, "workspaceId": testWorkspace,
			"ownerUserId": testOwner, "vendor": "claude",
		})
		if status != http.StatusNotFound {
			t.Fatalf("naming another workspace's session id = %d %s, want 404", status, raw)
		}
		// Nothing of B's row survives into the answer. Asserted against the *whole* body rather than
		// as a field-by-field denial list, so a field added to archiveInfo later cannot slip through
		// this test.
		if string(raw) != `{"error":"not found"}` {
			t.Fatalf("the refusal carried %s, want only the not-found error", raw)
		}

		// And it is the route's other not-found, byte for byte and header for header.
		refStatus, refContentType, refRaw := harness.callRaw(t, http.MethodPost, "/archives", testOwner, map[string]any{
			"sessionId": "s-untouched", "workspaceId": "ws-gone",
			"ownerUserId": testOwner, "vendor": "claude",
		})
		if refStatus != status {
			t.Errorf("a foreign session id = %d and a missing workspace = %d", status, refStatus)
		}
		if !bytes.Equal(raw, refRaw) {
			t.Errorf("a foreign session id answered %s and a missing workspace %s", raw, refRaw)
		}
		if contentType != refContentType {
			t.Errorf("a foreign session id answered %q and a missing workspace %q", contentType, refContentType)
		}

		// The write was safe before this fix and stays safe: the victim's row is untouched.
		if stored := harness.archives.archives[victim.SessionID]; stored != victim {
			t.Errorf("the refused create modified the other workspace's row: %+v", stored)
		}
	})

	// The reason the re-read exists at all. A daemon whose response was lost retries, and a retry in
	// the caller's *own* workspace must still be handed its archive rather than the refusal above --
	// fixing the leak by refusing every conflict would 404 every legitimate retry.
	t.Run("a retry in the caller's own workspace still gets its archive", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		first := harness.createArchive(t, pointer(testMachine))

		status, second := harness.call(t, http.MethodPost, "/archives", testOwner, map[string]any{
			"sessionId": testSession, "workspaceId": testWorkspace,
			"ownerUserId": testOwner, "vendor": "claude", "machineId": testMachine,
		})
		if status != http.StatusOK {
			t.Fatalf("re-posting the same create = %d %v, want the archive back", status, second)
		}
		if second["id"] != first["id"] || second["id"] == nil {
			t.Fatalf("the retry got archive %v, want the first one %v", second["id"], first["id"])
		}
	})
}

// The two URL-minting routes answer "no object store" **before** authenticating, which is the order
// routes.ts checks in: `deps.archive === undefined` is the first line of both handlers.
func TestTheStorageCheckRunsBeforeAuthentication(t *testing.T) {
	harness := newArchiveHarness(t, false)
	for _, path := range []string{"/archives/" + testSession + "/chunks", "/archives/" + testSession + "/contents"} {
		method := http.MethodPost
		if strings.HasSuffix(path, "/contents") {
			method = http.MethodGet
		}
		request, err := http.NewRequest(method, harness.server.URL+path, bytes.NewReader([]byte(`{"index":0}`)))
		if err != nil {
			t.Fatalf("building the request: %v", err)
		}
		response, err := harness.server.Client().Do(request) // no Authorization header at all
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusConflict {
			t.Errorf("unauthenticated %s %s on a storage-less relay = %d, want 409", method, path, response.StatusCode)
		}
	}
}
