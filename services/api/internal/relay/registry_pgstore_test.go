package relay

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// The write side, against a real Postgres.
//
// The fixture registry store proves the decision table and nothing about the SQL -- and, crucially,
// nothing about the *isolation*, since a mutex over a map is trivially serial. What only a real
// server can answer is whether four hosts racing one identity end with one winner or four, and that
// is the question TestOnlyOneWriterWinsARace exists for.
//
// Skipped, not failed, with no DATABASE_URL, and every database these create is a throwaway named
// `cadre_api_test_*`. See internal/dbtest.

// newRegistryStore builds a throwaway database with one machine and returns the write side.
func newRegistryStore(t *testing.T, name string) (*PostgresRegistryStore, *PostgresStore, string, context.Context) {
	t.Helper()
	identity, registry, dsn, ctx := newTestPostgresStores(t, name)
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")
	return registry, identity, dsn, ctx
}

func session(sessionID, updatedAt string) RegistrySession {
	return RegistrySession{
		SessionID: sessionID, MachineID: "m-1", State: SessionStateAlive,
		Status: SessionStatusRunning, EncryptedMeta: "blob", UpdatedAt: updatedAt,
	}
}

func TestTheRegistryStoreWritesTheSessionTable(t *testing.T) {
	registry, identity, _, ctx := newRegistryStore(t, "registry_sessions")

	if written, err := registry.UpsertSession(ctx, session("s-1", "2026-08-15T10:00:00.000Z")); err != nil || !written {
		t.Fatalf("UpsertSession: %v, %v", written, err)
	}
	// The lattice reads it through the *other* pool, which is what proves the two stores are
	// looking at one database rather than at one process's memory.
	if found, err := identity.FindSession(ctx, "s-1"); err != nil || found.MachineID != "m-1" {
		t.Fatalf("FindSession after an upsert: %+v, %v", found, err)
	}

	// An upsert of the same id updates rather than duplicating.
	updated := session("s-1", "2026-08-15T11:00:00.000Z")
	updated.Status = SessionStatusEnded
	if written, err := registry.UpsertSession(ctx, updated); err != nil || !written {
		t.Fatalf("UpsertSession (update): %v, %v", written, err)
	}
	sessions, err := registry.ListSessions(ctx, "m-1")
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if len(sessions) != 1 || sessions[0].Status != SessionStatusEnded {
		t.Fatalf("ListSessions after an update = %+v", sessions)
	}
	// The timestamp survives the round trip at the precision the column holds.
	if sessions[0].UpdatedAt != "2026-08-15T11:00:00.000Z" {
		t.Errorf("updatedAt read back as %q", sessions[0].UpdatedAt)
	}

	if removed, err := registry.RemoveSession(ctx, "s-1", "m-1"); err != nil || !removed {
		t.Fatalf("RemoveSession: %v, %v", removed, err)
	}
	if _, err := identity.FindSession(ctx, "s-1"); err == nil {
		t.Fatalf("a removed session was still readable")
	}
	// Removing what is not there is not an error, and reports that it removed nothing.
	if removed, err := registry.RemoveSession(ctx, "s-1", "m-1"); err != nil || removed {
		t.Fatalf("a repeated RemoveSession = %v, %v", removed, err)
	}
}

// The authorization rule on the write side: a session id already in use on another machine is not
// this machine's to take.
//
// `sessionId` is chosen by the daemon, so the caller's "the payload names my own machine" check is
// satisfied by a thief simply declaring itself the owner. Without the condition on the conflict arm
// the row is reparented, and `session.join` then authorizes against the thief's machine -- so its
// audience can attach to the victim's session and the victim's cannot.
func TestTheRegistryStoreRefusesToReparentASession(t *testing.T) {
	registry, identity, dsn, ctx := newRegistryStore(t, "registry_reparent")
	dbtest.SeedMachine(t, dsn, "m-thief", "pk-m-thief", "thief", "u-owner", "")

	if written, err := registry.UpsertSession(ctx, session("s-victim", "2026-08-15T10:00:00.000Z")); err != nil || !written {
		t.Fatalf("seeding the victim's session: %v, %v", written, err)
	}

	stolen := session("s-victim", "2026-08-15T11:00:00.000Z")
	stolen.MachineID = "m-thief"
	written, err := registry.UpsertSession(ctx, stolen)
	if err != nil {
		t.Fatalf("UpsertSession: %v", err)
	}
	if written {
		t.Fatalf("a machine took over another machine's session id")
	}
	found, err := identity.FindSession(ctx, "s-victim")
	if err != nil || found.MachineID != "m-1" {
		t.Fatalf("the session is now on %+v, %v", found, err)
	}

	// The same rule on the way out: a machine may not delete a row it does not own.
	removed, err := registry.RemoveSession(ctx, "s-victim", "m-thief")
	if err != nil || removed {
		t.Fatalf("a machine removed another machine's session: %v, %v", removed, err)
	}
	if _, err := identity.FindSession(ctx, "s-victim"); err != nil {
		t.Fatalf("the victim's session is gone: %v", err)
	}
}

