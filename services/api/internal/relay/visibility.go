package relay

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"
)

// The other half of registry_rooms.go: keeping a socket's visibility rooms *true* for as long as it
// is open.
//
// # The gap this closes, and why it is a privacy failure rather than staleness
//
// `readVisibility` runs once, in the handshake, and the rooms it yields are joined synchronously
// with the connection's admission. That is the right place to derive them and the wrong place to
// derive them *only*. Membership is mutated by REST routes this binary does not serve, so a user
// removed from a workspace keeps holding `ws:<id>` -- and keeps receiving every
// `registry.machine.online`, `registry.machine.offline` and `registry.session.upsert` addressed to
// it, carrying machine ids, machine names, `lastSeenAt` and session ids -- until they happen to
// reconnect. §4.3 already measured what "happens to reconnect" means for a long-lived socket:
// never. The room is not showing them stale data; it is showing them data they are no longer
// entitled to.
//
// # Why a poll and not an event
//
// `live-core.ts` re-derives from an in-process `org` event that its own REST handlers emit. That
// signal is an EventEmitter inside one Node process: there is no wire form, nothing writes it to a
// table, and this binary serves none of the routes that raise it. The other stream that *does*
// cross the boundary is `cadre-api`'s lifecycle outbox, which revocation.go already consumes -- but
// it carries `authorization.epoch.bumped` and tombstones, not workspace membership, and extending
// another service's outbox is not this change's to do.
//
// What is left is to ask. The question is cheap in exactly the way `GET /machines` is not: two
// lookups per connected user, both indexed by `userId`, both returning O(this user's memberships)
// rows, independent of how many machines the deployment has. The epoch floor already establishes
// per-connection database work at connect as the shape here; this is the same work on a timer.
//
// # Cadence
//
// A fixed interval, DefaultVisibilityInterval, configurable per deployment. The trade is revocation
// latency against query load and it is arithmetic: with N users connected to this node the sweep
// costs 2N indexed lookups per interval, so 30 seconds and a thousand connected users is ~67
// lookups a second, issued one at a time rather than as a burst (see Sweep). Halving the interval
// doubles that and halves the exposure window; the default is chosen so a removal is enforced in
// well under a minute on a deployment that is not thinking about it, and the variable exists for
// one that is.
//
// Nothing here is a *token* check, so the floor's latency is unaffected: a revoked principal is
// still refused at the next handshake by auth.LifecycleFloor and still has its live sockets dropped
// by the revocation watcher, both without waiting for this.
//
// Two bounds the interval does **not** give, stated because an operator reading only the variable
// name would assume both:
//
//   - The exposure window is the interval *plus one sweep*, not the interval. A sweep is serial, so
//     a user late in the map waits for everybody before them; with healthy index lookups that is
//     microseconds each and invisible, and with a database slow enough for it to matter the sweep
//     is already reporting `visibility: "stale"` at `/health`. The ticker coalesces rather than
//     queues (see Run), so an overrunning sweep falls behind by one interval instead of stacking.
//   - A room left is not an event un-sent. Hub.emit collects its targets under the membership lock
//     and writes after releasing it, so a registry event already in flight can still reach a socket
//     the sweep removes a microsecond later. That is a property of the hub rather than of this file
//     -- the alternative is holding the membership lock across network writes, which hub.go rejects
//     at length -- and it bounds the leak at whatever was in flight, against an exposure that was
//     previously unbounded.
//
// # Change detection: re-derive and diff, with no pre-check
//
// The obvious optimisation is a cheaper probe -- a version counter, a `max(updatedAt)` over the
// user's rows -- run first, with the two lookups issued only when it moves. It is not here, and
// the reason is that it would not be cheaper. On the common no-change path it replaces two
// index-only lookups with one query, saving one round trip out of two, and on the change path it
// costs three instead of two. To be more than that it would need a column that does not exist:
// `public."WorkspaceMember"` and `public."Share"` carry no `updatedAt` at all, so the probe would
// begin with a schema change to two tables §10.1 hands to `cadre-api`. A 50% saving on the cheapest
// query in the service is not worth owning a second source of truth that can be stale in the
// direction of "no change here" -- which is precisely the answer that reopens the gap.
//
// # Failure fails *open*, and says so
//
// A lookup that cannot reach Postgres leaves the connection's rooms exactly as they are and the
// sweep retries on the next tick. It does not narrow (which would blind every connected client for
// the duration of a database blip, and would look from the outside like an idle deployment) and it
// does not widen (nothing is joined on a failed read either).
//
// That is the opposite of the epoch floor's posture at the handshake, deliberately, because the two
// are asking different questions. The floor has an affirmative obligation: it must *prove* a token
// clears the floor, and unproven means refuse -- so an unreachable database means no new
// connections. This sweep is looking for a change to something it has already proved once, at
// connect. Absence of evidence of a change is not evidence of a change, and inventing one out of a
// timeout would revoke visibility nobody revoked. The revocation watcher's poll loop fails open for
// the same structural reason, and this file's failure has the same consequence: what stops is the
// *enforcement* of new revocations, so it is logged loudly and surfaced at `/health` as
// `visibility: "stale"` rather than left for an operator to notice.

