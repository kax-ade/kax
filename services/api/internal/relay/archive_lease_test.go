package relay

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"
)

// checkWriterLease's decision table.
//
// The table is a total function of three things -- what the archive says its machine is, what the
// fence row says, and what the request presented -- so it is tested as one, with no Postgres and no
// HTTP in the way. That is the same argument fence.go makes for keeping DecideFenceClaim out of the
// store: a rule that can only be reached through a transaction ends up with three of its cases
// tested and eight written.
//
// The two **fail-open** cases have their own test below, because they are the ones a
// reimplementation would tidy away: they look like holes and they are deliberate, and closing
// either one makes an existing archive permanently unwritable.

// leaseFixture is the smallest world checkWriterLease reads: one machine, one session on it, and a
// fence store the test seeds through the only thing that may raise a mark -- a claim.
type leaseFixture struct {
	deps    *archiveDeps
	fence   *FixtureRegistryStore
	archive SessionArchive
}

func newLeaseFixture(t *testing.T, archiveMachine *string) *leaseFixture {
	t.Helper()
	store := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}},
		Sessions: []FixtureSession{{ID: "s-1", MachineID: "m-1"}},
	})
	fixture := &leaseFixture{
		fence: store.Registry(),
		archive: SessionArchive{
			ID: "a-1", SessionID: "s-1", WorkspaceID: "ws-1", OwnerUserID: "u-owner",
			MachineID: archiveMachine, Vendor: VendorClaude, Status: ArchiveActive,
		},
	}
	fixture.deps = &archiveDeps{
		Store: store, Fence: store.Registry(), Logger: slog.New(slog.DiscardHandler),
		NowFunc: func() time.Time { return time.Unix(0, 0).UTC() },
	}
	return fixture
}

// claim raises the mark the way the only thing allowed to raise it does.
func (f *leaseFixture) claim(t *testing.T, epoch int, writerID string) {
	t.Helper()
	if _, err := f.fence.ClaimMachineFence(context.Background(), FenceClaimInput{
		MachineID: "m-1", FenceEpoch: epoch, WriterID: writerID, Now: time.Unix(0, 0).UTC(),
	}); err != nil {
		t.Fatalf("seeding the fence: %v", err)
	}
}

// check runs the lease check and fails the test on a store error, which is the shape every case
// below wants: the error paths have a test of their own.
func (f *leaseFixture) check(t *testing.T, epoch *int, writerID *string, mode leaseMode) leaseCheck {
	t.Helper()
	verdict, err := checkWriterLease(context.Background(), f.deps, f.archive,
		presentedLease{FenceEpoch: epoch, WriterID: writerID}, mode)
	if err != nil {
		t.Fatalf("checkWriterLease: %v", err)
	}
	return verdict
}

// The two fail-open cases, which routes.ts documents and which this port has to reproduce exactly.
//
// Both answer `allow` **with no epoch**, and the missing epoch is as load-bearing as the verdict:
// it is what makes the caller stamp the pre-F1 object key shape, so an archive that has always been
// addressed without an epoch keeps being addressed without one and its uploaded objects stay
// reachable.
func TestTheWriterLeaseFailsOpenWhereRoutesTSFailsOpen(t *testing.T) {
	t.Run("when no machine identity resolves", func(t *testing.T) {
		// An archive written before T4 persisted no machineId, and its session may be long gone.
		// Refusing it would make an existing archive permanently unwritable.
		fixture := newLeaseFixture(t, nil)
		fixture.archive.SessionID = "s-vanished"
		fixture.claim(t, 5, "w-holder") // a mark exists; it is simply not reachable from this archive

		for _, mode := range []leaseMode{leaseStrict, leaseLenient} {
			// Even a *superseded* lease is admitted here, because there is no identity to compare it
			// against -- these archives keep the pre-F1 behaviour of contending without corrupting.
			verdict := fixture.check(t, pointer(1), pointer("w-loser"), mode)
			if verdict.Verdict != leaseAllow {
				t.Fatalf("mode %v: verdict = %q, want allow", mode, verdict.Verdict)
			}
			if verdict.FenceEpoch != nil {
				t.Fatalf("mode %v: an epoch of %d was stamped where no fence resolves", mode, *verdict.FenceEpoch)
			}
		}
	})

	t.Run("when there is no fence row", func(t *testing.T) {
		// The row is created lazily by the first uplink claim, so its absence means nothing has ever
		// claimed this identity. Refusing would break a daemon whose uplink cannot connect at all --
		// a proxy that blocks WebSockets -- even though its archive HTTP works.
		fixture := newLeaseFixture(t, pointer("m-1"))
		for _, mode := range []leaseMode{leaseStrict, leaseLenient} {
			verdict := fixture.check(t, pointer(3), pointer("w-1"), mode)
			if verdict.Verdict != leaseAllow {
				t.Fatalf("mode %v: verdict = %q, want allow", mode, verdict.Verdict)
			}
			if verdict.FenceEpoch != nil {
				t.Fatalf("mode %v: an epoch of %d was stamped with no fence row", mode, *verdict.FenceEpoch)
			}
		}
	})
}

