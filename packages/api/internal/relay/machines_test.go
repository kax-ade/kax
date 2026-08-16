package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// The ten machine routes, driven over real HTTP.
//
// # What these cases are for, and what they are not
//
// They are an authorization matrix, not a smoke test. The migration spec §4 argues the point at
// length: deleting a rule and watching one test go red proves the rule is reachable and cannot detect
// a route given `CanWrite` where TypeScript required `CanManage`, or one that answers 403 where
// TypeScript concealed with 401. So every route gets rows for principal kind (user / machine /
// anonymous), role source (owner / sharee / workspace member / nothing) and target identity, and the
// concealing routes additionally get a byte-identity row.
//
// The world every case runs in:
//
//	ws-1   testOwner=owner, testAdmin=admin, u-viewer=viewer, u-keyless=member (no device key)
//	m-1    owned by testOwner, in ws-1
//	m-personal owned by testOwner, in no workspace
//	testStranger is in nothing

type machineHarness struct {
	deps     *machineDeps
	server   *httptest.Server
	store    *FixtureStore
	registry *FixtureRegistryStore
	grants   *memoryArchives
	live     *fakeLiveness
	announce *recordingAnnouncer
}

// fakeLiveness stands in for the machine registry: a set of machines this node holds an uplink for.
type fakeLiveness struct {
	mu       sync.Mutex
	up       map[string]bool
	adverts  map[string]MachineAdvertisement
	fallback MachineAdvertisement
}

func (f *fakeLiveness) online(machineID string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.up[machineID]
}

func (f *fakeLiveness) advertisement(machineID string) MachineAdvertisement {
	f.mu.Lock()
	defer f.mu.Unlock()
	if advert, ok := f.adverts[machineID]; ok {
		return advert
	}
	return f.fallback
}

type announcedFrame struct {
	MachineID string
	Name      string
	Payload   any
}

type recordingAnnouncer struct {
	mu sync.Mutex
	// dropped makes the announcer behave like a relay node that cannot reach the daemon: the frame
	// is recorded as *not sent*. It is how the backstop's premise is reproduced without a network.
	dropped bool
	frames  []announcedFrame
}

func (a *recordingAnnouncer) emitToUplink(machineID, name string, payload any) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.dropped {
		return
	}
	a.frames = append(a.frames, announcedFrame{MachineID: machineID, Name: name, Payload: payload})
}

func (a *recordingAnnouncer) seen(name string) []announcedFrame {
	a.mu.Lock()
	defer a.mu.Unlock()
	var found []announcedFrame
	for _, frame := range a.frames {
		if frame.Name == name {
			found = append(found, frame)
		}
	}
	return found
}

const testPersonalMachine = "m-personal"

func machineFixture() Fixture {
	return Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Name: "desk"},
			{ID: testPersonalMachine, OwnerUserID: testOwner, Name: "laptop"},
		},
		Sessions: []FixtureSession{{ID: testSession, MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: RoleOwner},
			{WorkspaceID: testWorkspace, UserID: testAdmin, Role: RoleAdmin},
			{WorkspaceID: testWorkspace, UserID: "u-viewer", Role: RoleViewer},
			{WorkspaceID: testWorkspace, UserID: "u-keyless", Role: RoleMember},
		},
		Users: []FixtureUser{
			{ID: testOwner, DisplayName: "Owner", PublicKey: "pk-owner"},
			{ID: testAdmin, DisplayName: "Admin", PublicKey: "pk-admin"},
			{ID: "u-viewer", DisplayName: "Viewer", PublicKey: "pk-viewer"},
			{ID: "u-keyless", DisplayName: "Keyless"},
			{ID: testStranger, DisplayName: "Stranger", PublicKey: "pk-stranger"},
		},
	}
}