// DefaultVisibilityInterval is how often each connected user's visibility is re-derived.
//
// See the file header for the arithmetic. Thirty seconds bounds the exposure of a removed
// membership to well under a minute while keeping the load a small multiple of what a handshake
// already costs.
const DefaultVisibilityInterval = 30 * time.Second

// visibilityUserBudget bounds the store reads one user's re-derivation may take.
//
// Per user rather than per sweep, so one slow lookup delays that user's re-derivation rather than
// cancelling everybody else's -- and so a sweep cannot outlive several intervals waiting on a
// database that has stopped answering.
const visibilityUserBudget = 5 * time.Second

// visibilityLayer is one source of visibility rooms: the query that lists its ids, the room name
// each id makes, and the room-name prefix that is therefore *entirely* this layer's to reconcile.
//
// A table rather than two hard-coded branches so the sweep cannot silently fall behind
// registry_rooms.go: visibility_test.go asserts that the rooms these layers produce are exactly the
// rooms visibilityRooms(readVisibility(...)) produces, over a fixture, so a third layer added to
// Visibility without a fourth entry here fails a test rather than leaving a room nothing ever
// removes.
type visibilityLayer struct {
	prefix string
	list   func(ctx context.Context, store Store, userID string) ([]string, error)
	room   func(id string) string
}

var visibilityLayers = []visibilityLayer{
	{
		prefix: workspaceRoomPrefix,
		list: func(ctx context.Context, store Store, userID string) ([]string, error) {
			return store.ListWorkspacesForUser(ctx, userID)
		},
		room: workspaceRoom,
	},
	{
		prefix: shareRoomPrefix,
		list: func(ctx context.Context, store Store, userID string) ([]string, error) {
			return store.ListSharedMachinesForUser(ctx, userID)
		},
		room: shareRoom,
	},
}

// VisibilityConfig wires a watcher to the server whose rooms it corrects. Server is required.
type VisibilityConfig struct {
	// Server owns the rooms and the store. Reached directly rather than through an interface:
	// they are one package, and a seam here would exist only to be mocked.
	Server *Server
	Logger *slog.Logger
	// Interval defaults to DefaultVisibilityInterval.
	Interval time.Duration
}

// VisibilityWatcher re-derives every connected user's visibility rooms on an interval.
type VisibilityWatcher struct {
	server   *Server
	log      *slog.Logger
	interval time.Duration

	// sweepMu serialises Sweep against itself: Run calls it on a ticker and a test calls it
	// directly, and two in flight would issue both a leave and a join for the same room from
	// reads taken at different instants.
	sweepMu sync.Mutex

	mu        sync.Mutex
	startedAt time.Time
	lastAt    time.Time
	lastErr   error
	left      int
	joined    int
}

var errVisibilityNeedsServer = errors.New("relay: a visibility watcher needs the server whose rooms it corrects")

func NewVisibilityWatcher(config VisibilityConfig) (*VisibilityWatcher, error) {
	if config.Server == nil {
		return nil, errVisibilityNeedsServer
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	interval := config.Interval
	if interval <= 0 {
		interval = DefaultVisibilityInterval
	}
	return &VisibilityWatcher{
		server: config.Server, log: logger, interval: interval, startedAt: time.Now(),
	}, nil
}

// Run sweeps until the context is cancelled. Blocks; start it in a goroutine.
//
// A ticker rather than a sleep loop, and a tick that arrives while a sweep is still running is
// **dropped** by time.Ticker rather than queued -- so a sweep that overruns its interval on a slow
// database falls behind by at most one interval instead of accumulating a backlog of sweeps that
// each re-read the same rows.
func (w *VisibilityWatcher) Run(ctx context.Context) {
	ticker := time.NewTicker(w.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.Sweep(ctx)
		}
	}
}

