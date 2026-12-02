package relay

import (
	"encoding/json"
	"sync"
)

// Presence: who is watching a session, and who is online.
//
// A port of `packages/relay/src/presence.ts`'s InMemoryPresenceTracker, with the merge authority of
// spec 0c §1/§3: relay-side viewers are counted per connection and reported `verified: true`, while
// the daemon's own local snapshot merges in `verified: false` for anyone the relay did not
// authenticate.
//
// # The three things being per-process used to cost, and where each went
//
// This file used to end by listing what a second node would break. All three are now closed when a
// Cluster with shared state is configured, and all three come straight back when it is not -- which
// is the correct behaviour for a deployment that runs one process:
//
//  1. **Presence was per node.** A viewer attached through node A was invisible to a machine whose
//     uplink landed on node B, so the daemon's "is anyone watching?" test -- the one that decides
//     whether an unanswered permission prompt escalates out of band -- answered wrongly for exactly
//     the cross-node case. Now the merged list is read from the shared hash, which every node
//     writes its own viewers into. sharedkeys.go has the layout.
//  2. **`registry.user.online` was per node too.** A user with a tab on each node was announced
//     online twice and offline once per node, so a client keeping a set of online users watched
//     someone go offline while they were still connected elsewhere. Now the 0->1 and 1->0
//     transitions that get *announced* are the transitions of the shared membership set, not of
//     this node's count.
//  3. **Nothing expired.** A crash took the whole map with it, which is the right answer for one
//     node and no answer at all for two -- a surviving node had no record to expire. The shared
//     fields carry deadlines and are renewed by a heartbeat, so a node that dies stops being
//     counted.
//
// # Counting stays here, in memory, on purpose
//
// The shared hash holds *node membership*, never a count: this node either has a viewer for that
// session or it does not. How many sockets are behind that is counted below, under this mutex, and
// it never leaves the process. That is deliberate and it is the difference from
// `packages/relay/src/presence-redis.ts`, whose `addRelayViewer` reads a count out of Redis, adds
// one in Node, and writes it back -- two nodes doing that at once lose an increment, and the viewer
// then vanishes from everyone's list on the first departure while somebody is still watching.
// There is no increment here to lose.
//
// # Degrading, and why it degrades *this* way
//
// Every shared call is bounded and every failure falls back to this node's own view. Presence
// authorizes nothing -- no room is joined and no frame is delivered because of it -- so a Redis
// outage costs a viewer list that is missing other nodes' viewers, which is exactly what a
// single-node relay reports anyway. Failing the room join that asked would be a much larger blast
// radius for a much smaller problem.

// presenceViewerCount is one relay viewer and how many of their connections hold the session.
//
// A count rather than a flag, because one person opening two tabs is the ordinary case and a
// per-socket departure must not retire a viewer another socket still holds.
type presenceViewerCount struct {
	name string
	// avatar is the version token naming this person's profile picture, "" for somebody with none.
	// Held beside the name because it comes from the same row and the same read (FindUserIdentity)
	// and is refreshed the same way -- a person who uploads a picture is stamped with it at their
	// next attach, not pushed one mid-session.
	avatar string
	count  int
}

// PresenceTracker is the merge authority: in-process on its own, cluster-wide when a Cluster with
// shared state is attached. Safe for concurrent use.
type PresenceTracker struct {
	mu               sync.Mutex
	audienceRevision uint64
	// relayViewers is sessionId -> userId -> counted viewer, **on this node**.
	relayViewers map[string]map[string]*presenceViewerCount
	// localViewers is sessionId -> the daemon's own last snapshot, as received by this node.
	localViewers map[string][]PresenceViewer
	// online is userId -> how many connections that user holds on this node.
	online map[string]int
	// cluster is nil for a single-node relay, and every use of it below is nil-safe. Set once by
	// NewServer before anything is served, so it needs no lock of its own.
	cluster *Cluster
}

