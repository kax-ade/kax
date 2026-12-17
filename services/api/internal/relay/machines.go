package relay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"time"

	"github.com/kax-ade/kax/services/api/internal/auth"
	"github.com/kax-ade/kax/services/api/internal/jsonx"
	"github.com/kax-ade/kax/services/api/internal/rolelattice"
)

// The machine control plane: the last ten HTTP routes the TypeScript relay served alone, plus the
// rename the TypeScript relay never had.
//
//	GET    /machines                            the machines this caller has any relationship with
//	PATCH  /machines/{id}                       name this machine within the caller's workspace
//	GET    /machines/{id}/sessions              a machine's sessions
//	GET    /machines/{id}/keys                  the caller's own key grants on a machine, plus relay re-seals
//	GET    /machines/{id}/relay-key             the key relay-sealed grants come from (issue #980)
//	POST   /machines/{id}/key-grants            deposit a boxed scope key for a grantee
//	GET    /machines/{id}/owner                 the owner's public key, for a daemon to box to
//	GET    /machines/{id}/fence                 F1's writer lease, operator-visible
//	GET    /machines/{id}/shares                the derived "who may talk to this machine"
//	GET    /machines/{id}/permissions           the role grid, the people list, and the resolved answer
//	PUT    /machines/{id}/permissions/roles     replace the whole role grid
//	PUT    /machines/{id}/permissions/users/{userId}
//	                                            set or clear one person's grant
//	PUT    /machines/{id}/sharing               flip the sharing switch
//	GET    /ice-servers                         STUN/TURN, with a TURN credential bound to the caller
//
// They are on this binary rather than `kax-api` because spec §3 partitions the path space by
// prefix -- `/machines/*` and `/ice-servers` here, `/workspaces/*` and the rest there -- so that a
// gateway can route without knowing a route table. That is also why `PUT
// /workspaces/{id}/archive-settings` went the other way despite being archive state.
//
// # Concealment is the property, and it is not "the status is 401"
//
// Five of these routes answer **401 to every authorization failure, including "no such machine"**,
// and one more (`POST /machines/{id}/key-grants`) was changed to join them (issue #104 item 2: it
// used to answer 404 then 403, which made one valid user token enough to probe machine ids and learn
// which exist and which have a workspace). What has to hold is that the refusals are
// *indistinguishable*: same status, same body, same headers, for an unknown id, a known id belonging
// to somebody else, and a caller with no credential at all. `conceal` is the single place that
// decides it and TestTheMachineRefusalsAreByteIdentical asserts it per route -- a per-site
// `writeJSON(401, ...)` satisfies the status half and drifts on the body half the first time
// somebody adds a `detail` to one of them.
//
// # The admission rules are unusually varied, so each handler states its own
//
// There is no single ladder here. Four routes have a **self-machine bypass** and `keys` deliberately
// does not; `shares` writes are **machine-owner-only** and a workspace admin is not sufficient;
// `keys` resolves the lattice like `sessions` does, but only for a *user* principal; `key-grants`
// needs `CanWrite` on the *workspace* and separately that the caller is the grantee or a manager;
// `GET /machines` and `GET /machines/access` filter per row and collapse to self for a machine
// principal. The authorization matrix §1.6 is the
// specification, with the corrections its own header records -- and where the matrix and the current
// `app.ts` disagree, the source won, because two of those disagreements were fixes that landed after
// the matrix was written.

// MachineRoutes is the mountable machine plane. Safe for concurrent use.
type MachineRoutes struct{ deps *machineDeps }

// KeyGrantReader is the read half of `public."KeyGrant"`.
//
// A read on a table whose writes live on RegistryStore, and it is declared here rather than added
// there because `PostgresArchiveStore` already implements it for `GET /archives/{id}/contents` --
// the archive read path needs the grantee's unwrap material, which is the same rows this route
// serves. One implementation, two callers, and no new method on an interface whose doc says the
// relay never reads a grant back.
//
// Exported, unlike its four siblings here, because it is the one dependency `cmd/kax-relay` has to
// name: MachinePlane fills the rest in from the Server, and this one comes from whichever store the
// deployment has -- the archive store on Postgres, the fixture registry on a fixture relay.
type KeyGrantReader interface {
	ListKeyGrants(ctx context.Context, machineID, granteeUserID string) ([]KeyGrant, error)
}

// fenceReader is the read half of `public."MachineFence"`, batched. `GET /machines/{id}/fence` asks
// about one machine; the batch shape is FenceGuard.Sweep's and is reused rather than duplicated.
type fenceReader interface {
	ReadMachineFences(ctx context.Context, machineIDs []string) (map[string]MachineFence, error)
}

// sessionReader is the registry read `GET /machines/{id}/sessions` serves.
type sessionReader interface {
	ListSessions(ctx context.Context, machineID string) ([]RegistrySession, error)
}

// shareWriter is the write half of `public."Share"` and `public."MachineRolePolicy"` -- the two
// tables the permissions pane writes between them -- plus the one column on `public."Machine"` the
// same pane owns.
type shareWriter interface {
	UpsertShare(ctx context.Context, machineID, userID string, role ShareRole) error
	DeleteShare(ctx context.Context, machineID, userID string) (bool, error)
	ReplaceMachineRoleGrid(ctx context.Context, machineID string, grid map[Role]Permission) error
	UpsertKeyGrant(ctx context.Context, machineID string, grant KeyGrant) error
	// SetMachineShared flips the sharing switch. One of the writes this relay makes to
	// `public."Machine"` -- `touchMachine` is deliberately not ported (see RegistryStore) -- and it
	// is here rather than there because the route that calls it is this pane's.
	SetMachineShared(ctx context.Context, machineID string, shared bool) error
	// SetMachineNameOverride is `PATCH /machines/{id}`'s write, here for the reason above: the route
	// that calls it is this plane's. It is on this interface rather than on a new one because both
	// writers are `*PostgresRegistryStore`, and a second interface over one implementation would
	// only be a second thing to wire.
	SetMachineNameOverride(ctx context.Context, machineID, name string) (bool, error)
	// UpsertShareManifest stores an owner-signed share-list manifest for one machine (#941, #981).
	UpsertShareManifest(ctx context.Context, machineID string, signed SignedShareManifest) error
}

// machineLiveness is what a `MachineInfo` needs beyond the row: whether the machine is connected and
// what its last `hello` said it can run.
//
// `*machineRegistry` implements it. **Node-local**, and that is a known limitation rather than an
// oversight: cluster.go's "what is still wrong with two nodes" item 4 says a REST snapshot that read
// the shared set is the honest fix, and reading it would cost one Redis round trip *per machine in
// the response*. So on a multi-node relay this route reports a machine online only if its uplink
// happens to be on the node that answered. The TypeScript relay has the same shape (`deps.online` is
// one process's Set) and is not clustered at all, so this is parity, not a regression -- but a
// deployment that turns on Redis and then wonders why `kax ps` flaps should find the reason here.
type machineLiveness interface {
	online(machineID string) bool
	advertisement(machineID string) MachineAdvertisement
}