// VisibilitySweep is what one sweep did. Diagnostics; nothing is authorized from it.
type VisibilitySweep struct {
	// Users is how many distinct connected users were examined.
	Users int
	// Connections is how many sockets were reconciled.
	Connections int
	// Left and Joined count room memberships changed. Left is the number that matters: it is
	// entitlement that had been withdrawn and was still being served.
	Left   int
	Joined int
	// Failed is how many users' visibility could not be read. Their rooms are unchanged.
	Failed int
}

// Sweep re-derives every connected user's visibility once and applies the difference.
//
// # Grouped by user, not by connection
//
// Two tabs of one person are one membership question. Reading per connection would multiply the
// query cost by however many sockets a client happens to hold, for an answer that is by
// construction identical.
//
// # One user at a time
//
// Sequential, deliberately. The alternative -- a goroutine per user -- turns each tick into a burst
// of 2N concurrent queries against a pool sized for the connection path, which is how a periodic
// task becomes the thing that saturates the database. Serialised, the sweep is a steady drip whose
// concurrency is one, and it is bounded per user rather than in total so a hung lookup cannot
// wedge it.
func (w *VisibilityWatcher) Sweep(ctx context.Context) VisibilitySweep {
	w.sweepMu.Lock()
	defer w.sweepMu.Unlock()
	// Timed from inside the lock: the metric is the sweep's database cost, not how long a caller
	// waited behind a concurrent Sweep.
	started := time.Now()
	defer func() { metricVisibilitySweep.Observe(time.Since(started).Seconds()) }()

	byUser := w.server.hub.connectionsByUser()
	sweep := VisibilitySweep{Users: len(byUser)}
	var lastErr error
	for userID, conns := range byUser {
		if ctx.Err() != nil {
			break
		}
		live := make([]*Conn, 0, len(conns))
		for _, conn := range conns {
			if !conn.closing() {
				live = append(live, conn)
			}
		}
		if len(live) == 0 {
			continue
		}
		sweep.Connections += len(live)
		left, joined, err := w.sweepUser(ctx, userID, live)
		sweep.Left += left
		sweep.Joined += joined
		if err != nil {
			sweep.Failed++
			lastErr = err
		}
	}

	if sweep.Failed > 0 {
		// Loud, and specific about what has stopped: the rooms are unchanged, so a membership
		// revoked while this is failing is still being delivered to a socket that already holds it.
		// Nothing here is a token check -- the epoch floor is read live at every handshake and is
		// unaffected.
		w.log.Error("relay: could not re-derive visibility for every connected user, so their "+
			"registry rooms are unchanged; a workspace membership or machine share revoked in the "+
			"meantime is still being delivered to sockets that are already open. Token checks are "+
			"unaffected",
			"users", sweep.Users, "failed", sweep.Failed, "error", lastErr)
	}
	if sweep.Left > 0 || sweep.Joined > 0 {
		w.log.Info("relay: re-derived visibility rooms on live connections",
			"users", sweep.Users, "connections", sweep.Connections,
			"left", sweep.Left, "joined", sweep.Joined)
	}
	w.record(sweep, lastErr)
	return sweep
}

// sweepUser reconciles one user's connections. The re-derivation itself is Server.resyncVisibility;
// what stays here is the watcher's own diagnostics.
func (w *VisibilityWatcher) sweepUser(ctx context.Context, userID string, conns []*Conn) (left, joined int, failed error) {
	left, joined, failed = w.server.resyncVisibility(ctx, userID, conns)
	if failed != nil {
		w.log.Debug("relay: a visibility layer could not be re-derived",
			"user", userID, "error", failed)
	}
	return left, joined, failed
}

