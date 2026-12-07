package relay

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// ErrNotFound is "no such row". Distinct from a query failure, so a caller can tell "this
// machine does not exist" from "the database is unreachable" -- which matters here because the
// two produce the *same* verdict on the wire (§4.1's uniform deny) and must not produce the
// same log line.
var ErrNotFound = errors.New("relay: not found")

// ErrScopeMismatch reports that two ids in one call name rows that do not belong together -- a key
// grant whose `machineId` is not the machine the caller may write for.
//
// Distinct from ErrNotFound because the two are different verdicts about different things: "there
// is no such row" is an answer about the database, and this is an answer about the caller. It is
// the same sentinel org.ErrScopeMismatch is in the other half of the port, for the same class of
// check (authorization matrix §B.3 "Twelfth").
var ErrScopeMismatch = errors.New("relay: those ids do not name the same machine")

// Machine is the subset of `public."Machine"` this relay reads.
//
// Five columns, not the row. `name` and `lastSeenAt` joined the original three when the registry
// arrived, because `MachineInfo` -- the payload of `registry.machine.online` -- carries both, and a
// relay that emitted a machine event without them would be emitting a different event from the one
// the TypeScript relay emits under the same name.
//
// The F1 lease columns are still absent, and now for a sharper reason than "no code needs them":
// they are superseded by `public."MachineFence"` (§10.1.2), which is the table the fence reads and
// writes. A struct carrying both would make it possible to decide against the dead copy.
type Machine struct {
	ID          string
	OwnerUserID string
	// WorkspaceID is empty when the machine belongs to no workspace, which is the common case
	// for a personal machine shared directly.
	WorkspaceID string
	// WorkspaceTrusted is whether WorkspaceID names a `trustMode = 'trusted'` workspace (issue
	// #980): the condition for the relay to hold this machine's keys. False with no workspace.
	WorkspaceTrusted bool
	// WorkspacePublic is whether WorkspaceID names a `visibility = 'public'` workspace (#999 §1):
	// used by the composition guard so viewers in a public workspace cannot derive write access
	// from a machine role grid. False with no workspace.
	WorkspacePublic bool
	// PublicKey is the machine's enrolled ed25519 identity (base64), `Machine."publicKey"`. It is
	// what the relay authenticates a grant the machine sealed to it against (issue #980), never the
	// grant row's own `senderPublicKey`, which the uplink asserted.
	PublicKey string
	// Name is the **default** this machine's daemon advertises: free text seeded at enrolment and
	// kept in step by `uplink.hello`'s `defaultName` and the `uplink.machine.name` frame.
	//
	// It is not necessarily what anybody sees. `MachineInfo.name` is `EffectiveName()`, which
	// prefers NameOverride; this field is what a workspace falls back to when it has not chosen.
	Name string
	// NameOverride is this workspace's own name for the machine, empty when it has not set one.
	//
	// Empty rather than a `*string` because the distinction a pointer would carry -- NULL versus
	// `''` -- is one the column forbids (`Machine_nameOverride_nonempty`), so a pointer would only
	// offer a second spelling of "no override" for every reader to get wrong.
	NameOverride string
	// Shared is the sharing switch: whether this machine is on offer to anybody but its owner.
	//
	// A precondition rather than a permission -- while it is false the role lattice answers `None`
	// for every other user before it reads the grid, the share or the membership. False for a newly
	// enrolled machine and for every machine that predates the column, by design: see
	// `00011_machine_sharing.sql` for why there is no backfill.
	Shared bool
	// LastSeenAt is the machine's liveness half. **Read, never written**: `touchMachine` is not
	// ported. See RegistryStore for what this relay does and does not write.
	LastSeenAt time.Time
}