// uplinkAnnouncer delivers a `share` or `share.revoked` frame to a machine's own daemon.
//
// Nil is legal and means the frame is dropped. That is a real deployment state -- a relay whose
// node holds no uplink for the machine has nobody to tell, and on a multi-node relay the write may
// land on a different node from the daemon -- and it is why the share sweep exists: see
// sharesweep.go for what makes a dropped announcement *late* rather than *never*.
type uplinkAnnouncer interface {
	emitToUplink(machineID, name string, payload any)
}

// rosterAnnouncer republishes a machine's row to everybody who can see it, after this plane has
// changed it.
//
// Nil is legal and means the change is not broadcast -- a plane mounted without a Server, which is
// what a REST-only test harness is. The write still lands and the next `GET /machines` reports it;
// what a nil costs is the push, not the change.
//
// It is `*Server` in production, filled in by MachinePlane for the reason Liveness is: a broadcast
// that used a different room map from the one `registry.machine.online` uses would deliver a rename
// to a different audience than the machine's own liveness, and the two disagreeing is how somebody
// ends up seeing a machine they should not.
type rosterAnnouncer interface {
	announceMachineUpdated(ctx context.Context, machineID string)
}

type machineDeps struct {
	Store    Store
	Sessions sessionReader
	Grants   KeyGrantReader
	Fences   fenceReader
	Writes   shareWriter
	Verifier Verifier
	Liveness machineLiveness
	Announce uplinkAnnouncer
	// Roster is nil when nothing can broadcast from here. See rosterAnnouncer.
	Roster  rosterAnnouncer
	Ice     IceConfig
	Logger  *slog.Logger
	NowFunc func() time.Time
	// GrantKey is nil when the relay holds no keys (issue #980). See GrantKey.
	GrantKey *GrantKey
}

// MachineConfig is what NewMachineRoutes needs. Announce and Logger are optional; everything else is
// required, because the alternative to a missing dependency here is a nil dereference on a route
// that decides who may reach a machine.
type MachineConfig struct {
	Store    Store
	Sessions sessionReader
	Grants   KeyGrantReader
	Fences   fenceReader
	Writes   shareWriter
	Verifier Verifier
	Liveness machineLiveness
	// Announce is nil when nothing can reach a daemon from here. See uplinkAnnouncer.
	Announce uplinkAnnouncer
	// Roster is nil when nothing can broadcast a changed row from here. See rosterAnnouncer.
	Roster rosterAnnouncer
	Ice    IceConfig
	Logger *slog.Logger
	// GrantKey turns relay-held keys on (issue #980). Nil is a supported configuration: no
	// grantee is offered and `/keys` serves only stored rows.
	GrantKey *GrantKey
	// Now is a seam for tests, and it is the clock a TURN credential expires by.
	Now func() time.Time
}

func NewMachineRoutes(config MachineConfig) (*MachineRoutes, error) {
	switch {
	case config.Store == nil:
		return nil, errors.New("relay: the machine plane needs a store")
	case config.Sessions == nil:
		return nil, errors.New("relay: the machine plane needs a session reader")
	case config.Grants == nil:
		return nil, errors.New("relay: the machine plane needs a key-grant reader")
	case config.Fences == nil:
		return nil, errors.New("relay: the machine plane needs a fence reader")
	case config.Writes == nil:
		return nil, errors.New("relay: the machine plane needs a share writer")
	case config.Verifier == nil:
		return nil, errors.New("relay: the machine plane needs a token verifier")
	case config.Liveness == nil:
		return nil, errors.New("relay: the machine plane needs a liveness view")
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	return &MachineRoutes{deps: &machineDeps{
		Store: config.Store, Sessions: config.Sessions, Grants: config.Grants,
		Fences: config.Fences, Writes: config.Writes, Verifier: config.Verifier,
		Liveness: config.Liveness, Announce: config.Announce, Roster: config.Roster, Ice: config.Ice,
		Logger: logger, NowFunc: now, GrantKey: config.GrantKey,
	}}, nil
}

func (m *MachineRoutes) now() time.Time { return m.deps.NowFunc() }

// register mounts the routes.
//
// Two gates, and which one a route gets is an authorization decision rather than a detail. `bearer`
// is `readBearerPrincipal`: a daemon's machine token is admitted, because six of these routes exist
// for a daemon to read. `user` is `readUserPrincipal`: a machine token is refused with the same
// bytes as no token at all. `GET /machines/{id}/keys` is behind `user` **and** is the route a reader
// most expects to find behind `bearer` -- a machine cannot read even its own grants, because a grant
// is addressed to a person and inheriting one from a role would hand out a credential nobody issued.
func (m *MachineRoutes) register(mux *http.ServeMux) {
	bearer := func(handler machineHandler) http.Handler {
		return auth.RequireBearerFrom(m.deps.Verifier, principalHandler(handler))
	}
	user := func(handler machineHandler) http.Handler {
		return auth.RequireUserFrom(m.deps.Verifier, principalHandler(handler))
	}

	mux.Handle("GET /machines", bearer(m.listMachines))
	// Two segments, so this cannot collide with `/machines/{id}/...`; and `GET /machines/{id}` is
	// not a route, so no machine whose id is literally "access" can shadow it either.
	mux.Handle("PATCH /machines/{id}", user(m.renameMachine))
	mux.Handle("GET /machines/access", bearer(m.listAccess))
	mux.Handle("GET /machines/{id}/sessions", bearer(m.listSessions))
	mux.Handle("GET /machines/{id}/keys", user(m.listKeyGrants))
	mux.Handle("GET /machines/{id}/relay-key", bearer(m.readRelayKey))
	mux.Handle("POST /machines/{id}/key-grants", user(m.putKeyGrant))
	mux.Handle("GET /machines/{id}/owner", bearer(m.readOwner))
	mux.Handle("GET /machines/{id}/fence", bearer(m.readFence))
	mux.Handle("GET /machines/{id}/shares", bearer(m.readShares))
	mux.Handle("GET /machines/{id}/share-manifest", bearer(m.readShareManifest))
	mux.Handle("PUT /machines/{id}/share-manifest", user(m.putShareManifest))
	mux.Handle("GET /machines/{id}/permissions", user(m.readPermissions))
	mux.Handle("PUT /machines/{id}/permissions/roles", user(m.writeRoleGrid))
	mux.Handle("PUT /machines/{id}/permissions/users/{userId}", user(m.writeUserPermission))
	// Not under `/permissions/`, and the path says why: sharing is the precondition for the
	// permission system rather than a part of it. A route nested inside `/permissions` would read as
	// a fourth thing the grid governs.
	mux.Handle("PUT /machines/{id}/sharing", user(m.writeSharing))
	mux.Handle("GET /ice-servers", bearer(m.readIceServers))
}

type machineHandler func(http.ResponseWriter, *http.Request, auth.Principal)

// principalHandler lifts the verified caller out of the context.
//
// The `!ok` arm is unreachable -- both gates either write a refusal or put a principal in the
// context -- and is handled rather than asserted, because the failure it would otherwise produce is
// an ownership comparison against `""`, which on a machine with an empty `ownerUserId` would be a
// grant.
func principalHandler(handler machineHandler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		principal, ok := auth.PrincipalFrom(r.Context())
		if !ok {
			conceal(w)
			return
		}
		handler(w, r, principal)
	})
}

