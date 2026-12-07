package relay

import (
	"context"
	"sort"
	"sync"
	"time"
)

// FixtureRegistryStore is the RegistryStore held in memory, for the relay a test starts.
//
// # Why the write side gets a fixture too
//
// The same argument FixtureStore makes, sharpened. The acceptance oracle for this work is
// TypeScript clients driving the running Go binary, and what they need to observe is a *registry*:
// an uplink says hello, a client hears `registry.session.upsert`. Making that observable through
// Postgres would put `prisma db push`, a 19-migration history and a live `DATABASE_URL` into the
// loop of every conformance case rather than only the revocation block's.
//
// What it does **not** prove is the SQL, and in particular it does not prove the fence's isolation:
// this implementation takes a mutex, which is trivially correct and says nothing about what
// Postgres does with four concurrent claims. That is proved separately, against a real server, in
// registry_fence_test.go. A fixture that quietly stood in for a serializable transaction would be
// the worst kind of green.
type FixtureRegistryStore struct {
	mu       sync.Mutex
	sessions map[string]RegistrySession
	fences   map[string]MachineFence
	// machines is the set of machine ids the document declares, because "no such machine" is an
	// outcome of a claim (nil, nil) and not an error, and a fixture that answered every claim would
	// hide the case where a daemon presents a lease for an identity nobody enrolled.
	machines map[string]string
	// names is the mutable half of `public."Machine"`: the two name columns, seeded from the
	// document and thereafter written by the uplink and the rename route.
	//
	// It lives on the *write* side with `sessions` and `shares`, and for the identical reason: a
	// machine an uplink has just renamed must be listed under its new name by the very next
	// `GET /machines`, and a FixtureStore answering renames from its own frozen document would let
	// a rename test pass while every client kept seeing the old name.
	names map[string]machineNames
	// grants is keyed exactly as `KeyGrant`'s composite primary key is, `keyId` included -- so a
	// rotation accumulates here for the same reason it accumulates in Postgres. A fixture that
	// keyed on anything narrower would let a store bug that silently drops an epoch pass the
	// conformance suite.
	grants map[keyGrantKey]KeyGrant
	// shares is `public."Share"` keyed by its composite primary key. It lives on the *write* side
	// even though FixtureStore does the reading, for the reason `sessions` does: the share routes
	// write it and the lattice reads it, and two copies would let a route test pass while a client
	// kept seeing the pre-write role.
	shares map[shareKey]ShareRole
	// grids is `public."MachineRolePolicy"`, keyed by machine. An absent machine is a machine with
	// no stored grid, which reads as `rolelattice.DefaultGrid` -- so this map is empty for almost
	// every fixture, exactly as the table is empty for almost every machine.
	grids map[string]map[Role]Permission
	// sharing is `public."Machine".shared`, keyed by machine, and it holds only the **overrides** a
	// route has written. On the write side with `shares` and `grids`, for the reason they give: the
	// sharing route writes it and the lattice reads it, so a second copy would let a route test pass
	// while every client kept seeing the machine at its pre-write visibility.
	//
	// An absent machine falls back to what the document declared, which is what keeps the fixture's
	// `shared` field meaningful and keeps this map empty for every case that never flips the switch.
	// A `map[string]bool` cannot express "absent" versus "false" through a plain read, so the read
	// half returns the two separately rather than defaulting -- see machineShared.
	sharing map[string]bool
	// shareManifests is `public."MachineShareManifest"`, keyed by machine id (#941, #981).
	shareManifests map[string]SignedShareManifest
	// mentions is `public."Mention"`, keyed (machine, session) -> user -> count. On the write side
	// with `shares` and `grids`, and for the same reason: the uplink writes it and the badge reads
	// it, so two copies would let an uplink test pass while every client kept the old count.
	mentions map[mentionKey]map[string]int
	// mentionFrom is the `lastFromUserId` half, keyed the same way. Separate because it is one value
	// per session rather than per user, and folding it into the count map would make the common read
	// (a count) carry a field it never looks at.
	mentionFrom map[mentionKey]string
}