// The archive's machine identity falls back to the live Session row, which is what keeps a pre-T4
// archive fenced *as long as its session still exists*.
func TestTheArchiveMachineFallsBackToTheSessionRow(t *testing.T) {
	fixture := newLeaseFixture(t, nil) // no persisted machineId; `s-1` resolves `m-1`
	fixture.claim(t, 2, "w-holder")

	if verdict := fixture.check(t, pointer(1), pointer("w-loser"), leaseStrict); verdict.Verdict != leaseFenced {
		t.Fatalf("a superseded writer on a pre-T4 archive was not fenced: %q", verdict.Verdict)
	}
	if verdict := fixture.check(t, pointer(2), pointer("w-holder"), leaseStrict); verdict.Verdict != leaseAllow {
		t.Fatalf("the holder was refused on a pre-T4 archive: %q", verdict.Verdict)
	}
}

func TestTheWriterLeaseDecisionTable(t *testing.T) {
	holder := pointer("w-holder")
	other := pointer("w-other")

	cases := []struct {
		name string
		// mark is the fence on record, seeded through a claim. A zero epoch means no claim is made
		// at all -- which, since ClaimMachineFence refuses epoch 0 as a claim, is how "a fence row
		// exists at the unclaimed sentinel" is reached: see the seed below.
		markEpoch    int
		markWriter   string
		epoch        *int
		writer       *string
		mode         leaseMode
		want         leaseVerdict
		wantEpoch    *int
		wantConflict bool
	}{
		{
			name:      "the holder re-presenting its own lease is allowed and stamps the mark",
			markEpoch: 2, markWriter: "w-holder", epoch: pointer(2), writer: holder,
			mode: leaseStrict, want: leaseAllow, wantEpoch: pointer(2),
		},
		{
			name:      "a superseded epoch is fenced, terminally, and the conflict is recorded",
			markEpoch: 3, markWriter: "w-holder", epoch: pointer(2), writer: holder,
			mode: leaseStrict, want: leaseFenced, wantEpoch: pointer(3), wantConflict: true,
		},
		{
			name:      "the current epoch from another process is fenced - two hosts copied one counter",
			markEpoch: 2, markWriter: "w-holder", epoch: pointer(2), writer: other,
			mode: leaseStrict, want: leaseFenced, wantEpoch: pointer(2), wantConflict: true,
		},
		{
			name:      "a superseded epoch is fenced on the lenient routes too",
			markEpoch: 3, markWriter: "w-holder", epoch: pointer(2), writer: holder,
			mode: leaseLenient, want: leaseFenced, wantEpoch: pointer(3), wantConflict: true,
		},
		{
			name:      "a lease ahead of the mark is refused as not-established on the data routes",
			markEpoch: 2, markWriter: "w-holder", epoch: pointer(3), writer: other,
			mode: leaseStrict, want: leaseUnestablished, wantEpoch: pointer(2),
		},
		{
			name:      "a lease ahead of the mark is allowed on the lenient routes",
			markEpoch: 2, markWriter: "w-holder", epoch: pointer(3), writer: other,
			mode: leaseLenient, want: leaseAllow, wantEpoch: pointer(2),
			// Two distinct writer ids for one machine id is the duplicate-identity signature, and it
			// is recorded for the operator even though the write is admitted.
			wantConflict: true,
		},
		{
			name:      "no lease at all is refused on the data routes once the identity has been claimed",
			markEpoch: 2, markWriter: "w-holder", epoch: nil, writer: nil,
			mode: leaseStrict, want: leaseUnestablished, wantEpoch: pointer(2),
		},
		{
			name:      "no lease at all is allowed on the lenient routes - a user device holds none",
			markEpoch: 2, markWriter: "w-holder", epoch: nil, writer: nil,
			mode: leaseLenient, want: leaseAllow, wantEpoch: pointer(2),
		},
		{
			// Half a lease. `WriterLeaseFields` makes the two halves independently optional, so this
			// is reachable from the wire, and it resolves `not-holder` rather than `holder`: the
			// mark names a process and this request names none, so it cannot be that process.
			name:      "an epoch with no writer id is not the holder once someone holds the mark",
			markEpoch: 2, markWriter: "w-holder", epoch: pointer(2), writer: nil,
			mode: leaseStrict, want: leaseFenced, wantEpoch: pointer(2), wantConflict: true,
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fixture := newLeaseFixture(t, pointer("m-1"))
			fixture.claim(t, testCase.markEpoch, testCase.markWriter)
			before := fixture.conflicts(t)

			verdict := fixture.check(t, testCase.epoch, testCase.writer, testCase.mode)
			if verdict.Verdict != testCase.want {
				t.Fatalf("verdict = %q, want %q", verdict.Verdict, testCase.want)
			}
			switch {
			case testCase.wantEpoch == nil && verdict.FenceEpoch != nil:
				t.Errorf("epoch = %d, want none", *verdict.FenceEpoch)
			case testCase.wantEpoch != nil && verdict.FenceEpoch == nil:
				t.Errorf("epoch = none, want %d", *testCase.wantEpoch)
			case testCase.wantEpoch != nil && *verdict.FenceEpoch != *testCase.wantEpoch:
				t.Errorf("epoch = %d, want %d", *verdict.FenceEpoch, *testCase.wantEpoch)
			}
			// The conflict counter is the operator's only evidence that a state dir is running on
			// two hosts, so whether it moved is part of the verdict rather than a side effect.
			if moved := fixture.conflicts(t) > before; moved != testCase.wantConflict {
				t.Errorf("conflict recorded = %v, want %v", moved, testCase.wantConflict)
			}
		})
	}
}

