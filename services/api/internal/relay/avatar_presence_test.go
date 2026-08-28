package relay

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

/*
The avatar's one hop through the relay: `public."User"` -> attach -> the presence roster.

The picture itself is `cadre-api`'s -- §10.1 gives that table's writes to the other binary, and
`PUT /auth/avatar` lives there. What this side owns is the *token*, read once at attach and stamped
onto every roster row the relay adds. So the property here is a wiring one, and it is worth a socket
test rather than a unit one because the value crosses three seams to get out: the store read, the
userState it is parked in, and the PresenceViewer built at join time. A unit test of any single seam
passes with the other two disconnected.
*/

// avatarStore answers FindUserIdentity with a picture, whatever the fixture says.
//
// The fixture document has no avatar column on purpose (see FixtureStore.FindUserIdentity), so a
// test that wanted a roster with a picture in it had to supply one somewhere. Wrapping rather than
// replacing keeps every other read the fixture's, which is what makes the join path under test the
// real one.
type avatarStore struct {
	Store
	version string
}

func (s avatarStore) FindUserIdentity(ctx context.Context, userID string) (UserIdentity, error) {
	identity, err := s.Store.FindUserIdentity(ctx, userID)
	if err != nil {
		return identity, err
	}
	identity.AvatarVersion = s.version
	return identity, nil
}

// viewerNamed finds one person in a roster.
func viewerNamed(viewers []PresenceViewer, userID string) (PresenceViewer, bool) {
	for _, viewer := range viewers {
		if viewer.UserID == userID {
			return viewer, true
		}
	}
	return PresenceViewer{}, false
}

func rosterFrom(t *testing.T, envelope Envelope) presenceEvent {
	t.Helper()
	var event presenceEvent
	if err := json.Unmarshal(envelope.Data, &event); err != nil {
		t.Fatalf("cannot read the presence event %s: %v", envelope.Data, err)
	}
	return event
}

// A viewer who has a profile picture arrives on the roster carrying its version token.
func TestTheRosterCarriesTheAvatarTokenTheStoreRead(t *testing.T) {
	t.Parallel()
	const version = "0f1e2d3c"
	// The owner is spelled into the fixture rather than left to attach's id fallback, so the read
	// under test is the real two-column one: a display name from the document and a token from the
	// wrapper, arriving on the same roster row.
	fixture := testFixture()
	fixture.Users = []FixtureUser{{ID: testOwner, DisplayName: "Owner"}}
	h := newHarness(t, fixture, func(config *Config) {
		config.Store = avatarStore{Store: config.Store, version: version}
	})
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(time.Second, "registry") // registry.user.online, for itself

	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	roster := rosterFrom(t, owner.expectEvent(time.Second, "presence"))

	viewer, found := viewerNamed(roster.Viewers, testOwner)
	if !found {
		t.Fatalf("the joiner is not on their own roster: %+v", roster.Viewers)
	}
	if viewer.Avatar == nil {
		t.Fatal("the viewer carries no avatar, so a watching client would render their initials")
	}
	if *viewer.Avatar != version {
		t.Errorf("avatar = %q, want the token the store read (%q)", *viewer.Avatar, version)
	}
}

// A viewer with no picture arrives with the field **absent**, not empty.
//
// `z.string().min(1)` in the protocol is what makes this a correctness property rather than a
// tidiness one: a roster spelling "no picture" as `"avatar": ""` fails the client's own schema, so
// the whole frame is rejected and nobody's presence renders.
func TestAViewerWithNoPictureHasNoAvatarFieldAtAll(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(time.Second, "registry")

	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	envelope := owner.expectEvent(time.Second, "presence")

	viewer, found := viewerNamed(rosterFrom(t, envelope).Viewers, testOwner)
	if !found {
		t.Fatalf("the joiner is not on their own roster: %s", envelope.Data)
	}
	if viewer.Avatar != nil {
		t.Errorf("avatar = %q on a person with no picture, want absent", *viewer.Avatar)
	}
	// Asserted on the bytes as well as the decoded struct, because the encoding is the half a Go
	// round trip cannot see: `omitempty` on a pointer is what keeps the key out, and a future
	// change to a plain string would still decode to "" here while putting `"avatar":""` on the
	// wire.
	if encoded := string(envelope.Data); strings.Contains(encoded, "\"avatar\"") {
		t.Errorf("the frame carries an avatar key for somebody with no picture: %s", encoded)
	}
}