func newMachineHarness(t *testing.T) *machineHarness {
	t.Helper()
	store := NewFixtureStore(machineFixture())
	harness := &machineHarness{
		store:    store,
		registry: store.Registry(),
		grants:   newMemoryArchives(),
		live:     &fakeLiveness{up: map[string]bool{}, adverts: map[string]MachineAdvertisement{}},
		announce: &recordingAnnouncer{},
	}
	routes, err := NewMachineRoutes(MachineConfig{
		Store: store, Sessions: store.Registry(), Grants: harness.grants,
		Fences: store.Registry(), Writes: store.Registry(), Verifier: tokenAsPrincipal{},
		Liveness: harness.live, Announce: harness.announce,
		Ice:    IceConfig{},
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewMachineRoutes: %v", err)
	}
	harness.deps = routes.deps
	mux := http.NewServeMux()
	routes.register(mux)
	harness.server = httptest.NewServer(mux)
	t.Cleanup(harness.server.Close)
	return harness
}

// response is one raw answer, kept as bytes so byte-identity can be asserted on the body rather than
// on a decoded shape -- which would compare equal for two bodies that differ in whitespace or key
// order, and those are exactly the differences a probing caller can measure.
type response struct {
	Status      int
	ContentType string
	Body        string
}

func (r response) json(t *testing.T, into any) {
	t.Helper()
	if err := json.Unmarshal([]byte(r.Body), into); err != nil {
		t.Fatalf("decoding %q: %v", r.Body, err)
	}
}

// call issues one request. An empty token sends **no** `Authorization` header at all, which is the
// anonymous case; `machine:<id>` presents a machine token (see tokenAsPrincipal).
func (h *machineHarness) call(t *testing.T, method, path, token string, body any) response {
	t.Helper()
	var reader io.Reader = bytes.NewReader(nil)
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("encoding the request: %v", err)
		}
		reader = bytes.NewReader(encoded)
	}
	request, err := http.NewRequest(method, h.server.URL+path, reader)
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	answer, err := h.server.Client().Do(request)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = answer.Body.Close() }()
	raw, err := io.ReadAll(answer.Body)
	if err != nil {
		t.Fatalf("reading %s %s: %v", method, path, err)
	}
	return response{
		Status:      answer.StatusCode,
		ContentType: answer.Header.Get("Content-Type"),
		Body:        string(raw),
	}
}

// ---- concealment ------------------------------------------------------------------------------

// The refusals of the concealing routes must be indistinguishable, and "indistinguishable" is
// asserted on the bytes rather than on the status.
//
// The three callers a probing attacker can be: one holding a valid token asking about an id that
// does not exist, one holding a valid token asking about an id that does exist and is not theirs,
// and one holding no credential at all. If any pair of those differs by a byte, the route is an
// enumeration oracle -- which is precisely what `POST /machines/{id}/key-grants` was until issue
// #104 item 2, and it is on this list.
func TestTheMachineRefusalsAreByteIdentical(t *testing.T) {
	grant := map[string]any{
		"scope": "machine", "machineId": testMachine, "granteeUserId": testStranger,
		"boxedKey": "k", "nonce": "n", "senderPublicKey": "s",
	}
	unknownGrant := map[string]any{
		"scope": "machine", "machineId": "m-nope", "granteeUserId": testStranger,
		"boxedKey": "k", "nonce": "n", "senderPublicKey": "s",
	}
	cases := []struct {
		name string
		// method and the two paths: one naming a machine that does not exist, one naming a machine
		// that does and that `testStranger` has no relationship with.
		method           string
		unknownPath      string
		unauthorisedPath string
		unknownBody      any
		unauthorisedBody any
		conceals         string
	}{
		{
			name: "GET /machines/{id}/sessions", method: http.MethodGet,
			unknownPath: "/machines/m-nope/sessions", unauthorisedPath: "/machines/" + testMachine + "/sessions",
			conceals: "machine existence",
		},
		{
			name: "GET /machines/{id}/keys", method: http.MethodGet,
			unknownPath: "/machines/m-nope/keys", unauthorisedPath: "/machines/" + testMachine + "/keys",
			conceals: "machine existence, and that workspace membership is not enough here",
		},
		{
			name: "POST /machines/{id}/key-grants", method: http.MethodPost,
			unknownPath: "/machines/m-nope/key-grants", unauthorisedPath: "/machines/" + testMachine + "/key-grants",
			unknownBody: unknownGrant, unauthorisedBody: grant,
			conceals: "machine existence and workspace attachment (issue #104 item 2)",
		},
		{
			name: "GET /machines/{id}/owner", method: http.MethodGet,
			unknownPath: "/machines/m-nope/owner", unauthorisedPath: "/machines/" + testMachine + "/owner",
			conceals: "machine existence and ownership",
		},
		{
			name: "GET /machines/{id}/fence", method: http.MethodGet,
			unknownPath: "/machines/m-nope/fence", unauthorisedPath: "/machines/" + testMachine + "/fence",
			conceals: "machine existence and ownership",
		},
		{
			name: "GET /machines/{id}/shares", method: http.MethodGet,
			unknownPath: "/machines/m-nope/shares", unauthorisedPath: "/machines/" + testMachine + "/shares",
			conceals: "machine existence and ownership",
		},
		{
			name: "POST /machines/{id}/shares", method: http.MethodPost,
			unknownPath: "/machines/m-nope/shares", unauthorisedPath: "/machines/" + testMachine + "/shares",
			unknownBody:      map[string]any{"userId": testAdmin, "role": "collaborator"},
			unauthorisedBody: map[string]any{"userId": testAdmin, "role": "collaborator"},
			conceals:         "machine existence and ownership",
		},
		{
			name: "DELETE /machines/{id}/shares/{userId}", method: http.MethodDelete,
			unknownPath:      "/machines/m-nope/shares/" + testAdmin,
			unauthorisedPath: "/machines/" + testMachine + "/shares/" + testAdmin,
			conceals:         "machine existence, ownership, and whether the share exists",
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newMachineHarness(t)
			unknown := harness.call(t, testCase.method, testCase.unknownPath, testStranger, testCase.unknownBody)
			unauthorised := harness.call(t, testCase.method, testCase.unauthorisedPath, testStranger, testCase.unauthorisedBody)
			anonymous := harness.call(t, testCase.method, testCase.unauthorisedPath, "", testCase.unauthorisedBody)

			if unknown.Status != http.StatusUnauthorized {
				t.Fatalf("an unknown machine answered %d, want 401 (%s)", unknown.Status, testCase.conceals)
			}
			if unknown != unauthorised {
				t.Fatalf("an unknown machine and an unauthorised one are distinguishable:\n"+
					"  unknown:      %+v\n  unauthorised: %+v\nThis route conceals %s.",
					unknown, unauthorised, testCase.conceals)
			}
			if unknown != anonymous {
				t.Fatalf("an authenticated refusal and an anonymous one are distinguishable:\n"+
					"  authenticated: %+v\n  anonymous:     %+v", unknown, anonymous)
			}
			if unknown.ContentType != "application/json; charset=utf-8" {
				t.Fatalf("the refusal's content type is %q", unknown.ContentType)
			}
			if unknown.Body != `{"error":"unauthorized"}` {
				t.Fatalf("the refusal's body is %q", unknown.Body)
			}
		})
	}
}