// resyncVisibility re-derives one user's visibility rooms and applies the difference to the
// connections given, one layer at a time.
//
// # Two callers, one derivation
//
// The sweep calls it on a timer for every connected user, and orgbus.go calls it for one user the
// moment `cadre-api` says their membership moved. They must not be two implementations: the whole
// point of §7's design is that the message and the ticker converge on the *same* answer, so that a
// lost message is late rather than different. It lives on the Server rather than on the watcher
// because the message path has no watcher -- a relay whose ticker was somehow not running would
// otherwise silently lose the fast path as well.
//
// # Serialised per user, and that is a correctness requirement rather than tidiness
//
// Two callers means the read and the apply can interleave for one user, and an independent review
// found what that costs: the sweep reads `{ws-1}`, the org worker reads `{}` for the same user and
// *leaves* the room, and the sweep -- still holding its older answer -- then *rejoins* it. The
// membership the message had just revoked is restored, and stays restored until the next tick. That
// is a privilege regression introduced by adding the fast path, so the lock spans the store reads
// as well as the room changes: whichever caller wins reads and applies a single consistent answer.
//
// Striped by user rather than one mutex, for the reason announceStripes is: two different users'
// re-derivations never wait for each other, and only the operations that would have raced do. The
// sweep is serial anyway (Sweep holds sweepMu against itself), so the contention this adds is one
// user's ticker pass against one user's message -- exactly the pair that must not interleave.
//
// # The asymmetry, and where it is spent
//
// A removal is a privacy fix and must apply promptly; an addition is a convenience and may lag --
// a user newly added to a workspace who is not yet in its room sees that workspace's machines at
// their next REST snapshot, which is how the client populates its list in the first place.
//
// That is not spent on making the two different *operations* -- they come out of one read, so
// there is nothing to save by deferring the joins. It is spent here, on **not letting one layer's
// failure suppress the other layer's removals**. `ws:` and `share:` have separate queries and
// separate authorities, so a `share:` lookup that times out must not also postpone the workspace
// removal the `ws:` lookup just proved. Each layer is applied on its own, and a layer whose read
// failed is the only one left alone.
//
// A read that *succeeds* and returns nothing removes every room of that prefix, which is the
// fail-closed direction and is correct: an empty result is the answer for a user who belongs to
// nothing.
func (s *Server) resyncVisibility(ctx context.Context, userID string, conns []*Conn) (left, joined int, failed error) {
	stripe := &s.visibilityStripes[stripeOf(userID)]
	stripe.Lock()
	defer stripe.Unlock()
	for _, layer := range visibilityLayers {
		layerCtx, cancel := context.WithTimeout(ctx, visibilityUserBudget)
		ids, err := layer.list(layerCtx, s.store, userID)
		cancel()
		if err != nil {
			// Fail open on this layer alone. See visibility.go's file header for why an unreachable
			// database must not be read as a revocation.
			failed = err
			continue
		}
		desired := make(map[string]struct{}, len(ids))
		for _, id := range ids {
			desired[layer.room(id)] = struct{}{}
		}
		for _, conn := range conns {
			connLeft, connJoined := s.hub.resyncRooms(conn, layer.prefix, desired)
			left += connLeft
			joined += connJoined
		}
	}
	// The attachment rooms, which no layer above owns. See recheckAttachments. Skipped when a layer
	// already failed: the database is not answering, the rooms are kept either way, and asking again
	// would only hold this user's stripe for another budget.
	if failed == nil {
		attachmentsLeft, err := s.recheckAttachments(ctx, userID, conns)
		left += attachmentsLeft
		if err != nil {
			failed = err
		}
	}
	if left > 0 {
		// Something this user held is no longer granted. When that was learnt here rather than from
		// an org event -- a lost bus message, caught by the sweep -- this is the only signal a
		// machine's cached recipient verdicts get before their TTL.
		s.entitlementsMayHaveNarrowed(userID)
	}
	return left, joined, failed
}

// VisibilityStatus is what an operator can learn about the watcher without a database round trip.
type VisibilityStatus struct {
	// StartedAt is when the watcher was constructed, and is the baseline staleness is measured
	// from until the first sweep completes -- otherwise a relay would report `stale` for the
	// first interval of its life, before there was anything to sweep.
	StartedAt time.Time
	// LastSweepAt is when a sweep last completed with every user re-derived.
	LastSweepAt time.Time
	// LastError is the most recent sweep's failure, cleared by the next fully successful sweep.
	LastError error
	// Left and Joined are cumulative since start.
	Left   int
	Joined int
}

func (w *VisibilityWatcher) Status() VisibilityStatus {
	w.mu.Lock()
	defer w.mu.Unlock()
	return VisibilityStatus{
		StartedAt: w.startedAt, LastSweepAt: w.lastAt, LastError: w.lastErr,
		Left: w.left, Joined: w.joined,
	}
}

// record publishes a sweep's outcome.
//
// `lastAt` advances only on a sweep in which *every* user was re-derived. A partial sweep is
// exactly the condition `/health` has to report, and treating it as a success would hide a
// database that is answering some queries and not others.
func (w *VisibilityWatcher) record(sweep VisibilitySweep, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.left += sweep.Left
	w.joined += sweep.Joined
	if err != nil {
		w.lastErr = err
		return
	}
	w.lastErr = nil
	w.lastAt = time.Now()
}