// The same rule when the two machines arrive together, which is the one ordering the sequential
// test above cannot reach.
//
// A guard written as read-then-write -- "does this id exist, and if so who owns it?" followed by an
// upsert -- passes TestTheRegistryStoreRefusesToReparentASession and loses to this: both callers
// read "no such session", both decide they may write, and the second one's write reparents the row
// the first just created. That the predicate lives *inside* the INSERT is what makes the outcome
// independent of the interleaving, so this test is the argument against anyone lifting it out into
// Go for readability.
//
// Released through a real barrier -- both goroutines report ready, and only then are they let go --
// with no sleeps and no timeouts. The readiness half matters: a gate the test opens immediately
// after `go` lets one worker finish before the other starts, which is exactly the serial ordering a
// read-then-write guard survives.
//
// It is still evidence rather than proof, and it is written so that the weak direction is the safe
// one: the assertion is "exactly one of the two wrote", which holds whether or not the statements
// actually overlapped. A loaded runner makes this test *weaker evidence*, never a flaky failure
// (see #109).
func TestOnlyOneMachineWinsARaceForASessionID(t *testing.T) {
	registry, identity, dsn, ctx := newRegistryStore(t, "registry_race_session")
	dbtest.SeedMachine(t, dsn, "m-thief", "pk-m-thief", "thief", "u-owner", "")

	// Several rounds, each on an id neither machine has used before: one round proves the rule, and
	// repeating it is what buys a chance of catching the interleaving that only sometimes happens.
	for round := range 8 {
		sessionID := fmt.Sprintf("s-race-%d", round)
		var ready, start, done sync.WaitGroup
		var mu sync.Mutex
		winners := []string{}
		start.Add(1)
		for _, machineID := range []string{"m-1", "m-thief"} {
			ready.Add(1)
			done.Add(1)
			go func(machineID string) {
				defer done.Done()
				claim := session(sessionID, "2026-08-15T10:00:00.000Z")
				claim.MachineID = machineID
				ready.Done()
				start.Wait()
				written, err := registry.UpsertSession(ctx, claim)
				mu.Lock()
				defer mu.Unlock()
				if err != nil {
					// Not a tolerated outcome: a caller told "error" retries, and a first write that
					// fails intermittently under concurrency is an availability bug even though it
					// refuses in the safe direction.
					t.Errorf("round %d: UpsertSession for %s: %v", round, machineID, err)
					return
				}
				if written {
					winners = append(winners, machineID)
				}
			}(machineID)
		}
		ready.Wait()
		start.Done()
		done.Wait()

		if len(winners) != 1 {
			t.Fatalf("round %d: %d machines wrote session %q, want exactly one: %v",
				round, len(winners), sessionID, winners)
		}
		found, err := identity.FindSession(ctx, sessionID)
		if err != nil {
			t.Fatalf("round %d: FindSession: %v", round, err)
		}
		// The row belongs to whoever was told it wrote. A store that answered `written` to one caller
		// and then let the other's statement land would leave these disagreeing, and the relay
		// announces on `written` -- so the audience told about the session would be the wrong one.
		if found.MachineID != winners[0] {
			t.Fatalf("round %d: %q was announced for %s but belongs to %s",
				round, sessionID, winners[0], found.MachineID)
		}
	}
}

// ListSessions orders by `updatedAt`, which the in-memory store also does -- a caller that relied
// on the order must not pass against one and fail against the other.
func TestTheRegistryStoreOrdersSessionsByUpdate(t *testing.T) {
	registry, _, _, ctx := newRegistryStore(t, "registry_order")
	for _, stamp := range []string{"2026-08-15T12:00:00.000Z", "2026-08-15T10:00:00.000Z", "2026-08-15T11:00:00.000Z"} {
		if written, err := registry.UpsertSession(ctx, session("s-"+stamp, stamp)); err != nil || !written {
			t.Fatalf("UpsertSession: %v, %v", written, err)
		}
	}
	sessions, err := registry.ListSessions(ctx, "m-1")
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if len(sessions) != 3 || sessions[0].UpdatedAt > sessions[1].UpdatedAt || sessions[1].UpdatedAt > sessions[2].UpdatedAt {
		t.Fatalf("ListSessions returned %+v, want ascending updatedAt", sessions)
	}
}