// ---- the refusals ----

// conceal is the answer every authorization failure on this plane gives, including "the object does
// not exist".
//
// One function rather than a 401 at each site: the property is that the refusals are *byte
// identical*, and the same bytes `auth.RequireUserFrom` writes for a missing credential. See the file
// header.
func conceal(w http.ResponseWriter) { writeJSON(w, http.StatusUnauthorized, machineUnauthorized) }

// refuseBody is the 400 for a body that does not match the schema. It is *not* concealment: the
// caller sent the body and learns nothing about this relay from being told it was rejected.
func refuseBody(w http.ResponseWriter) { writeJSON(w, http.StatusBadRequest, machineBadRequest) }

// storeFailure is the one answer that is deliberately **not** a 401.
//
// A database that cannot be read is not evidence of a missing grant, and answering 401 would tell
// the fleet to discard its tokens and log in again over an outage that fixes itself -- the same
// distinction auth.ErrFloorUnavailable draws between "rejected" and "cannot answer".
func (m *MachineRoutes) storeFailure(w http.ResponseWriter, err error, what string) {
	m.deps.Logger.Error("relay: a machine route could not read its store", "what", what, "error", err)
	writeJSON(w, http.StatusInternalServerError, machineInternal)
}

var (
	machineUnauthorized = errorBody{Error: "unauthorized"}
	machineBadRequest   = errorBody{Error: "bad request"}
	machineInternal     = errorBody{Error: "internal error"}
	machineOK           = okBody{OK: true}
)

type okBody struct {
	OK bool `json:"ok"`
}

// writeJSON is this package's JSON response writer.
//
// It is writeArchiveJSON, which the archive plane declared first and named for itself. Shared rather
// than copied, because the byte-identity the concealing 401 rests on is a property of the *headers*
// as much as the body -- `Content-Type: application/json; charset=utf-8` and
// `X-Content-Type-Options: nosniff` -- and two writers is two places for one of those to be dropped.
func writeJSON(w http.ResponseWriter, status int, body any) { writeArchiveJSON(w, status, body) }

// ---- GET /machines ----

// listMachines serves the machines this caller has any relationship with.
//
// # Two entirely different answers, by principal kind
//
// A **machine** principal sees exactly its own row and no role is resolved at all: it holds no user
// role anywhere, and asking the lattice about a machine id in the position of a user id would be
// nonsense rather than a restriction. This is the one place the self-machine rule is a *narrowing*
// rather than a bypass.
//
// A **user** gets the rows of ListMachinesForUser, which is the ownership/share/workspace disjunction
// expressed as SQL. The TypeScript route lists every machine on the relay and asks `effectiveRole`
// about each (`app.ts:1729-1734`); this asks once. The two agree because every row the disjunction
// returns satisfies at least one layer and every layer yields a non-null role, so `canRead` is true
// by construction -- see the Store interface for the argument in full.
//
// Before that narrowing landed, this route published the name and liveness of every host on the relay
// to anybody who could log in. A port that reached for the simpler `listMachines` would republish it.
func (m *MachineRoutes) listMachines(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	if !principal.IsUser() {
		machine, err := m.deps.Store.FindMachine(ctx, principal.ID)
		if errors.Is(err, ErrNotFound) {
			// A token for a machine whose row is gone. An empty list rather than a refusal: the
			// TypeScript `filter` over the full list produces exactly this, and a daemon whose
			// enrolment was deleted should see that it has nothing, not that it is unauthorized.
			writeJSON(w, http.StatusOK, []MachineInfo{})
			return
		}
		if err != nil {
			m.storeFailure(w, err, "a machine principal's own row")
			return
		}
		writeJSON(w, http.StatusOK, []MachineInfo{m.toInfo(ctx, newOwnerNames(m.deps.Store), machine)})
		return
	}

	machines, err := m.deps.Store.ListMachinesForUser(ctx, principal.ID)
	if err != nil {
		m.storeFailure(w, err, "the machines visible to a user")
		return
	}
	// One memo for the whole list, which is the point of it: a user's machines are usually all
	// theirs, so this resolves one display name however many rows come back.
	owners := newOwnerNames(m.deps.Store)
	infos := make([]MachineInfo, 0, len(machines))
	for _, machine := range machines {
		role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{MachineID: machine.ID})
		if err != nil {
			m.storeFailure(w, err, "the role behind a machine's visibility")
			return
		}
		if !CanRead(role) {
			continue
		}
		infos = append(infos, m.toInfo(ctx, owners, machine))
	}
	writeJSON(w, http.StatusOK, infos)
}

func (m *MachineRoutes) toInfo(ctx context.Context, owners *ownerNames, machine Machine) MachineInfo {
	return toMachineInfo(
		machine,
		m.deps.Liveness.advertisement(machine.ID),
		m.deps.Liveness.online(machine.ID),
		owners.of(ctx, machine),
	)
}

// ---- PATCH /machines/{id} ----

// renameMachine sets or clears this workspace's own name for a machine.
//
// # Two operations, and `null` is the second one
//
// `{"name":"ci-01"}` overrides; `{"name":null}` drops the override so the machine follows its
// daemon's advertised default again. `{"name":""}` is a 400 rather than a third spelling of the
// reset: a blank name is always a mistake, and reading one as "revert" would make a typo
// indistinguishable from an intent.
//
// # Why this is not `ownerOnly`
//
// Every other write on this plane is owner-only, and this one deliberately is not. A name is
// workspace administration rather than authorization: it changes what the machine is called, not
// who may use it. Grants are the other side of that line -- the role grid, the per-person grants
// and the sharing switch are the machine owner's alone, and a workspace manager is refused them
// (#175, decided 2026-10-26; see #139 and role_decisions_test.go). So the gate here is
// `CanManage(EffectiveRole(...))` over the machine scope, which admits the owner and the managers
// of its workspace the owner has not denied -- the lattice's own answer, rather than a fourth
// opinion about access (see listAccess).
//
// Authorization before body, as writeRoleGrid has it: somebody who may not rename this machine gets
// the concealed 401, not a 400 that would confirm the machine exists.
func (m *MachineRoutes) renameMachine(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{MachineID: machineID})
	if err != nil {
		m.storeFailure(w, err, "a caller's role on a machine")
		return
	}
	if !CanManage(role) {
		conceal(w)
		return
	}

	raw, ok := readMachineBody(w, r)
	if !ok {
		return
	}
	members, err := jsonx.Object(raw)
	if err != nil {
		refuseBody(w)
		return
	}
	// `z.string().min(1).nullable()`, read by hand for the reason readMachineBody gives: struct tags
	// match field names case-insensitively, so `{"name":null,"NAME":"x"}` would decode differently
	// here than in zod.
	value, present := members["name"]
	if !present {
		refuseBody(w)
		return
	}
	override := ""
	if string(value) != "null" {
		if err := json.Unmarshal(value, &override); err != nil || override == "" {
			refuseBody(w)
			return
		}
	}

	changed, err := m.deps.Writes.SetMachineNameOverride(ctx, machineID, override)
	if err != nil {
		m.storeFailure(w, err, "renaming a machine")
		return
	}
	if changed && m.deps.Roster != nil {
		m.deps.Roster.announceMachineUpdated(ctx, machineID)
	}

	// The row *after* the write, so the caller never re-reads to find out what it now has and two
	// people renaming one machine converge on what the relay holds rather than on what each sent --
	// the same contract `machine.models.result` has on the daemon side.
	machine, err := m.deps.Store.FindMachine(ctx, machineID)
	if err != nil {
		m.storeFailure(w, err, "a machine row")
		return
	}
	writeJSON(w, http.StatusOK, m.toInfo(ctx, newOwnerNames(m.deps.Store), machine))
}