// optionalAvatar is the encoder's half of the same rule, checked directly because the roster test
// above can only observe it through a socket.
func TestOptionalAvatarKeepsEmptyOffTheWire(t *testing.T) {
	t.Parallel()
	if got := optionalAvatar(""); got != nil {
		t.Errorf("optionalAvatar(\"\") = %q, want nil", *got)
	}
	got := optionalAvatar("v1")
	if got == nil || *got != "v1" {
		t.Errorf("optionalAvatar(%q) = %v, want a pointer to it", "v1", got)
	}
}

// --- the cluster half, where the token travels as a field rather than as a struct -------------

// A viewer's picture survives the shared hash, and an old node's ignorance of it survives too.
//
// The token takes a field of its own (`a`) rather than riding on the name field's value, so this
// asserts both halves of that choice: the new kind is read back onto the right viewer, and the
// name field is still the bare display name a node running the previous build will render.
func TestTheSharedMergeCarriesTheAvatarTokenOnItsOwnField(t *testing.T) {
	t.Parallel()
	fields := []SharedField{
		{Node: "node-a", Member: "r" + fieldSeparator + "u-a", Value: "A"},
		{Node: "node-a", Member: "a" + fieldSeparator + "u-a", Value: "tok-a"},
		// No picture: a name field and nothing beside it, which is the common row.
		{Node: "node-b", Member: "r" + fieldSeparator + "u-b", Value: "B"},
		// An avatar field whose viewer has left -- their name field is gone, this one lost the
		// race. It must not resurrect them as a nameless row on everybody's roster.
		{Node: "node-b", Member: "a" + fieldSeparator + "u-gone", Value: "tok-gone"},
	}

	byUser := map[string]PresenceViewer{}
	for _, viewer := range mergeSharedViewers(fields) {
		byUser[viewer.UserID] = viewer
	}
	if len(byUser) != 2 {
		t.Fatalf("merged to %d viewers, want 2 (u-gone has no name field): %+v", len(byUser), byUser)
	}
	if entry := byUser["u-a"]; entry.Avatar == nil || *entry.Avatar != "tok-a" {
		t.Errorf("u-a avatar = %v, want tok-a -- the token did not cross the hash", entry.Avatar)
	}
	if entry := byUser["u-b"]; entry.Avatar != nil {
		t.Errorf("u-b has no picture and merged with avatar %q", *entry.Avatar)
	}
	// The name half is what an older node reads, and it must still be a name.
	if entry := byUser["u-a"]; entry.Name != "A" {
		t.Errorf("name = %q, want the bare display name a previous-build node would render", entry.Name)
	}
}

// The avatar field parses like its neighbour and refuses everything that is not one.
func TestRelayViewerAvatarMemberRefusesEveryOtherKind(t *testing.T) {
	t.Parallel()
	if _, member, _ := strings.Cut(relayViewerAvatarField("node-a", "u-1"), fieldSeparator); true {
		userID, ok := relayViewerAvatarMember(member)
		if !ok || userID != "u-1" {
			t.Fatalf("the field parses back to %q (ok=%v), want u-1", userID, ok)
		}
	}
	// The name field is the one it must not answer for: reading a display name as a version token
	// would make every roster fetch an avatar URL built from somebody's name.
	if _, member, _ := strings.Cut(relayViewerField("node-a", "u-1"), fieldSeparator); true {
		if userID, ok := relayViewerAvatarMember(member); ok {
			t.Errorf("a relay-viewer name field parsed as an avatar field (%q)", userID)
		}
	}
	for _, member := range []string{"l", "a", "a" + fieldSeparator, "z" + fieldSeparator + "u-1", ""} {
		if userID, ok := relayViewerAvatarMember(member); ok {
			t.Errorf("member %q parsed as the avatar of %q, want refused", member, userID)
		}
	}
	if userID, ok := relayViewerMember("a" + fieldSeparator + "u-1"); ok {
		t.Errorf("an avatar field parsed as a viewer field (%q), so it would become a phantom viewer", userID)
	}
}

// --- what this node publishes to the cluster, and keeps publishing ----------------------------

// avatarViewer is one roster row with a picture, spelled once.
func avatarViewer(userID, name, token string) PresenceViewer {
	return PresenceViewer{UserID: userID, Name: name, Avatar: &token}
}