// relayAudience is emitted to the uplink only on a standalone relay. A clustered presence
// snapshot intentionally collapses connections for the same account, which cannot prove that
// a per-user peer channel serves every device in a room.
type relayAudience struct {
	Revision uint64         `json:"revision"`
	Viewers  map[string]int `json:"viewers"`
}

func (p *PresenceTracker) localAudience(sessionID string) *relayAudience {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.audienceRevision++
	counts := make(map[string]int, len(p.relayViewers[sessionID]))
	for userID, entry := range p.relayViewers[sessionID] {
		counts[userID] = entry.count
	}
	return &relayAudience{Revision: p.audienceRevision, Viewers: counts}
}

func NewPresenceTracker() *PresenceTracker {
	return &PresenceTracker{
		relayViewers: make(map[string]map[string]*presenceViewerCount),
		localViewers: make(map[string][]PresenceViewer),
		online:       make(map[string]int),
	}
}

// shareVia attaches the cluster whose shared hash this tracker mirrors into.
//
// Called once, from NewServer, before the listener exists. Not a constructor argument because the
// tracker is an injectable field on Config -- a test builds one and hands it in -- and requiring
// every such test to know about clustering would be a seam paid for by everybody to serve nobody.
func (p *PresenceTracker) shareVia(cluster *Cluster) { p.cluster = cluster }

// shared reports whether this tracker mirrors into a cluster.
func (p *PresenceTracker) shared() bool { return p.cluster.hasShared() }

// node is this node's id, and "" when there is no cluster.
func (p *PresenceTracker) node() string { return p.cluster.NodeID() }

// merged is the list a `presence` event carries: relay viewers first, then any daemon-local viewer
// the relay did not already authenticate.
//
// A relay entry shadows a local one for the same user rather than being listed twice, which is what
// makes `verified` a property of the *person* in this session rather than of one report about them.
//
// Callers hold the mutex.
func (p *PresenceTracker) merged(sessionID string) []PresenceViewer {
	relay := p.relayViewers[sessionID]
	viewers := make([]PresenceViewer, 0, len(relay)+len(p.localViewers[sessionID]))
	for userID, entry := range relay {
		viewers = append(viewers, PresenceViewer{
			UserID: userID, Name: entry.name, Verified: pointer(true),
			Avatar: optionalAvatar(entry.avatar),
		})
	}
	for _, local := range p.localViewers[sessionID] {
		if _, shadowed := relay[local.UserID]; shadowed {
			continue
		}
		viewers = append(viewers, PresenceViewer{UserID: local.UserID, Name: local.Name, Verified: pointer(false)})
	}
	sortViewers(viewers)
	return viewers
}

