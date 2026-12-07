package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The org surface, tested the way `docs/superpowers/notes/2026-08-16-authorization-matrix.md` says
it has to be.

The matrix's own acceptance criterion: "each of the 40 routes gets rows covering principal kind
(user / machine / anonymous), role source (workspace member / project member / machine owner /
share), target identity (self / other / owner), and expected status." So the centre of this file is
two tables --

	TestTheOrgAuthorizationMatrix   one row per (route, caller), asserting the status
	TestTheRefusalsAreByteIdentical one row per concealing route, asserting that an unknown id
	                                and a known-but-unauthorised id produce the *same bytes*

-- and everything else is a behaviour those two cannot express: an ordering, a fan-out, a clamp
that lives in a schema.

The byte-identity table is the one that catches the disclosure bug. "Both are 401" is satisfied by
two handlers that answer 401 with different bodies, and a caller who can tell two 401s apart can
enumerate ids just as well as one reading a 404.
*/

// orgWorld is the fixture every case resolves against, and it is deliberately one world rather
// than a per-test setup: the matrix is a table over *callers*, so the callers have to be stable.
//
//	users     u_owner, u_admin, u_member, u_viewer  (workspace w1)
//	          u_project  -- in w1 as a `viewer`, and a project `admin` on p1
//	          u_pviewer  -- in w1 as a `member`, and a project `viewer` on p1
//	          u_stranger -- in no workspace at all
//	w1        "Workspace One"; w2 "Workspace Two", owned by u_stranger alone
//	p1        project in w1; p2 project in w2
//	m1        machine in w1 owned by u_owner; c1 a checkout of p1 on m1
//	k1        auth key of w1; k2 auth key of w2 (the cross-workspace revoke target)
const unknownID = "does-not-exist"

func seedOrgWorld(t *testing.T, dsn string) {
	t.Helper()
	for _, id := range []string{
		"u_owner", "u_admin", "u_member", "u_viewer", "u_project", "u_pviewer", "u_stranger",
	} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.test")
	}
	// A live device gives u_member a public key, so the `share` fan-out has something to send.
	dbtest.SeedDevice(t, dsn, "d_member", "u_member", "pk-member", "cli", "laptop", false)

	dbtest.SeedWorkspace(t, dsn, "w1", "Workspace One")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_owner", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_admin", "admin")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_viewer", "viewer")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_project", "viewer")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_pviewer", "member")
	dbtest.SeedWorkspaceProject(t, dsn, "p1", "w1", "Project One")
	dbtest.SeedProjectMember(t, dsn, "p1", "u_project", "admin")
	// A project-member row at a role that does **not** manage. Without it, widening
	// `canManageProject`'s project half from `canManage` to any grant is invisible: every other
	// caller in this world either manages the project or holds no project row at all.
	dbtest.SeedProjectMember(t, dsn, "p1", "u_pviewer", "viewer")

	dbtest.SeedWorkspace(t, dsn, "w2", "Workspace Two")
	dbtest.SeedWorkspaceMember(t, dsn, "w2", "u_stranger", "owner")
	dbtest.SeedWorkspaceProject(t, dsn, "p2", "w2", "Project Two")

	// Switched on, because this world's callers are workspace members reaching a machine somebody
	// else owns -- see dbtest.SeedSharedMachine.
	dbtest.SeedSharedMachine(t, dsn, "m1", "pk-m1", "Machine One", "u_owner", "w1")
	dbtest.SeedCheckout(t, dsn, "c1", "p1", "m1", "/srv/one", "")

	future := time.Now().Add(time.Hour)
	dbtest.SeedAuthKey(t, dsn, "k1", hashBearerToken("key-one"), "w1", "u_owner", "member", "one",
		1, 0, future, nil)
	dbtest.SeedAuthKey(t, dsn, "k2", hashBearerToken("key-two"), "w2", "u_stranger", "member", "two",
		1, 0, future, nil)
}

// --- harness --------------------------------------------------------------------------------

type orgHarness struct {
	handler  http.Handler
	issuer   *tokens.Issuer
	dsn      string
	ctx      context.Context
	database *db.DB
	events   *recordingEvents
	// challenges is the store the enrolment proof redeems against (#995 §2).
	challenges *challenge.Store
}

