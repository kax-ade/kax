package relay

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"time"
)

// Route authorization for a machine's frames: which sessions it may address, and which users it may
// address directly. Server.onMachineFrame says why each rule exists; this file is how each is made
// cheap enough to sit on the fan-out path.
//
// # Why a per-connection cache, and not a store read per frame
//
// A machine's frames are the relay's hottest path -- docs/perf/relay-fanout.md measures tens of
// microseconds of CPU per inbound frame, all of it serialization and fan-out -- and a store read is
// a network round trip. So each machine connection remembers the verdicts it has already been given.
// It needs no lock: connState is owned by the connection's read loop, which is the only goroutine
// that routes that connection's frames.
//
// # What each verdict is worth, and so how long it is kept
//
//   - **Session ownership** is immutable while the session row exists (`UpsertSession` refuses a
//     reparent). A yes is recorded without a read when this connection's own upsert writes the row
//     (upsertOwnSession), forgotten when this connection removes the session, and otherwise kept for
//     sessionOwnedTTL. A stale yes after some *other* uplink freed the id reaches nobody through the
//     room: delivery into a `session:` room is scoped to the machine each viewer joined against
//     (Hub.emitScoped). It could still name the session in a targeted frame, which is what the
//     expiry bounds.
//   - **A recipient's entitlement** is a lattice verdict and can be withdrawn at any time. A yes is
//     dropped as soon as this node hears of a narrowing *for that user* (Server.userEpoch: an org
//     membership change, a share change or revocation, or a resync that left one of their rooms),
//     and it expires after the visibility sweep's interval regardless. That is the same bound a lost
//     bus message has everywhere else, and the bound a revocation served by another node has here.
//   - **Every no is short-lived.** A session that does not exist *yet* is the ordinary state at the
//     instant a daemon starts one, and a store that could not be read is not evidence of anything.
//
// # What a miss costs, and who controls it
//
// The keys are chosen by the sender, and a reader of a machine can make its daemon name arbitrary
// session ids (an "unknown session" refusal names whatever it was asked about). So misses draw on a
// per-connection budget, one for sessions and one for recipients, so that neither can starve the
// other. A miss with no budget left is refused without a read and without being cached, so an
// honest id that arrives during a flood is read on its next frame rather than remembered as a no.
// A full cache sheds its negative entries before any positive one.
//
// # A read failure denies, and that loses a frame
//
// That is the opposite of the visibility sweep's posture, deliberately: the sweep decides whether to
// *take away* a room a user already holds, where a false denial blinds a legitimate viewer; this
// decides whether to *deliver* one frame, where a false grant is the defect this file exists to
// close. The cost is real and is stated rather than argued away: a targeted reply -- an RPC answer,
// a WebRTC answer -- is sent once, so a database that cannot answer loses it. That is bounded by
// failedTTL for a failure and by routeReadTimeout for how long the read loop waits, and a relay whose
// database is down is already refusing every `room` request.

const (
	// sessionOwnedTTL backstops a positive session-ownership verdict. It is never needed on the
	// connection that removes a session (that forgets it), and bounds the one case that connection
	// cannot see: the same machine removing the session through another uplink, after which another
	// machine claims the id. Delivery into the session's room is scoped regardless; this bounds how
	// long a *targeted* frame, which no room scoping filters, could still name it.
	sessionOwnedTTL = 10 * time.Minute
	// recipientTTL bounds how long a targeted delivery can outlive a revoked grant this node was not
	// told about. Matches DefaultVisibilityInterval, which bounds the same staleness for rooms.
	recipientTTL = DefaultVisibilityInterval
	// deniedTTL is how long a no is remembered, and failedTTL how long a read that failed is.
	deniedTTL = 2 * time.Second
	failedTTL = time.Second
	// verdictCacheLimit bounds one connection's cache. See verdictCache.store.
	verdictCacheLimit = 4096
	// routeReadTimeout bounds the one store read a miss costs. The read loop waits for it, so this
	// is how long one miss can hold up everything else this machine has sent.
	routeReadTimeout = 500 * time.Millisecond
	// missRate and missBurst are each miss budget: reads per second, and how many may be spent at
	// once. The burst covers a daemon naming every session it has at connect.
	missRate  = 20.0
	missBurst = 256.0
	// routeWarnEvery rate-limits the one warning a connection logs for failed reads.
	routeWarnEvery = 10 * time.Second
)