// AddRelayViewer counts one relay-authenticated connection into a session and returns the merged
// list.
//
// The shared write happens only on this node's 0 -> 1 transition for that user: a second tab is
// counted under the mutex and costs no round trip. The read that follows is the *same* round trip,
// because Apply returns the surviving state -- so a join is one Redis call, not the seven
// `presence-redis.ts` makes.
func (p *PresenceTracker) AddRelayViewer(sessionID string, viewer PresenceViewer) []PresenceViewer {
	defer p.cluster.lockSubject(sessionKey(sessionID))()
	p.mu.Lock()
	session, ok := p.relayViewers[sessionID]
	if !ok {
		session = make(map[string]*presenceViewerCount)
		p.relayViewers[sessionID] = session
	}
	entry, ok := session[viewer.UserID]
	if !ok {
		entry = &presenceViewerCount{}
		session[viewer.UserID] = entry
	}
	entry.count++
	entry.name = viewer.Name
	// Overwritten on every join rather than only on the first, for the same reason the name is: a
	// second tab opened after an upload carries the newer token, and the fresher read is the one
	// worth keeping.
	entry.avatar = ""
	if viewer.Avatar != nil {
		entry.avatar = *viewer.Avatar
	}
	first := entry.count == 1
	local := p.merged(sessionID)
	p.mu.Unlock()

	if !p.shared() {
		return local
	}
	var sets map[string]string
	var deletes []string
	if first {
		sets = map[string]string{relayViewerField(p.node(), viewer.UserID): viewer.Name}
	}
	// The avatar field is written on **every** join, not only the first, and that asymmetry with the
	// name is deliberate. `entry.avatar` above is refreshed by each join, so writing the shared field
	// only on the first would leave the cluster's copy fixed at whatever the *earliest* live socket
	// carried: a second tab opened after an upload would show the new picture to everyone on this
	// node and the old one to everyone on every other node, for as long as the first tab stayed
	// open. The name has the same shape and does not get the same treatment because a rename is
	// pushed by `registry.user.online` rather than inferred from a join.
	//
	// Deleted rather than skipped when there is no token, so a *removed* picture propagates too --
	// the field is what another node reads, and leaving it behind would resurrect the old face.
	if entry.avatar != "" {
		if sets == nil {
			sets = make(map[string]string, 1)
		}
		// A field of its own rather than a richer value on the name's field. The hash is shared
		// with every node in the cluster, including ones still running the previous build during a
		// rolling deploy, and relayViewerMember refuses a member whose kind it does not know -- so
		// an old node ignores this entirely, where a name field that had turned into JSON would be
		// rendered *as* somebody's display name.
		sets[relayViewerAvatarField(p.node(), viewer.UserID)] = entry.avatar
	} else {
		deletes = []string{relayViewerAvatarField(p.node(), viewer.UserID)}
	}
	fields, ok := p.cluster.apply(sessionKey(sessionID), sets, deletes)
	if !ok {
		return local
	}
	return mergeSharedViewers(fields)
}

// RemoveRelayViewer decrements one connection's hold and returns the merged list, together with
// whether this user still has a relay-authenticated connection in the session.
//
// The two answers come out of **one** lock acquisition, and that is the point rather than an
// optimisation. The daemon knows a relay viewer by one connection id per user
// (`relay:<machineId>:<userId>`), so "was that their last connection" decides whether the daemon's
// attachment is retired -- and released, along with any turn it was holding. Asking in a second
// call would let a fresh join land in the gap: the departing tab would then retire an attachment
// the new one had just established, and the person still watching would silently lose their turn.
// With a cluster, `stillWatching` becomes the **cluster-wide** answer rather than this node's. It
// has to: the failure the single lock acquisition prevents -- a departing tab retiring an
// attachment another tab still holds -- reappears one process boundary out the moment the other tab
// is on another node. See sharedStillWatching.
func (p *PresenceTracker) RemoveRelayViewer(sessionID, userID string) (viewers []PresenceViewer, stillWatching bool) {
	defer p.cluster.lockSubject(sessionKey(sessionID))()
	p.mu.Lock()
	session := p.relayViewers[sessionID]
	if entry, ok := session[userID]; ok {
		entry.count--
		if entry.count <= 0 {
			delete(session, userID)
		}
		if len(session) == 0 {
			delete(p.relayViewers, sessionID)
		}
	}
	_, heldHere := p.relayViewers[sessionID][userID]
	local := p.merged(sessionID)
	p.mu.Unlock()

	if !p.shared() {
		return local, heldHere
	}
	var deletes []string
	if !heldHere {
		// Both fields, always. The avatar field may not exist -- most people have no picture -- and
		// deleting an absent field is a no-op, which is cheaper than remembering per user whether
		// one was written and is one fewer thing to get wrong on the path that retires a viewer.
		deletes = []string{
			relayViewerField(p.node(), userID),
			relayViewerAvatarField(p.node(), userID),
		}
	}
	fields, ok := p.cluster.apply(sessionKey(sessionID), nil, deletes)
	if !ok {
		// This node's own answer, which during a Redis outage is single-node behaviour -- the same
		// degradation every other shared call takes. The specific cost, because it is worth naming:
		// if the same person is watching from another node this reports them gone, and the daemon
		// retires their attachment, taking a turn away from someone still typing. The alternative
		// is to report them present and leak an attachment on every departure for as long as Redis
		// is down, which blocks the machine for everyone rather than for one person. Neither is
		// good; this one is bounded by the outage and self-corrects on that user's next join.
		return local, heldHere
	}
	return mergeSharedViewers(fields), sharedStillWatching(fields, userID)
}