type orgHarnessOptions struct {
	// requireEnrollProof refuses an enrolment that sends no proof (#995 §2).
	requireEnrollProof bool
	// noChallenges leaves OrgRoutes.Challenges nil: a deployment that wired no store.
	noChallenges bool
	// unconfigured leaves Writes nil -- a service with no write pool, whose mutating routes
	// are registered and answer 501.
	unconfigured      bool
	archiveConfigured bool
	presence          OnlineUsers
	// inviteTTL is `deps.inviteTtlMs`. Zero takes an hour, which is what the CLI's default
	// invite gets; a test that wants to see the auth-key clamp bite sets it past the 30-day
	// bound, because the clamp applies to this fallback and not only to a requested ttl.
	inviteTTL time.Duration
	// maxMachines is the enrolment quota; zero takes the default.
	maxMachines int
	// allowPublicWorkspaces opts the harness into public workspaces and join requests (#999 §1).
	allowPublicWorkspaces bool
	// joinRequestCooldown overrides DefaultJoinRequestCooldown when positive.
	joinRequestCooldown time.Duration
}

// recordingEvents captures the fan-out **in order**, which is the only way to assert the one
// ordering rule the routes owe: `DELETE /workspaces/{id}/members/{userId}` emits its `org` event
// before any machine fan-out.
type recordingEvents struct {
	mu     sync.Mutex
	events []string
}

func (e *recordingEvents) Org(_ context.Context, event OrgEvent, userIDs []string) {
	e.record("org:" + event.Change + ":" + event.WorkspaceID + ":" + strings.Join(userIDs, ","))
}

func (e *recordingEvents) Share(_ context.Context, share MachineShare) {
	e.record("share:" + share.MachineID + ":" + share.UserID + ":" + share.Role + ":" + share.PublicKey)
}

func (e *recordingEvents) ShareRevoked(_ context.Context, machineID, userID string) {
	e.record("share.revoked:" + machineID + ":" + userID)
}

func (e *recordingEvents) record(entry string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, entry)
}

func (e *recordingEvents) taken() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := append([]string(nil), e.events...)
	e.events = nil
	return out
}

func newOrgHarness(t *testing.T, name string, options orgHarnessOptions) *orgHarness {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: apiSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	seedOrgWorld(t, dsn)

	seed := sha256.Sum256([]byte("cadre-api org route test seed v1"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer: testIssuer, UserAudience: testUserAud, MachineAudience: testMachineAud,
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("issuer: %v", err)
	}
	keys, err := auth.NewKeySet(signer.JWKS())
	if err != nil {
		t.Fatalf("key set: %v", err)
	}
	lifecycleStore := lifecycle.NewStore(apiSchema)
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: testIssuer,
		UserAudience: testUserAud, MachineAudience: testMachineAud,
		Floor: auth.NewLifecycleFloor(lifecycleStore, database.Reader),
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}

	var writes *org.Writer
	if !options.unconfigured {
		writes = org.NewWriter(database.Writer)
	}

	events := &recordingEvents{}
	challenges := challenge.New(challenge.Config{})
	routeChallenges := challenges
	if options.noChallenges {
		routeChallenges = nil
	}
	inviteTTL := options.inviteTTL
	if inviteTTL == 0 {
		inviteTTL = time.Hour
	}
	handler := mustNew(t, Config{
		Signer: signer,
		// Turned up, for accountHarness's reason: every request arrives from httptest's single
		// 192.0.2.1, so a 200-row matrix would otherwise be asserting the limiter.
		RateLimit: RateLimit{
			Global:     ratelimit.Policy{Max: 1_000_000, Window: time.Minute},
			Credential: ratelimit.Policy{Max: 1_000_000, Window: time.Minute},
		},
		Org: &OrgRoutes{
			Verifier:              verifier,
			Org:                   org.NewRepository(database.Reader),
			Writes:                writes,
			Events:                events,
			InviteTTL:             inviteTTL,
			ArchiveConfigured:     options.archiveConfigured,
			MaxMachinesPerAccount: options.maxMachines,
			Presence:              options.presence,
			Challenges:            routeChallenges,
			RequireEnrollProof:    options.requireEnrollProof,
			AllowPublicWorkspaces: options.allowPublicWorkspaces,
			JoinRequestCooldown:   options.joinRequestCooldown,
		},
	})
	// The account routes are mounted too, because `POST /auth/device/start` and
	// `/auth/device/approve` are two of the 31 and live there.
	_ = identity.NewRepository(database.Reader)
	return &orgHarness{
		handler: handler, issuer: issuer, dsn: dsn, ctx: ctx, database: database, events: events,
		challenges: challenges,
	}
}

func (h *orgHarness) request(t *testing.T, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("encoding the request body: %v", err)
		}
		reader = bytes.NewReader(encoded)
	}
	request := httptest.NewRequest(method, path, reader)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	return recorder
}

// raw sends a body that is not JSON-marshalled from a Go value, for the case-folding tests.
func (h *orgHarness) raw(t *testing.T, method, path, token, body string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	return recorder
}

