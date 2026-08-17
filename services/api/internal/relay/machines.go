package relay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/jsonx"
)

// The machine control plane: the last ten HTTP routes the TypeScript relay served alone.
//
//	GET    /machines                            the machines this caller has any relationship with
//	GET    /machines/{id}/sessions              a machine's sessions
//	GET    /machines/{id}/keys                  the caller's own key grants on a machine
//	POST   /machines/{id}/key-grants            deposit a boxed scope key for a grantee
//	GET    /machines/{id}/owner                 the owner's public key, for a daemon to box to
//	GET    /machines/{id}/fence                 F1's writer lease, operator-visible
//	GET    /machines/{id}/shares                the derived "who may talk to this machine"
//	POST   /machines/{id}/shares                grant an explicit share
//	DELETE /machines/{id}/shares/{userId}       withdraw one
//	GET    /ice-servers                         STUN/TURN, with a TURN credential bound to the caller
//
// They are on this binary rather than `cadre-api` because spec §3 partitions the path space by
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
// `keys` admits owner-or-sharee and specifically not workspace members; `key-grants` needs `CanWrite`
// on the *workspace* and separately that the caller is the grantee or a manager; `GET /machines`
// filters per row and collapses to self for a machine principal. The authorization matrix §1.6 is the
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
// Exported, unlike its four siblings here, because it is the one dependency `cmd/cadre-relay` has to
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

// shareWriter is the write half of `public."Share"`.
type shareWriter interface {
	UpsertShare(ctx context.Context, machineID, userID string, role ShareRole) error
	DeleteShare(ctx context.Context, machineID, userID string) (bool, error)
	UpsertKeyGrant(ctx context.Context, machineID string, grant KeyGrant) error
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
// deployment that turns on Redis and then wonders why `cadre ps` flaps should find the reason here.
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

type machineDeps struct {
	Store    Store
	Sessions sessionReader
	Grants   KeyGrantReader
	Fences   fenceReader
	Writes   shareWriter
	Verifier Verifier
	Liveness machineLiveness
	Announce uplinkAnnouncer
	Ice      IceConfig
	Logger   *slog.Logger
	NowFunc  func() time.Time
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
	Ice      IceConfig
	Logger   *slog.Logger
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
		Liveness: config.Liveness, Announce: config.Announce, Ice: config.Ice,
		Logger: logger, NowFunc: now,
	}}, nil
}

func (m *MachineRoutes) now() time.Time { return m.deps.NowFunc() }

// register mounts the ten routes.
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
	mux.Handle("GET /machines/{id}/sessions", bearer(m.listSessions))
	mux.Handle("GET /machines/{id}/keys", user(m.listKeyGrants))
	mux.Handle("POST /machines/{id}/key-grants", user(m.putKeyGrant))
	mux.Handle("GET /machines/{id}/owner", bearer(m.readOwner))
	mux.Handle("GET /machines/{id}/fence", bearer(m.readFence))
	mux.Handle("GET /machines/{id}/shares", bearer(m.readShares))
	mux.Handle("POST /machines/{id}/shares", user(m.createShare))
	mux.Handle("DELETE /machines/{id}/shares/{userId}", user(m.deleteShare))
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
		writeJSON(w, http.StatusOK, []MachineInfo{m.toInfo(machine)})
		return
	}

	machines, err := m.deps.Store.ListMachinesForUser(ctx, principal.ID)
	if err != nil {
		m.storeFailure(w, err, "the machines visible to a user")
		return
	}
	infos := make([]MachineInfo, 0, len(machines))
	for _, machine := range machines {
		infos = append(infos, m.toInfo(machine))
	}
	writeJSON(w, http.StatusOK, infos)
}

func (m *MachineRoutes) toInfo(machine Machine) MachineInfo {
	return toMachineInfo(machine, m.deps.Liveness.advertisement(machine.ID), m.deps.Liveness.online(machine.ID))
}

// ---- GET /machines/{id}/sessions ----