// A workspace member who is neither the machine's owner nor an explicit sharee is refused by the
// four owner-only reads, and refused *identically* -- their 401 must not differ from a stranger's,
// or "I am in this machine's workspace" becomes measurable.
func TestAWorkspaceAdminIsNotAMachineOwner(t *testing.T) {
	harness := newMachineHarness(t)
	for _, path := range []string{"/owner", "/fence", "/shares"} {
		admin := harness.call(t, http.MethodGet, "/machines/"+testMachine+path, testAdmin, nil)
		stranger := harness.call(t, http.MethodGet, "/machines/"+testMachine+path, testStranger, nil)
		if admin.Status != http.StatusUnauthorized {
			t.Fatalf("%s admitted a workspace admin with %d; this route is machine-owner-only", path, admin.Status)
		}
		if admin != stranger {
			t.Fatalf("%s tells a workspace admin apart from a stranger:\n  admin:    %+v\n  stranger: %+v",
				path, admin, stranger)
		}
	}
	// ...and the same for the two owner-only writes.
	created := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/shares", testAdmin,
		map[string]any{"userId": testStranger, "role": "collaborator"})
	if created.Status != http.StatusUnauthorized {
		t.Fatalf("POST /shares admitted a workspace admin with %d", created.Status)
	}
	removed := harness.call(t, http.MethodDelete, "/machines/"+testMachine+"/shares/"+testStranger, testAdmin, nil)
	if removed.Status != http.StatusUnauthorized {
		t.Fatalf("DELETE /shares admitted a workspace admin with %d", removed.Status)
	}
}

// ---- GET /machines ----------------------------------------------------------------------------

func TestTheMachineListIsFilteredPerRow(t *testing.T) {
	harness := newMachineHarness(t)
	harness.live.up[testMachine] = true

	owner := harness.call(t, http.MethodGet, "/machines", testOwner, nil)
	var owned []MachineInfo
	owner.json(t, &owned)
	if len(owned) != 2 {
		t.Fatalf("the owner sees %d machines, want both: %v", len(owned), owned)
	}
	if !owned[0].Online {
		t.Fatalf("liveness is not carried into the listing: %+v", owned[0])
	}

	// A workspace member reaches the workspace machine through the machine layer's fall-through, and
	// **not** the personal one -- which is the whole of what the narrowing bought.
	admin := harness.call(t, http.MethodGet, "/machines", testAdmin, nil)
	var visible []MachineInfo
	admin.json(t, &visible)
	if len(visible) != 1 || visible[0].MachineID != testMachine {
		t.Fatalf("a workspace admin sees %v, want only %q", visible, testMachine)
	}

	// A stranger sees nothing, and sees it as `[]` rather than `null`: the schema is an array and a
	// client that did `.map` over the body would throw on null.
	stranger := harness.call(t, http.MethodGet, "/machines", testStranger, nil)
	if stranger.Body != "[]" {
		t.Fatalf("a stranger's machine list is %q, want []", stranger.Body)
	}
}