func (h *orgHarness) token(t *testing.T, userID string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: userID})
	if err != nil {
		t.Fatalf("mint a user token: %v", err)
	}
	return token
}

// machineToken is what `readUserPrincipal` refuses. Every route here is user-only, so this is the
// wrong-kind column of the matrix.
func (h *orgHarness) machineToken(t *testing.T, machineID string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{
		Kind: tokens.KindMachine, ID: machineID,
		KeyThumbprint: machineKeyThumbprint(t, tokens.KindMachine),
	})
	if err != nil {
		t.Fatalf("mint a machine token: %v", err)
	}
	return token
}

func decodeJSON[T any](t *testing.T, recorder *httptest.ResponseRecorder) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(recorder.Body.Bytes(), &value); err != nil {
		t.Fatalf("the response is not the expected shape (%v): %s", err, recorder.Body.String())
	}
	return value
}

// --- the matrix ------------------------------------------------------------------------------

// matrixCase is one cell: a route, a caller, and the status the relay gives.
type matrixCase struct {
	name   string
	method string
	path   string
	// caller is a user id, or one of the two sentinels below.
	caller string
	body   any
	want   int
}

const (
	callerAnonymous = "@anonymous"
	callerMachine   = "@machine"
)

// TestTheOrgAuthorizationMatrix is the acceptance table.
//
// One `t.Run` per cell, so a failure names the route and the caller rather than an index. The
// world is rebuilt per *route group* rather than per cell: writes that succeed change the world,
// so the ordering inside a group is significant and each group's success cases come last.
func TestTheOrgAuthorizationMatrix(t *testing.T) {
	groups := map[string][]matrixCase{
		"workspaces": {
			{"GET /org refuses anonymous", "GET", "/org", callerAnonymous, nil, 401},
			{"GET /org refuses a machine token", "GET", "/org", callerMachine, nil, 401},
			{"GET /org admits any user", "GET", "/org", "u_stranger", nil, 200},
			{"GET /workspaces admits any user", "GET", "/workspaces", "u_viewer", nil, 200},

			{"GET a workspace: a viewer may read", "GET", "/workspaces/w1", "u_viewer", nil, 200},
			{"GET a workspace: a stranger is concealed", "GET", "/workspaces/w1", "u_stranger", nil, 401},
			{"GET a workspace: an unknown id is concealed", "GET", "/workspaces/" + unknownID, "u_owner", nil, 401},

			{"PATCH a workspace: a member may not", "PATCH", "/workspaces/w1", "u_member",
				map[string]string{"name": "renamed"}, 401},
			{"PATCH a workspace: a viewer may not", "PATCH", "/workspaces/w1", "u_viewer",
				map[string]string{"name": "renamed"}, 401},
			{"PATCH a workspace: a bad body is 400 for a stranger too", "PATCH", "/workspaces/w1",
				"u_stranger", map[string]int{"name": 1}, 400},
			{"PATCH a workspace: an admin may", "PATCH", "/workspaces/w1", "u_admin",
				map[string]string{"name": "renamed"}, 200},

			{"DELETE a workspace: a member may not", "DELETE", "/workspaces/w1", "u_member", nil, 401},
			{"DELETE a workspace: an unknown id is concealed", "DELETE", "/workspaces/" + unknownID,
				"u_owner", nil, 401},
			{"DELETE a workspace: machines remain", "DELETE", "/workspaces/w1", "u_owner", nil, 409},
			{"DELETE a workspace: an owner may when it is empty", "DELETE", "/workspaces/w2",
				"u_stranger", nil, 200},

			{"POST /workspaces refuses anonymous", "POST", "/workspaces", callerAnonymous,
				map[string]string{"name": "new"}, 401},
			{"POST /workspaces refuses an empty name", "POST", "/workspaces", "u_stranger",
				map[string]string{"name": ""}, 400},
			{"POST /workspaces admits any user", "POST", "/workspaces", "u_stranger",
				map[string]string{"name": "new"}, 200},
		},
		"workspace members": {
			{"GET members: a viewer sees the list", "GET", "/workspaces/w1/members", "u_viewer", nil, 200},
			{"GET members: a stranger is concealed", "GET", "/workspaces/w1/members", "u_stranger", nil, 401},
			{"GET members: an unknown workspace is concealed", "GET", "/workspaces/" + unknownID + "/members",
				"u_owner", nil, 401},

			{"POST a member: role owner is 400 before the role check", "POST", "/workspaces/w1/members",
				"u_stranger", map[string]string{"userId": "u_stranger", "role": "owner"}, 400},
			{"POST a member: a member may not", "POST", "/workspaces/w1/members", "u_member",
				map[string]string{"userId": "u_stranger", "role": "member"}, 401},
			{"POST a member: an unknown target is 400", "POST", "/workspaces/w1/members", "u_admin",
				map[string]string{"userId": unknownID, "role": "member"}, 400},
			{"POST a member: an owner target is 409", "POST", "/workspaces/w1/members", "u_admin",
				map[string]string{"userId": "u_owner", "role": "member"}, 409},
			{"POST a member: an admin may add a stranger", "POST", "/workspaces/w1/members", "u_admin",
				map[string]string{"userId": "u_stranger", "role": "member"}, 200},

			{"PATCH a member: a non-member target is concealed", "PATCH",
				"/workspaces/w1/members/" + unknownID, "u_admin", map[string]string{"role": "member"}, 401},
			{"PATCH a member: an owner target is 409", "PATCH", "/workspaces/w1/members/u_owner",
				"u_admin", map[string]string{"role": "member"}, 409},
			{"PATCH a member: role owner is 400", "PATCH", "/workspaces/w1/members/u_member",
				"u_admin", map[string]string{"role": "owner"}, 400},
			{"PATCH a member: an admin may demote a member", "PATCH", "/workspaces/w1/members/u_member",
				"u_admin", map[string]string{"role": "viewer"}, 200},

			{"DELETE a member: a viewer may not", "DELETE", "/workspaces/w1/members/u_member",
				"u_viewer", nil, 401},
			{"DELETE a member: a non-member target is concealed", "DELETE",
				"/workspaces/w1/members/" + unknownID, "u_admin", nil, 401},
			{"DELETE a member: an owner target is 409", "DELETE", "/workspaces/w1/members/u_owner",
				"u_admin", nil, 409},
			{"DELETE a member: an admin may remove themselves", "DELETE", "/workspaces/w1/members/u_admin",
				"u_admin", nil, 200},
		},
		"projects": {
			{"GET projects: a viewer sees every project", "GET", "/workspaces/w1/projects", "u_viewer", nil, 200},
			{"GET projects: a stranger is concealed", "GET", "/workspaces/w1/projects", "u_stranger", nil, 401},

			{"GET a project: a workspace viewer may read", "GET", "/projects/p1", "u_viewer", nil, 200},
			{"GET a project: a project member may read", "GET", "/projects/p1", "u_project", nil, 200},
			{"GET a project: a stranger is concealed", "GET", "/projects/p1", "u_stranger", nil, 401},
			{"GET a project: an unknown id is concealed", "GET", "/projects/" + unknownID, "u_owner", nil, 401},

			{"POST a project: a viewer may not", "POST", "/workspaces/w1/projects", "u_viewer",
				map[string]string{"name": "third"}, 401},
			{"POST a project: a member may", "POST", "/workspaces/w1/projects", "u_member",
				map[string]string{"name": "third"}, 200},

			// PATCH is `canManageProject`, the same gate as DELETE below it and *not* the `canWrite`
			// POST carries: renaming a project is an act on the project, and a `member` who may
			// create one may not rename somebody else's.
			{"PATCH a project: a workspace member may not", "PATCH", "/projects/p1", "u_member",
				map[string]string{"name": "renamed"}, 401},
			{"PATCH a project: a project viewer may not", "PATCH", "/projects/p1", "u_pviewer",
				map[string]string{"name": "renamed"}, 401},
			{"PATCH a project: an unknown id is concealed", "PATCH", "/projects/" + unknownID,
				"u_owner", map[string]string{"name": "renamed"}, 401},
			// Before the role check, exactly as on `PATCH /workspaces/{id}`: a malformed body must
			// answer the same to a manager and to a stranger, or the 400/401 split is an oracle.
			{"PATCH a project: a bad body is 400 for a stranger too", "PATCH", "/projects/p1",
				"u_stranger", map[string]int{"name": 1}, 400},
			{"PATCH a project: an empty name is refused", "PATCH", "/projects/p1", "u_owner",
				map[string]string{"name": ""}, 400},
			// **Stricter than its three name-shaped siblings, deliberately.** `min(1)` with no trim
			// is what zod says and what `POST /workspaces`, `PATCH /workspaces/{id}` and
			// `POST /workspaces/{id}/projects` are pinned to; this route has no zod twin, so it is
			// free to refuse the name that renders as nothing at all. A client-side trim is not a
			// contract -- the CLI and any direct caller reach this route too.
			{"PATCH a project: a whitespace-only name is refused", "PATCH", "/projects/p1", "u_owner",
				map[string]string{"name": "   "}, 400},
			{"PATCH a project: a project admin may", "PATCH", "/projects/p1", "u_project",
				map[string]string{"name": "Project One, renamed"}, 200},

			{"DELETE a project: a workspace member may not", "DELETE", "/projects/p1", "u_member", nil, 401},
			{"DELETE a project: a project viewer may not", "DELETE", "/projects/p1", "u_pviewer", nil, 401},
			{"DELETE a project: an unknown id is concealed", "DELETE", "/projects/" + unknownID,
				"u_owner", nil, 401},
			{"DELETE a project: a project admin may", "DELETE", "/projects/p1", "u_project", nil, 200},
		},
		"project members": {
			{"GET project members: a workspace viewer may read", "GET", "/projects/p1/members",
				"u_viewer", nil, 200},
			{"GET project members: a stranger is concealed", "GET", "/projects/p1/members",
				"u_stranger", nil, 401},

			{"POST a project member: role owner is 400", "POST", "/projects/p1/members", "u_owner",
				map[string]string{"userId": "u_member", "role": "owner"}, 400},
			{"POST a project member: a workspace viewer may not", "POST", "/projects/p1/members",
				"u_viewer", map[string]string{"userId": "u_member", "role": "member"}, 401},
			// A project-member row that is not a managing one. `canManageProject`'s project half
			// is `canManage(projectRole)`, not "holds a project row", and this is the only cell
			// that can tell the two apart.
			{"POST a project member: a project viewer may not", "POST", "/projects/p1/members",
				"u_pviewer", map[string]string{"userId": "u_member", "role": "member"}, 401},
			{"PATCH a project member: a project viewer may not", "PATCH",
				"/projects/p1/members/u_pviewer", "u_pviewer", map[string]string{"role": "member"}, 401},
			{"DELETE a project member: a project viewer may not", "DELETE",
				"/projects/p1/members/u_pviewer", "u_pviewer", nil, 401},
			{"POST a project member: an unknown target is 400", "POST", "/projects/p1/members",
				"u_owner", map[string]string{"userId": unknownID, "role": "member"}, 400},
			{"POST a project member: a non-workspace-member target is 400", "POST",
				"/projects/p1/members", "u_owner",
				map[string]string{"userId": "u_stranger", "role": "member"}, 400},
			{"POST a project member: a project admin may", "POST", "/projects/p1/members",
				"u_project", map[string]string{"userId": "u_member", "role": "member"}, 200},

			{"PATCH a project member: a non-member target is concealed", "PATCH",
				"/projects/p1/members/u_viewer", "u_owner", map[string]string{"role": "member"}, 401},
			{"PATCH a project member: role owner is 400", "PATCH", "/projects/p1/members/u_member",
				"u_owner", map[string]string{"role": "owner"}, 400},
			{"PATCH a project member: a workspace admin may", "PATCH", "/projects/p1/members/u_member",
				"u_admin", map[string]string{"role": "viewer"}, 200},

			{"DELETE a project member: a non-member target is concealed", "DELETE",
				"/projects/p1/members/u_viewer", "u_owner", nil, 401},
			{"DELETE a project member: a workspace admin may", "DELETE",
				"/projects/p1/members/u_member", "u_admin", nil, 200},
		},
		"checkouts": {
			{"POST a checkout: a viewer may not", "POST", "/projects/p1/checkouts", "u_viewer",
				map[string]string{"machineId": "m1", "path": "/srv/two"}, 401},
			{"POST a checkout: an unknown machine is 400", "POST", "/projects/p1/checkouts", "u_member",
				map[string]string{"machineId": unknownID, "path": "/srv/two"}, 400},
			{"POST a checkout: a machine in another workspace is the same 400", "POST",
				"/projects/p2/checkouts", "u_stranger",
				map[string]string{"machineId": "m1", "path": "/srv/two"}, 400},
			{"POST a checkout: an unknown project is concealed", "POST",
				"/projects/" + unknownID + "/checkouts", "u_owner",
				map[string]string{"machineId": "m1", "path": "/srv/two"}, 401},
			{"POST a checkout: a project writer may", "POST", "/projects/p1/checkouts", "u_member",
				map[string]string{"machineId": "m1", "path": "/srv/two"}, 200},

			{"DELETE a checkout: an unknown id is concealed", "DELETE", "/checkouts/" + unknownID,
				"u_owner", nil, 401},
			{"DELETE a checkout: a viewer may not", "DELETE", "/checkouts/c1", "u_viewer", nil, 401},
			{"DELETE a checkout: a project writer may", "DELETE", "/checkouts/c1", "u_member", nil, 200},
		},
		"invites": {
			{"POST an invite: a member may not", "POST", "/workspaces/w1/invites", "u_member",
				map[string]string{"role": "member"}, 401},
			{"POST an invite: role owner is refused by the schema", "POST", "/workspaces/w1/invites",
				"u_admin", map[string]string{"role": "owner"}, 400},
			{"POST an invite: an unknown workspace is concealed", "POST",
				"/workspaces/" + unknownID + "/invites", "u_owner", map[string]string{"role": "member"}, 401},
			{"POST an invite: an admin may", "POST", "/workspaces/w1/invites", "u_admin",
				map[string]string{"role": "member"}, 200},

			{"POST consume: an unknown code is 400", "POST", "/invites/workspace/consume", "u_stranger",
				map[string]string{"code": "NOSUCHCODE"}, 400},
			{"POST consume: an empty code is 400", "POST", "/invites/workspace/consume", "u_stranger",
				map[string]string{"code": ""}, 400},

			{"POST /invites: anonymous is 401 before the 410", "POST", "/invites", callerAnonymous,
				map[string]string{"kind": "user"}, 401},
			{"POST /invites: a bad body is 400 before the 410", "POST", "/invites", "u_owner",
				map[string]string{"kind": "invented"}, 400},
			{"POST /invites: a user invite is 410", "POST", "/invites", "u_owner",
				map[string]string{"kind": "user"}, 410},
			{"POST /invites: a machine invite is 410", "POST", "/invites", "u_owner",
				map[string]string{"kind": "machine"}, 410},
		},
		"auth keys": {
			{"GET auth keys: a member may not", "GET", "/workspaces/w1/auth-keys", "u_member", nil, 401},
			{"GET auth keys: an unknown workspace is concealed", "GET",
				"/workspaces/" + unknownID + "/auth-keys", "u_owner", nil, 401},
			{"GET auth keys: an admin may", "GET", "/workspaces/w1/auth-keys", "u_admin", nil, 200},

			{"POST an auth key: a member may not", "POST", "/workspaces/w1/auth-keys", "u_member",
				map[string]any{"name": "fleet"}, 401},
			{"POST an auth key: role owner is refused by the schema", "POST", "/workspaces/w1/auth-keys",
				"u_admin", map[string]any{"name": "fleet", "role": "owner"}, 400},
			{"POST an auth key: a ttl past the maximum is refused", "POST", "/workspaces/w1/auth-keys",
				"u_admin", map[string]any{"name": "fleet", "ttlSeconds": 31 * 24 * 60 * 60}, 400},
			{"POST an auth key: maxUses past INT32_MAX is refused", "POST", "/workspaces/w1/auth-keys",
				"u_admin", map[string]any{"name": "fleet", "maxUses": 2147483648}, 400},
			{"POST an auth key: an admin may", "POST", "/workspaces/w1/auth-keys", "u_admin",
				map[string]any{"name": "fleet"}, 200},

			{"DELETE an auth key: a member may not", "DELETE", "/workspaces/w1/auth-keys/k1",
				"u_member", nil, 401},
			{"DELETE an auth key: a key in another workspace is concealed", "DELETE",
				"/workspaces/w1/auth-keys/k2", "u_admin", nil, 401},
			{"DELETE an auth key: an unknown key is concealed", "DELETE",
				"/workspaces/w1/auth-keys/" + unknownID, "u_admin", nil, 401},
			{"DELETE an auth key: an admin may", "DELETE", "/workspaces/w1/auth-keys/k1", "u_admin", nil, 200},
		},
		"directory": {
			{"GET /users refuses anonymous", "GET", "/users", callerAnonymous, nil, 401},
			{"GET /users refuses a machine token", "GET", "/users", callerMachine, nil, 401},
			{"GET /users admits any user", "GET", "/users", "u_stranger", nil, 200},
		},
	}

	for group, cases := range groups {
		t.Run(group, func(t *testing.T) {
			h := newOrgHarness(t, "org_matrix_"+strings.ReplaceAll(group, " ", "_"), orgHarnessOptions{})
			for _, c := range cases {
				t.Run(c.name, func(t *testing.T) {
					recorder := h.request(t, c.method, c.path, h.callerToken(t, c.caller), c.body)
					if recorder.Code != c.want {
						t.Fatalf("%s %s as %s answered %d, want %d: %s",
							c.method, c.path, c.caller, recorder.Code, c.want, recorder.Body.String())
					}
				})
			}
		})
	}
}