// EffectiveName is what to call this machine: the workspace's own name when it has one, otherwise
// the default its daemon advertises.
//
// A method rather than a rule each reader applies, because there is exactly one right answer and a
// second implementation of it is how one of them ends up wrong -- the same argument
// `entitledRecipients` makes for sharing the permission resolution with `permission_routes.go`.
func (m Machine) EffectiveName() string {
	if m.NameOverride != "" {
		return m.NameOverride
	}
	return m.Name
}

// Session is the subset of `public."Session"` the lattice reads. `session.join` needs exactly
// one fact about a session: which machine it runs on.
type Session struct {
	ID        string
	MachineID string
}

// ShareRole is `public."Share".role`: the daemon's two-tier vocabulary.
//
// # `owner` is not a value here, and that bound is re-stated rather than inherited
//
// `ShareRole` is `z.enum(["collaborator", "observer"])` (`packages/protocol/src/relay.ts:351`), and
// the authorization matrix §B.3 "Thirteenth" classes that as a *schema-level privilege bound*: the
// four-tier `WorkspaceRole` includes `owner` and this deliberately does not, so a share can never
// mint machine ownership. A Go binding written by hand loses the bound, because nothing in the
// language stops `ShareRole("owner")` -- so the vocabulary is closed by ParseShareRole, which is
// the only way a value from a request body becomes one of these.
//
// The read path is deliberately *not* closed the same way: `Share.role` is free text in the schema,
// so FindShare returns whatever the column holds and rolelattice.ShareToRole maps everything that is not
// `collaborator` onto `viewer`. Closing the vocabulary on the way in and reading it open on the way
// out is the same asymmetry TypeScript has, and it is the safe direction: an unrecognised stored
// role grants the *less* of the two.
type ShareRole string

const (
	ShareCollaborator ShareRole = "collaborator"
	ShareObserver     ShareRole = "observer"
	// ShareDenied is a **stored-only** role: "this user has no access to this machine, whatever
	// their workspace role says".
	//
	// It is not part of the daemon's vocabulary and never reaches one -- `computeMachineShares`
	// omits the user from the derived set instead, which is how a denial is expressed on the wire.
	// So ParseShareRole still refuses it: that function is the mint-time bound for values a
	// *daemon* will be handed, and this value exists to stop one being handed anything at all.
	// `Permission.StoredShare` is what writes it, and `rolelattice.ShareToRole` maps it to `None`.
	ShareDenied ShareRole = "denied"
)

// ParseShareRole admits exactly the two values the schema admits.
//
// `owner` fails here, and so does every other `WorkspaceRole`. This is the whole of the mint-time
// bound: `POST /machines/{id}/shares` is the only route that writes the column, and it writes what
// this returns.
func ParseShareRole(value string) (ShareRole, bool) {
	switch ShareRole(value) {
	case ShareCollaborator:
		return ShareCollaborator, true
	case ShareObserver:
		return ShareObserver, true
	default:
		return "", false
	}
}

// Share is one explicit `public."Share"` row: a grant that exists independently of any workspace.
type Share struct {
	UserID string
	Role   ShareRole
}

// WorkspaceMember is one `public."WorkspaceMember"` row, carrying the role verbatim -- an
// unrecognised role is a real state of the column and is what the derivation maps rather than
// refuses.
type WorkspaceMember struct {
	UserID string
	Role   Role
}