// machineNames is the pair of name columns of one `public."Machine"` row. `override` empty is NULL,
// the same spelling `Machine.NameOverride` uses, so the fixture cannot represent a state the column
// forbids.
type machineNames struct{ name, override string }

func (s *FixtureRegistryStore) WithMachineWorkspace(_ context.Context, machineID, workspaceID string, enqueue func()) error {
	if current, found := s.machines[machineID]; found && current == workspaceID {
		enqueue()
	}
	return nil
}

// mentionKey is `Mention`'s primary key minus the user, which is the map's own key.
type mentionKey struct{ machineID, sessionID string }

// shareKey is `Share`'s primary key.
type shareKey struct{ machineID, userID string }

// keyGrantKey is `KeyGrant`'s primary key, all six columns.
//
// `granteeDeviceID` used to be left out, on the grounds that the relay only ever wrote `""` for it.
// It is in now for the same reason `keyID` is: a machine seals one grant per live device (issue
// #180), and a fixture keyed on anything narrower would let the two collapse into one row here
// while Postgres kept them apart -- so the conformance suite would pass a store bug that silently
// drops one of a user's two signed-in machines.
type keyGrantKey struct {
	machineID       string
	scope           string
	sessionID       string
	granteeUserID   string
	granteeDeviceID string
	keyID           int
}

func newFixtureRegistryStore(fixture Fixture) *FixtureRegistryStore {
	store := &FixtureRegistryStore{
		sessions:       make(map[string]RegistrySession, len(fixture.Sessions)),
		fences:         make(map[string]MachineFence),
		machines:       make(map[string]string, len(fixture.Machines)),
		names:          make(map[string]machineNames, len(fixture.Machines)),
		grants:         make(map[keyGrantKey]KeyGrant),
		shares:         make(map[shareKey]ShareRole, len(fixture.Shares)),
		shareManifests: make(map[string]SignedShareManifest),
	}
	for _, machine := range fixture.Machines {
		store.machines[machine.ID] = machine.WorkspaceID
		// The document carries only `name`, which is the enrolment state: a default, no override.
		// A fixture that could declare an override would be describing a rename nothing performed.
		store.names[machine.ID] = machineNames{name: machine.Name}
	}
	for _, share := range fixture.Shares {
		store.shares[shareKey{machineID: share.MachineID, userID: share.UserID}] = share.Role
	}
	for _, session := range fixture.Sessions {
		status := session.Status
		if status == "" {
			status = SessionStatusRunning
		}
		state := session.State
		if state == "" {
			state = SessionStateDead
		}
		updatedAt := session.UpdatedAt
		if updatedAt == "" {
			updatedAt = time.Time{}.UTC().Format("2006-01-02T15:04:05.000Z07:00")
		}
		store.sessions[session.ID] = RegistrySession{
			SessionID: session.ID, MachineID: session.MachineID, State: state,
			Status: status, EncryptedMeta: session.EncryptedMeta, UpdatedAt: updatedAt,
		}
	}
	return store
}

func (s *FixtureRegistryStore) find(sessionID string) (RegistrySession, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, ok := s.sessions[sessionID]
	return session, ok
}

// UpsertSession refuses to move a session that belongs to another machine, exactly as the SQL
// store's conflict arm does. Reproduced here rather than left to the database, because the
// conformance suite runs against this store and the rule it enforces is an authorization rule.
//
// A session id's owner is fixed when the row is created; a reparent is refused rather than applied
// (#101). Deleting the check below makes `TestAnUplinkCannotTakeOverAnotherMachinesSessionID` fail
// -- that is the wire-level half of the rule, the half that says the *relay* refuses rather than
// merely the statement. The SQL half is pinned separately, and by tests that skip without
// DATABASE_URL; CI runs them in a dedicated step for that reason.
func (s *FixtureRegistryStore) UpsertSession(_ context.Context, session RegistrySession) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.sessions[session.SessionID]; ok && existing.MachineID != session.MachineID {
		return false, nil
	}
	s.sessions[session.SessionID] = session
	return true, nil
}

