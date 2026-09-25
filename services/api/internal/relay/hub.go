package relay

import (
	"strings"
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
	// tickets is a sequence handed out under mu. An attachment join takes one *before* its
	// authorizing read and a re-check takes one before its own, so the two can be ordered by when
	// their verdicts were formed rather than by when they were applied. See leaveAttachment.
	tickets uint64
}

// attachment is one `session:` or `machine:` room a connection holds: the machine the join was
// authorized against, and the ticket taken before that authorization was read.
type attachment struct {
	machineID string
	ticket    uint64
}

// ticket hands out the next number in the hub's sequence.
func (h *Hub) ticket() uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.tickets++
	return h.tickets
}

func NewHub() *Hub { return &Hub{rooms: make(map[string]map[*Conn]struct{})} }

// join puts a connection in a room. Idempotent: a retried `session.join` is the ordinary case
// (an attach retry loop), and a set makes the retry free rather than double-counted.
func (h *Hub) join(conn *Conn, room string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.joinLocked(conn, room)
}

// joinLocked is join's body, so the visibility resync can take the lock once for a whole diff
// rather than once per room. Reports whether it added anything.
//
// A connection the hub has already removed is **never** re-joined. That is not defensive: the
// visibility sweep joins from its own goroutine, after two database reads, and a teardown that
// completed in between would otherwise be undone -- leaving a dead connection in a room forever,
// because the teardown runs once and the sweep only ever finds connections through `user:<id>`,
// which the teardown cleared. The check and the removal are both under this mutex, so exactly one
// of them wins. Found by an independent review.
func (h *Hub) joinLocked(conn *Conn, room string) bool {
	if conn.removedFromHub {
		return false
	}
	if _, already := conn.rooms[room]; already {
		return false
	}
	conn.rooms[room] = struct{}{}
	members, ok := h.rooms[room]
	if !ok {
		members = make(map[*Conn]struct{})
		h.rooms[room] = members
	}
	members[conn] = struct{}{}
	return true
}

func (h *Hub) leave(conn *Conn, room string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.leaveLocked(conn, room)
}

// joinAttachment is join for a `session:` or `machine:` room, recording the machine the join was
// authorized against and the ticket its caller took before reading that authorization. A retried
// join overwrites the record with the one the retry resolved.
func (h *Hub) joinAttachment(conn *Conn, room, machineID string, ticket uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if conn.removedFromHub {
		return
	}
	h.joinLocked(conn, room)
	if conn.attachments == nil {
		conn.attachments = make(map[string]attachment)
	}
	conn.attachments[room] = attachment{machineID: machineID, ticket: ticket}
}

// attachedTo reports the machine a held attachment room was authorized against, or false when
// the connection does not hold it. The forwarding path's authorization check for a client frame.
func (h *Hub) attachedTo(conn *Conn, room string) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := conn.rooms[room]; !ok {
		return "", false
	}
	held, ok := conn.attachments[room]
	return held.machineID, ok
}

// attachmentsOf snapshots a connection's attachment rooms. A copy, for membersIn's reason: the
// caller reads the store with the lock released.
func (h *Hub) attachmentsOf(conn *Conn) map[string]attachment {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(conn.attachments) == 0 {
		return nil
	}
	snapshot := make(map[string]attachment, len(conn.attachments))
	for room, held := range conn.attachments {
		snapshot[room] = held
	}
	return snapshot
}

// leaveAttachment drops an attachment room that the re-check found no longer granted -- but only if
// the join holding it formed its verdict **before** the re-check formed its own.
//
// `cutoff` is the ticket the re-check took before its reads. A join whose ticket is newer read the
// store after that, so its verdict is the fresher one and a stale "no" must not undo it: that is a
// `session.join` after a re-grant. A join whose ticket is older is judged by the re-check, even when
// it was *applied* after the re-check's snapshot -- an attach retry that read the store before a
// revocation and joined after it is exactly what the re-check exists to catch. Comparing by when a
// join was applied, rather than by when it read, would let that one through.
func (h *Hub) leaveAttachment(conn *Conn, room, machineID string, cutoff uint64) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if held, ok := conn.attachments[room]; !ok || held.machineID != machineID || held.ticket >= cutoff {
		return false
	}
	h.leaveLocked(conn, room)
	return true
}

// emitScoped is emit for one attachment room, delivering only to the connections that joined it
// against machineID.
//
// A `session:<id>` room is addressed by a session id, and a session id outlives nothing: once its
// row is removed any machine may claim it, and a connection that joined under the old owner is still
// in the room until something takes it out. Checking the membership's *machine* at the moment of
// delivery is what makes that irrelevant -- the room's name says which session, the attachment says
// whose, and only a match is delivered. One map read per member, under the lock emit already takes.
func (h *Hub) emitScoped(payload []byte, room, machineID string) int {
	if payload == nil {
		return 0
	}
	h.mu.Lock()
	targets := make([]*Conn, 0, len(h.rooms[room]))
	for conn := range h.rooms[room] {
		if held, ok := conn.attachments[room]; ok && held.machineID == machineID {
			targets = append(targets, conn)
		}
	}
	h.mu.Unlock()
	for _, conn := range targets {
		conn.send(payload)
	}
	return len(targets)
}

func (h *Hub) leaveLocked(conn *Conn, room string) {
	delete(conn.rooms, room)
	delete(conn.attachments, room)
	members, ok := h.rooms[room]
	if !ok {
		return
	}
	delete(members, conn)
	// An empty room is deleted rather than kept: room names are attacker-influenced (a
	// `session.join` names an id), so a map that only ever grows is a slow leak keyed by
	// strings a peer chose.
	//
	// The cost is that "this room is empty" and "this room was never joined" are the same state
	// here, which issue #216 named as what makes a lost targeted delivery invisible. Kept anyway,
	// because the alternative trades one silent drop for an unbounded map keyed by peer-chosen
	// strings. The distinction is instead made *exactly*, at emit time: emit reports how many
	// connections it reached, and Server.fanoutTargeted counts a targeted payload that reached
	// nobody. A count at the point of delivery answers the question this map cannot.
	if len(members) == 0 {
		delete(h.rooms, room)
	}
}