// An unclaimed mark admits an unfenced write, which is what keeps a daemon that predates F1 -- or
// one whose uplink has never reached the relay -- archiving.
func TestAnUnclaimedFenceAdmitsAnUnfencedWrite(t *testing.T) {
	fixture := newLeaseFixture(t, pointer("m-1"))
	// A claim of epoch 0 is refused by the payload schema, so the way a row exists at the sentinel
	// is a conflict record -- which creates the row and leaves the lease alone.
	if _, err := fixture.fence.RecordMachineFenceConflict(context.Background(), "m-1", time.Unix(0, 0).UTC()); err != nil {
		t.Fatalf("seeding an unclaimed fence row: %v", err)
	}

	for _, mode := range []leaseMode{leaseStrict, leaseLenient} {
		if verdict := fixture.check(t, nil, nil, mode); verdict.Verdict != leaseAllow {
			t.Errorf("mode %v: an unclaimed fence refused an unfenced write: %q", mode, verdict.Verdict)
		}
	}
	// And a lease ahead of the sentinel is admitted even on a data route, because there is no
	// holder to contend with. The first successful claim moves the mark off 0 and enforcement
	// starts, at which point such a writer is fenced or refused on its next write.
	if verdict := fixture.check(t, pointer(4), pointer("w-1"), leaseStrict); verdict.Verdict != leaseAllow {
		t.Errorf("a first writer against an unclaimed identity was refused: %q", verdict.Verdict)
	}
}