func (s *FixtureRegistryStore) RemoveSession(_ context.Context, sessionID, machineID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	existing, ok := s.sessions[sessionID]
	if !ok || existing.MachineID != machineID {
		return false, nil
	}
	delete(s.sessions, sessionID)
	return true, nil
}

// CountRunningSessions mirrors the SQL store's count. A fixture session with no parseable
// `updatedAt` counts as recent, which is what a seeded fixture means.
func (s *FixtureRegistryStore) CountRunningSessions(_ context.Context, machineID, except string, since time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for id, session := range s.sessions {
		if session.MachineID != machineID || session.Status != SessionStatusRunning || id == except {
			continue
		}
		if updated, err := time.Parse(time.RFC3339Nano, session.UpdatedAt); err == nil && updated.Before(since) {
			continue
		}
		count++
	}
	return count, nil
}

// SessionExists mirrors the SQL store's.
func (s *FixtureRegistryStore) SessionExists(_ context.Context, sessionID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.sessions[sessionID]
	return ok, nil
}

// ListSessions returns a machine's sessions, oldest update first -- the SQL store's `ORDER BY
// "updatedAt" ASC`, reproduced because a caller that relied on the order would otherwise pass here
// and fail there.
func (s *FixtureRegistryStore) ListSessions(_ context.Context, machineID string) ([]RegistrySession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sessions := []RegistrySession{}
	for _, session := range s.sessions {
		if session.MachineID == machineID {
			sessions = append(sessions, session)
		}
	}
	sort.Slice(sessions, func(i, j int) bool {
		if sessions[i].UpdatedAt == sessions[j].UpdatedAt {
			return sessions[i].SessionID < sessions[j].SessionID
		}
		return sessions[i].UpdatedAt < sessions[j].UpdatedAt
	})
	return sessions, nil
}

// ClaimMachineFence applies DecideFenceClaim under a mutex.
//
// The mutex is not an approximation of SERIALIZABLE and is not offered as one: it is a single
// process's map. What it does preserve is the *decision table*, which is the half a conformance
// client can see -- a superseded uplink is told `machine.fenced` and closed whichever store is
// behind it.
func (s *FixtureRegistryStore) ClaimMachineFence(_ context.Context, input FenceClaimInput) (*FenceClaimResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.machines[input.MachineID]; !ok {
		return nil, nil
	}
	current := s.fences[input.MachineID]
	current.MachineID = input.MachineID
	outcome := DecideFenceClaim(current.state(), FenceClaim{FenceEpoch: input.FenceEpoch, WriterID: input.WriterID})

	if outcome == FenceFenced {
		current.ConflictCount++
		current.ConflictAt = pointer(input.Now)
		s.fences[input.MachineID] = current
		return &FenceClaimResult{Outcome: outcome, Fence: current}, nil
	}

	var superseded *string
	if outcome == FenceClaimed && current.WriterID != nil && *current.WriterID != input.WriterID {
		superseded = current.WriterID
	}
	current.FenceEpoch = input.FenceEpoch
	current.WriterID = pointer(input.WriterID)
	current.ClaimedAt = pointer(input.Now)
	s.fences[input.MachineID] = current
	return &FenceClaimResult{Outcome: outcome, Fence: current, SupersededWriterID: superseded}, nil
}

// ReadMachineFences reads what the map holds, omitting machines nothing has claimed.
//
// The omission is the part that matters and is not an optimisation: the fence guard reads "no
// entry" as "no lease has ever been claimed, so nothing is superseded", and a zero-valued row
// returned for an unclaimed machine would decide `fenced` against any uplink that presented a real
// epoch.
func (s *FixtureRegistryStore) ReadMachineFences(_ context.Context, machineIDs []string) (map[string]MachineFence, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fences := make(map[string]MachineFence, len(machineIDs))
	for _, machineID := range machineIDs {
		fence, ok := s.fences[machineID]
		if !ok {
			continue
		}
		fence.MachineID = machineID
		fences[machineID] = fence
	}
	return fences, nil
}