// DeviceKey is one live device of a user: the id a grant for it is keyed by, and the public key a
// daemon boxes a scope key against.
//
// Both halves travel, and the id is the load-bearing one. `KeyGrant`'s primary key includes
// `granteeDeviceId`, so a machine sealing one grant per device needs a *distinct* id per grant or
// the second write lands on the first one's row and silently replaces it -- which is the same
// silence issue #180 describes, moved one layer down.
//
// `omitempty` on the id, and it is not cosmetic. `""` is the *legacy* device -- the one a fixture's
// single-key shorthand stands for -- and `DecodeKeyGrant` refuses an explicitly empty
// `granteeDeviceId` because the schema's minimum length is 1. So a device advertised with
// `"deviceId": ""` would be one a client could not send a grant for at all; omitting the member
// says "this device has no id, seal it the legacy way", which is a shape the decoder accepts and
// which lands on the row every pre-#180 grant occupies. Raised by an independent review.
//
// Postgres never produces one: directoryUserColumns filters `d."id" <> ”`.
type DeviceKey struct {
	DeviceID  string `json:"deviceId,omitempty"`
	PublicKey string `json:"publicKey"`
	// Cert is the canonical JSON body the account root signed over this key, and Sig its detached
	// signature. Both **pass through verbatim**: this service does not parse, validate or verify
	// them, because it cannot -- the signing key is the user's root and the relay never holds it.
	//
	// `json.RawMessage` rather than a decoded struct for exactly that reason. A verifier has to
	// hash the bytes the issuer hashed, and re-encoding through a Go struct would re-order or
	// re-space them; every signature in the fleet would then fail, for a reason that looks like a
	// bad key rather than a serialisation difference.
	//
	// `omitempty` on both: a device enrolled before certificates has neither, and the wire schema
	// types them optional. An absent pair means *uncertified*, which is not the same as invalid.
	Cert json.RawMessage `json:"cert,omitempty"`
	Sig  string          `json:"sig,omitempty"`
}

// User is the directory row a share carries to a daemon.
//
// # Every live device, not the first one
//
// `Devices` is `devices where revokedAt is null, oldest first` -- the *whole* set. It used to be
// `take 1`, which is what `toUser` (`store-prisma.ts:739`) joined, and issue #180 is what that
// costs: every `cadre login` mints a fresh device keypair, so a human signed in on a laptop and a
// desktop had every grant sealed to whichever machine they signed into first, and the other one
// held a private key that opened nothing. The set is empty for a user who has never enrolled a
// device.
//
// Empty is not an error and is not substituted: computeMachineShares drops such a user, because
// `MachineShareInfo.publicKey` is `z.string().min(1)` and a daemon told about somebody it cannot
// encrypt for has been told nothing usable.
type User struct {
	ID          string
	DisplayName string
	// Devices is ordered oldest first, and the order is load-bearing twice: PublicKey reads
	// element zero, and the share sweep diffs whole share values, so an unstable order would make
	// every tick look like a change and re-announce the fleet.
	//
	// **The caller owns it.** A Store implementation must hand back storage it will not touch
	// again: the sweep keeps one derivation as its snapshot and compares the next against it, and a
	// store that mutated the array in place would move both sides together, so the change would
	// compare equal and the re-seal would never be sent.
	Devices []DeviceKey
	// RootPublicKey is `User."recoveryPublicKey"`: the key a device certificate verifies against.
	//
	// Served so a daemon can pin it at enrolment. Note the shape of what pinning buys: the relay
	// hands this out, so a hostile one can lie the first time -- what it cannot do is lie
	// *differently later*, which is what turns "trust the relay forever" into "trust it once, on a
	// machine the operator was standing at".
	//
	// Empty for an account that never provisioned recovery, which is a real state and not an error.
	RootPublicKey string
}

// PublicKey is the oldest live device's key, or `""` when there is none.
//
// A method rather than a field, so that adding the set could not leave a call site reading a stale
// scalar: every existing reader had to be visited by the compiler. It is still what the wire's
// `publicKey` carries, because a daemon that predates `devices` reads that member and nothing else
// -- see MachineShareInfo.
func (u User) PublicKey() string {
	if len(u.Devices) == 0 {
		return ""
	}
	return u.Devices[0].PublicKey
}

