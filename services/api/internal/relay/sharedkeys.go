package relay

import (
	"encoding/json"
	"strings"
)

// The shared-hash key space, in one place so the writers and the readers cannot drift apart, and so
// a reviewer can see the whole of what this relay puts in somebody else's Redis by reading one
// file.
//
// Three keys, one field layout:
//
//	key                     field                       value
//	---------------------   -------------------------   -----------------------------------
//	machine:<machineId>     <node>                      ""            (this node holds an uplink)
//	online:<userId>         <node>                      ""            (this node holds a socket)
//	session:<sessionId>     <node><sep>r<sep><userId>   display name  (a relay-verified viewer)
//	session:<sessionId>     <node><sep>a<sep><userId>   avatar token  (that viewer's picture, if any)
//	session:<sessionId>     <node><sep>l                JSON viewers  (that node's daemon snapshot)
//
// The prefix (DefaultKeyPrefix) is applied by RedisCluster and is not repeated here, so a test can
// assert on the logical name.
//
// # Node-level membership, not counts
//
// The first two keys hold no number. A node is a member while it holds at least one connection, and
// the *counting* stays inside PresenceTracker and machineRegistry, under a Go mutex, where it was
// already correct and already tested. That is the whole reason the lost-increment defect of
// `presence-redis.ts` cannot occur here: there is no increment to lose. It also means Redis is
// touched only on a 0->1 or 1->0 transition of a node's own count -- a second tab, or a daemon's
// reconnect overlapping its old uplink, is free.

func machineKey(machineID string) string { return "machine:" + machineID }
func onlineKey(userID string) string     { return "online:" + userID }
func sessionKey(sessionID string) string { return "session:" + sessionID }

// nodeField is the field a node holds for a whole-key membership (machine liveness, user online).
func nodeField(nodeID string) string { return nodeID }

// relayViewerField is the field a node holds for one relay-authenticated viewer of one session.
//
// Per (node, user) rather than per connection: how many sockets that user has *on this node* is
// this node's business and is counted in memory. What the other nodes need to know is only that
// the user is watching from here, so a second tab writes nothing.
func relayViewerField(nodeID, userID string) string {
	return nodeID + fieldSeparator + "r" + fieldSeparator + userID
}

// relayViewerAvatarField is the field a node holds for one viewer's profile-picture token.
//
// A second field beside the name rather than a richer value on the name's own field, because the
// hash is shared with every node in the cluster and a rolling deploy runs two versions of this file
// at once. An older node skips a kind it does not recognise (see relayViewerMember), where a name
// field that had quietly become JSON would be rendered *as* somebody's display name.
//
// Written only for a viewer who has a picture, so the common row still costs one field.
func relayViewerAvatarField(nodeID, userID string) string {
	return nodeID + fieldSeparator + "a" + fieldSeparator + userID
}

// localViewerField is the field a node holds for the daemon-local snapshot it received.
//
// One per node, because the snapshot is whole-list: `uplink.presence` replaces what that daemon
// reports rather than adding to it, and the node holding that daemon's uplink is the only node that
// can have received it.
func localViewerField(nodeID string) string { return nodeID + fieldSeparator + "l" }

// relayViewerMember reports the user id a field names, when the field is a relay viewer's.
//
// Reads the *member* half (SharedField.Member), which RedisCluster.Apply has already split off the
// node id. A field whose shape is not recognised returns false rather than being guessed at: the
// hash is shared, and a future version adding a fourth field kind must not make this one report
// a phantom viewer.
func relayViewerMember(member string) (string, bool) {
	kind, userID, ok := strings.Cut(member, fieldSeparator)
	if !ok || kind != "r" || userID == "" {
		return "", false
	}
	return userID, true
}

// relayViewerAvatarMember reports the user id an avatar field names.
//
// Same shape and same refusal as relayViewerMember, one letter apart; kept as its own function
// rather than a kind parameter so each caller reads as the thing it is looking for.
func relayViewerAvatarMember(member string) (string, bool) {
	kind, userID, ok := strings.Cut(member, fieldSeparator)
	if !ok || kind != "a" || userID == "" {
		return "", false
	}
	return userID, true
}