// ---- GET /machines/access ----

// listAccess serves what the **caller** may do on each machine they can see.
//
// # Why this is a route and not a field
//
// The obvious place for it is `MachineInfo`, and that place is wrong: the same struct is the payload
// of the `registry.machine.online`/`offline` broadcasts (see toMachineInfo), which go to every
// viewer of a room at once. A per-caller field on a broadcast payload is either a lie for everyone
// but the first recipient or a fan-out of one frame per viewer. `/org` was the other candidate and
// carries no machines. So: its own route, answered per caller, with the same shape for every kind.
//
// # It must not become a fourth opinion about access
//
// The permission is derived from `EffectiveRole` and nothing else, through the same three predicates
// the enforcement paths use -- `CanWrite` gates the daemon's writes, `CanRead` gates `/sessions` and
// `/keys`, and `CanManage` gates `PATCH /machines/{id}`. It deliberately does *not* re-read the grid, union the sections, or consult
// `computeMachineShares`: that would be a second derivation of one answer, which is #164 and the
// blank-pane bug both. If this route ever disagrees with what the user can actually do, the bug is
// that somebody enforced something without asking the lattice.
//
// The row set is `ListMachinesForUser`, byte for byte what `GET /machines` lists, so a client can
// join the two by id without a machine appearing in one and not the other. A machine principal gets
// its own row and `write`: it is not a person, it holds no role anywhere, and asking the lattice
// about a machine id in the position of a user id would answer `none` for a host acting on itself.
func (m *MachineRoutes) listAccess(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	if !principal.IsUser() {
		if _, err := m.deps.Store.FindMachine(ctx, principal.ID); err != nil {
			if errors.Is(err, ErrNotFound) {
				writeJSON(w, http.StatusOK, []MachineAccess{})
				return
			}
			m.storeFailure(w, err, "a machine principal's own row")
			return
		}
		// `Manage` stays false: a machine may act on its own behalf, but naming itself is the
		// operator's decision and travels on the uplink, not through this plane.
		writeJSON(w, http.StatusOK, []MachineAccess{{MachineID: principal.ID, Permission: PermissionWrite}})
		return
	}

	machines, err := m.deps.Store.ListMachinesForUser(ctx, principal.ID)
	if err != nil {
		m.storeFailure(w, err, "the machines visible to a user")
		return
	}
	access := make([]MachineAccess, 0, len(machines))
	lattice := newCachedLatticeReader(m.deps.Store, machines)
	for _, machine := range machines {
		resolved, err := rolelattice.Resolve(ctx, lattice, principal.ID, rolelattice.Scope{MachineID: machine.ID})
		role := Role(resolved)
		if err != nil {
			m.storeFailure(w, err, "the role behind a machine's access")
			return
		}
		if !CanRead(role) {
			continue
		}
		row := MachineAccess{
			MachineID: machine.ID, Permission: permissionOfRole(role),
			// The same resolved role, through the same predicate `renameMachine` enforces with, so
			// the button a client offers and the answer it gets cannot disagree.
			Manage: CanManage(role),
		}
		if machine.WorkspaceID != "" {
			workspaceID := machine.WorkspaceID
			workspaceRole, err := rolelattice.Resolve(ctx, lattice, principal.ID, rolelattice.Scope{WorkspaceID: workspaceID})
			if err != nil {
				m.storeFailure(w, err, "the workspace membership behind a machine's access")
				return
			}
			if CanRead(Role(workspaceRole)) {
				row.ProjectWorkspaceID = &workspaceID
			}
		}
		// The switch, for the one caller it belongs to. See MachineAccess.Shared.
		if machine.OwnerUserID == principal.ID {
			shared := machine.Shared
			row.Shared = &shared
		}
		access = append(access, row)
	}
	writeJSON(w, http.StatusOK, access)
}

// MachineAccess is one row of that answer. `packages/protocol/src/relay.ts` holds the schema.
type MachineAccess struct {
	MachineID  string     `json:"machineId"`
	Permission Permission `json:"permission"`
	// Personal machines and direct shares to non-members both return null.
	// A share must not disclose another workspace's ID.
	ProjectWorkspaceID *string `json:"projectWorkspaceId"`
	// Shared is the sharing switch, and it is **omitted for anybody but the machine's owner**.
	//
	// # Why it rides on this route
	//
	// "Is this machine mine, and is it on offer" is a per-caller fact, and this is already the
	// per-caller readout every machine row fetches. `MachineInfo` was the other candidate and is
	// wrong for the reason its own doc gives: it is the payload of the
	// `registry.machine.online`/`offline` broadcasts, so a per-caller member there is either a lie
	// for every recipient but the first or a fan-out of one frame per viewer.
	//
	// # Why absent rather than false
	//
	// A non-owner is told *nothing* about the switch, and the two answers a boolean could give are
	// both statements it should not make: `false` would claim the machine is not shared, which is
	// false of every machine a non-owner can see at all, and `true` would advertise a setting they
	// cannot change. An absent member says "not yours", which is what the client needs in order to
	// draw the permission glyph instead of the toggle. A machine principal's synthetic self-row omits
	// it for the same reason: a host is not a person and owns nothing.
	//
	// # `omitempty` on a **pointer** is safe here, and on a plain bool it would not be
	//
	// `encoding/json` treats a non-nil pointer as non-empty whatever it points at, so `false` still
	// travels -- which matters, because `false` is the state an owner most needs to see. The same tag
	// on a `bool` field would drop exactly that case. The schema
	// (`packages/protocol/src/relay.ts`) spells the other side as `z.boolean().optional()`, which is
	// this package's settled shape for "the peer did not say".
	Shared *bool `json:"shared,omitempty"`
	// Manage is sent unconditionally rather than `omitempty`, unlike `Shared` above and for the
	// opposite reason: `false` is a real answer every caller is entitled to, so dropping the key
	// would make "you may not administer this machine" indistinguishable from "this relay is too old
	// to say" -- which readers must also treat as false, but for a different reason.
	Manage bool `json:"manage"`
}