// A second socket carrying a newer token republishes it, rather than leaving the cluster on the
// first one.
//
// Only the *first* connection is a 0 -> 1 transition, so the name is written once and the obvious
// reading is that the avatar should be too. It must not be: `entry.avatar` is refreshed by every
// join, so writing the shared field only on the first would pin the cluster's copy to whatever the
// earliest live socket carried. A person who uploads a picture and opens a second tab would then see
// the new face on their own node and the old one everywhere else, for as long as tab one stayed
// open.
func TestASecondJoinPublishesTheNewerAvatarToTheCluster(t *testing.T) {
	t.Parallel()
	shared := newFlakySharedHash()
	tracker := NewPresenceTracker()
	tracker.shareVia(NewCluster(ClusterConfig{NodeID: "node-a", Shared: shared}))

	tracker.AddRelayViewer("s-1", avatarViewer("u-1", "One", "tok-old"))
	tracker.AddRelayViewer("s-1", avatarViewer("u-1", "One", "tok-new"))

	field := relayViewerAvatarField("node-a", "u-1")
	value, ok := shared.held(sessionKey("s-1"), field)
	if !ok {
		t.Fatal("no avatar field in the shared hash after two joins")
	}
	if value != "tok-new" {
		t.Errorf("the cluster holds %q, want tok-new -- the second join did not republish", value)
	}
}

// A join with no token deletes the field rather than skipping the write.
//
// The asymmetry is what makes a *removed* picture propagate: the field is what another node reads,
// so leaving the old one behind would go on drawing a face its owner has deleted until the whole
// entry expired.
func TestAJoinWithNoAvatarClearsTheSharedField(t *testing.T) {
	t.Parallel()
	shared := newFlakySharedHash()
	tracker := NewPresenceTracker()
	tracker.shareVia(NewCluster(ClusterConfig{NodeID: "node-a", Shared: shared}))

	field := relayViewerAvatarField("node-a", "u-1")
	tracker.AddRelayViewer("s-1", avatarViewer("u-1", "One", "tok-old"))
	if _, ok := shared.held(sessionKey("s-1"), field); !ok {
		t.Fatal("the first join published no avatar field, so the removal below proves nothing")
	}

	// The picture is gone, and the next socket says so by carrying nothing.
	tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-1", Name: "One"})
	if value, ok := shared.held(sessionKey("s-1"), field); ok {
		t.Errorf("the cluster still holds %q after a join with no picture", value)
	}
}

// The heartbeat renews the avatar field, so it does not expire out from under the other nodes.
//
// This is the one that matters most and the one a "does it work once" test cannot see. Every field
// in the hash carries its own deadline and `sharedState` is what renews them, so an avatar token
// written by AddRelayViewer and then omitted from the beat would survive exactly until its first
// expiry -- after which every other node in the cluster silently falls back to that person's
// initials while they are still sitting in the session. Checked through the same repair path
// cluster_heal_test.go uses: a lost write, then one beat.
func TestTheHeartbeatRenewsTheAvatarField(t *testing.T) {
	t.Parallel()
	shared := newFlakySharedHash()
	cluster := NewCluster(ClusterConfig{NodeID: "node-a", Shared: shared})
	tracker := NewPresenceTracker()
	tracker.shareVia(cluster)

	shared.fail(true)
	tracker.AddRelayViewer("s-1", avatarViewer("u-1", "One", "tok-1"))
	// Somebody with no picture, in the same session, to pin down that the beat writes the token as
	// an *addition* rather than as a field every viewer gets.
	tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-2", Name: "Two"})
	shared.fail(false)

	cluster.assert(context.Background(), tracker.sharedState())

	value, ok := shared.held(sessionKey("s-1"), relayViewerAvatarField("node-a", "u-1"))
	if !ok {
		t.Fatal("the beat omitted the avatar field, so it expires while the viewer is still watching")
	}
	if value != "tok-1" {
		t.Errorf("the beat asserted %q, want tok-1", value)
	}
	if _, ok := shared.held(sessionKey("s-1"), relayViewerAvatarField("node-a", "u-2")); ok {
		t.Error("the beat invented an avatar field for a viewer with no picture")
	}
	if _, ok := shared.held(sessionKey("s-1"), relayViewerField("node-a", "u-1")); !ok {
		t.Error("the beat dropped the name field while carrying the avatar one")
	}
}