// Store is everything the room lattice reads. Read-only by construction: there is no method
// here that could write, so an implementation that wanted to could not be reached through this
// interface.
//
// Every method returns ErrNotFound for a missing row rather than a zero value, because the
// lattice's layers are distinguished by *presence*: a share row with an unrecognised role must
// still shadow the workspace layer, exactly as it does in TypeScript, and a zero value could
// not say so.
type Store interface {
	// FindMachine reads one machine by id.
	FindMachine(ctx context.Context, machineID string) (Machine, error)
	// FindSession reads one session by id.
	FindSession(ctx context.Context, sessionID string) (Session, error)
	// FindShare reads an explicit machine share for one user.
	FindShare(ctx context.Context, machineID, userID string) (ShareRole, error)
	// FindWorkspaceMember reads a user's role in a workspace.
	FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error)
	// MachineRoleGrid reads one machine's `public."MachineRolePolicy"` rows, keyed by workspace
	// role.
	//
	// An **empty map and a nil error** for a machine whose owner has never set a grid, which is
	// most of them: an absent row means `rolelattice.DefaultGrid`, and GridPermission is what
	// applies that. There is no ErrNotFound arm because a grid is a set of rows rather than one,
	// so its absence is emptiness rather than a missing presence.
	MachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error)
	// FindProjectMember reads a user's role in a project.
	FindProjectMember(ctx context.Context, projectID, userID string) (Role, error)
	// FindProjectWorkspace reads which workspace a project belongs to.
	FindProjectWorkspace(ctx context.Context, projectID string) (string, error)
	// MentionsForUser reads everything one user is owed an answer to, across every machine.
	//
	// The read the badge performs on connect, and the one Phase 1 could not do at all: it needs no
	// session attachment and no live daemon, which is the whole point -- a badge exists for a
	// conversation the reader is *not* watching, on a machine that may not be running.
	MentionsForUser(ctx context.Context, userID string) ([]MentionRow, error)
	// MentionsForMachine reads one machine's mention counts, by session then user.
	//
	// Serves the seed a reconnecting uplink is sent, so a daemon that restarted does not believe its
	// own empty counters and overwrite the durable ones. See ReplaceSessionMentions.
	MentionsForMachine(ctx context.Context, machineID string) (map[string]map[string]int, error)
	// FindUserDisplayName reads the name a presence list shows for a user.
	FindUserDisplayName(ctx context.Context, userID string) (string, error)
	// FindUserIdentity reads everything a presence roster renders a person with: their display
	// name and the token naming their profile picture.
	//
	// One statement rather than FindUserDisplayName plus a second read, because the caller is
	// Server.attach and attach is on the near side of `ready` (issue #216) -- a second round trip
	// there delays every client's connect by a database read. The two methods coexist rather than
	// one replacing the other: `/machines/{id}/permissions` wants the name alone and has no use
	// for an avatar, and widening its read would put picture metadata on a route about roles.
	FindUserIdentity(ctx context.Context, userID string) (UserIdentity, error)
	// FindUser reads the directory row a derived share carries: display name and the first live
	// device's public key. ErrNotFound for a user id nothing matches.
	FindUser(ctx context.Context, userID string) (User, error)
	// ListWorkspacesForUser lists the workspaces a user belongs to, in any role.
	ListWorkspacesForUser(ctx context.Context, userID string) ([]string, error)
	// ListSharedMachinesForUser lists the machines explicitly shared with a user, independent of
	// any workspace.
	ListSharedMachinesForUser(ctx context.Context, userID string) ([]string, error)
	// ListShares lists a machine's explicit `Share` rows.
	//
	// A machine with none is an empty slice and not ErrNotFound: "who is this machine shared with"
	// has the answer "nobody", unlike "what role does this user hold", which is a presence question.
	ListShares(ctx context.Context, machineID string) ([]Share, error)
	// ListWorkspaceMembers lists a workspace's members with their roles.
	ListWorkspaceMembers(ctx context.Context, workspaceID string) ([]WorkspaceMember, error)
	// ListMachinesForUser lists every machine a user has *any* relationship with -- owned,
	// explicitly shared, or in a workspace they belong to.
	//
	// # The query is the authorization, and that is the point
	//
	// `GET /machines` in TypeScript lists every machine on the relay and then asks `effectiveRole`
	// about each one (`app.ts:1608-1611`), which the migration spec §8 names as an N+1 the port must
	// not inherit -- up to three store reads per machine in the fleet, per request. The three
	// relationships are exactly the three layers the machine scope of EffectiveRole resolves, and
	// every one of them yields a non-nil role, so `canRead` is true for each row by construction and
	// the disjunction *is* the filter. A machine the caller has no relationship with never leaves
	// the database.
	//
	// What this deliberately does not do is collapse the roles: the precedence (a share shadows
	// ownership, an unrecognised share role reads as `viewer`) is authorization policy and stays in
	// EffectiveRole. Nothing in this slice needs the collapsed value, because the answer to "may
	// they see it" is "the row came back".
	ListMachinesForUser(ctx context.Context, userID string) ([]Machine, error)
	// ReadShareManifest reads the owner-signed share-list manifest stored for one machine,
	// returning `(nil, nil)` when none has been uploaded yet (issues #941, #981).
	ReadShareManifest(ctx context.Context, machineID string) (*SignedShareManifest, error)
}