func (s *FixtureRegistryStore) RecordMachineFenceConflict(_ context.Context, machineID string, now time.Time) (*MachineFence, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.machines[machineID]; !ok {
		return nil, nil
	}
	fence := s.fences[machineID]
	fence.MachineID = machineID
	fence.ConflictCount++
	fence.ConflictAt = pointer(now)
	s.fences[machineID] = fence
	return &fence, nil
}

// UpsertKeyGrant stores one grant under its whole primary key.
//
// The containment check is reproduced rather than left to the Postgres store: a fixture that
// admitted a cross-machine grant would let a server test pass while the real store refused, which
// is the direction of divergence that hides a bug rather than revealing one.
func (s *FixtureRegistryStore) UpsertKeyGrant(_ context.Context, machineID string, grant KeyGrant) error {
	if grant.MachineID != machineID {
		return ErrScopeMismatch
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.grants[keyGrantKey{
		machineID: grant.MachineID, scope: grant.Scope, sessionID: grant.Session(),
		granteeUserID: grant.GranteeUserID, granteeDeviceID: grant.GranteeDeviceID,
		keyID: grant.Epoch(),
	}] = grant
	return nil
}

// listKeyGrants is the read side `listKeyGrants` has in the TypeScript store, for tests: a
// machine's grants for one user, oldest epoch first.
//
// There is no such method on RegistryStore, deliberately -- nothing in this relay reads a grant
// back, and adding a read to the interface to satisfy a test would make the interface describe the
// test rather than the service.
func (s *FixtureRegistryStore) listKeyGrants(machineID, granteeUserID string) []KeyGrant {
	s.mu.Lock()
	defer s.mu.Unlock()
	grants := []KeyGrant{}
	for key, grant := range s.grants {
		if key.machineID == machineID && key.granteeUserID == granteeUserID {
			grants = append(grants, grant)
		}
	}
	// Epoch first, then device: the same total order PostgresArchiveStore.ListKeyGrants returns, so
	// a fixture relay and a Postgres one serve `GET /machines/{id}/keys` in the same sequence.
	sort.Slice(grants, func(i, j int) bool {
		if grants[i].Epoch() != grants[j].Epoch() {
			return grants[i].Epoch() < grants[j].Epoch()
		}
		if grants[i].GranteeDeviceID != grants[j].GranteeDeviceID {
			return grants[i].GranteeDeviceID < grants[j].GranteeDeviceID
		}
		if grants[i].Scope != grants[j].Scope {
			return grants[i].Scope < grants[j].Scope
		}
		return grants[i].Session() < grants[j].Session()
	})
	return grants
}

// SetMachineDefaultName records the daemon's advertised name, reporting whether it changed.
//
// The no-op check reproduces the SQL's `IS DISTINCT FROM` rather than approximating it, because that
// predicate is what keeps a reconnect from looking like a rename -- a fixture that always reported
// `true` would let a broadcast-on-every-hello bug through the whole conformance suite.
//
// A machine the document never declared is left alone and reports no change, matching an UPDATE that
// matches no row rather than inventing one.
func (s *FixtureRegistryStore) SetMachineDefaultName(_ context.Context, machineID, name string) (bool, error) {
	return s.setNames(machineID, func(current machineNames) machineNames {
		current.name = name
		return current
	})
}

// SetMachineNameOverride sets or clears the workspace's own name, reporting whether it changed.
// Empty is the clear, exactly as `NULLIF($2, ”)` makes it in the SQL.
func (s *FixtureRegistryStore) SetMachineNameOverride(_ context.Context, machineID, name string) (bool, error) {
	return s.setNames(machineID, func(current machineNames) machineNames {
		current.override = name
		return current
	})
}

func (s *FixtureRegistryStore) setNames(machineID string, apply func(machineNames) machineNames) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, known := s.names[machineID]
	if !known {
		return false, nil
	}
	updated := apply(current)
	if updated == current {
		return false, nil
	}
	s.names[machineID] = updated
	return true, nil
}