// listSessions serves a machine's session list.
//
// # The ladder here is wider than `/keys`, deliberately
//
// `canRead(effectiveRole(..., {machineId}))`, which reaches workspace membership through the machine
// layer's fall-through -- plus the machine's own principal for itself. `/keys` admits only the owner
// and explicit sharees. So a workspace `admin` who is neither gets 200 here and 401 there, and issue
// #104 item 4 records why that is intended rather than an inconsistency: a key grant is a *person's*
// copy of a session key and cannot be inherited from a role, while a session id and its live status
// are what a workspace member needs to find the work. The payload behind the id stays sealed.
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
// rule does not cover. Admission is machine-owner **or** explicit sharee, computed by hand rather
// than through the lattice, so workspace membership grants nothing here.
//
// The row filtering is the store's: `ListKeyGrants(id, principal.id)` returns only the grants
// addressed to the caller, ordered by `keyId` ascending -- an ordering clients depend on to keep one
// key per session across a rotation.
func (m *MachineRoutes) listKeyGrants(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	machine, err := m.deps.Store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		m.storeFailure(w, err, "the machine behind a key-grant listing")
		return
	}
	if machine.OwnerUserID != principal.ID {
		if _, err := m.deps.Store.FindShare(ctx, machine.ID, principal.ID); err != nil {
			if !errors.Is(err, ErrNotFound) {
				m.storeFailure(w, err, "the share behind a key-grant listing")
				return
			}
			conceal(w)
			return
		}
	}
	grants, err := m.deps.Grants.ListKeyGrants(ctx, machineID, principal.ID)
	if err != nil {
		m.storeFailure(w, err, "a caller's key grants")
		return
	}
	writeJSON(w, http.StatusOK, grants)
}

// ---- POST /machines/{id}/key-grants ----