func TestAMachinePrincipalSeesOnlyItself(t *testing.T) {
	harness := newMachineHarness(t)

	answer := harness.call(t, http.MethodGet, "/machines", "machine:"+testMachine, nil)
	var listed []MachineInfo
	answer.json(t, &listed)
	// A restriction, not a bypass: the owner sees two machines and this token sees one, its own.
	if len(listed) != 1 || listed[0].MachineID != testMachine {
		t.Fatalf("a machine principal sees %v, want only itself", listed)
	}

	// A machine whose row is gone gets an empty list rather than a refusal -- the TypeScript `filter`
	// over the full list produces exactly that.
	gone := harness.call(t, http.MethodGet, "/machines", "machine:m-nope", nil)
	if gone.Status != http.StatusOK || gone.Body != "[]" {
		t.Fatalf("an unenrolled machine token got %d %q, want 200 []", gone.Status, gone.Body)
	}
}

// ---- GET /machines/{id}/sessions --------------------------------------------------------------

// The `/sessions` ladder is **wider** than `/keys`, and the difference is deliberate (issue #104
// item 4): a workspace admin who is neither owner nor sharee is admitted here and refused there.
// This case pins the pair, because an implementation that reused one predicate for both would look
// tidier and would either leak key grants or break the session list.
func TestTheSessionLadderIsWiderThanTheKeyLadder(t *testing.T) {
	harness := newMachineHarness(t)

	sessions := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/sessions", testAdmin, nil)
	if sessions.Status != http.StatusOK {
		t.Fatalf("a workspace admin was refused the session list with %d", sessions.Status)
	}
	var listed []RegistrySession
	sessions.json(t, &listed)
	if len(listed) != 1 || listed[0].SessionID != testSession {
		t.Fatalf("the session list is %v", listed)
	}

	keys := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/keys", testAdmin, nil)
	if keys.Status != http.StatusUnauthorized {
		t.Fatalf("a workspace admin reached the key grants with %d; a grant is addressed to a "+
			"person and cannot be inherited from a role", keys.Status)
	}
}

func TestAMachineReadsItsOwnSessionsAndNotAnothersS(t *testing.T) {
	harness := newMachineHarness(t)

	own := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/sessions", "machine:"+testMachine, nil)
	if own.Status != http.StatusOK {
		t.Fatalf("a machine was refused its own session list with %d", own.Status)
	}
	// The self-bypass keys on *both* the kind and the id. Another machine's token falls through to
	// the lattice, which is asked about a machine id in the position of a user id and answers
	// nothing.
	other := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/sessions", "machine:"+testPersonalMachine, nil)
	if other.Status != http.StatusUnauthorized {
		t.Fatalf("one machine read another's session list with %d", other.Status)
	}
}

// ---- GET /machines/{id}/keys ------------------------------------------------------------------

func TestKeyGrantsAdmitTheOwnerAndASharee(t *testing.T) {
	harness := newMachineHarness(t)
	ctx := context.Background()
	if err := harness.registry.UpsertShare(ctx, testMachine, testStranger, ShareObserver); err != nil {
		t.Fatalf("seeding the share: %v", err)
	}
	harness.grants.grants[testMachine+"\x00"+testStranger] = []KeyGrant{
		{Scope: "machine", MachineID: testMachine, GranteeUserID: testStranger, BoxedKey: "k", Nonce: "n", SenderPubKey: "s"},
	}

	sharee := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/keys", testStranger, nil)
	if sharee.Status != http.StatusOK {
		t.Fatalf("an explicit sharee was refused their own key grants with %d", sharee.Status)
	}
	var grants []KeyGrant
	sharee.json(t, &grants)
	if len(grants) != 1 {
		t.Fatalf("the sharee got %d grants, want 1", len(grants))
	}

	owner := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/keys", testOwner, nil)
	if owner.Status != http.StatusOK {
		t.Fatalf("the owner was refused with %d", owner.Status)
	}
}

// The one route the self-machine rule does **not** cover. A machine cannot read even its own grants:
// a grant is a person's copy of a session key, and there is no person behind a machine token.
func TestAMachineCannotReadItsOwnKeyGrants(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/keys", "machine:"+testMachine, nil)
	if answer.Status != http.StatusUnauthorized {
		t.Fatalf("a machine principal reached /keys with %d", answer.Status)
	}
}