// remove takes a connection out of every room it holds, and marks it so nothing puts it back.
//
// Called from the read loop's deferred teardown and from detach, in that order and idempotently.
func (h *Hub) remove(conn *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(conn)
}

func (h *Hub) removeLocked(conn *Conn) {
	for room := range conn.rooms {
		h.leaveLocked(conn, room)
	}
	conn.removedFromHub = true
}

// removeAndReport is remove, plus the ids of the rooms it dropped under one prefix, in **one**
// lock acquisition.
//
// The two have to be atomic together. detach announces a user's departure to the workspaces that
// connection was in, and reading them and then removing would leave a window in which the
// visibility sweep takes a workspace away between the two -- so the departure would be announced
// to a room the relay had just decided this user may not see. The window is small and the leak is
// small; taking one lock instead of two removes it entirely, which is cheaper than reasoning about
// how small.
func (h *Hub) removeAndReport(conn *Conn, prefix string) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	ids := make([]string, 0, len(conn.rooms))
	for room := range conn.rooms {
		if id, ok := strings.CutPrefix(room, prefix); ok && id != "" {
			ids = append(ids, id)
		}
	}
	h.removeLocked(conn)
	return ids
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
//
// # The return value: how many connections this reached
//
// Nearly every caller ignores it, and that is correct -- a registry broadcast into a room nobody
// is watching is the ordinary state of a relay, not an event. It exists for the one caller that
// needs the opposite reading: Server.fanoutTargeted, where a payload addressed at *one* named
// recipient reaching zero of them is a lost delivery (issue #216). leaveLocked deletes an empty
// room, so the hub cannot distinguish "empty" from "never joined" after the fact; this count makes
// the distinction at the only moment it is exact.
func (h *Hub) emit(payload []byte, rooms ...string) int {
	if payload == nil || len(rooms) == 0 {
		return 0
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
	return len(targets)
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

// connectionsByUser snapshots every user socket this node holds, grouped by the user it belongs
// to.
//
// Derived from the `user:<id>` rooms rather than from a second index, and that is the point: those
// rooms are joined once per user socket at the handshake (Server.serve) and dropped by the read
// loop's teardown, so they already *are* the set of connected users. A parallel map would be a
// second place for the same fact to be wrong.
//
// One map iteration under the membership lock and no I/O, like membersIn -- the caller then reads
// the database and writes to the connections with the lock released. The snapshot may be stale the
// instant it returns, which is exactly right for a sweep: a connection that has gone is being torn
// down anyway, and one that arrives afterwards derived its rooms from a read *newer* than this
// sweep's.
func (h *Hub) connectionsByUser() map[string][]*Conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	byUser := make(map[string][]*Conn)
	for room, members := range h.rooms {
		userID, ok := strings.CutPrefix(room, userRoomPrefix)
		if !ok || userID == "" || len(members) == 0 {
			continue
		}
		conns := make([]*Conn, 0, len(members))
		for conn := range members {
			conns = append(conns, conn)
		}
		byUser[userID] = conns
	}
	return byUser
}

// resyncRooms brings the rooms one connection holds *under a single prefix* in line with `desired`,
// and reports what it changed.
//
// # One prefix per call, because one prefix is one authority
//
// `ws:` comes from ListWorkspacesForUser and `share:` from ListSharedMachinesForUser, and each is
// the whole truth about its own prefix and says nothing about the other's. Reconciling both against
// a combined set would mean a failure to read either one could only be handled by skipping both --
// see VisibilityWatcher.sweepUser, where the asymmetry this enables is argued.
//
// `session:` and `machine:` are never passed here, and must not be: those are joined by an explicit
// `room` request that ran its own EffectiveRole check, and a membership resync that tore down a
// live attachment would disconnect a viewer whose entitlement it never examined. Same rule as
// `registry-rooms.ts`'s VISIBILITY_PREFIXES. `user:<id>` is identity rather than visibility and is
// likewise out. Attachments are re-checked separately, against the lattice itself, by
// Server.recheckAttachments.
//
// # Leaves before joins
//
// A removal is a privacy fix and an addition is a convenience, so if anything goes wrong between
// the two -- the process dies, this goroutine is descheduled for a long time -- the connection is
// left *narrower* than intended rather than wider. Free to arrange, so it is arranged.
func (h *Hub) resyncRooms(conn *Conn, prefix string, desired map[string]struct{}) (left, joined int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	// Deleting from a map while ranging it is defined behaviour in Go: an entry removed before it
	// is reached is simply not produced.
	for room := range conn.rooms {
		if !strings.HasPrefix(room, prefix) {
			continue
		}
		if _, want := desired[room]; want {
			continue
		}
		h.leaveLocked(conn, room)
		left++
	}
	for room := range desired {
		if h.joinLocked(conn, room) {
			joined++
		}
	}
	return left, joined
}

// idsWithPrefix lists the ids of the rooms one connection holds under a prefix, with the prefix
// stripped. A diagnostic and a test seam; the teardown path uses removeAndReport instead, because
// there the read and the removal must not be two lock acquisitions.
func (h *Hub) idsWithPrefix(conn *Conn, prefix string) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	ids := make([]string, 0, len(conn.rooms))
	for room := range conn.rooms {
		if id, ok := strings.CutPrefix(room, prefix); ok && id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}