// permissionOfRole projects a resolved role onto the policy vocabulary.
//
// The order matters and the fall-through is the point: `write` is `CanWrite`, `read` is everything
// else that is `CanRead`, `none` is the rest. Spelling it as the two predicates rather than as a
// switch over the four roles means a fifth role, or a change to what `member` may do, moves this
// with it instead of leaving a stale arm behind.
func permissionOfRole(role Role) Permission {
	switch {
	case CanWrite(role):
		return PermissionWrite
	case CanRead(role):
		return PermissionRead
	default:
		return PermissionNone
	}
}

// ---- GET /machines/{id}/sessions ----

// listSessions serves a machine's session list.
//
// # The ladder is `canRead`, and `/keys` now matches it
//
// `canRead(effectiveRole(..., {machineId}))`, which reaches workspace membership through the machine
// layer's fall-through -- plus the machine's own principal for itself. This route and `/keys` used to
// disagree on purpose (see the note on listKeyGrants for why they stopped), and while they did, a
// workspace member could reach a session id here and never the key that decrypts what is behind it:
// the list rendered and the pane stayed blank. Two routes answering one question differently is the
// failure `role_agreement_test.go` exists for, and this was that failure across a plane boundary.
//
// The machine's existence is never checked. An unknown id with no grants is 401 and the self-bypass
// path would answer `[]` -- which is the concealment rule working: a caller must not be able to tell
// "exists but not yours" from "does not exist".
func (m *MachineRoutes) listSessions(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	if !m.selfMachine(principal, machineID) {
		role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{MachineID: machineID})
		if err != nil {
			m.storeFailure(w, err, "the role behind a session listing")
			return
		}
		if !CanRead(role) {
			conceal(w)
			return
		}
	}
	sessions, err := m.deps.Sessions.ListSessions(ctx, machineID)
	if err != nil {
		m.storeFailure(w, err, "a machine's sessions")
		return
	}
	writeJSON(w, http.StatusOK, sessions)
}

// selfMachine is the self-machine rule, spelled once: a machine principal acting on itself.
//
// Both halves are load-bearing. Without the kind check a *user* whose id happened to equal a machine
// id would pass; without the id check any enrolled machine would read every other machine's data
// with its own uplink token.
func (m *MachineRoutes) selfMachine(principal auth.Principal, machineID string) bool {
	return !principal.IsUser() && principal.ID == machineID && machineID != ""
}

// ---- GET /machines/{id}/keys ----

// listKeyGrants serves the caller's **own** grants on a machine.
//
// User kind only -- a machine is refused even for itself, which is the one route the self-machine
// rule does not cover, and the only part of this route's admission that is still hand-written.
//
// # This used to be owner-or-sharee, and the reason it no longer is
//
// Issue #104 item 4 argued that a key grant is a *person's* copy of a session key and so cannot be
// inherited from a role, which is why this route once computed `owner || FindShare(...)` by hand and
// `/sessions` resolved the lattice. That reasoning predates the per-machine role grid. When it was
// written, machine access was inherited from *workspace* membership, so "inherited from a role"
// meant a grant made by whoever administers the workspace rather than by whoever owns the host --
// which is precisely what #391 removed. The grid is machine-owner-controlled, so `member: read` is
// now the host owner's own decision about their own machine, and there is nothing left for this
// route to protect the owner from. An owner who wants a role shut out sets that row to `none`.
//
// So admission is `CanRead(EffectiveRole(...))`, identical to `/sessions`. Two consequences worth
// naming, because the old ladder had neither:
//
//   - A `denied` override is now honoured. `FindShare` returning a row was previously read as
//     admission whatever the row *said*, so the one value that means "no access" granted it.
//   - Existence is never probed, matching `/sessions`: an unknown id resolves to RoleNone and
//     conceals, so a caller cannot tell "exists but not yours" from "does not exist".
//
// The row filtering is the store's: `ListKeyGrants(id, principal.id)` returns only the grants
// addressed to the caller, ordered by `keyId` ascending -- an ordering clients depend on to keep one
// key per session across a rotation.
func (m *MachineRoutes) listKeyGrants(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{MachineID: machineID})
	if err != nil {
		m.storeFailure(w, err, "the role behind a key-grant listing")
		return
	}
	if !CanRead(role) {
		conceal(w)
		return
	}
	grants, err := m.deps.Grants.ListKeyGrants(ctx, machineID, principal.ID)
	if err != nil {
		m.storeFailure(w, err, "a caller's key grants")
		return
	}
	served, err := m.relaySealed(ctx, machineID, principal, grants)
	if err != nil {
		m.storeFailure(w, err, "the relay's key grants")
		return
	}
	writeJSON(w, http.StatusOK, served)
}

// relaySealed adds, to a caller's stored grants, the keys the relay holds re-sealed to the caller's
// devices (issue #980; design §3). Called only **after** `/keys` admitted the caller, so it widens
// nothing about *who* reads -- it only stops an admitted reader depending on the daemon having
// sealed to each of their devices.
//
// Nothing is stored: a re-sealed row is built per request, so access is decided again every time.
// A device that already holds a stored row for a (scope, session, epoch) is skipped, so a daemon's
// own grant always wins. Only rows under the relay's *current* device id are opened, and only
// against the machine's enrolled key; a row that does not open is skipped rather than failing the
// request, because one bad row must not cost a reader every other key.
func (m *MachineRoutes) relaySealed(ctx context.Context, machineID string, principal auth.Principal, stored []KeyGrant) ([]KeyGrant, error) {
	key := m.deps.GrantKey
	if key == nil {
		return stored, nil
	}
	machine, err := m.deps.Store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		return stored, nil
	}
	if err != nil {
		return nil, err
	}
	if machine.WorkspaceID == "" || !machine.WorkspaceTrusted || machine.PublicKey == "" {
		return stored, nil
	}
	held, err := m.deps.Grants.ListKeyGrants(ctx, machineID, RelayGranteeUserID)
	if err != nil {
		return nil, err
	}
	if len(held) == 0 {
		return stored, nil
	}
	user, err := m.deps.Store.FindUser(ctx, principal.ID)
	if errors.Is(err, ErrNotFound) {
		return stored, nil
	}
	if err != nil {
		return nil, err
	}
	devices := readerDevices(user.Devices, principal.DeviceID)
	if len(devices) == 0 {
		return stored, nil
	}
	type slot struct {
		scope, session, device string
		epoch                  int
	}
	have := make(map[slot]bool, len(stored))
	for _, grant := range stored {
		have[slot{grant.Scope, grant.Session(), grant.GranteeDeviceID, grant.Epoch()}] = true
	}
	// Precompute the X25519 + HSalsa20 shared key directly into the destination arrays (once for
	// the machine and once per recipient device) so scalar multiplication is not repeated per
	// grant row and no intermediate stack copy of a shared secret escapes clearing.
	var machineShared [32]byte
	machineSharedOK := key.precomputePeerInto(machine.PublicKey, &machineShared)
	defer clear(machineShared[:])
	type precomputedDevice struct {
		deviceID string
		shared   [32]byte
		valid    bool
	}
	preDevices := make([]precomputedDevice, len(devices))
	for i, device := range devices {
		preDevices[i].deviceID = device.DeviceID
		preDevices[i].valid = key.precomputePeerInto(device.PublicKey, &preDevices[i].shared)
	}
	defer func() {
		for i := range preDevices {
			clear(preDevices[i].shared[:])
		}
	}()

	// Bound the upfront capacity hint so filtered/already-present grants cannot cause large
	// speculative over-allocation; append grows on demand for genuine matches.
	extraHint := min(len(held)*len(devices), 512)
	out := make([]KeyGrant, len(stored), len(stored)+extraHint)
	copy(out, stored)
	for _, grant := range held {
		if grant.GranteeDeviceID != key.DeviceID() || grant.MachineID != machineID {
			continue
		}
		var scopeKey []byte
		var ok bool
		if machineSharedOK {
			scopeKey, ok = openBoxPrecomputed(grant.BoxedKey, grant.Nonce, &machineShared)
		}
		if !ok {
			m.deps.Logger.Warn("relay: a relay-held key grant did not open against the machine's enrolled key",
				"machine", machineID, "scope", grant.Scope, "keyId", grant.Epoch())
			continue
		}
		for i := range preDevices {
			dev := &preDevices[i]
			if !dev.valid || have[slot{grant.Scope, grant.Session(), dev.deviceID, grant.Epoch()}] {
				continue
			}
			boxed, nonce, ok := sealToPrecomputed(scopeKey, &dev.shared)
			if !ok {
				continue
			}
			resealed := grant
			resealed.GranteeUserID = principal.ID
			resealed.GranteeDeviceID = dev.deviceID
			resealed.BoxedKey = boxed
			resealed.Nonce = nonce
			resealed.SenderPubKey = key.PublicKey()
			out = append(out, resealed)
		}
		clear(scopeKey)
	}
	// `keyId` ascending, then device: the order `ListKeyGrants` serves and clients depend on.
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Epoch() != out[j].Epoch() {
			return out[i].Epoch() < out[j].Epoch()
		}
		return out[i].GranteeDeviceID < out[j].GranteeDeviceID
	})
	return out, nil
}