// SetLocalViewers replaces the daemon-local snapshot for a session and returns the merged list.
//
// The snapshot is published whole, under this node's own field: whichever node holds that machine's
// uplink is the only node that received it, and `uplink.presence` replaces rather than adds, so
// there is nothing to merge on the write side.
func (p *PresenceTracker) SetLocalViewers(sessionID string, viewers []PresenceViewer) []PresenceViewer {
	defer p.cluster.lockSubject(sessionKey(sessionID))()
	p.mu.Lock()
	if len(viewers) == 0 {
		delete(p.localViewers, sessionID)
	} else {
		snapshot := make([]PresenceViewer, len(viewers))
		copy(snapshot, viewers)
		p.localViewers[sessionID] = snapshot
	}
	local := p.merged(sessionID)
	p.mu.Unlock()

	if !p.shared() {
		return local
	}
	field := localViewerField(p.node())
	var sets map[string]string
	var deletes []string
	if len(viewers) == 0 {
		deletes = []string{field}
	} else {
		encoded, err := json.Marshal(viewers)
		if err != nil {
			// Unreachable for this type; a snapshot that cannot be encoded is dropped rather than
			// written half-formed, and this node's own answer still carries it.
			return local
		}
		sets = map[string]string{field: string(encoded)}
	}
	fields, ok := p.cluster.apply(sessionKey(sessionID), sets, deletes)
	if !ok {
		return local
	}
	return mergeSharedViewers(fields)
}

// ListViewers is the merged list without changing anything.
//
// With a cluster it is still one round trip -- Apply with no sets and no deletes reads the hash and
// renews this node's fields, which is exactly what a read on this path wants: the caller is
// emitting a `presence` event, so the session is demonstrably live and its keys should not be
// ageing out between heartbeats.
func (p *PresenceTracker) ListViewers(sessionID string) []PresenceViewer {
	p.mu.Lock()
	local := p.merged(sessionID)
	p.mu.Unlock()
	if !p.shared() {
		return local
	}
	fields, ok := p.cluster.apply(sessionKey(sessionID), nil, nil)
	if !ok {
		return local
	}
	return mergeSharedViewers(fields)
}

// StillWatching reports whether a *relay-authenticated* connection for this user remains in the
// session. A diagnostic and a test seam only -- the departure path gets the same answer out of
// RemoveRelayViewer's single lock acquisition, for the reason stated there.
func (p *PresenceTracker) StillWatching(sessionID, userID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, ok := p.relayViewers[sessionID][userID]
	return ok
}

// AddOnline counts one of a user's connections. Returns true on the transition that should be
// announced -- 0 -> 1 on this node alone, and 0 -> 1 across the cluster when one is configured.
//
// Two nodes each holding a tab therefore announce `registry.user.online` **once**, from whichever
// got there first. The second node's write finds a set of two and says nothing, which is what
// stops a client's online-user set from being told about the same arrival twice.
func (p *PresenceTracker) AddOnline(userID string) bool {
	defer p.cluster.lockSubject(onlineKey(userID))()
	p.mu.Lock()
	p.online[userID]++
	first := p.online[userID] == 1
	p.mu.Unlock()

	if !p.shared() || !first {
		return first
	}
	fields, ok := p.cluster.apply(onlineKey(userID), map[string]string{nodeField(p.node()): ""}, nil)
	if !ok {
		// Announce. A duplicate `registry.user.online` is idempotent on every client that
		// consumes it -- a set gains a member it already had -- while a swallowed one leaves a
		// connected person shown offline until they reconnect. Lose in the recoverable direction.
		return true
	}
	return len(fields) == 1
}