// The fence's decision table, over SQL. Same rows as fence_test.go's, run through the transaction
// so the *persistence* of each outcome is asserted too -- a `fenced` that overwrote the lease would
// pass the pure test and fail here.
func TestTheFenceComparesAndSetsAcrossReconnects(t *testing.T) {
	registry, _, _, ctx := newRegistryStore(t, "fence_table")
	now := time.Date(2026, 8, 15, 10, 0, 0, 0, time.UTC)

	claim := func(epoch int, writerID string, at time.Time) *FenceClaimResult {
		t.Helper()
		result, err := registry.ClaimMachineFence(ctx, FenceClaimInput{
			MachineID: "m-1", FenceEpoch: epoch, WriterID: writerID, Now: at,
		})
		if err != nil {
			t.Fatalf("ClaimMachineFence(%d, %s): %v", epoch, writerID, err)
		}
		if result == nil {
			t.Fatalf("ClaimMachineFence(%d, %s) answered nil for a machine that exists", epoch, writerID)
		}
		return result
	}

	// A machine that does not exist is nil, nil: nothing to claim against, and not an error.
	missing, err := registry.ClaimMachineFence(ctx, FenceClaimInput{MachineID: "m-nope", FenceEpoch: 1, WriterID: "w", Now: now})
	if err != nil || missing != nil {
		t.Fatalf("a claim on a machine that does not exist = %+v, %v", missing, err)
	}

	// A machine with no fence row at all: the lazily created case every machine enrolled before
	// the F2 split is in.
	first := claim(1, "w-a", now)
	if first.Outcome != FenceClaimed || first.Fence.WriterID == nil || *first.Fence.WriterID != "w-a" {
		t.Fatalf("a first claim = %+v", first)
	}
	if first.SupersededWriterID != nil {
		t.Errorf("a first claim superseded %v, want nobody", *first.SupersededWriterID)
	}

	// The same process reconnecting is `held`, not fenced.
	if again := claim(1, "w-a", now.Add(time.Minute)); again.Outcome != FenceHeld {
		t.Fatalf("a reconnect by the lease holder = %q, want held", again.Outcome)
	}

	// A second host at the same epoch is fenced, and the conflict is recorded.
	collision := claim(1, "w-b", now.Add(2*time.Minute))
	if collision.Outcome != FenceFenced || collision.Fence.ConflictCount != 1 {
		t.Fatalf("a colliding epoch = %+v", collision)
	}
	if collision.Fence.WriterID == nil || *collision.Fence.WriterID != "w-a" {
		t.Fatalf("a refusal moved the lease: %+v", collision.Fence)
	}

	// A higher epoch takes it, and names who it took it from.
	taken := claim(2, "w-b", now.Add(3*time.Minute))
	if taken.Outcome != FenceClaimed || taken.SupersededWriterID == nil || *taken.SupersededWriterID != "w-a" {
		t.Fatalf("a higher epoch = %+v", taken)
	}
	// The conflict counter is untouched by a successful claim: it counts refusals.
	if taken.Fence.ConflictCount != 1 {
		t.Errorf("conflictCount = %d after a successful claim, want the refusals only", taken.Fence.ConflictCount)
	}

	// The loser coming back with its old epoch is fenced.
	if loser := claim(1, "w-a", now.Add(4*time.Minute)); loser.Outcome != FenceFenced {
		t.Fatalf("a stale epoch = %q, want fenced", loser.Outcome)
	}

	// And the counter can be bumped without touching the lease.
	bumped, err := registry.RecordMachineFenceConflict(ctx, "m-1", now.Add(5*time.Minute))
	if err != nil || bumped == nil {
		t.Fatalf("RecordMachineFenceConflict: %+v, %v", bumped, err)
	}
	if bumped.FenceEpoch != 2 || bumped.WriterID == nil || *bumped.WriterID != "w-b" {
		t.Fatalf("recording a conflict moved the lease: %+v", bumped)
	}
	if bumped.ConflictCount != 3 {
		t.Errorf("conflictCount = %d, want the two refusals plus this record", bumped.ConflictCount)
	}
	if missing, err := registry.RecordMachineFenceConflict(ctx, "m-nope", now); err != nil || missing != nil {
		t.Fatalf("recording a conflict for a machine that does not exist = %+v, %v", missing, err)
	}
}