// readerDevices is who a re-sealed key is addressed to: the token's own device when it names one
// that is live, otherwise every live device of the caller. A token naming a device that is not live
// gets nothing -- a revoked device must not be served by naming itself.
func readerDevices(devices []DeviceKey, tokenDevice string) []DeviceKey {
	if tokenDevice == "" {
		return devices
	}
	for _, device := range devices {
		if device.DeviceID == tokenDevice {
			return []DeviceKey{device}
		}
	}
	return nil
}

// ---- GET /machines/{id}/relay-key ----

// relayKeyResponse is `GET /machines/{id}/relay-key`. `held` is the discriminator a client acts on:
// `false` is the relay's explicit "I hold no key for this machine", which is the only answer that
// may withdraw the relay grantee or let a client trust-on-first-use pin a machine key. Any other
// answer -- an error, a 404 from a relay too old for the route, a body without `held` -- is
// indeterminate.
type relayKeyResponse struct {
	Held        bool   `json:"held"`
	PublicKey   string `json:"publicKey,omitempty"`
	DeviceID    string `json:"deviceId,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
}

// readRelayKey tells a reader which key the relay re-seals with, so it can accept those grants
// (issue #980, design §4), and tells the machine whether the relay still holds its keys.
//
// Admission is `/keys`' for a user -- `CanRead` on the machine -- plus the machine itself, which is
// how a daemon observes a withdrawal even when its owner has no live device and `/owner` conceals
// (design §7). Every refusal is the concealed 401. An admitted caller on a machine whose keys the
// relay may not hold gets **404**: the caller already proved it may read this machine, so "no
// relay key here" discloses nothing it could not learn from `/keys`. It is a **200** with `held:
// false`, not a 404, so that it cannot be confused with a route that does not exist.
func (m *MachineRoutes) readRelayKey(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	if !m.selfMachine(principal, machineID) {
		if !principal.IsUser() {
			conceal(w)
			return
		}
		role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{MachineID: machineID})
		if err != nil {
			m.storeFailure(w, err, "the role behind a relay-key read")
			return
		}
		if !CanRead(role) {
			conceal(w)
			return
		}
	}
	machine, err := m.deps.Store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		m.storeFailure(w, err, "a machine row")
		return
	}
	offer := m.relayOffer(machine)
	if offer == nil {
		writeJSON(w, http.StatusOK, relayKeyResponse{Held: false})
		return
	}
	writeJSON(w, http.StatusOK, relayKeyResponse{
		Held: true, PublicKey: offer.PublicKey, DeviceID: offer.DeviceID, WorkspaceID: offer.WorkspaceID,
	})
}

// ---- POST /machines/{id}/key-grants ----

// putKeyGrant deposits one boxed scope key -- a **user's own**.
//
// # Who may write what (issue #876)
//
//  1. **The caller is the grantee.** A grant row is keyed by its grantee, and a client reads its
//     own rows back as the keys it trusts, so a write for somebody else replaces *their* key. This
//     route used to let a workspace owner or admin write for any grantee, which let an admin the
//     machine's owner had explicitly denied overwrite the owner's own grant: a denial of service at
//     best, a substituted key at worst. The machine's daemon never needs this route -- it publishes
//     every grant through its uplink (`uplink.key.grant`) -- and the one user write in production,
//     the fork dialog's, is sealed for the caller themselves.
//  2. **`CanWrite` on the machine** -- its role grid, its sharing switch and its explicit `denied`
//     overrides -- not on the machine's workspace. The same scope a fork is authorized at (#875),
//     which is what the fork dialog's deposit is for.
//
// # Containment
//
// `grant.machineId` must equal the path's id, and it is a **400** rather than a concealed 401
// because it is a statement about the body the caller sent. The store re-checks it (see
// UpsertKeyGrant): the payload names its own subject, so without the check any enrolled machine
// could write rows into another machine's `KeyGrant`.
//
// # Every authorization refusal is 401
//
// Uniform with the sibling `/machines/{id}/*` routes, so this route is not a machine-enumeration
// oracle (issue #104 item 2). The 400s stay 400.
func (m *MachineRoutes) putKeyGrant(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	raw, ok := readMachineBody(w, r)
	if !ok {
		return
	}
	grant, err := DecodeKeyGrant(raw)
	if err != nil {
		refuseBody(w)
		return
	}
	if grant.MachineID != machineID {
		refuseBody(w)
		return
	}
	// Before any read: whatever the caller's roles, a grant for somebody else is refused.
	if principal.ID != grant.GranteeUserID {
		conceal(w)
		return
	}
	role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{MachineID: machineID})
	if err != nil {
		m.storeFailure(w, err, "the machine role behind a key grant")
		return
	}
	if !CanWrite(role) {
		conceal(w)
		return
	}
	if err := m.deps.Writes.UpsertKeyGrant(ctx, machineID, grant); err != nil {
		m.storeFailure(w, err, "writing a key grant")
		return
	}
	writeJSON(w, http.StatusOK, machineOK)
}