// RegistryStore is the **write** side, and it is a second interface rather than five more methods
// on Store for the reason dbhandles.go sets out at length: the two are backed by different pools
// with different privileges, and a single interface would make "which handle does this run on" a
// property of the implementation rather than of the call.
//
// # Exactly which tables this may touch
//
// `public."Session"`, `public."MachineFence"`, `public."KeyGrant"`, `public."Share"` and **three named
// columns of `public."Machine"`**: `name`, `nameOverride` and `shared`. That is the registry half of
// §10.1's split -- the half that stays with the relay -- and nothing else in this service writes
// anything.
//
// The three `Machine` columns are the exception to "the identity tables are cadre-api's", and they
// are narrow on purpose: each is a *setting* rather than a fact about the machine's own state.
// A machine's name is the one identity fact whose authoritative source is the *machine* -- it arrives
// on the uplink, which only this service holds -- while the workspace's override and the sharing
// switch are edited through `/machines/*`, which the prefix partition of spec §3 already puts here.
// Splitting any of them across two services would mean routing a rename, or a share, by something
// other than its prefix. Contrast `lastSeenAt` in "What is deliberately absent" below, which is
// written nowhere in this service precisely because nothing here reads it back.
//
// `Share` is the newest and the one that has to answer to internal/org/writer.go, which puts the org
// tables in the `identity` writer generation and lists the eight it covers. `Share` is not among
// them, and that is not an oversight in either place: `upsertShare` (`store-prisma.ts:694`) is one of
// the store methods that does **not** go through `identityWrite`, so the column has never been part
// of the fenced group, and `cadre-api` serves no route that writes it. Its only writers are
// `POST`/`DELETE /machines/{id}/shares`, which live behind `/machines/*` and therefore on this
// binary -- the prefix partition of spec §3 is what decides that, and splitting `/machines/*` across
// two services to put one write elsewhere would cost the gateway the ability to route by prefix.
//
// The consequence, stated rather than left to be discovered: a share write is **not** fenced by the
// writer generation, so the cutover ordering that protects the org tables does not protect this one.
// What protects it is that only one service has the route at all. Moving `Share` into a fenced group
// means giving the machine-sharing tables a generation of their own, which is the same conclusion
// archive_routes.go reached about the archive tables and the GC sweep.
//
// `KeyGrant` is the newest of the three and the one worth justifying, because it was previously
// refused here. It is relay-owned by every test §10.1 applies: `cadre-api` has no route that reads
// or writes it, the identity transfer does not name it, and its only writers are this relay's
// uplink handler and the TypeScript relay's `POST /machines/:id/key-grants`. What refusing it cost
// was concrete and silent -- a grantee left unable to decrypt an archive, with a log line on the
// server as the only trace.
//
// # What is deliberately absent
//
// `touchMachine`. The TypeScript relay stamps `Machine.lastSeenAt` on every uplink connect and
// disconnect, and that column lives on the *identity* table. Writing it would put this service's
// only write path into a row `cadre-api` owns the rest of, for a value nothing in this slice reads
// back. So `registry.machine.online` reports the `lastSeenAt` already on the row, and a machine's
// last-seen stamp is advanced by the TypeScript relay alone until §10.1.2's contract migration
// moves the liveness columns out of `Machine`. A client sees a stale `lastSeenAt` on a machine
// whose only uplink is to the Go relay; it does not see a wrong `online`, which is the field that
// answers the question anyone is asking.
// SessionMentions is one session's complete @-mention state, as the daemon computed it.
type SessionMentions struct {
	MachineID string
	SessionID string
	// Pending maps a user id to how many mentions they have not answered. Complete for the session:
	// anybody absent is owed nothing.
	Pending map[string]int
	// From is who sent the message that caused this change; "" when not stated.
	From string
	At   time.Time
}

