package relay

import "sync"

// Presence: who is watching a session, and who is online.
//
// A port of `packages/relay/src/presence.ts`'s InMemoryPresenceTracker, with the merge authority of
// spec 0c §1/§3: relay-side viewers are counted per connection and reported `verified: true`, while
// the daemon's own local snapshot merges in `verified: false` for anyone the relay did not
// authenticate.
//
// # What in-process costs, plainly
//
// `presence-redis.ts` is **not** ported and is out of this slice. What that costs is not subtle and
// is not "eventual consistency":
//
//  1. **Presence is per node.** Two relay processes behind a load balancer each report the viewers
//     *they* hold. A viewer attached through node A is invisible to a machine whose uplink landed
//     on node B, so the daemon's "is anyone watching?" test -- the one that decides whether an
//     unanswered permission prompt escalates out of band -- answers wrongly for exactly the
//     cross-node case. The Redis tracker exists to make that one shared count.
//  2. **`registry.user.online` is per node too.** A user with one tab on each node is announced
//     online twice and offline once per node, so a client that keeps a set of online users sees a
//     user go offline while they are still connected elsewhere.
//  3. **Nothing expires.** The Redis tracker gives every key a TTL and `touch` refreshes it, which
//     is what reclaims a viewer whose node crashed mid-session. Here a crash takes the whole map
//     with it, which is the *right* answer for a single node and no answer at all for two: a
//     surviving node has no record to expire. Touch is therefore a no-op here, exactly as it is in
//     the TypeScript memory tracker.
//
// So this is correct for one process and wrong for two, and the relay is already single-node for
// rooms (see the package doc's cross-node fan-out entry). Presence does not make that worse; it
// inherits it. A deployment that runs two of these must run the TypeScript relay's Redis presence,
// or accept the three costs above.

// presenceViewerCount is one relay viewer and how many of their connections hold the session.
//
// A count rather than a flag, because one person opening two tabs is the ordinary case and a
// per-socket departure must not retire a viewer another socket still holds.
type presenceViewerCount struct {
	name  string
	count int
}

// PresenceTracker is the in-process merge authority. Safe for concurrent use.
type PresenceTracker struct {
	mu sync.Mutex
	// relayViewers is sessionId -> userId -> counted viewer.
	relayViewers map[string]map[string]*presenceViewerCount
	// localViewers is sessionId -> the daemon's own last snapshot.
	localViewers map[string][]PresenceViewer
	// online is userId -> how many connections that user holds.
	online map[string]int
}

func NewPresenceTracker() *PresenceTracker {
	return &PresenceTracker{
		relayViewers: make(map[string]map[string]*presenceViewerCount),
		localViewers: make(map[string][]PresenceViewer),
		online:       make(map[string]int),
	}
}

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
		viewers = append(viewers, PresenceViewer{UserID: userID, Name: entry.name, Verified: pointer(true)})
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
func (p *PresenceTracker) AddRelayViewer(sessionID string, viewer PresenceViewer) []PresenceViewer {
	p.mu.Lock()
	defer p.mu.Unlock()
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
	return p.merged(sessionID)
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
func (p *PresenceTracker) RemoveRelayViewer(sessionID, userID string) (viewers []PresenceViewer, stillWatching bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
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
	_, stillWatching = p.relayViewers[sessionID][userID]
	return p.merged(sessionID), stillWatching
}

// SetLocalViewers replaces the daemon-local snapshot for a session and returns the merged list.
func (p *PresenceTracker) SetLocalViewers(sessionID string, viewers []PresenceViewer) []PresenceViewer {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(viewers) == 0 {
		delete(p.localViewers, sessionID)
	} else {
		snapshot := make([]PresenceViewer, len(viewers))
		copy(snapshot, viewers)
		p.localViewers[sessionID] = snapshot
	}
	return p.merged(sessionID)
}

// ListViewers is the merged list without changing anything.
func (p *PresenceTracker) ListViewers(sessionID string) []PresenceViewer {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.merged(sessionID)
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

// AddOnline counts one of a user's connections. Returns true on the 0 -> 1 transition.
func (p *PresenceTracker) AddOnline(userID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.online[userID]++
	return p.online[userID] == 1
}

// RemoveOnline drops one of a user's connections. Returns true on the 1 -> 0 transition.
func (p *PresenceTracker) RemoveOnline(userID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	current := p.online[userID]
	if current <= 1 {
		delete(p.online, userID)
		return current == 1
	}
	p.online[userID] = current - 1
	return false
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