func (h *orgHarness) callerToken(t *testing.T, caller string) string {
	t.Helper()
	switch caller {
	case callerAnonymous:
		return ""
	case callerMachine:
		return h.machineToken(t, "m1")
	default:
		return h.token(t, caller)
	}
}

// TestTheRefusalsAreByteIdentical is §A of the authorization matrix, asserted rather than assumed.
//
// For each concealing route: an **unknown id** and a **known id the caller may not touch** must
// produce the same status, the same body and the same content type. Merely asserting 401 twice
// would pass for two handlers whose bodies differ, and a caller who can tell two 401s apart can
// enumerate ids exactly as well as one reading a 404.
//
// The third column is a caller with no token at all, because the concealment goes further than
// "authorized vs not": `conceal` writes the same bytes `auth.RequireUser` does, so a valid token
// does not even reveal that it was understood.
func TestTheRefusalsAreByteIdentical(t *testing.T) {
	h := newOrgHarness(t, "org_conceal", orgHarnessOptions{})

	cases := []struct {
		name    string
		method  string
		unknown string
		known   string
		caller  string
		body    any
	}{
		{"GET a workspace", "GET", "/workspaces/" + unknownID, "/workspaces/w2", "u_owner", nil},
		{"PATCH a workspace", "PATCH", "/workspaces/" + unknownID, "/workspaces/w2", "u_owner",
			map[string]string{"name": "renamed"}},
		{"DELETE a workspace", "DELETE", "/workspaces/" + unknownID, "/workspaces/w2", "u_owner", nil},
		{"GET workspace members", "GET", "/workspaces/" + unknownID + "/members",
			"/workspaces/w2/members", "u_owner", nil},
		{"POST a workspace member", "POST", "/workspaces/" + unknownID + "/members",
			"/workspaces/w2/members", "u_owner", map[string]string{"userId": "u_owner", "role": "member"}},
		{"PATCH a workspace member", "PATCH", "/workspaces/" + unknownID + "/members/u_stranger",
			"/workspaces/w2/members/u_stranger", "u_owner", map[string]string{"role": "member"}},
		{"DELETE a workspace member", "DELETE", "/workspaces/" + unknownID + "/members/u_stranger",
			"/workspaces/w2/members/u_stranger", "u_owner", nil},
		{"GET workspace projects", "GET", "/workspaces/" + unknownID + "/projects",
			"/workspaces/w2/projects", "u_owner", nil},
		{"POST a workspace project", "POST", "/workspaces/" + unknownID + "/projects",
			"/workspaces/w2/projects", "u_owner", map[string]string{"name": "third"}},
		{"GET a project", "GET", "/projects/" + unknownID, "/projects/p2", "u_owner", nil},
		{"PATCH a project", "PATCH", "/projects/" + unknownID, "/projects/p2", "u_owner",
			map[string]string{"name": "renamed"}},
		{"DELETE a project", "DELETE", "/projects/" + unknownID, "/projects/p2", "u_owner", nil},
		{"GET project members", "GET", "/projects/" + unknownID + "/members", "/projects/p2/members",
			"u_owner", nil},
		{"POST a project member", "POST", "/projects/" + unknownID + "/members", "/projects/p2/members",
			"u_owner", map[string]string{"userId": "u_stranger", "role": "member"}},
		{"PATCH a project member", "PATCH", "/projects/" + unknownID + "/members/u_stranger",
			"/projects/p2/members/u_stranger", "u_owner", map[string]string{"role": "member"}},
		{"DELETE a project member", "DELETE", "/projects/" + unknownID + "/members/u_stranger",
			"/projects/p2/members/u_stranger", "u_owner", nil},
		{"POST a checkout", "POST", "/projects/" + unknownID + "/checkouts", "/projects/p2/checkouts",
			"u_owner", map[string]string{"machineId": "m1", "path": "/srv/x"}},
		{"POST an invite", "POST", "/workspaces/" + unknownID + "/invites", "/workspaces/w2/invites",
			"u_owner", map[string]string{"role": "member"}},
		{"GET auth keys", "GET", "/workspaces/" + unknownID + "/auth-keys", "/workspaces/w2/auth-keys",
			"u_owner", nil},
		{"POST an auth key", "POST", "/workspaces/" + unknownID + "/auth-keys",
			"/workspaces/w2/auth-keys", "u_owner", map[string]any{"name": "fleet"}},
		{"DELETE an auth key", "DELETE", "/workspaces/" + unknownID + "/auth-keys/k1",
			"/workspaces/w2/auth-keys/k2", "u_owner", nil},
		// `PUT /workspaces/{id}/archive-settings` used to answer 403 here and now conceals with
		// 401 like its nine route-family siblings (issue #104 item 3). Transcribing the matrix's
		// pre-fix description would have made this route the one that says "valid token, refused".
		{"PUT archive settings", "PUT", "/workspaces/" + unknownID + "/archive-settings",
			"/workspaces/w2/archive-settings", "u_owner", map[string]any{"archiveRetentionDays": 7}},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			unknown := h.request(t, c.method, c.unknown, h.token(t, c.caller), c.body)
			known := h.request(t, c.method, c.known, h.token(t, c.caller), c.body)
			anonymous := h.request(t, c.method, c.known, "", c.body)

			if unknown.Code != http.StatusUnauthorized {
				t.Fatalf("an unknown id answered %d, want 401: %s", unknown.Code, unknown.Body.String())
			}
			if known.Code != unknown.Code || known.Body.String() != unknown.Body.String() {
				t.Fatalf("the refusals differ.\n  unknown id: %d %s\n  unauthorised: %d %s",
					unknown.Code, unknown.Body.String(), known.Code, known.Body.String())
			}
			if known.Header().Get("Content-Type") != unknown.Header().Get("Content-Type") {
				t.Fatalf("the refusals differ in content type: %q vs %q",
					unknown.Header().Get("Content-Type"), known.Header().Get("Content-Type"))
			}
			if anonymous.Code != unknown.Code || anonymous.Body.String() != unknown.Body.String() {
				t.Fatalf("an authenticated refusal is distinguishable from an unauthenticated one.\n"+
					"  refused: %d %s\n  anonymous: %d %s",
					unknown.Code, unknown.Body.String(), anonymous.Code, anonymous.Body.String())
			}
		})
	}
}

