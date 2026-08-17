package relay

import "testing"

// The presence tracker's merge, which is where a ghost viewer comes from when it is wrong.

func verified(viewers []PresenceViewer, userID string) (bool, bool) {
	for _, viewer := range viewers {
		if viewer.UserID == userID {
			return viewer.Verified != nil && *viewer.Verified, true
		}
	}
	return false, false
}

// A relay-authenticated viewer shadows the daemon's own report of the same person, so `verified` is
// a property of the person in this session rather than of one report about them.
func TestARelayViewerShadowsTheDaemonsReportOfThem(t *testing.T) {
	t.Parallel()
	tracker := NewPresenceTracker()
	tracker.SetLocalViewers("s-1", []PresenceViewer{
		{UserID: "u-1", Name: "Local"}, {UserID: "u-2", Name: "Also local"},
	})
	viewers := tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-1", Name: "Attached"})
	if len(viewers) != 2 {
		t.Fatalf("merged list = %+v, want one entry per person", viewers)
	}
	if isVerified, present := verified(viewers, "u-1"); !present || !isVerified {
		t.Errorf("the relay viewer is %v/%v, want verified", isVerified, present)
	}
	if isVerified, present := verified(viewers, "u-2"); !present || isVerified {
		t.Errorf("the daemon-local viewer is %v/%v, want unverified", isVerified, present)
	}
}

// Counted per connection: one person with two tabs is one viewer, and one tab closing does not
// retire them.
//
// This is the guard whose absence made the TypeScript relay release a turn while another tab of the
// same person was still watching.
func TestASecondConnectionKeepsAViewerWatching(t *testing.T) {
	t.Parallel()
	tracker := NewPresenceTracker()
	tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-1", Name: "Tab one"})
	tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-1", Name: "Tab two"})
	if viewers := tracker.ListViewers("s-1"); len(viewers) != 1 {
		t.Fatalf("two tabs of one person listed as %+v", viewers)
	}

	// The departure answers "is anyone still watching" itself, out of the same lock acquisition:
	// asking in a second call would let a fresh join land in the gap and be retired by the tab that
	// was leaving.
	if _, stillWatching := tracker.RemoveRelayViewer("s-1", "u-1"); !stillWatching {
		t.Fatalf("one tab closing retired a viewer another tab still holds")
	}
	if _, stillWatching := tracker.RemoveRelayViewer("s-1", "u-1"); stillWatching {
		t.Fatalf("the last tab closing left the viewer behind")
	}
	if tracker.StillWatching("s-1", "u-1") {
		t.Fatalf("the tracker still lists a departed viewer")
	}
	if viewers := tracker.ListViewers("s-1"); len(viewers) != 0 {
		t.Fatalf("a departed viewer is still listed: %+v", viewers)
	}
}

// Online counts transitions, not connections: exactly one announcement each way.
func TestOnlineReportsOnlyTheTransitions(t *testing.T) {
	t.Parallel()
	tracker := NewPresenceTracker()
	if !tracker.AddOnline("u-1") {
		t.Fatalf("the first connection did not report the 0 -> 1 transition")
	}
	if tracker.AddOnline("u-1") {
		t.Fatalf("the second connection reported a transition")
	}
	if tracker.RemoveOnline("u-1") {
		t.Fatalf("the first disconnect reported a transition while another connection remains")
	}
	if !tracker.RemoveOnline("u-1") {
		t.Fatalf("the last disconnect did not report the 1 -> 0 transition")
	}
	// A disconnect for someone who was never online is not a transition either.
	if tracker.RemoveOnline("u-2") {
		t.Fatalf("a disconnect for an unknown user reported a transition")
	}
}

// The merged list is ordered, which the TypeScript tracker gets for free from map insertion order
// and Go deliberately does not: ranging a map is randomised, so an unsorted list would reshuffle a
// client's viewer panel on every event.
func TestTheMergedListIsOrdered(t *testing.T) {
	t.Parallel()
	tracker := NewPresenceTracker()
	for _, userID := range []string{"u-c", "u-a", "u-d", "u-b"} {
		tracker.AddRelayViewer("s-1", PresenceViewer{UserID: userID, Name: userID})
	}
	for range 20 {
		viewers := tracker.ListViewers("s-1")
		for i := 1; i < len(viewers); i++ {
			if viewers[i-1].UserID > viewers[i].UserID {
				t.Fatalf("the merged list is unordered: %+v", viewers)
			}
		}
	}
}

// Clearing a daemon's snapshot leaves the relay's own viewers alone -- an uplink going away must
// not retire the people attached through the relay.
func TestClearingTheDaemonSnapshotKeepsRelayViewers(t *testing.T) {
	t.Parallel()
	tracker := NewPresenceTracker()
	tracker.SetLocalViewers("s-1", []PresenceViewer{{UserID: "u-local", Name: "Local"}})
	tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-relay", Name: "Attached"})

	viewers := tracker.SetLocalViewers("s-1", nil)
	if len(viewers) != 1 || viewers[0].UserID != "u-relay" {
		t.Fatalf("clearing the daemon snapshot left %+v", viewers)
	}
}