// RemoveOnline drops one of a user's connections. Returns true on the transition that should be
// announced: 1 -> 0 here, and 1 -> 0 across the cluster when one is configured.
func (p *PresenceTracker) RemoveOnline(userID string) bool {
	defer p.cluster.lockSubject(onlineKey(userID))()
	p.mu.Lock()
	current := p.online[userID]
	if current <= 1 {
		delete(p.online, userID)
	} else {
		p.online[userID] = current - 1
	}
	last := current == 1
	p.mu.Unlock()

	if !p.shared() || !last {
		return last
	}
	fields, ok := p.cluster.apply(onlineKey(userID), nil, []string{nodeField(p.node())})
	if !ok {
		// Announce, for the mirror of AddOnline's reason: an offline that is wrong is corrected by
		// the next event or the client's next snapshot, and one that never arrives leaves a ghost
		// in every client's online set for the life of the process.
		return true
	}
	return len(fields) == 0
}

// sharedState is everything this node believes it holds in the shared hashes, as the fields it
// would write to assert it.
//
// # A statement of truth, not a renewal
//
// The heartbeat re-*writes* these rather than only refreshing their deadlines, and the difference
// is what makes it self-healing. A refresh can only extend a field that exists, so a shared write
// that failed -- Redis restarting, a network blip, a timeout at exactly the moment a node's first
// uplink arrived -- would leave that node invisible in the shared set **forever**: the next
// connection for the same subject is not a 0 -> 1 transition, so nothing retries, and the node
// stays uncounted until every local connection for it has gone. Found by an independent review.
//
// Writing the full truth on every beat costs the same round trip and converges from any lost write,
// any lost eviction, and any interleaving that slipped past lockSubject. `HSET` is idempotent, so
// re-asserting a field that is already correct changes nothing but its deadline.
//
// Derived from the same maps the transitions are decided from, so a subject this node holds cannot
// be missing from it -- a second index would be a second place for the same fact to be wrong, which
// is the argument Hub.connectionsByUser makes for deriving from the rooms.
func (p *PresenceTracker) sharedState() map[string]map[string]string {
	p.mu.Lock()
	defer p.mu.Unlock()
	node := p.node()
	state := make(map[string]map[string]string, len(p.online)+len(p.relayViewers)+len(p.localViewers))
	for userID := range p.online {
		state[onlineKey(userID)] = map[string]string{nodeField(node): ""}
	}
	for sessionID, viewers := range p.relayViewers {
		fields := make(map[string]string, len(viewers))
		for userID, entry := range viewers {
			fields[relayViewerField(node, userID)] = entry.name
			// The avatar field belongs in "the full truth" as much as the name does, and leaving it
			// out was not merely incomplete -- the fields carry their own deadlines and this pass is
			// what renews them, so a token written once by AddRelayViewer would expire on the first
			// beat after it and every other node would silently fall back to that person's initials
			// while they were still watching. Omitted only for somebody with no picture, which is
			// the absence the reader is meant to see.
			if entry.avatar != "" {
				fields[relayViewerAvatarField(node, userID)] = entry.avatar
			}
		}
		state[sessionKey(sessionID)] = fields
	}
	for sessionID, snapshot := range p.localViewers {
		encoded, err := json.Marshal(snapshot)
		if err != nil {
			continue
		}
		fields, ok := state[sessionKey(sessionID)]
		if !ok {
			fields = make(map[string]string, 1)
			state[sessionKey(sessionID)] = fields
		}
		fields[localViewerField(node)] = string(encoded)
	}
	return state
}

// sortViewers orders a merged list by user id.
//
// The TypeScript tracker returns map-insertion order, which is stable there and is *not* stable in
// Go: ranging a map is deliberately randomised, so an unsorted list would make a client's viewer
// panel reshuffle on every event and would make every test that compares one flaky. Ordering is not
// part of the protocol -- `viewers` is a set -- so imposing one costs nothing and removes a
// difference between two runs of the same relay.
func sortViewers(viewers []PresenceViewer) {
	for i := 1; i < len(viewers); i++ {
		for j := i; j > 0 && viewers[j].UserID < viewers[j-1].UserID; j-- {
			viewers[j], viewers[j-1] = viewers[j-1], viewers[j]
		}
	}
}