// machineNamesFor is how FixtureStore reads the columns this side owns. See the `names` field.
func (s *FixtureRegistryStore) machineNamesFor(machineID string) (machineNames, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	names, known := s.names[machineID]
	return names, known
}

// ReplaceMachineRoleGrid rewrites one machine's grid, copying the map so a caller that reuses its
// own cannot mutate what the fixture reports back.
func (s *FixtureRegistryStore) ReplaceMachineRoleGrid(_ context.Context, machineID string, grid map[Role]Permission) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.grids == nil {
		s.grids = map[string]map[Role]Permission{}
	}
	stored := make(map[Role]Permission, len(grid))
	for role, permission := range grid {
		stored[role] = permission
	}
	s.grids[machineID] = stored
	return nil
}

// machineRoleGrid is the read half, as the plain-string map the resolver takes. Empty for a machine
// with no grid, never an error: see rolelattice.Reader.MachineRoleGrid.
func (s *FixtureRegistryStore) machineRoleGrid(machineID string) map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	grid := map[string]string{}
	for role, permission := range s.grids[machineID] {
		grid[string(role)] = string(permission)
	}
	return grid
}

// SetMachineShared is the write half of `public."Machine".shared`.
func (s *FixtureRegistryStore) SetMachineShared(_ context.Context, machineID string, shared bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sharing == nil {
		s.sharing = map[string]bool{}
	}
	s.sharing[machineID] = shared
	return nil
}

// machineShared is the read half, and it reports **whether it has an answer** rather than
// defaulting: the fallback is the fixture document's own `shared` field, which lives on the other
// side and which a `false` from here would silently override.
func (s *FixtureRegistryStore) machineShared(machineID string) (bool, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	shared, written := s.sharing[machineID]
	return shared, written
}

// UpsertShare and DeleteShare are the write half of `public."Share"`.
func (s *FixtureRegistryStore) UpsertShare(_ context.Context, machineID, userID string, role ShareRole) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.shares[shareKey{machineID: machineID, userID: userID}] = role
	return nil
}

func (s *FixtureRegistryStore) DeleteShare(_ context.Context, machineID, userID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := shareKey{machineID: machineID, userID: userID}
	if _, ok := s.shares[key]; !ok {
		return false, nil
	}
	delete(s.shares, key)
	return true, nil
}

// findShare, listShares and sharesForUser are the reads FixtureStore delegates here, so one map
// answers both sides.
func (s *FixtureRegistryStore) findShare(machineID, userID string) (ShareRole, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	role, ok := s.shares[shareKey{machineID: machineID, userID: userID}]
	return role, ok
}

// listShares is ordered by user id, matching the Postgres store: the derived share set is diffed
// between sweeps, and an unstable order would make every sweep look like a change.
func (s *FixtureRegistryStore) listShares(machineID string) []Share {
	s.mu.Lock()
	defer s.mu.Unlock()
	shares := []Share{}
	for key, role := range s.shares {
		if key.machineID == machineID {
			shares = append(shares, Share{UserID: key.userID, Role: role})
		}
	}
	sort.Slice(shares, func(i, j int) bool { return shares[i].UserID < shares[j].UserID })
	return shares
}

func (s *FixtureRegistryStore) sharesForUser(userID string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	ids := []string{}
	for key := range s.shares {
		if key.userID == userID {
			ids = append(ids, key.machineID)
		}
	}
	sort.Strings(ids)
	return ids
}

// ListKeyGrants is the read behind `GET /machines/{id}/keys` on a fixture relay.
//
// A read on the write side, and the exception to the note on `listKeyGrants` above: that note said
// nothing in this relay reads a grant back, which stopped being true when the machine plane arrived.
// It is not on RegistryStore -- it satisfies KeyGrantReader, which the Postgres deployment answers
// from `PostgresArchiveStore` instead, so a fixture relay serves every machine route rather than
// nine.
func (s *FixtureRegistryStore) ListKeyGrants(_ context.Context, machineID, granteeUserID string) ([]KeyGrant, error) {
	return s.listKeyGrants(machineID, granteeUserID), nil
}