// ---- GET /machines/{id}/owner ----

// machineOwnerResponse is `GET /machines/{id}/owner`.
//
// `devices` is every live device the owner holds and `publicKey` is the oldest of them, for
// MachineShareInfo's reason: a daemon that predates issue #180's fix reads the scalar, and taking
// it away would break the single-device case to fix the two-device one.
//
// **This route is a pull, and that bounds what the fix reaches.** A daemon reads it when it
// connects and seeds its owner grantee from the answer, so a change to the owner's device set does
// not reach a connected daemon until it reconnects. Both directions:
//
//   - an **enrolled** device is not sealed to, so the owner's new machine stays dark;
//   - a **revoked** device stays in the daemon's set, so it keeps sealing to a credential that was
//     deliberately retired.
//
// The second is the worse of the two and is *not new*: before the device set existed this route
// served one key with exactly the same staleness, and revoking that device left the daemon sealing
// to it until reconnect in precisely the same way. The sharee half has no such gap -- the share
// sweep re-derives and re-announces within a tick, in both directions, because it diffs the whole
// device set (sharesweep.go) -- but nothing pushes an owner change, and inventing an event for it
// is a protocol change and a daemon change rather than a relay one. Raised by an independent
// review; recorded here rather than fixed because the fix does not live in this package.
//
// Note also what a revoked device does *not* stop being able to do: open a grant sealed to it
// before the revocation. Revocation retires a credential for authentication; it cannot reach into
// a box already sealed, and the relay could not open one to re-seal it if it wanted to.
type machineOwnerResponse struct {
	UserID      string      `json:"userId"`
	PublicKey   string      `json:"publicKey"`
	Devices     []DeviceKey `json:"devices"`
	DisplayName string      `json:"displayName"`
	// UPK is the owner's root public key, which a device certificate verifies against and which a
	// daemon pins at enrolment. `omitempty` because an account that never provisioned recovery has
	// none, and a daemon must read that as "nothing to pin" rather than as an empty pin that every
	// certificate then fails against.
	UPK string `json:"upk,omitempty"`
	// RelayGrantee is the relay offering to hold this machine's keys (issue #980), present only
	// with a grant key configured and the machine in a trusted workspace.
	RelayGrantee *relayGranteeOffer `json:"relayGrantee,omitempty"`
}

// relayGranteeOffer is `MachineOwnerResponse.relayGrantee`.
type relayGranteeOffer struct {
	UserID      string `json:"userId"`
	DeviceID    string `json:"deviceId"`
	PublicKey   string `json:"publicKey"`
	WorkspaceID string `json:"workspaceId"`
}

// relayOffer is the relay's grantee for one machine, or nil when it must not hold its keys.
func (m *MachineRoutes) relayOffer(machine Machine) *relayGranteeOffer {
	key := m.deps.GrantKey
	if key == nil || machine.WorkspaceID == "" || !machine.WorkspaceTrusted {
		return nil
	}
	return &relayGranteeOffer{
		UserID: RelayGranteeUserID, DeviceID: key.DeviceID(), PublicKey: key.PublicKey(),
		WorkspaceID: machine.WorkspaceID,
	}
}

// readOwner serves the key a daemon boxes its grants to.
//
// Machine-owner-only plus the self-machine bypass. Workspace admins and sharees are refused, which
// is narrower than every other read here and is right: this is the identity a daemon seeds its owner
// grantee from, not a directory entry.
//
// **Two data conditions are reported as authorization failures**: an owner row that is gone, and an
// owner with no live device key. Both are 401, matching `app.ts:1812-1813`. It reads wrong and is
// deliberate -- the alternative distinguishes "this machine exists and its owner has no key" from
// "no such machine", which is the enumeration the uniform 401 exists to prevent.
func (m *MachineRoutes) readOwner(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	owner, err := m.deps.Store.FindUser(ctx, machine.OwnerUserID)
	if errors.Is(err, ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		m.storeFailure(w, err, "a machine owner's identity")
		return
	}
	if len(owner.Devices) == 0 {
		conceal(w)
		return
	}
	writeJSON(w, http.StatusOK, machineOwnerResponse{
		UserID: owner.ID, PublicKey: owner.PublicKey(), Devices: owner.Devices,
		DisplayName: owner.DisplayName, UPK: owner.RootPublicKey,
		RelayGrantee: m.relayOffer(machine),
	})
}

// ownerOnly is the predicate `/owner`, `/fence` and `GET /shares` share: this machine's own principal,
// or the user who owns it.
//
// It returns the machine because all three then read something about it, and the read must not be a
// second lookup -- two lookups is two chances for the row to change between the check and the use.
//
// Authentication has already happened, before the store read. TypeScript reads the machine row first
// and optional-chains the principal (`app.ts:1802`, `:1824`, `:1939`); spec §9 records the inversion
// as a deliberate divergence with an identical verdict and one fewer round trip for an
// unauthenticated caller -- on `/shares` it also avoids a `computeMachineShares` fan-out for somebody
// with no credential.
func (m *MachineRoutes) ownerOnly(w http.ResponseWriter, r *http.Request, principal auth.Principal) (Machine, bool) {
	machineID := r.PathValue("id")
	if m.selfMachine(principal, machineID) {
		machine, err := m.deps.Store.FindMachine(r.Context(), machineID)
		if errors.Is(err, ErrNotFound) {
			conceal(w)
			return Machine{}, false
		}
		if err != nil {
			m.storeFailure(w, err, "a machine row")
			return Machine{}, false
		}
		return machine, true
	}
	if !principal.IsUser() {
		// A machine token for somebody else's machine. Refused without a store read: there is no
		// question left to ask, and asking one would be a lookup an attacker could time.
		conceal(w)
		return Machine{}, false
	}
	machine, err := m.deps.Store.FindMachine(r.Context(), machineID)
	if errors.Is(err, ErrNotFound) {
		conceal(w)
		return Machine{}, false
	}
	if err != nil {
		m.storeFailure(w, err, "a machine row")
		return Machine{}, false
	}
	if machine.OwnerUserID != principal.ID {
		conceal(w)
		return Machine{}, false
	}
	return machine, true
}

// ---- GET /machines/{id}/fence ----

// machineFenceResponse is `MachineFenceRow` as `toFence` (`store-prisma.ts:164`) serialises it.
//
// The three optional members are pointers with `omitempty` because the TypeScript builder *omits*
// them rather than sending null, and the timestamps are epoch milliseconds because it sends
// `Date.getTime()`.
type machineFenceResponse struct {
	MachineID     string  `json:"machineId"`
	FenceEpoch    int     `json:"fenceEpoch"`
	ConflictCount int     `json:"conflictCount"`
	WriterID      *string `json:"writerId,omitempty"`
	ClaimedAt     *int64  `json:"claimedAt,omitempty"`
	ConflictAt    *int64  `json:"conflictAt,omitempty"`
}