// ---- POST /machines/{id}/key-grants -----------------------------------------------------------

func TestAKeyGrantNeedsWorkspaceWriteAndTheRightSubject(t *testing.T) {
	harness := newMachineHarness(t)
	grantFor := func(grantee string) map[string]any {
		return map[string]any{
			"scope": "machine", "machineId": testMachine, "granteeUserId": grantee,
			"boxedKey": "k", "nonce": "n", "senderPublicKey": "s",
		}
	}

	// A workspace admin may post on anybody's behalf: `CanWrite` plus the manager arm.
	manager := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", testAdmin, grantFor(testStranger))
	if manager.Status != http.StatusOK {
		t.Fatalf("a workspace admin could not deposit a grant: %d %s", manager.Status, manager.Body)
	}

	// A `viewer` has `CanRead` and not `CanWrite`, so they are refused even for themselves. This is
	// the row that goes red if the capability is widened from CanWrite to CanRead.
	viewer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", "u-viewer", grantFor("u-viewer"))
	if viewer.Status != http.StatusUnauthorized {
		t.Fatalf("a workspace viewer deposited a grant: %d %s", viewer.Status, viewer.Body)
	}

	// A `member` has CanWrite but is not a manager, so they may post for themselves and not for
	// somebody else. Both halves, because an implementation missing the second looks correct on the
	// first.
	forSelf := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", "u-keyless", grantFor("u-keyless"))
	if forSelf.Status != http.StatusOK {
		t.Fatalf("a workspace member could not deposit their own grant: %d %s", forSelf.Status, forSelf.Body)
	}
	forOther := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", "u-keyless", grantFor(testStranger))
	if forOther.Status != http.StatusUnauthorized {
		t.Fatalf("a workspace member deposited a grant on somebody else's behalf: %d", forOther.Status)
	}
}

func TestAKeyGrantIsContainedToItsPath(t *testing.T) {
	harness := newMachineHarness(t)
	// The grant names a different machine from the path. A 400 rather than the concealed 401,
	// because it is a statement about the body the caller sent -- and a refusal, because without it
	// the payload's own `machineId` decides which machine's grants are written.
	answer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", testOwner, map[string]any{
		"scope": "machine", "machineId": testPersonalMachine, "granteeUserId": testOwner,
		"boxedKey": "k", "nonce": "n", "senderPublicKey": "s",
	})
	if answer.Status != http.StatusBadRequest {
		t.Fatalf("a cross-machine grant answered %d, want 400", answer.Status)
	}
}

// A machine with no workspace has no scope for `CanWrite` to be evaluated against, so the route is
// unusable there -- for its owner too. Concealed, so it cannot be used to learn which machines are
// attached to a workspace.
func TestAWorkspacelessMachineTakesNoKeyGrants(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodPost, "/machines/"+testPersonalMachine+"/key-grants", testOwner, map[string]any{
		"scope": "machine", "machineId": testPersonalMachine, "granteeUserId": testOwner,
		"boxedKey": "k", "nonce": "n", "senderPublicKey": "s",
	})
	if answer.Status != http.StatusUnauthorized || answer.Body != `{"error":"unauthorized"}` {
		t.Fatalf("a workspace-less machine answered %d %q", answer.Status, answer.Body)
	}
}

// ---- GET /machines/{id}/owner -----------------------------------------------------------------

func TestTheOwnerRouteServesTheDaemonsGrantTarget(t *testing.T) {
	harness := newMachineHarness(t)
	for _, token := range []string{testOwner, "machine:" + testMachine} {
		answer := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/owner", token, nil)
		if answer.Status != http.StatusOK {
			t.Fatalf("%s was refused the owner with %d", token, answer.Status)
		}
		var owner machineOwnerResponse
		answer.json(t, &owner)
		if owner.UserID != testOwner || owner.PublicKey != "pk-owner" || owner.DisplayName != "Owner" {
			t.Fatalf("the owner response is %+v", owner)
		}
	}
}