// A store read that **fails** is never a verdict.
//
// Two reads can fail here, and each one has a fail-open case sitting right beside it, which is what
// makes this worth pinning: "no fence row" allows and "the fence could not be read" must not, and
// "the archive names no machine" allows while "the session could not be read" must not. Collapsing
// either pair disables F1 for the length of a database blip -- exactly when a duplicate identity is
// least likely to be noticed. The first version of this port collapsed the second pair, and an
// independent review caught it.
func TestAStoreFailureIsNeverALeaseVerdict(t *testing.T) {
	t.Run("the fence cannot be read", func(t *testing.T) {
		fixture := newLeaseFixture(t, pointer("m-1"))
		fixture.deps.Fence = brokenFence{}
		for _, mode := range []leaseMode{leaseStrict, leaseLenient} {
			verdict, err := checkWriterLease(context.Background(), fixture.deps, fixture.archive,
				presentedLease{FenceEpoch: pointer(2), WriterID: pointer("w-1")}, mode)
			if err == nil {
				t.Fatalf("mode %v: an unreadable fence produced the verdict %q", mode, verdict.Verdict)
			}
		}
	})

	t.Run("the fallback session cannot be read", func(t *testing.T) {
		// A pre-T4 archive with no persisted machineId. "No such session" is the documented
		// fail-open; "the database is unreachable" is not, and the two arrive at the same call.
		fixture := newLeaseFixture(t, nil)
		fixture.deps.Store = brokenStore{}
		verdict, err := checkWriterLease(context.Background(), fixture.deps, fixture.archive,
			presentedLease{FenceEpoch: pointer(1), WriterID: pointer("w-loser")}, leaseStrict)
		if err == nil {
			t.Fatalf("an unreadable session produced the verdict %q with epoch %v",
				verdict.Verdict, verdict.FenceEpoch)
		}
	})
}

// brokenStore fails every lattice read. Only FindSession is reached by the lease check; the rest
// satisfy the interface.
type brokenStore struct{}

func (brokenStore) FindMachine(context.Context, string) (Machine, error) {
	return Machine{}, errors.New("postgres is unreachable")
}

// Both mention reads fail like every other read on this double: the point of `brokenStore` is that
// nothing on the Store lattice answers, so a seam that quietly degraded to "no mentions" would hide
// exactly the outage this double exists to simulate.
func (brokenStore) MentionsForUser(context.Context, string) ([]MentionRow, error) {
	return nil, errors.New("postgres is unreachable")
}
func (brokenStore) MentionsForMachine(context.Context, string) (map[string]map[string]int, error) {
	return nil, errors.New("postgres is unreachable")
}
func (brokenStore) FindSession(context.Context, string) (Session, error) {
	return Session{}, errors.New("postgres is unreachable")
}
func (brokenStore) FindShare(context.Context, string, string) (ShareRole, error) {
	return "", errors.New("postgres is unreachable")
}
func (brokenStore) MachineRoleGrid(context.Context, string) (map[string]string, error) {
	// An error and not an empty grid. An empty grid is a *legitimate* answer meaning "use the
	// defaults", so a broken store that returned one would be indistinguishable from a healthy one
	// and would grant access on the strength of a failed read.
	return nil, errors.New("postgres is unreachable")
}
func (brokenStore) FindWorkspaceMember(context.Context, string, string) (Role, error) {
	return RoleNone, errors.New("postgres is unreachable")
}
func (brokenStore) FindProjectMember(context.Context, string, string) (Role, error) {
	return RoleNone, errors.New("postgres is unreachable")
}
func (brokenStore) FindProjectWorkspace(context.Context, string) (string, error) {
	return "", errors.New("postgres is unreachable")
}
func (brokenStore) FindUserDisplayName(context.Context, string) (string, error) {
	return "", errors.New("postgres is unreachable")
}
func (brokenStore) FindUserIdentity(context.Context, string) (UserIdentity, error) {
	return UserIdentity{}, errors.New("postgres is unreachable")
}
func (brokenStore) ListWorkspacesForUser(context.Context, string) ([]string, error) {
	return nil, errors.New("postgres is unreachable")
}
func (brokenStore) ListSharedMachinesForUser(context.Context, string) ([]string, error) {
	return nil, errors.New("postgres is unreachable")
}

type brokenFence struct{}

func (brokenFence) ReadMachineFences(context.Context, []string) (map[string]MachineFence, error) {
	return nil, errors.New("postgres is unreachable")
}

func (brokenFence) RecordMachineFenceConflict(context.Context, string, time.Time) (*MachineFence, error) {
	return nil, errors.New("postgres is unreachable")
}

func (f *leaseFixture) conflicts(t *testing.T) int {
	t.Helper()
	fences, err := f.fence.ReadMachineFences(context.Background(), []string{"m-1"})
	if err != nil {
		t.Fatalf("ReadMachineFences: %v", err)
	}
	return fences["m-1"].ConflictCount
}