// **The isolation test.** Four writers race one identity; exactly one may win.
//
// This is the case the whole `SERIALIZABLE` line exists for, and it is written so that weakening
// that line fails it rather than passing quietly. Under READ COMMITTED all four transactions read
// the pre-claim mark, all four decide `claimed`, and all four write -- the row lock serialises the
// *writes* and does nothing about decisions already made. The measured result of that mutation is
// four winners; under SERIALIZABLE it is one, with the losers refused by Postgres (SQLSTATE 40001)
// and surfaced here as errors.
//
// Repeated over several machines, because a race that happens to serialise cleanly proves nothing.
func TestOnlyOneWriterWinsARace(t *testing.T) {
	registry, _, dsn, ctx := newRegistryStore(t, "fence_race")
	now := time.Date(2026, 8, 15, 10, 0, 0, 0, time.UTC)

	race := func(machineID string, epoch int, writers []string) []string {
		t.Helper()
		var mu sync.Mutex
		var winners []string
		var start sync.WaitGroup
		var done sync.WaitGroup
		start.Add(1)
		for _, writerID := range writers {
			done.Add(1)
			go func(writerID string) {
				defer done.Done()
				// Released together, so the four transactions overlap rather than queue.
				start.Wait()
				result, err := registry.ClaimMachineFence(ctx, FenceClaimInput{
					MachineID: machineID, FenceEpoch: epoch, WriterID: writerID, Now: now,
				})
				if err != nil || result == nil || result.Outcome != FenceClaimed {
					return
				}
				mu.Lock()
				winners = append(winners, writerID)
				mu.Unlock()
			}(writerID)
		}
		start.Done()
		done.Wait()
		return winners
	}

	for round := range 4 {
		machineID := "m-race-" + string(rune('a'+round))
		dbtest.SeedMachine(t, dsn, machineID, "pk-"+machineID, machineID, "u-owner", "")

		// A first claim on a machine with no fence row: four concurrent inserts.
		winners := race(machineID, 1, []string{"w-1", "w-2", "w-3", "w-4"})
		if len(winners) != 1 {
			t.Fatalf("round %d: %d writers took a first claim (%v), want exactly one", round, len(winners), winners)
		}
		fence, err := registry.GetMachineFence(ctx, machineID)
		if err != nil || fence == nil || fence.WriterID == nil || *fence.WriterID != winners[0] {
			t.Fatalf("round %d: the lease is held by %+v, not by the winner %q", round, fence, winners[0])
		}

		// And again against an existing lease: four concurrent updates of one row.
		winners = race(machineID, 2, []string{"w-a", "w-b", "w-c", "w-d"})
		if len(winners) != 1 {
			t.Fatalf("round %d: %d writers took an existing lease (%v), want exactly one", round, len(winners), winners)
		}
		fence, err = registry.GetMachineFence(ctx, machineID)
		if err != nil || fence == nil || fence.WriterID == nil || *fence.WriterID != winners[0] || fence.FenceEpoch != 2 {
			t.Fatalf("round %d: the lease is %+v, want epoch 2 held by %q", round, fence, winners[0])
		}
	}
}