// An owner with no live device key is a **data** condition reported as an authorization failure, and
// it must be byte-identical to "no such machine" -- otherwise the pair distinguishes a machine that
// exists from one that does not.
func TestAnOwnerWithNoKeyIsConcealed(t *testing.T) {
	fixture := machineFixture()
	fixture.Machines = append(fixture.Machines,
		FixtureMachine{ID: "m-keyless", OwnerUserID: "u-keyless", WorkspaceID: testWorkspace})
	store := NewFixtureStore(fixture)
	harness := newMachineHarnessOver(t, store)

	keyless := harness.call(t, http.MethodGet, "/machines/m-keyless/owner", "u-keyless", nil)
	unknown := harness.call(t, http.MethodGet, "/machines/m-nope/owner", "u-keyless", nil)
	if keyless.Status != http.StatusUnauthorized {
		t.Fatalf("an owner with no device key answered %d", keyless.Status)
	}
	if keyless != unknown {
		t.Fatalf("a keyless owner is distinguishable from an unknown machine:\n  keyless: %+v\n  unknown: %+v",
			keyless, unknown)
	}
}

// newMachineHarnessOver is newMachineHarness over a caller-built fixture, for the two cases that
// need a world the shared one does not describe.
func newMachineHarnessOver(t *testing.T, store *FixtureStore) *machineHarness {
	t.Helper()
	harness := &machineHarness{
		store:    store,
		registry: store.Registry(),
		grants:   newMemoryArchives(),
		live:     &fakeLiveness{up: map[string]bool{}, adverts: map[string]MachineAdvertisement{}},
		announce: &recordingAnnouncer{},
	}
	routes, err := NewMachineRoutes(MachineConfig{
		Store: store, Sessions: store.Registry(), Grants: harness.grants,
		Fences: store.Registry(), Writes: store.Registry(), Verifier: tokenAsPrincipal{},
		Liveness: harness.live, Announce: harness.announce,
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewMachineRoutes: %v", err)
	}
	harness.deps = routes.deps
	mux := http.NewServeMux()
	routes.register(mux)
	harness.server = httptest.NewServer(mux)
	t.Cleanup(harness.server.Close)
	return harness
}

// ---- GET /machines/{id}/fence -----------------------------------------------------------------

// A machine whose daemon has never connected answers 200 with the unclaimed defaults, **not** 404.
// Spec §9 names this as the divergence a Go port modelling the fence as a nullable row would
// introduce -- and it would introduce it on every machine a user has just enrolled.
func TestAnUnclaimedFenceIsServedAsDefaultsRatherThan404(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/fence", testOwner, nil)
	if answer.Status != http.StatusOK {
		t.Fatalf("an unclaimed fence answered %d, want 200 with the defaults", answer.Status)
	}
	if answer.Body != `{"machineId":"`+testMachine+`","fenceEpoch":0,"conflictCount":0}` {
		t.Fatalf("the unclaimed fence body is %q", answer.Body)
	}

	if _, err := harness.registry.ClaimMachineFence(context.Background(), FenceClaimInput{
		MachineID: testMachine, FenceEpoch: 4, WriterID: "w-1", Now: time.Unix(7, 0).UTC(),
	}); err != nil {
		t.Fatalf("claiming: %v", err)
	}
	claimed := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/fence", "machine:"+testMachine, nil)
	var fence machineFenceResponse
	claimed.json(t, &fence)
	if fence.FenceEpoch != 4 || fence.WriterID == nil || *fence.WriterID != "w-1" {
		t.Fatalf("the claimed fence is %+v", fence)
	}
	if fence.ClaimedAt == nil || *fence.ClaimedAt != 7000 {
		t.Fatalf("claimedAt is not epoch milliseconds: %+v", fence.ClaimedAt)
	}
}

// ---- GET /machines/{id}/shares ----------------------------------------------------------------

func TestTheShareListingIsTheDerivedSet(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/shares", "machine:"+testMachine, nil)
	if answer.Status != http.StatusOK {
		t.Fatalf("a machine was refused its own share set with %d", answer.Status)
	}
	var shares []MachineShareInfo
	answer.json(t, &shares)
	byUser := map[string]MachineShareInfo{}
	for _, share := range shares {
		byUser[share.UserID] = share
	}
	if _, listed := byUser[testOwner]; listed {
		t.Fatalf("the owner is in their own machine's share set: %v", shares)
	}
	if byUser[testAdmin].Role != string(ShareCollaborator) || byUser["u-viewer"].Role != string(ShareObserver) {
		t.Fatalf("the derived roles are wrong: %v", shares)
	}
}

// ---- POST /machines/{id}/shares ---------------------------------------------------------------

func TestASharePutsTheGranteeOnTheDaemonsRoster(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/shares", testOwner,
		map[string]any{"userId": testStranger, "role": "observer"})
	if answer.Status != http.StatusOK {
		t.Fatalf("the owner could not share: %d %s", answer.Status, answer.Body)
	}
	if answer.Body != `{"machineId":"`+testMachine+`","userId":"`+testStranger+`","role":"observer"}` {
		t.Fatalf("the share response is %q", answer.Body)
	}
	frames := harness.announce.seen("share")
	if len(frames) != 1 {
		t.Fatalf("the daemon was told %d times, want once", len(frames))
	}
	share, ok := frames[0].Payload.(MachineShareInfo)
	if !ok || share.Role != string(ShareObserver) || share.PublicKey != "pk-stranger" {
		t.Fatalf("the daemon was told %+v", frames[0].Payload)
	}
}