func TestProjectOwnershipTransfer(t *testing.T) {
	h := newOrgHarness(t, "org_transfer_project", orgHarnessOptions{})
	request := func(method, path, user string, body any, want int) *httptest.ResponseRecorder {
		t.Helper()
		res := h.request(t, method, path, h.token(t, user), body)
		if res.Code != want {
			t.Fatalf("%s %s as %s = %d, want %d: %s", method, path, user, res.Code, want, res.Body.String())
		}
		return res
	}
	assertOwner := func(projectID, user string) {
		t.Helper()
		res := request("GET", "/projects/"+projectID+"/members", "u_owner", nil, http.StatusOK)
		var members []memberInfoResponse
		if err := json.Unmarshal(res.Body.Bytes(), &members); err != nil {
			t.Fatal(err)
		}
		var owners []string
		for _, member := range members {
			if member.Role == "owner" {
				owners = append(owners, member.UserID)
			}
		}
		if len(owners) != 1 || owners[0] != user {
			t.Fatalf("owners = %v, want only %s", owners, user)
		}
	}
	create := request("POST", "/workspaces/w1/projects", "u_member", map[string]string{"name": "Owned"}, http.StatusOK)
	var created projectInfoResponse
	if err := json.Unmarshal(create.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	assertOwner(created.ProjectID, "u_member")
	transfer := func(projectID, from, to string, want int) {
		t.Helper()
		request("POST", "/projects/"+projectID+"/transfer-ownership", from, map[string]string{"userId": to}, want)
	}
	transfer(created.ProjectID, "u_owner", "u_admin", http.StatusUnauthorized)
	transfer(created.ProjectID, "u_member", "u_stranger", http.StatusBadRequest)
	transfer(created.ProjectID, "u_member", "u_member", http.StatusBadRequest)
	assertOwner(created.ProjectID, "u_member")
	transfer(created.ProjectID, "u_member", "u_viewer", http.StatusOK)
	assertOwner(created.ProjectID, "u_viewer")
	transfer(created.ProjectID, "u_member", "u_admin", http.StatusUnauthorized)

	// The pre-feature project has no explicit owner; only a workspace owner can assign the first.
	transfer("p1", "u_project", "u_viewer", http.StatusUnauthorized)
	transfer("p1", "u_owner", "u_viewer", http.StatusOK)
	assertOwner("p1", "u_viewer")
	transfer("p1", "u_owner", "u_admin", http.StatusUnauthorized)
	transfer("p1", "u_viewer", "u_admin", http.StatusOK)
	assertOwner("p1", "u_admin")
	res := request("GET", "/workspaces/w1/members", "u_owner", nil, http.StatusOK)
	var roster []memberInfoResponse
	if err := json.Unmarshal(res.Body.Bytes(), &roster); err != nil {
		t.Fatal(err)
	}
	for _, member := range roster {
		if member.UserID == "u_viewer" && member.Role != "viewer" {
			t.Fatalf("the recipient's workspace role changed: %s", member.Role)
		}
	}
}