// ReplaceSessionMentions rewrites one session's mention rows, dropping anything at zero.
//
// Replace rather than merge, and zeroes dropped rather than stored, so the fixture answers exactly
// as Postgres does -- an absent entry is the one spelling of "nothing outstanding" in both. A
// fixture that kept a zero would let a stuck-at-zero badge pass the conformance suite.
func (s *FixtureRegistryStore) ReplaceSessionMentions(_ context.Context, input SessionMentions) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.mentions == nil {
		s.mentions = map[mentionKey]map[string]int{}
		s.mentionFrom = map[mentionKey]string{}
	}
	key := mentionKey{machineID: input.MachineID, sessionID: input.SessionID}
	stored := map[string]int{}
	for userID, count := range input.Pending {
		if count <= 0 || userID == "" {
			continue
		}
		stored[userID] = count
	}
	if len(stored) == 0 {
		delete(s.mentions, key)
		delete(s.mentionFrom, key)
		return nil
	}
	s.mentions[key] = stored
	s.mentionFrom[key] = input.From
	return nil
}

// mentionsForUser is the read half: everything one user is owed, across machines.
func (s *FixtureRegistryStore) mentionsForUser(userID string) []MentionRow {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []MentionRow{}
	for key, byUser := range s.mentions {
		count, ok := byUser[userID]
		if !ok {
			continue
		}
		out = append(out, MentionRow{
			MachineID: key.machineID, SessionID: key.sessionID, UserID: userID,
			Count: count, From: s.mentionFrom[key],
		})
	}
	// Sorted, because the map iteration order is not: a fixture that returned rows in a different
	// order every run would make any test that reads more than one of them flaky.
	sort.Slice(out, func(a, b int) bool {
		if out[a].MachineID != out[b].MachineID {
			return out[a].MachineID < out[b].MachineID
		}
		return out[a].SessionID < out[b].SessionID
	})
	return out
}

// mentionsForMachine is the seed a reconnecting uplink is seed, by session then user.
func (s *FixtureRegistryStore) mentionsForMachine(machineID string) map[string]map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]map[string]int{}
	for key, byUser := range s.mentions {
		if key.machineID != machineID {
			continue
		}
		copied := make(map[string]int, len(byUser))
		for userID, count := range byUser {
			copied[userID] = count
		}
		out[key.sessionID] = copied
	}
	return out
}

// UpsertShareManifest stores a signed share manifest in memory with monotonic version enforcement.
func (s *FixtureRegistryStore) UpsertShareManifest(_ context.Context, machineID string, signed SignedShareManifest) error {
	if signed.Manifest.MachineID != machineID {
		return ErrScopeMismatch
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shareManifests == nil {
		s.shareManifests = make(map[string]SignedShareManifest)
	}
	if existing, ok := s.shareManifests[machineID]; ok {
		if signed.Manifest.Version < existing.Manifest.Version {
			return ErrManifestVersionConflict
		}
		if signed.Manifest.Version == existing.Manifest.Version {
			existingBytes, _ := CanonicalShareManifestBytes(existing.Manifest)
			incomingBytes, _ := CanonicalShareManifestBytes(signed.Manifest)
			if string(existingBytes) == string(incomingBytes) && existing.Sig == signed.Sig {
				return nil
			}
			return ErrManifestVersionConflict
		}
	}
	copied := signed
	copied.Manifest.Entries = append([]ShareManifestEntry(nil), signed.Manifest.Entries...)
	s.shareManifests[machineID] = copied
	return nil
}

func (s *FixtureRegistryStore) readShareManifest(machineID string) *SignedShareManifest {
	s.mu.Lock()
	defer s.mu.Unlock()
	existing, ok := s.shareManifests[machineID]
	if !ok {
		return nil
	}
	copied := existing
	copied.Manifest.Entries = append([]ShareManifestEntry(nil), existing.Manifest.Entries...)
	return &copied
}