// putKeyGrant deposits one boxed scope key.
//
// # Two independent conditions, and the second is the one a port loses
//
//  1. `CanWrite` on **the machine's workspace** -- not on the machine. A machine-level `observer`
//     share therefore does not restrict this, and a machine in no workspace is unusable here even
//     for its owner.
//  2. The caller is the grantee, **or** holds `owner`/`admin` in that workspace. Without it any
//     workspace `member` could deposit a grant on anybody's behalf.
//
// # Containment
//
// `grant.machineId` must equal the path's id, and it is a **400** rather than a concealed 401
// because it is a statement about the body the caller sent. The store re-checks it (see
// UpsertKeyGrant): the authorization matrix §B.3 names this as one of three store methods whose only
// guard used to live in a handler, and the capability it protects is real -- the payload names its
// own subject, so without the check any enrolled machine could write rows into another machine's
// `KeyGrant`.
//
// # Every authorization refusal is 401, and that is a change from what the matrix records
//
// This route used to answer 404 for an unknown machine and 403 for the rest, which made it a
// machine-enumeration oracle among nine siblings that conceal precisely to prevent one (issue #104
// item 2). The 400s stay 400.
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
	machine, err := m.deps.Store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		m.storeFailure(w, err, "the machine behind a key grant")
		return
	}
	if machine.WorkspaceID == "" {
		conceal(w)
		return
	}
	role, err := EffectiveRole(ctx, m.deps.Store, principal.ID, RoleScope{WorkspaceID: machine.WorkspaceID})
	if err != nil {
		m.storeFailure(w, err, "the workspace role behind a key grant")
		return
	}
	if !CanWrite(role) {
		conceal(w)
		return
	}
	if principal.ID != grant.GranteeUserID && !CanManage(role) {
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
		DisplayName: owner.DisplayName,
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

// ---- POST /machines/{id}/shares ----

type shareResponse struct {
	MachineID string `json:"machineId"`
	UserID    string `json:"userId"`
	Role      string `json:"role"`
}

// createShare grants an explicit machine share.
//
// # Machine-owner-only, and a workspace admin is not sufficient
//
// The only owner-scoped write on the whole surface. It is scoped to the *machine's* owner rather
// than a workspace role because a share is what lets somebody run commands on a host, and a
// workspace admin who wants that can grant themselves a workspace-derived role instead.
//
// # The four 400s
//
// The target must exist, must have a public key, and **must not be the machine's owner** -- a
// self-share would put a `Share` row on the owner, and the lattice consults shares *before*
// ownership, so it would silently downgrade them on their own machine. The fourth is the body
// itself, and `role` is bounded by ParseShareRole: `owner` is not a ShareRole and cannot become one.
//
// Note the order: authorization first, body second. A non-owner sending a malformed body gets the
// concealed 401, not a 400 that would confirm the machine exists.
func (m *MachineRoutes) createShare(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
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
	userID, ok := jsonx.RequiredString(members, "userId", 1)
	if !ok {
		refuseBody(w)
		return
	}
	roleName, ok := jsonx.RequiredString(members, "role", 1)
	if !ok {
		refuseBody(w)
		return
	}
	role, ok := ParseShareRole(roleName)
	if !ok {
		refuseBody(w)
		return
	}
	sharee, err := m.deps.Store.FindUser(ctx, userID)
	if errors.Is(err, ErrNotFound) {
		refuseBody(w)
		return
	}
	if err != nil {
		m.storeFailure(w, err, "the identity behind a new share")
		return
	}
	if len(sharee.Devices) == 0 || sharee.ID == machine.OwnerUserID {
		refuseBody(w)
		return
	}
	if err := m.deps.Writes.UpsertShare(ctx, machine.ID, sharee.ID, role); err != nil {
		m.storeFailure(w, err, "writing a share")
		return
	}
	// Announced verbatim rather than re-derived: an explicit share is the most specific layer there
	// is, so what was just written *is* the answer, and re-deriving would be a second read that
	// could only return the same thing or something raced.
	m.announce(machineShareEvent, MachineShareInfo{
		MachineID: machine.ID, UserID: sharee.ID, Role: string(role),
		PublicKey: sharee.PublicKey(), Devices: sharee.Devices, DisplayName: sharee.DisplayName,
	}, machine.ID)
	writeJSON(w, http.StatusOK, shareResponse{MachineID: machine.ID, UserID: sharee.ID, Role: string(role)})
}

// ---- DELETE /machines/{id}/shares/{userId} ----

// deleteShare withdraws an explicit share.
//
// # Why "no such share" is 401 rather than 404
//
// Same reason as every other refusal here, and one more: a 404 would let a machine's owner... who
// already knows the machine exists... learn nothing, but a caller *probing* would learn whether an
// id is a machine at all from the difference between the two answers. One answer for all four
// refusals -- unknown machine, somebody else's machine, no such share, machine principal -- keeps
// this route out of that game.
//
// # The revocation is derived, not assumed
//
// Removing a `Share` row is **not** necessarily a revocation: the sharee may be a member of the
// machine's workspace, whose role the share was overriding, and telling the daemon `share.revoked`
// would strip an entitlement they still hold. So the announcement re-derives through the same ladder
// the daemon's next reconnect would walk. See announceDerivedRole.
func (m *MachineRoutes) deleteShare(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	userID := r.PathValue("userId")
	removed, err := m.deps.Writes.DeleteShare(ctx, machine.ID, userID)
	if err != nil {
		m.storeFailure(w, err, "deleting a share")
		return
	}
	if !removed {
		conceal(w)
		return
	}
	if err := m.announceDerivedRole(ctx, machine, userID); err != nil {
		// The row is gone and the daemon was not told. Reported rather than failed: the write
		// committed, so a 500 would invite a retry that finds no share and answers 401. The share
		// sweep is what makes this late rather than never.
		m.deps.Logger.Warn("relay: a share was withdrawn but its daemon could not be told; the "+
			"share sweep will correct it on its next tick",
			"machine", machine.ID, "error", err)
	}
	writeJSON(w, http.StatusOK, machineOK)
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
	machineShareEvent   = "share"
	machineRevokedEvent = "share.revoked"
)

func (m *MachineRoutes) announce(name string, payload any, machineID string) {
	if m.deps.Announce == nil {
		return
	}
	m.deps.Announce.emitToUplink(machineID, name, payload)
}

// announceDerivedRole tells one machine's daemon what a user's role there is **now**, after a change
// that can only take access away.
//
// `emitDerivedMachineRole` (`app.ts:317`), and the three rules it encodes are each a way to get a
// revocation wrong:
//
//  1. **The owner is skipped entirely.** A daemon seeds its owner as a grantee from
//     `GET /machines/{id}/owner`, not from a share, so a revocation naming them is a message it must
//     refuse anyway -- and one it would be dangerous to honour.
//  2. **A surviving role is announced as a grant, not a revocation.** EffectiveRole is the same
//     ladder computeMachineShares walks, so what the daemon is told here is exactly what its next
//     reconnect would tell it. That is what keeps the live signal and the reconciliation from
//     disagreeing.
//  3. **A revocation needs no public key; a grant does.** A user who cannot be granted anything can
//     still be holding a role the daemon was told about earlier, so the revocation arm is
//     unconditional while the grant arm is skipped for a keyless user.
func (m *MachineRoutes) announceDerivedRole(ctx context.Context, machine Machine, userID string) error {
	if machine.OwnerUserID == userID {
		return nil
	}
	role, err := EffectiveRole(ctx, m.deps.Store, userID, RoleScope{MachineID: machine.ID})
	if err != nil {
		return err
	}
	if role != RoleNone {
		user, err := m.deps.Store.FindUser(ctx, userID)
		if err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
		if err == nil && len(user.Devices) > 0 {
			m.announce(machineShareEvent, MachineShareInfo{
				MachineID: machine.ID, UserID: userID, Role: string(toDaemonShareRole(role)),
				PublicKey: user.PublicKey(), Devices: user.Devices, DisplayName: user.DisplayName,
			}, machine.ID)
			return nil
		}
	}
	m.announce(machineRevokedEvent, ShareRevoked{MachineID: machine.ID, UserID: userID}, machine.ID)
	return nil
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