// sessionVerdict is what the store said about a session a machine named.
type sessionVerdict uint8

const (
	// sessionUnknown is "could not tell": the read failed, or the miss budget was spent.
	sessionUnknown sessionVerdict = iota
	// sessionOwned is a row that names this machine.
	sessionOwned
	// sessionAbsent is no row at all. Nobody else owns it, so it is allowed; see onMachineFrame.
	sessionAbsent
	// sessionForeign is a row that names a different machine. Always refused.
	sessionForeign
)

// machineState is a machine connection's routing cache.
type machineState struct {
	sessions      verdictCache
	readers       verdictCache
	sessionMisses missBudget
	readerMisses  missBudget
	warnedAt      time.Time
}

// missBudget is a token bucket over store reads.
type missBudget struct {
	tokens float64
	at     time.Time
}

// spend takes one read from the budget, or reports that none is left.
func (b *missBudget) spend(now time.Time) bool {
	if b.at.IsZero() {
		b.tokens = missBurst
	} else {
		b.tokens += now.Sub(b.at).Seconds() * missRate
		if b.tokens > missBurst {
			b.tokens = missBurst
		}
	}
	b.at = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// shouldWarn reports whether a failed read may be logged at warning level now.
func (m *machineState) shouldWarn(now time.Time) bool {
	if now.Sub(m.warnedAt) < routeWarnEvery {
		return false
	}
	m.warnedAt = now
	return true
}

type verdict struct {
	state uint8
	// positive entries survive a full cache; see store.
	positive bool
	epoch    uint64
	// expires is the zero time for a verdict that does not expire.
	expires time.Time
}

// verdictCache is a small TTL map. Not safe for concurrent use; see the file header.
type verdictCache struct {
	entries map[string]verdict
}

// lookup returns a cached state that has neither expired nor been superseded by a newer epoch.
func (c *verdictCache) lookup(key string, epoch uint64, now time.Time) (uint8, bool) {
	entry, found := c.entries[key]
	if !found || entry.epoch != epoch || (!entry.expires.IsZero() && now.After(entry.expires)) {
		return 0, false
	}
	return entry.state, true
}

// store records one verdict. A ttl of zero never expires.
//
// Keys are peer-influenced, so the map is bounded: when full it sheds every negative entry first,
// and is emptied outright only if the positive ones alone fill it -- which an honest daemon, with a
// handful of sessions and readers, never gets near.
func (c *verdictCache) store(key string, state uint8, positive bool, epoch uint64, ttl time.Duration, now time.Time) {
	if c.entries == nil {
		c.entries = make(map[string]verdict)
	}
	if len(c.entries) >= verdictCacheLimit {
		for k, entry := range c.entries {
			if !entry.positive {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= verdictCacheLimit {
			c.entries = make(map[string]verdict)
		}
	}
	entry := verdict{state: state, positive: positive, epoch: epoch}
	if ttl > 0 {
		entry.expires = now.Add(ttl)
	}
	c.entries[key] = entry
}

func (c *verdictCache) forget(key string) { delete(c.entries, key) }

// userEpochs is a striped monotonic generation table for entitlement narrowings on this node.
// Striping across 256 fixed atomic counters avoids unbounded user-id map growth (and any eviction
// reuse hazard) while cutting cross-user false cache invalidations by 256x vs a single counter.
type userEpochs struct {
	stripes [256]atomic.Uint64
}

func userEpochStripe(userID string) uint8 {
	var h uint32 = 2166136261
	for i := 0; i < len(userID); i++ {
		h ^= uint32(userID[i])
		h *= 16777619
	}
	return uint8(h ^ (h >> 8) ^ (h >> 16) ^ (h >> 24))
}

func (e *userEpochs) load(userID string) uint64 {
	return e.stripes[userEpochStripe(userID)].Load()
}

func (e *userEpochs) bump(userID string) {
	e.stripes[userEpochStripe(userID)].Add(1)
}

// entitlementsMayHaveNarrowed voids every cached recipient verdict about these users on this node.
// Cheap -- an atomic add each, and each cache re-reads lazily -- so it is called on anything that
// *might* narrow, without working out whether it did.
func (s *Server) entitlementsMayHaveNarrowed(userIDs ...string) {
	for _, userID := range userIDs {
		if userID != "" {
			s.routeEpochs.bump(userID)
		}
	}
}

// sessionVerdictFor reports what this machine may do with a session it named.
func (s *Server) sessionVerdictFor(ctx context.Context, conn *Conn, state *machineState, sessionID string) sessionVerdict {
	now := time.Now()
	// Session ownership is not a lattice verdict, so no epoch applies to it.
	if cached, found := state.sessions.lookup(sessionID, 0, now); found {
		return sessionVerdict(cached)
	}
	if !state.sessionMisses.spend(now) {
		return sessionUnknown
	}
	readCtx, cancel := context.WithTimeout(ctx, routeReadTimeout)
	session, err := s.store.FindSession(readCtx, sessionID)
	cancel()
	switch {
	case errors.Is(err, ErrNotFound):
		state.sessions.store(sessionID, uint8(sessionAbsent), false, 0, deniedTTL, now)
		return sessionAbsent
	case err != nil:
		if state.shouldWarn(now) {
			s.log.Warn("relay: could not read a session to route a machine's frame; dropping it",
				"machine", conn.principal.ID, "session", sessionID, "error", err)
		}
		state.sessions.store(sessionID, uint8(sessionUnknown), false, 0, failedTTL, now)
		return sessionUnknown
	case session.MachineID == conn.principal.ID:
		state.sessions.store(sessionID, uint8(sessionOwned), true, 0, sessionOwnedTTL, now)
		return sessionOwned
	default:
		s.log.Debug("relay: dropping a machine frame addressed to another machine's session",
			"machine", conn.principal.ID, "session", sessionID)
		state.sessions.store(sessionID, uint8(sessionForeign), false, 0, deniedTTL, now)
		return sessionForeign
	}
}

// machineMayReach reports whether this machine may address userID directly, which is whether that
// user may read the machine at all.
func (s *Server) machineMayReach(ctx context.Context, conn *Conn, state *machineState, userID string) bool {
	now := time.Now()
	epoch := s.routeEpochs.load(userID)
	if cached, found := state.readers.lookup(userID, epoch, now); found {
		return cached == 1
	}
	if !state.readerMisses.spend(now) {
		return false
	}
	readCtx, cancel := context.WithTimeout(ctx, routeReadTimeout)
	role, err := EffectiveRole(readCtx, s.store, userID, RoleScope{MachineID: conn.principal.ID})
	cancel()
	if err != nil {
		if state.shouldWarn(now) {
			s.log.Warn("relay: could not resolve a targeted recipient's role; dropping the delivery",
				"machine", conn.principal.ID, "user", userID, "error", err)
		}
		state.readers.store(userID, 0, false, epoch, failedTTL, now)
		return false
	}
	if !CanRead(role) {
		s.log.Debug("relay: dropping a targeted delivery to a user who cannot read the machine",
			"machine", conn.principal.ID, "user", userID)
		state.readers.store(userID, 0, false, epoch, deniedTTL, now)
		return false
	}
	state.readers.store(userID, 1, true, epoch, recipientTTL, now)
	return true
}

// recheckAttachments re-asks the lattice about every `session:` and `machine:` room a user's
// connections hold, and leaves the ones it no longer grants.
//
// # Why the visibility resync is where this belongs
//
// Those rooms are joined by an explicit `room` request that ran EffectiveRole, and nothing asked
// again afterwards: `resyncRooms` must not touch them (it has no verdict about them), and the
// `share.revoked` arm of DeliverOrg only re-derives visibility rooms. So a viewer attached before a
// revocation kept both directions of the frame path. This runs on every path that applies a
// revocation -- the org bus's resync, the relay's own share routes (through emitToUplink), and the
// periodic sweep.
//
// One lattice resolution per distinct machine, not per room: a user attached to five sessions on one
// host is one question. Whether a session still runs on the machine its viewer joined against is not
// asked here: delivery into the room checks that on every frame (Hub.emitScoped), so a room whose
// session has moved on is inert without a read.
//
// # Failures, and the whole pass's budget
//
// A read failure keeps the room, for the sweep's reason (visibility.go's header): an unreachable
// database is not a revocation, and the next sweep asks again. The pass has **one** deadline, and
// its first failure ends the reading -- every room not yet judged is kept -- so a slow database costs
// this user's stripe one budget rather than one per machine.
//
// # The viewer goes with the room (issue #870)
//
// A `session:` room left here also retires the relay viewer its join registered: the roster entry
// goes, the session's `presence` is re-sent without them, and the machine is told `viewer.left` once
// the user's last connection to that session is gone -- so a revoked user stops appearing as a
// `verified` watcher and the daemon releases whatever turn their attachment held. See evictViewer.
//
// It does not tell the client. That matches how a visibility room is left (silently; the client
// learns of the revocation from the org and registry events it already receives).
func (s *Server) recheckAttachments(ctx context.Context, userID string, conns []*Conn) (left int, failed error) {
	// Taken before any read: a join stamped after this formed its verdict after ours did.
	cutoff := s.hub.ticket()
	passCtx, cancel := context.WithTimeout(ctx, visibilityUserBudget)
	defer cancel()
	readable := make(map[string]bool)

	for _, conn := range conns {
		for room, held := range s.hub.attachmentsOf(conn) {
			ok, known := readable[held.machineID]
			if !known {
				if failed != nil {
					continue
				}
				role, err := EffectiveRole(passCtx, s.store, userID, RoleScope{MachineID: held.machineID})
				if err != nil {
					failed = err
					continue
				}
				ok = CanRead(role)
				readable[held.machineID] = ok
			}
			if ok {
				continue
			}
			if s.hub.leaveAttachment(conn, room, held.machineID, cutoff) {
				left++
				s.log.Info("relay: leaving an attachment the lattice no longer grants",
					"user", userID, "machine", held.machineID, "room", room, "connection", conn.id)
				if sessionID, isSession := strings.CutPrefix(room, "session:"); isSession {
					s.evictViewer(conn, sessionID, held.machineID)
				}
			}
		}
	}
	return left, failed
}

// evictViewer retires the relay viewer one connection registered for a session whose room the
// attachment re-check has just left (issue #870).
//
// The entry is taken only when it still names the machine the room was left for **and** the
// connection is not back in the room: a `session.join` that re-authorized the room after the
// re-check's verdict joins the hub before it touches `joined`, so seeing the room held here means
// that join owns the entry now and must keep its viewer. Whoever deletes the entry retires it, so
// the read loop's own leave or teardown cannot retire it a second time.
func (s *Server) evictViewer(conn *Conn, sessionID, machineID string) {
	state := conn.viewer.Load()
	if state == nil {
		return
	}
	state.joinedMu.Lock()
	defer state.joinedMu.Unlock()
	held, ok := state.joined[sessionID]
	if ok && held == machineID && !s.hub.in(conn, "session:"+sessionID) {
		delete(state.joined, sessionID)
		// Under the lock, for the join's reason: see onRoom's session-join bookkeeping.
		s.retireRelayViewer(sessionID, conn.principal.ID, machineID)
	}
}
