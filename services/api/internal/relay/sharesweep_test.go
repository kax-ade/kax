package relay

import (
	"context"
	"errors"
	"log/slog"
	"testing"
)

// The daemon-side backstop: the thing that makes a dropped `share` / `share.revoked` **late rather
// than never**.
//
// # What is being defended, and why the socket half's backstop does not cover it
//
// orgbus.go's item 1 is the gap these cases close. The org bus is pub/sub, so a decision can be lost
// — a full queue, a failed PUBLISH, a subscriber that was down for one message and up for the next.
// For a *socket*, that loss is corrected by VisibilityWatcher, which re-reads Postgres on a ticker
// and re-derives every connected user's rooms. For a *daemon* there was no equivalent: nothing on
// the relay recomputed a machine's share set, so the daemon kept the role it was last told until it
// happened to reconnect — and §4.3 already measured what "happens to reconnect" means for a
// long-lived connection: never.
//
// That is not a late revocation. It is a permanent one, on the component that actually enforces the
// role: issue #103 established that the daemon treats `setDefaultRole` as authoritative and never
// re-checks with the relay.
//
// So every case here drops the announcement first — `announce.dropped = true` is the whole premise —
// and then asserts that the sweep alone corrects the daemon.

func newShareSweepHarness(t *testing.T) (*machineHarness, *ShareWatcher, *fakeUplinks) {
	t.Helper()
	harness := newMachineHarness(t)
	uplinks := &fakeUplinks{machines: []string{testMachine, testPersonalMachine}}
	watcher, err := NewShareWatcher(ShareConfig{
		Store: harness.store, Uplinks: uplinks, Announce: harness.announce,
		Logger: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatalf("NewShareWatcher: %v", err)
	}
	return harness, watcher, uplinks
}

// fakeUplinks stands in for the machine registry's `machinesWithUplinks`.
type fakeUplinks struct{ machines []string }

func (f *fakeUplinks) machinesWithUplinks() []string { return f.machines }

// The headline case. A share is withdrawn, the announcement is lost on the wire, and the daemon is
// still told — by the sweep, on its own timer, with no message involved.
func TestADroppedRevocationIsCorrectedByTheSweep(t *testing.T) {
	harness, watcher, _ := newShareSweepHarness(t)
	ctx := context.Background()
	if err := harness.registry.UpsertShare(ctx, testPersonalMachine, testStranger, ShareCollaborator); err != nil {
		t.Fatalf("seeding the share: %v", err)
	}

	// The daemon's baseline: one sweep, which is what both machines are holding now. Three roles --
	// ws-1's admin and viewer on m-1, and the explicit share just seeded on m-personal.
	watcher.Sweep(ctx)
	if grants := harness.announce.seen("share"); len(grants) != 3 {
		t.Fatalf("the first sweep told the daemons %d roles, want the three they hold: %v", len(grants), grants)
	}

	// Now revoke it, and lose the message. This is the exact failure orgbus.go describes: the
	// decision was made and nothing reached the daemon.
	harness.announce.dropped = true
	answer := harness.call(t, "PUT", "/machines/"+testPersonalMachine+"/permissions/users/"+testStranger,
		testOwner, map[string]any{"permission": "inherit"})
	if answer.Status != 200 {
		t.Fatalf("withdrawing the share answered %d", answer.Status)
	}
	harness.announce.dropped = false
	if revoked := harness.announce.seen("share.revoked"); len(revoked) != 0 {
		t.Fatalf("the revocation was not actually dropped: %v", revoked)
	}

	sweep := watcher.Sweep(ctx)

	revoked := harness.announce.seen("share.revoked")
	if len(revoked) != 1 {
		t.Fatalf("the sweep sent %d revocations, want one: a dropped revocation must be late, "+
			"not never", len(revoked))
	}
	payload, ok := revoked[0].Payload.(ShareRevoked)
	if !ok || payload.MachineID != testPersonalMachine || payload.UserID != testStranger {
		t.Fatalf("the sweep revoked %+v", revoked[0].Payload)
	}
	if sweep.Revoked != 1 {
		t.Fatalf("the sweep reported %d revocations", sweep.Revoked)
	}
}

// The other half of the same failure: a *grant* that was lost. Less urgent than a revocation and
// still a break — a collaborator the daemon never heard about cannot open a session.
func TestADroppedGrantIsCorrectedByTheSweep(t *testing.T) {
	harness, watcher, _ := newShareSweepHarness(t)
	ctx := context.Background()
	watcher.Sweep(ctx)
	harness.announce.frames = nil

	harness.announce.dropped = true
	answer := harness.call(t, "PUT", "/machines/"+testPersonalMachine+"/permissions/users/"+testStranger,
		testOwner, map[string]any{"permission": "read"})
	if answer.Status != 200 {
		t.Fatalf("sharing answered %d: %s", answer.Status, answer.Body)
	}
	harness.announce.dropped = false

	watcher.Sweep(ctx)

	grants := harness.announce.seen("share")
	if len(grants) != 1 {
		t.Fatalf("the sweep sent %d grants, want the one that was lost", len(grants))
	}
	share := grants[0].Payload.(MachineShareInfo)
	if share.UserID != testStranger || share.Role != string(ShareObserver) {
		t.Fatalf("the sweep re-sent %+v", share)
	}
}

// A *changed* role is neither an addition nor a removal, and an implementation that diffed on the
// set of user ids alone would miss it entirely — leaving a demoted collaborator with write access
// for as long as the daemon stays up.
func TestADroppedDowngradeIsCorrectedByTheSweep(t *testing.T) {
	harness, watcher, _ := newShareSweepHarness(t)
	ctx := context.Background()
	if err := harness.registry.UpsertShare(ctx, testPersonalMachine, testStranger, ShareCollaborator); err != nil {
		t.Fatalf("seeding the share: %v", err)
	}
	watcher.Sweep(ctx)
	harness.announce.frames = nil

	harness.announce.dropped = true
	answer := harness.call(t, "PUT", "/machines/"+testPersonalMachine+"/permissions/users/"+testStranger,
		testOwner, map[string]any{"permission": "read"})
	if answer.Status != 200 {
		t.Fatalf("downgrading answered %d: %s", answer.Status, answer.Body)
	}
	harness.announce.dropped = false

	watcher.Sweep(ctx)

	grants := harness.announce.seen("share")
	if len(grants) != 1 {
		t.Fatalf("the sweep sent %d corrections for a role change, want one", len(grants))
	}
	if role := grants[0].Payload.(MachineShareInfo).Role; role != string(ShareObserver) {
		t.Fatalf("the sweep re-sent role %q, want the downgraded %q", role, ShareObserver)
	}
}

// A sweep over an unchanged roster must say nothing at all. Without this the loop is a broadcast on
// a timer: every daemon re-told its whole roster every interval, which is both noise and a way for a
// bug in the derivation to be invisible because everything is always being re-sent.
func TestAnUnchangedRosterIsSilent(t *testing.T) {
	harness, watcher, _ := newShareSweepHarness(t)
	ctx := context.Background()
	watcher.Sweep(ctx)
	harness.announce.frames = nil

	sweep := watcher.Sweep(ctx)

	if len(harness.announce.frames) != 0 {
		t.Fatalf("an unchanged roster produced %d frames: %v", len(harness.announce.frames), harness.announce.frames)
	}
	if sweep.Granted != 0 || sweep.Revoked != 0 {
		t.Fatalf("an unchanged sweep reported %+v", sweep)
	}
}

// The first sweep after an uplink appears re-sends the whole roster rather than seeding silently.
//
// Silently seeding is the tempting implementation and it reopens the gap at its narrowest point: a
// revocation between the daemon's own `GET /machines/{id}/shares` at connect and this loop's first
// look would be baked into the baseline and never sent.
func TestANewUplinkIsToldItsWholeRoster(t *testing.T) {
	harness, watcher, uplinks := newShareSweepHarness(t)
	ctx := context.Background()
	uplinks.machines = []string{testMachine}

	watcher.Sweep(ctx)

	grants := harness.announce.seen("share")
	// ws-1 has the owner (excluded), an admin, a viewer and a keyless member (excluded).
	if len(grants) != 2 {
		t.Fatalf("a new uplink was told %d roles, want its whole roster: %v", len(grants), grants)
	}
}

// A machine whose uplink has gone is forgotten, so its daemon is re-told everything when it comes
// back -- which is also what covers a change made while it was disconnected.
func TestALostUplinkIsForgotten(t *testing.T) {
	harness, watcher, uplinks := newShareSweepHarness(t)
	ctx := context.Background()
	uplinks.machines = []string{testMachine}
	watcher.Sweep(ctx)
	harness.announce.frames = nil

	uplinks.machines = nil
	watcher.Sweep(ctx)
	if len(harness.announce.frames) != 0 {
		t.Fatalf("a machine with no uplink was still announced to: %v", harness.announce.frames)
	}

	uplinks.machines = []string{testMachine}
	watcher.Sweep(ctx)
	if grants := harness.announce.seen("share"); len(grants) != 2 {
		t.Fatalf("a returning uplink was told %d roles, want its whole roster", len(grants))
	}
}

// A derivation that could not be read must change nothing. The snapshot is what a revocation is
// measured against, so treating a failed read as "this machine has no shares" would revoke every
// grant on it -- turning a database blip into a fleet-wide lockout.
func TestASweepFailureRevokesNothing(t *testing.T) {
	harness, watcher, _ := newShareSweepHarness(t)
	ctx := context.Background()
	watcher.Sweep(ctx)
	harness.announce.frames = nil

	boom := errors.New("postgres is unreachable")
	watcher.store = failingShares{Store: harness.store, err: boom}
	sweep := watcher.Sweep(ctx)

	if len(harness.announce.frames) != 0 {
		t.Fatalf("a failed sweep announced %v", harness.announce.frames)
	}
	if sweep.Failed == 0 {
		t.Fatalf("a failed sweep reported no failures: %+v", sweep)
	}

	// ...and the snapshot survived, so the next healthy sweep is still a diff rather than a resync.
	watcher.store = harness.store
	if next := watcher.Sweep(ctx); next.Granted != 0 || next.Revoked != 0 {
		t.Fatalf("the sweep after a failure re-sent the roster: %+v", next)
	}
}