// readFence serves F1's writer lease.
//
// # A machine with no fence row answers 200, not 404
//
// `getMachineFence` returns null **only when the machine row is absent**; a machine whose daemon has
// never claimed a lease reads as `UNCLAIMED_FENCE` -- epoch 0, no writer, no conflicts
// (`store-prisma.ts:150-161`). The machine's existence is already proved by ownerOnly, so the 404 in
// the TypeScript handler is unreachable and is not ported. Spec §9 names this explicitly: a Go
// implementation modelling the fence as a nullable row would 404 on every machine that has never
// connected, which is every machine a user is about to set up.
func (m *MachineRoutes) readFence(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	fences, err := m.deps.Fences.ReadMachineFences(r.Context(), []string{machine.ID})
	if err != nil {
		m.storeFailure(w, err, "a machine's writer fence")
		return
	}
	response := machineFenceResponse{MachineID: machine.ID}
	if fence, claimed := fences[machine.ID]; claimed {
		response.FenceEpoch = fence.FenceEpoch
		response.ConflictCount = fence.ConflictCount
		response.WriterID = fence.WriterID
		response.ClaimedAt = epochMillis(fence.ClaimedAt)
		response.ConflictAt = epochMillis(fence.ConflictAt)
	}
	writeJSON(w, http.StatusOK, response)
}

func epochMillis(at *time.Time) *int64 {
	if at == nil {
		return nil
	}
	millis := at.UnixMilli()
	return &millis
}

// ---- GET /machines/{id}/shares ----

// readShares serves the derived share set: who may talk to this machine, at what role.
//
// Same owner-only predicate as `/owner` and `/fence`, and the machine's own daemon is the caller
// this route exists for -- it is how a daemon learns its roster on reconnect, which is also the
// reconciliation that makes a dropped `share` frame recoverable.
func (m *MachineRoutes) readShares(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	shares, err := computeMachineShares(r.Context(), m.deps.Store, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's derived shares")
		return
	}
	writeJSON(w, http.StatusOK, shares)
}

// ---- GET / PUT /machines/{id}/share-manifest ----

// readShareManifest returns the owner-signed share-list manifest stored for one machine, or 404
// when none has been uploaded yet (issues #941, #981). Admits the machine owner or the machine
// itself, matching `GET /machines/{id}/shares`.
func (m *MachineRoutes) readShareManifest(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	manifest, err := m.deps.Store.ReadShareManifest(r.Context(), machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's share manifest")
		return
	}
	if manifest == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no share manifest"})
		return
	}
	writeJSON(w, http.StatusOK, manifest)
}

// putShareManifest stores a new owner-root-signed share-list manifest for one machine and pushes
// it to the machine's live uplink (issues #941, #981). Machine-owner-only; refuses tampered or
// mismatched signatures with 400 and stale/conflicting versions with 409.
func (m *MachineRoutes) putShareManifest(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	raw, ok := readMachineBody(w, r)
	if !ok {
		return
	}
	signed, err := DecodeSignedShareManifest(raw)
	if err != nil {
		refuseBody(w)
		return
	}
	owner, err := m.deps.Store.FindUser(ctx, machine.OwnerUserID)
	if errors.Is(err, ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		m.storeFailure(w, err, "a machine owner's identity")
		return
	}
	if err := VerifyShareManifest(signed, machine.ID, machine.OwnerUserID, owner.RootPublicKey); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := m.deps.Writes.UpsertShareManifest(ctx, machine.ID, signed); err != nil {
		if errors.Is(err, ErrManifestVersionConflict) {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "share manifest version conflict"})
			return
		}
		m.storeFailure(w, err, "storing a machine's share manifest")
		return
	}
	m.announce(machineShareManifestEvent, signed, machine.ID)
	writeJSON(w, http.StatusOK, signed)
}

// ---- GET /ice-servers ----

func (m *MachineRoutes) readIceServers(w http.ResponseWriter, _ *http.Request, principal auth.Principal) {
	writeJSON(w, http.StatusOK, iceServersFor(m.deps.Ice, principal.ID, m.now()))
}

// ---- announcements ----

// The two frame names a daemon's authorizer reads. `share.revoked` is a distinct event rather than a
// flag on `share`, because an older daemon strips unknown members and would have applied a
// revocation as a grant -- see MachineShareRevoked in the protocol package for the three shapes that
// were considered.
const (
	machineShareEvent         = "share"
	machineRevokedEvent       = "share.revoked"
	machineShareManifestEvent = "share.manifest"
)

func (m *MachineRoutes) announce(name string, payload any, machineID string) {
	if m.deps.Announce == nil {
		return
	}
	m.deps.Announce.emitToUplink(machineID, name, payload)
}

// ---- bodies ----

// maxMachineBodyBytes bounds a request body. The largest legitimate one here is a key grant: a few
// hundred bytes of base64. Generous by three orders of magnitude and still finite, because an
// unbounded `io.ReadAll` on an authenticated route is a memory exhaustion any token holder can reach.
const maxMachineBodyBytes = 64 * 1024

// readMachineBody reads a bounded body, leaving the *decoding* to the caller.
//
// Bytes rather than members, because the two bodies on this plane are decoded differently: a key
// grant goes through DecodeKeyGrant, which already exists for the uplink frame carrying the same
// schema, and a share create is two members read by name. Both go through internal/jsonx and neither
// through struct tags -- `encoding/json` matches field names case-insensitively, so
// `{"role":"observer","ROLE":"collaborator"}` would decode as `collaborator` here and as `observer`
// in the TypeScript relay (issue #105). On this route that difference is a privilege level.
func readMachineBody(w http.ResponseWriter, r *http.Request) (json.RawMessage, bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxMachineBodyBytes+1))
	if err != nil || len(raw) > maxMachineBodyBytes || len(raw) == 0 {
		refuseBody(w)
		return nil, false
	}
	return raw, true
}

// MachinePlane builds the machine routes over a running Server.
//
// Two dependencies only the Server can supply, and they are filled in here rather than exported so
// that a call site cannot hand the plane a *different* liveness view or a *different* path to a
// daemon than the one the registry events use:
//
//   - Liveness is this node's uplink counter -- the same fact `registry.machine.online` is decided
//     from, so a REST snapshot and the event stream cannot disagree about who is up.
//   - Announce is the hub, so a `share` frame lands in `uplink:<machineId>` exactly as the archive
//     plane's `session.fork` does.
//
// The Verifier defaults to the server's, so the ingress and the REST surface cannot come to enforce
// different revocation floors -- which would be invisible until the day a token was revoked.
func (s *Server) MachinePlane(config MachineConfig) (*MachineRoutes, error) {
	config.Liveness = s.machines
	config.Announce = s
	config.Roster = s
	if config.Verifier == nil {
		config.Verifier = s.verifier
	}
	if config.Store == nil {
		config.Store = s.store
	}
	if config.Sessions == nil {
		config.Sessions = s.registry
	}
	if config.Writes == nil {
		config.Writes = s.registry
	}
	if config.Fences == nil {
		config.Fences = s.registry
	}
	return NewMachineRoutes(config)
}