// `ShareRole` excludes `owner`, and that is a *schema-level* privilege bound rather than a handler
// check -- which is exactly the class the migration spec §4 says a hand-written Go binding loses.
func TestAShareCannotMintOwnership(t *testing.T) {
	harness := newMachineHarness(t)
	for _, role := range []string{"owner", "admin", "member", "viewer", ""} {
		answer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/shares", testOwner,
			map[string]any{"userId": testStranger, "role": role})
		if answer.Status != http.StatusBadRequest {
			t.Fatalf("role %q was accepted with %d; ShareRole is collaborator|observer", role, answer.Status)
		}
	}
}

// `encoding/json` matches member names case-insensitively and applies them in document order, so a
// struct decode would read `collaborator` from this body while the TypeScript relay reads
// `observer`. Issue #105; on this route the difference is a privilege level.
func TestAShareRoleIsReadByExactName(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/shares", testOwner, json.RawMessage(
		`{"userId":"`+testStranger+`","role":"observer","ROLE":"collaborator"}`))
	if answer.Status != http.StatusOK {
		t.Fatalf("the share was refused: %d %s", answer.Status, answer.Body)
	}
	role, _ := harness.registry.findShare(testMachine, testStranger)
	if role != ShareObserver {
		t.Fatalf("the stored role is %q; a case-folding decode read the second member", role)
	}
}

func TestTheThreeBadShareTargets(t *testing.T) {
	harness := newMachineHarness(t)
	cases := []struct {
		name   string
		userID string
		why    string
	}{
		{"unknown user", "u-nobody", "there is nobody to share with"},
		{"keyless user", "u-keyless", "a daemon cannot box a session key for them"},
		{"the owner", testOwner, "a Share row on the owner downgrades them through the lattice"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			answer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/shares", testOwner,
				map[string]any{"userId": testCase.userID, "role": "collaborator"})
			if answer.Status != http.StatusBadRequest {
				t.Fatalf("sharing with %s answered %d, want 400: %s", testCase.name, answer.Status, testCase.why)
			}
		})
	}
	if _, ok := harness.registry.findShare(testMachine, testOwner); ok {
		t.Fatalf("a self-share was written")
	}
}

// ---- DELETE /machines/{id}/shares/{userId} ----------------------------------------------------

// Withdrawing a share from somebody who is also a workspace member is **not** a revocation: they
// fall back to their workspace-derived role. Telling the daemon `share.revoked` would strip an
// entitlement they still hold, which is why the route re-derives instead of assuming.
func TestWithdrawingAShareFallsBackToTheWorkspaceRole(t *testing.T) {
	harness := newMachineHarness(t)
	ctx := context.Background()
	if err := harness.registry.UpsertShare(ctx, testMachine, testAdmin, ShareObserver); err != nil {
		t.Fatalf("seeding the share: %v", err)
	}

	answer := harness.call(t, http.MethodDelete, "/machines/"+testMachine+"/shares/"+testAdmin, testOwner, nil)
	if answer.Status != http.StatusOK || answer.Body != `{"ok":true}` {
		t.Fatalf("withdrawing answered %d %q", answer.Status, answer.Body)
	}
	if revoked := harness.announce.seen("share.revoked"); len(revoked) != 0 {
		t.Fatalf("a workspace member was revoked when their share was withdrawn: %v", revoked)
	}
	frames := harness.announce.seen("share")
	if len(frames) != 1 {
		t.Fatalf("the daemon was told %d times, want one re-derived role", len(frames))
	}
	share := frames[0].Payload.(MachineShareInfo)
	if share.Role != string(ShareCollaborator) {
		t.Fatalf("the re-derived role is %q, want the workspace admin's %q", share.Role, ShareCollaborator)
	}
}