// isLocalViewerMember reports whether a field carries a daemon-local snapshot.
func isLocalViewerMember(member string) bool { return member == "l" }

// mergeSharedViewers turns one session's shared hash into the list a `presence` event carries.
//
// Same merge authority as PresenceTracker.merged and spec 0c §1/§3 -- relay-verified viewers first,
// then any daemon-local viewer no relay entry already covers -- with two differences that only
// exist because more than one node is involved:
//
//   - **A viewer held by two nodes appears once.** Someone with a tab on each node has a field on
//     each, and reporting them twice would double them in every client's viewer panel.
//   - **Every node's daemon snapshot is considered.** In practice one node holds a given machine's
//     uplink, but a reconnect overlaps two, and taking only one of them would drop viewers the
//     other daemon connection had just reported.
//
// Ordering is imposed by sortViewers for the reason stated there: a Go map range is randomised, and
// a shared hash's iteration order is Redis's, so an unsorted list would reshuffle a client's panel
// on every event.
func mergeSharedViewers(fields []SharedField) []PresenceViewer {
	relay := make(map[string]string, len(fields))
	avatars := make(map[string]string, len(fields))
	var snapshots [][]PresenceViewer
	for _, field := range fields {
		if userID, ok := relayViewerMember(field.Member); ok {
			// Last name wins for a user held by two nodes. They are the same person and the name
			// comes from the same row; there is nothing to reconcile.
			relay[userID] = field.Value
			continue
		}
		if userID, ok := relayViewerAvatarMember(field.Member); ok {
			// Collected independently of whether a name field for the same user has been seen yet:
			// the fields arrive in the hash's order, not in pairs, and an avatar read before its
			// name would otherwise be dropped.
			avatars[userID] = field.Value
			continue
		}
		if !isLocalViewerMember(field.Member) {
			continue
		}
		var viewers []PresenceViewer
		if err := json.Unmarshal([]byte(field.Value), &viewers); err != nil {
			// A snapshot this node cannot parse is skipped, exactly as the TypeScript tracker skips
			// a corrupt entry: one node's bad write must not empty everybody's viewer list.
			continue
		}
		snapshots = append(snapshots, viewers)
	}

	viewers := make([]PresenceViewer, 0, len(relay))
	for userID, name := range relay {
		// Keyed off the name map, so an avatar field left behind by a viewer whose name field has
		// already been deleted cannot resurrect them as a nameless row.
		viewers = append(viewers, PresenceViewer{
			UserID: userID, Name: name, Verified: pointer(true),
			Avatar: optionalAvatar(avatars[userID]),
		})
	}
	seen := make(map[string]struct{}, len(relay))
	for _, snapshot := range snapshots {
		for _, local := range snapshot {
			if _, shadowed := relay[local.UserID]; shadowed {
				continue
			}
			if _, already := seen[local.UserID]; already {
				continue
			}
			seen[local.UserID] = struct{}{}
			viewers = append(viewers, PresenceViewer{UserID: local.UserID, Name: local.Name, Verified: pointer(false)})
		}
	}
	sortViewers(viewers)
	return viewers
}

// sharedStillWatching reports whether *any* node still holds a relay-authenticated viewer for this
// user in this session.
//
// Global rather than node-local, and that is the point of asking Redis at all here. The daemon knows
// a relay viewer by one connection id per user (`relay:<machineId>:<userId>`), so `viewer.left`
// retires the daemon's attachment and releases whatever turn it was holding. With two nodes, a
// person closing the tab on node A while their other tab on node B is still watching would
// otherwise have their turn taken away by their own departure -- the exact failure
// PresenceTracker.RemoveRelayViewer's single lock acquisition was built to prevent, reappearing one
// process boundary out.
func sharedStillWatching(fields []SharedField, userID string) bool {
	for _, field := range fields {
		if held, ok := relayViewerMember(field.Member); ok && held == userID {
			return true
		}
	}
	return false
}