// The visibility reads, which are what a socket joins its registry rooms from.
func TestTheStoreReadsAUsersVisibility(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "visibility")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-sharee", "Sharee", "")
	dbtest.SeedWorkspace(t, dsn, "ws-1", "Core")
	dbtest.SeedWorkspaceMember(t, dsn, "ws-1", "u-sharee", "viewer")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")
	dbtest.SeedShare(t, dsn, "m-1", "u-sharee", "collaborator")

	workspaces, err := store.ListWorkspacesForUser(ctx, "u-sharee")
	if err != nil {
		t.Fatalf("ListWorkspacesForUser: %v", err)
	}
	if len(workspaces) != 1 || workspaces[0] != "ws-1" {
		t.Errorf("workspaces = %v", workspaces)
	}
	shared, err := store.ListSharedMachinesForUser(ctx, "u-sharee")
	if err != nil {
		t.Fatalf("ListSharedMachinesForUser: %v", err)
	}
	if len(shared) != 1 || shared[0] != "m-1" {
		t.Errorf("shared machines = %v", shared)
	}

	// A user in nothing gets an empty list rather than an error: "no rooms" is a legitimate state
	// and the one a brand new account is in. The distinction matters because every other read in
	// this store answers ErrNotFound for a missing row, and a visibility read that did the same
	// would refuse the handshake of every user who has joined nothing yet.
	if workspaces, err := store.ListWorkspacesForUser(ctx, "u-owner"); err != nil || len(workspaces) != 0 {
		t.Errorf("a user in no workspace = %v, %v", workspaces, err)
	}
	if shared, err := store.ListSharedMachinesForUser(ctx, "u-owner"); err != nil || len(shared) != 0 {
		t.Errorf("a user with no share = %v, %v", shared, err)
	}

	if name, err := store.FindUserDisplayName(ctx, "u-owner"); err != nil || name != "Owner" {
		t.Errorf("FindUserDisplayName = %q, %v", name, err)
	}
	if _, err := store.FindUserDisplayName(ctx, "u-nobody"); err == nil {
		t.Errorf("a user that does not exist has a display name")
	}

	// FindUserIdentity is the same read plus the avatar token, combined into one statement because
	// Server.attach runs it on the near side of `ready` (issue #216) and a second round trip there
	// is a second delay on every client's connect.
	identity, err := store.FindUserIdentity(ctx, "u-owner")
	if err != nil {
		t.Fatalf("FindUserIdentity: %v", err)
	}
	if identity.DisplayName != "Owner" {
		t.Errorf("FindUserIdentity display name = %q, want Owner", identity.DisplayName)
	}
	// A user with no picture reads as an empty token rather than an error: having no avatar is
	// the state most accounts are in, and attach must not treat it as a failed read.
	if identity.AvatarVersion != "" {
		t.Errorf("a user with no avatar has version %q, want empty", identity.AvatarVersion)
	}
	dbtest.SeedUserAvatar(t, dsn, "u-owner", []byte("not really a png"), "image/png", "v-owner")
	if identity, err := store.FindUserIdentity(ctx, "u-owner"); err != nil || identity.AvatarVersion != "v-owner" {
		t.Errorf("FindUserIdentity after an upload = %+v, %v", identity, err)
	}
	if _, err := store.FindUserIdentity(ctx, "u-nobody"); err == nil {
		t.Errorf("a user that does not exist has an identity")
	}
}

// `MachineInfo` needs the machine's name and last-seen stamp, so the lattice read carries them.
func TestTheStoreReadsTheMachineIdentityAnEventCarries(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "machine_info")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	machine, err := store.FindMachine(ctx, "m-1")
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	if machine.Name != "dev-box" {
		t.Errorf("name = %q", machine.Name)
	}
	if machine.LastSeenAt.IsZero() {
		t.Errorf("lastSeenAt was not read")
	}
}

// The quota's read over SQL: running sessions only, updated within the window, the excepted id left
// out, one machine only; and the existence check the quota uses to let updates through.
func TestTheRegistryStoreCountsAMachinesRunningSessions(t *testing.T) {
	registry, _, _, ctx := newRegistryStore(t, "registry_count_running")
	fresh := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	stale := time.Now().UTC().Add(-72 * time.Hour).Format("2006-01-02T15:04:05.000Z")
	for id, row := range map[string][2]string{
		"s-a": {SessionStatusRunning, fresh}, "s-b": {SessionStatusRunning, fresh},
		"s-c": {SessionStatusEnded, fresh}, "s-d": {SessionStatusError, fresh},
		"s-old": {SessionStatusRunning, stale},
	} {
		written := session(id, row[1])
		written.Status = row[0]
		if ok, err := registry.UpsertSession(ctx, written); err != nil || !ok {
			t.Fatalf("UpsertSession %s: %v, %v", id, ok, err)
		}
	}
	since := time.Now().Add(-24 * time.Hour)
	for except, want := range map[string]int{"": 2, "s-a": 1, "s-c": 2} {
		got, err := registry.CountRunningSessions(ctx, "m-1", except, since)
		if err != nil || got != want {
			t.Errorf("CountRunningSessions(except %q) = %d, %v; want %d", except, got, err, want)
		}
	}
	if got, err := registry.CountRunningSessions(ctx, "m-1", "", time.Now().Add(-96*time.Hour)); err != nil || got != 3 {
		t.Errorf("with a wider window the stale row counts: %d, %v; want 3", got, err)
	}
	if got, err := registry.CountRunningSessions(ctx, "m-other", "", since); err != nil || got != 0 {
		t.Errorf("another machine's count = %d, %v; want 0", got, err)
	}
	for id, want := range map[string]bool{"s-a": true, "s-nope": false} {
		if got, err := registry.SessionExists(ctx, id); err != nil || got != want {
			t.Errorf("SessionExists(%q) = %v, %v; want %v", id, got, err, want)
		}
	}
}