// Withdrawing a share from somebody with no other layer *is* a revocation, and the retraction is an
// event rather than an omission -- a bare delete would leave the daemon's `?? "collaborator"`
// fallback free to promote them.
func TestWithdrawingTheOnlyShareRevokes(t *testing.T) {
	harness := newMachineHarness(t)
	ctx := context.Background()
	if err := harness.registry.UpsertShare(ctx, testPersonalMachine, testStranger, ShareCollaborator); err != nil {
		t.Fatalf("seeding the share: %v", err)
	}

	answer := harness.call(t, http.MethodDelete, "/machines/"+testPersonalMachine+"/shares/"+testStranger, testOwner, nil)
	if answer.Status != http.StatusOK {
		t.Fatalf("withdrawing answered %d", answer.Status)
	}
	revoked := harness.announce.seen("share.revoked")
	if len(revoked) != 1 {
		t.Fatalf("the daemon got %d revocations, want one", len(revoked))
	}
	if payload := revoked[0].Payload.(ShareRevoked); payload.UserID != testStranger {
		t.Fatalf("the revocation names %q", payload.UserID)
	}
	if _, ok := harness.registry.findShare(testPersonalMachine, testStranger); ok {
		t.Fatalf("the share row survived the delete")
	}
}

// ---- GET /ice-servers -------------------------------------------------------------------------

func TestIceServersAreEmptyWhenNothingIsConfigured(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodGet, "/ice-servers", testOwner, nil)
	// A 200 with an empty list, not an error: a client reads it as "host candidates only", which
	// works on a LAN. Answering 503 would turn an unconfigured optional feature into an outage.
	if answer.Status != http.StatusOK || answer.Body != `{"iceServers":[],"ttlSeconds":3600}` {
		t.Fatalf("an unconfigured relay answered %d %q", answer.Status, answer.Body)
	}
	if anonymous := harness.call(t, http.MethodGet, "/ice-servers", "", nil); anonymous.Status != http.StatusUnauthorized {
		t.Fatalf("an anonymous caller got ICE servers with %d", anonymous.Status)
	}
}

func TestATurnCredentialIsBoundToTheCaller(t *testing.T) {
	harness := newMachineHarness(t)
	harness.deps.Ice = IceConfig{
		StunURL: "stun:stun.example:3478", TurnURL: "turn:turn.example:3478",
		TurnTLSURL: "turns:turn.example:5349", TurnSecret: "s3cret", TurnTTL: 600 * time.Second,
	}

	first := harness.call(t, http.MethodGet, "/ice-servers", testOwner, nil)
	var response iceServersResponse
	first.json(t, &response)
	if len(response.IceServers) != 2 || response.TTLSeconds != 600 {
		t.Fatalf("the ICE response is %+v", response)
	}
	turn := response.IceServers[1]
	// `<expiry>:<principalId>`, and the expiry is the fixed clock plus the TTL. The principal is
	// *inside* the credential rather than merely admitting them to the route, which is what makes a
	// leaked credential attributable and time-bounded.
	if turn.Username != "1700000600:"+testOwner {
		t.Fatalf("the TURN username is %q", turn.Username)
	}
	if turn.Credential == "" {
		t.Fatalf("the TURN credential is empty")
	}
	if len(turn.URLs) != 2 || turn.URLs[1] != "turns:turn.example:5349" {
		t.Fatalf("the TLS URL is not published beside the plain one: %v", turn.URLs)
	}

	// A different caller gets a different credential, or the binding is decorative.
	second := harness.call(t, http.MethodGet, "/ice-servers", testStranger, nil)
	var other iceServersResponse
	second.json(t, &other)
	if other.IceServers[1].Credential == turn.Credential {
		t.Fatalf("two principals were minted the same TURN credential")
	}

	// A machine principal is admitted: the daemon needs TURN as much as a client does.
	machine := harness.call(t, http.MethodGet, "/ice-servers", "machine:"+testMachine, nil)
	if machine.Status != http.StatusOK {
		t.Fatalf("a daemon was refused ICE servers with %d", machine.Status)
	}
}

// ---- store failures are not verdicts ----------------------------------------------------------

// A database that cannot be read must not answer 401. A 401 tells a client to discard its token and
// log in again, so an outage would log out the fleet; it would also make an unreachable store
// indistinguishable from a revoked grant in every log.
func TestAStoreFailureIsNotAMachineVerdict(t *testing.T) {
	harness := newMachineHarness(t)
	harness.deps.Store = brokenStore{}

	for _, path := range []string{
		"/machines", "/machines/" + testMachine + "/sessions", "/machines/" + testMachine + "/keys",
		"/machines/" + testMachine + "/owner", "/machines/" + testMachine + "/fence",
		"/machines/" + testMachine + "/shares",
	} {
		answer := harness.call(t, http.MethodGet, path, testOwner, nil)
		if answer.Status != http.StatusInternalServerError {
			t.Fatalf("%s answered %d during a store outage, want 500", path, answer.Status)
		}
	}
}
