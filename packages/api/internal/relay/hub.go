package relay

import (
	"sync"
)

// Hub is the room registry and the fan-out. One per process.
//
// # Rooms are the authorization scope
//
// Not a routing convenience: a connection is in `session:<id>` **because** the lattice said it
// may be, and a frame is delivered to that room because of nothing else. The six room names of
// protocol doc §8 are the whole namespace, and this slice populates three of them --
// `user:<id>`, `machine:<id>`, `session:<id>` -- plus `uplink:<id>` for a machine principal.
// `ws:<id>` and `share:<id>` are registry *visibility* rooms and are not joined here, because
// nothing in this slice emits a registry event to address to them.
//
// # One mutex, and why that is not the wall
//
// Every operation here is a map lookup under a single mutex, held for the length of the
// lookup and never across a network write: Emit collects its targets under the lock, releases
// it, and only then hands bytes to each connection's queue. A goroutine blocked on a slow
// peer therefore cannot stall the room. The lock is the *membership* lock, not a delivery
// lock.
//
// The thing this does not fix is §9's first row: an unscoped broadcast is algorithmic and Go
// inherits it. Nothing here broadcasts to every connection -- there is no `clients` room --
// which is the shape §8.2 asked for, arrived at by not having the wide room in the first
// place.
type Hub struct {
	mu    sync.Mutex
	rooms map[string]map[*Conn]struct{}
}

func NewHub() *Hub { return &Hub{rooms: make(map[string]map[*Conn]struct{})} }

// join puts a connection in a room. Idempotent: a retried `session.join` is the ordinary case
// (an attach retry loop), and a set makes the retry free rather than double-counted.
func (h *Hub) join(conn *Conn, room string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, already := conn.rooms[room]; already {
		return
	}
	conn.rooms[room] = struct{}{}
	members, ok := h.rooms[room]
	if !ok {
		members = make(map[*Conn]struct{})
		h.rooms[room] = members
	}
	members[conn] = struct{}{}
}

func (h *Hub) leave(conn *Conn, room string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.leaveLocked(conn, room)
}

func (h *Hub) leaveLocked(conn *Conn, room string) {
	delete(conn.rooms, room)
	members, ok := h.rooms[room]
	if !ok {
		return
	}
	delete(members, conn)
	// An empty room is deleted rather than kept: room names are attacker-influenced (a
	// `session.join` names an id), so a map that only ever grows is a slow leak keyed by
	// strings a peer chose.
	if len(members) == 0 {
		delete(h.rooms, room)
	}
}

// remove takes a connection out of every room it holds. Called once, from the read loop's
// deferred teardown.
func (h *Hub) remove(conn *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for room := range conn.rooms {
		h.leaveLocked(conn, room)
	}
}

// in reports whether a connection holds a room. This is the authorization check on the
// forwarding path: a `frame` is forwarded **only if** its sender is in the room its scope
// names.
func (h *Hub) in(conn *Conn, room string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, ok := conn.rooms[room]
	return ok
}

// emit delivers one already-serialized payload to the union of the named rooms.
//
// Serialized once by the caller, not once per recipient -- the same reason `live-ws.ts`
// encodes before its loop. A nil payload is dropped: it is what the encoder returns for
// something this package could not marshal, and a room full of empty text messages is a worse
// answer than silence.
//
// The union is taken with a set, because a machine-scoped frame addressed to both
// `machine:<id>` and a targeted user room would otherwise arrive twice on a connection that
// holds both.
func (h *Hub) emit(payload []byte, rooms ...string) {
	if payload == nil || len(rooms) == 0 {
		return
	}
	h.mu.Lock()
	targets := make(map[*Conn]struct{})
	for _, room := range rooms {
		for conn := range h.rooms[room] {
			targets[conn] = struct{}{}
		}
	}
	h.mu.Unlock()

	for conn := range targets {
		conn.send(payload)
	}
}

// membersIn snapshots the connections holding a room.
//
// A copy, taken under the lock and returned by value, because the caller -- the revocation
// sweep -- reads each connection's principal and then writes to it, and neither may happen with
// the membership lock held: the lock is the *membership* lock, and Emit's comment explains why
// it is never held across a write to a peer.
//
// The snapshot may go stale the instant it is returned, and that is exactly right for the sweep:
// a connection that leaves in the meantime is being torn down anyway, and one that arrives
// afterwards authenticated against a floor that already includes the bump -- so it was admitted
// on a token this revocation does not reach.
func (h *Hub) membersIn(room string) []*Conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	members := h.rooms[room]
	if len(members) == 0 {
		return nil
	}
	snapshot := make([]*Conn, 0, len(members))
	for conn := range members {
		snapshot = append(snapshot, conn)
	}
	return snapshot
}

// membersOf is a test seam and a diagnostic: how many connections hold a room.
func (h *Hub) membersOf(room string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.rooms[room])
}