// MentionRow is one durable "you are owed an answer" record.
type MentionRow struct {
	MachineID string `json:"machineId"`
	SessionID string `json:"sessionId"`
	UserID    string `json:"userId"`
	Count     int    `json:"count"`
	// From is who last mentioned this user here, or "" when the row predates the field or the
	// daemon did not say.
	From string `json:"from,omitempty"`
}

// UserIdentity is what a presence roster needs about one person.
//
// AvatarVersion is `""` for somebody who has not set a picture, which is the common case and not an
// error -- the client renders their initials. It is the hex SHA-256 of the stored bytes, minted by
// `PUT /auth/avatar` on `cadre-api`; this service only ever reads it, like every other column of
// `public."User"`.
type UserIdentity struct {
	DisplayName   string
	AvatarVersion string
}

type RegistryStore interface {
	// WithMachineWorkspace runs enqueue while the machine is in the named workspace.
	// The callback must only queue local delivery and must return without waiting for I/O.
	WithMachineWorkspace(ctx context.Context, machineID, workspaceID string, enqueue func()) error
	// UpsertSession writes one session row, and reports whether it wrote.
	//
	// It refuses -- false, nil -- when a row with that id already exists on a **different**
	// machine. That is not a race guard, it is an authorization one: `sessionId` is chosen by the
	// daemon, so without it any enrolled machine could name another machine's session, pass the
	// caller's "this session is mine" check by declaring itself the owner, and reparent the row.
	// Everyone entitled to see the thief's machine could then attach to the victim's session. The
	// TypeScript store's upsert has no such condition; this is a deliberate divergence, and it is
	// in the direction of refusing something no legitimate daemon does -- nothing moves a session
	// between machines, and `session.fork` mints a new id on the target.
	UpsertSession(ctx context.Context, session RegistrySession) (bool, error)
	// RemoveSession deletes one session row **belonging to this machine**, and reports whether it
	// deleted one. Removing a row that is not there is not an error: a delete that raced another is
	// the same end state.
	//
	// Scoped by machine id in the statement rather than only by the caller's earlier check, because
	// the check and the delete are two round trips and the row can change owner in between.
	RemoveSession(ctx context.Context, sessionID, machineID string) (bool, error)
	// CountRunningSessions counts a machine's sessions whose status is running and whose row was
	// updated at or after `since`, leaving out `except`. The soft quota's read (#747): `since` is
	// what keeps a running row its daemon never ended (a crash, a lost state directory) from
	// counting against the machine forever.
	CountRunningSessions(ctx context.Context, machineID, except string, since time.Time) (int, error)
	// SessionExists reports whether a session row with this id exists, on any machine.
	SessionExists(ctx context.Context, sessionID string) (bool, error)
	// ListSessions reads a machine's sessions, oldest update first.
	ListSessions(ctx context.Context, machineID string) ([]RegistrySession, error)
	// ClaimMachineFence is F1's compare-and-set. It returns nil, nil when the machine id names no
	// machine -- "no such identity" is not an error, it is a claim with nothing to claim against,
	// and the TypeScript store answers it with `null` for the same reason.
	ClaimMachineFence(ctx context.Context, input FenceClaimInput) (*FenceClaimResult, error)
	// RecordMachineFenceConflict increments the operator-visible conflict counter without
	// touching the lease. Returns nil, nil for a machine id that names no machine.
	RecordMachineFenceConflict(ctx context.Context, machineID string, now time.Time) (*MachineFence, error)
	// ReadMachineFences reads the current lease of several machines at once, keyed by machine id,
	// with no entry for a machine that has no fence row.
	//
	// A **read** on the write side, and it belongs here rather than on Store for the reason
	// dbhandles.go gives: `public."MachineFence"` is a registry table, and putting a read of it on
	// the read-only lattice handle would spread one table's access across two pools with two
	// privilege sets. It is also the same handle that wrote the row, so a claim committed through
	// this process is visible to the sweep that checks it without waiting for replication.
	//
	// Batched because its only caller is FenceGuard.Sweep, which asks about every machine this node
	// holds an uplink for on a timer: one query per sweep rather than one per machine is the
	// difference between a fixed cost and a cost that scales with the fleet.
	ReadMachineFences(ctx context.Context, machineIDs []string) (map[string]MachineFence, error)
	// ReplaceSessionMentions rewrites one session's @-mention rows to exactly `pending`.
	//
	// **Replace, not merge, and that is load bearing.** The daemon's map is complete for the session
	// -- it omits everybody at zero -- so replacing is what makes a cleared badge actually clear.
	// The consequence is that a daemon whose counters are empty for the wrong reason (a restart, say)
	// would wipe this table, which is why `MentionsForMachine` exists and why the uplink is seeded
	// from it on hello: the daemon's map has to be complete before its writes are believed.
	//
	// A count of zero or below writes **no row**: an absent row is the single spelling of "nothing
	// outstanding", enforced by `Mention_count_check` as well as here.
	//
	// `from` and `at` describe the message that caused this change and are stored as-is for a future
	// inbox view. Empty `from` is allowed and means "not stated".
	ReplaceSessionMentions(ctx context.Context, input SessionMentions) error
	// UpsertKeyGrant writes one boxed scope key for one grantee.
	//
	// Keyed on the **whole** composite primary key, `keyId` included. A rotation therefore adds a
	// row rather than replacing one, which is the property the grantee's access to older archive
	// chunks rests on: `listKeyGrants` hands back every epoch, and a store that overwrote would
	// leave them holding only the newest key and unable to open anything written before it.
	//
	// # `machineID` is the containment, and it is a parameter for that reason
	//
	// `machineID` is the machine the *caller* is entitled to write for -- the uplink's own id, or
	// the `:id` of `POST /machines/:id/key-grants`. The grant carries a `machineId` of its own,
	// chosen by whoever sent it, and the implementation refuses ErrScopeMismatch when the two
	// disagree.
	//
	// The authorization matrix §B.3 "Twelfth" names this as one of three store methods whose only
	// guard lives in a handler: `upsertKeyGrant` (`store-prisma.ts:1152`) validates nothing, and
	// `app.ts:1744` compares the two ids. That is a real capability rather than a theoretical one,
	// because the payload names its own subject: without the check, any enrolled machine can write
	// rows into another machine's `KeyGrant` and have the relay emit a `key.grant` naming that
	// machine, which the victim's own `GET /machines/:id/key-grants` then serves.
	//
	// Nothing here checks the *grantee*: a machine boxing its own scope key for whoever it likes is
	// the machine's prerogative, and it is what the TypeScript relay does.
	UpsertKeyGrant(ctx context.Context, machineID string, grant KeyGrant) error
	// UpsertShare writes one explicit machine share, overwriting the role of an existing row.
	//
	// Silently overwriting is `upsertShare`'s `update: { role }` (`store-prisma.ts:694-700`) and is
	// reproduced rather than turned into a conflict: re-sharing at a *lower* role is how an owner
	// demotes a collaborator, and a 409 would leave them no route to it at all.
	//
	// The role is a ShareRole rather than a string, so `owner` cannot reach the column through this
	// method. See ShareRole for why that bound is re-stated in Go.
	UpsertShare(ctx context.Context, machineID, userID string, role ShareRole) error
	// DeleteShare removes one explicit machine share and reports whether a row was there.
	//
	// The boolean is not bookkeeping: `DELETE /machines/{id}/shares/{userId}` must not emit a
	// `share.revoked` for a share that never existed, because the frame is what a daemon applies and
	// a revocation for a user who instead holds a *workspace*-derived role would be applied as a
	// removal of that role. The route re-derives instead; see machines.go.
	DeleteShare(ctx context.Context, machineID, userID string) (bool, error)
	// ReplaceMachineRoleGrid rewrites a machine's whole role grid in one transaction.
	//
	// Whole-grid rather than per-role because the route is a whole-grid replace, and because a
	// grid half-written by a failed second statement is a permission set nobody chose. All four
	// roles are always present in the map -- the request schema requires them -- so this is a
	// delete-and-insert rather than an upsert-and-hope.
	ReplaceMachineRoleGrid(ctx context.Context, machineID string, grid map[Role]Permission) error
	// SetMachineShared flips a machine's sharing switch: whether it is on offer to anybody but its
	// owner.
	//
	// One of **three** named-column writes this interface makes to `public."Machine"`, which is
	// otherwise read-only here -- `touchMachine` is deliberately not ported, per the note above. All
	// three are admitted on the same ground: they are *settings* rather than facts about the
	// machine's own state, chosen by somebody this relay serves a surface to, and nothing else in the
	// system writes them. (The other two are the name pair below; this sentence said "only" until
	// they arrived.)
	//
	// Idempotent, and no report of whether a row moved. The caller has already read the row through
	// `ownerOnly`, so a zero-row update means the machine was deleted between the check and the
	// write; and the route decides what to announce by re-deriving the share set rather than from
	// this answer, exactly as the grid write does.
	SetMachineShared(ctx context.Context, machineID string, shared bool) error
	// SetMachineDefaultName records what a machine's daemon says it should be called, and reports
	// whether the column changed.
	//
	// Called from the uplink -- on hello and on the `uplink.machine.name` frame -- and **only** when
	// the daemon actually advertised a name. A daemon that advertises none is not saying "call me
	// nothing", it is not steering, so its silence must leave the stored default where it is; the
	// caller enforces that by not calling.
	//
	// The boolean is what keeps a reconnect quiet: a hello re-advertising the name already on the
	// row must not produce a broadcast, or every reconnect would look like a rename.
	SetMachineDefaultName(ctx context.Context, machineID, name string) (bool, error)
	// SetMachineNameOverride sets or clears a workspace's own name for a machine, and reports
	// whether the column changed.
	//
	// An empty `name` is the clear, which is the one place `""` and NULL are deliberately the same
	// request: the column forbids `''` (`Machine_nameOverride_nonempty`), so there is no state for
	// the two to disagree about. The route is what refuses a blank *rename* -- `MachineUpdateRequest`
	// distinguishes `""` from `null` and this layer does not have to.
	SetMachineNameOverride(ctx context.Context, machineID, name string) (bool, error)
	// UpsertShareManifest stores an owner-signed share-list manifest for one machine with
	// monotonic version enforcement (issues #941, #981). Rejects a version lower than the stored
	// row, or the same version with different canonical bytes, with ErrManifestVersionConflict.
	UpsertShareManifest(ctx context.Context, machineID string, signed SignedShareManifest) error
}
