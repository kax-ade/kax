package relay

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// §4.3's revocation, the half a token check cannot do.
//
// The epoch floor (internal/auth) refuses a *token* below the floor, which covers every future
// handshake and every future request. It does nothing about a socket that is already open: the
// relay authenticates once, at the handshake, and §2.4 measured that nothing revalidates a live
// connection afterwards. So a principal revoked while connected keeps streaming until it
// happens to reconnect. This file is the other half -- it watches `cadre-api`'s lifecycle outbox
// and drops the sockets a revocation invalidated.
//
// # The floor is read, not accumulated, and that is the main divergence from `lifecycle-outbox.ts`
//
// The TypeScript relay derives its floor *from the stream*: it consumes the outbox, folds every
// `authorization.epoch.bumped` into a durable `AuthorizationFloor` table under `GREATEST`,
// hydrates an in-memory map from that table at boot, and answers `floorFor` from the map. It has
// to, because the floor it needs is in a schema it does not own and it did not want a per-check
// round trip into another service's tables.
//
// This relay is in a different position and takes the simpler route: it already reads `cadre-api`'s
// `api` schema read-only, so `auth.LifecycleFloor` answers every check straight from
// `authorization_epoch` -- the same source `cadre-api` itself uses to stamp `aze` on a token it
// mints. Three consequences, all of them in the safe direction:
//
//   - **No consumer lag on the floor.** The TypeScript floor rises when its poll delivers the
//     event, so a revocation is enforced one poll interval -- plus however long the cluster-wide
//     commit watermark withholds it -- after it commits. Here the floor rises the instant the
//     bump's transaction commits, because the next handshake reads the row. The watermark's
//     head-of-line blocking, documented at length on lifecycle.Store.Read, delays only the
//     *disconnect*.
//   - **No durable cursor, and no hydration.** Both exist over there to stop a restart losing
//     floors the cursor has already passed. Nothing this relay *authorizes* against is derived
//     from the stream, so a restart has nothing to lose: see Prime for why this watcher starts at
//     the head of the stream rather than replaying it.
//   - **No malformed-event class.** The `epoch` column is never consulted -- see sweep -- so an
//     event carrying a nonsensical epoch cannot install a nonsensical floor, and the stall the
//     TypeScript consumer accepts to avoid that is not needed.
//
// What it costs is one primary-key lookup per handshake, against a table that is empty until
// something is revoked. `auth.LifecycleFloor` already accepts that cost per HTTP request in
// `cadre-api`, and a relay handshake is far rarer than a request. The other cost is real and
// stated where it is decided (cmd/cadre-relay): a floor that cannot be read fails **closed**, so
// while Postgres is unreachable no new connection is admitted.
//
// # The one thing that *is* kept in memory, and the race it closes
//
// A handshake reads the floor and then joins its room, and those are two steps. Between them a
// bump can commit and be swept -- and the sweep finds an empty room, because the connection has
// not joined yet. The token check passed against the old floor, the sweep passed over an empty
// room, nothing re-reads a consumed event, and the socket lives on below the floor. That is the
// exact hole this file exists to close, reopened one instruction later. `lifecycle-outbox.ts`
// argues the equivalent race away with an event-loop ordering property; Go has real parallelism
// and no such argument is available.
//
// So the sweep **remembers** the notice it applied, keyed by room, and a handshake re-checks that
// memory *after* joining. Publish, then re-check. One of the two always sees the other:
//
//   - If the sweep's membersIn ran after the join, it saw the connection and dropped it.
//   - If it ran before, then -- since both take the hub's mutex -- membersIn happened before the
//     join, the remember happened before membersIn, and so the post-join re-check sees the
//     notice.
//
// The memory is not an authority and is never consulted to *admit* anything: the floor remains
// the live read. It costs one small entry per principal revoked while this process runs, which
// is bounded by the revocations of one process's lifetime rather than by the user table --
// nothing is replayed at boot, so a long-lived deployment accumulates only what actually
// happened to it. Nothing evicts, deliberately: an eviction is the race back again.
//
// # The poll loop fails open, because it is not the floor
//
// A poll that errors leaves the cursor where it was and retries. It cannot weaken authorization:
// tokens are still refused by the floor, which is read live. The only thing that stops is the
// dropping of sockets already open, which is why a failure is logged loudly and Status reports
// it rather than the process refusing to serve. Failing closed here would turn a database blip
// into a total relay outage in exchange for nothing.

// DefaultRevocationPollInterval is how often the outbox is polled for the disconnect trigger.
//
// One second, which is two orders of magnitude below §4.3's ~300s access-token TTL -- the window
// this whole mechanism exists to close -- and cheap: the poll is one indexed range scan that
// normally returns no rows.
const DefaultRevocationPollInterval = time.Second

// DefaultRevocationLagWarn is how long the oldest committed-but-withheld event may wait before
// the watcher says so.
//
// The number to alarm on, per lifecycle.LagReport: a stalled stream and an idle stream both
// produce empty reads, so nothing else distinguishes them. Well under the access-token TTL.
const DefaultRevocationLagWarn = 60 * time.Second

// RevocationConfig wires a watcher to the server whose sockets it drops and the database it
// reads. Every field but Logger, Interval, ReadLimit and LagWarn is required.
type RevocationConfig struct {
	// Server owns the rooms. The watcher reaches its hub directly rather than through an
	// interface: they are one package, and a seam here would exist only to be mocked.
	Server *Server
	// Store is the lifecycle store over `cadre-api`'s schema.
	Store *lifecycle.Store
	// Reader is the pool to read on, and must be the **read-only** one. Nothing in this file
	// writes; §10.1 gives the writer generation for these tables to `cadre-api`.
	Reader lifecycle.Querier

	Logger    *slog.Logger
	Interval  time.Duration
	ReadLimit int
	LagWarn   time.Duration
}

// RevocationWatcher polls the outbox and drops the connections a revocation invalidated.
type RevocationWatcher struct {
	server   *Server
	store    *lifecycle.Store
	reader   lifecycle.Querier
	log      *slog.Logger
	interval time.Duration
	limit    int
	lagWarn  time.Duration

	// cursor is owned by whichever goroutine is inside Poll, and Poll is serialised by pollMu.
	// In memory, never persisted: see the file header.
	cursor lifecycle.Position

	// pollMu serialises Poll against itself. Run calls it on a ticker and a test calls it
	// directly; two in flight would share one cursor, and the one finishing last would assign
	// its own older position and re-read a batch it had already applied.
	pollMu sync.Mutex

	mu     sync.Mutex
	primed bool
	// notices is the highest notice applied per room, and the whole of what this watcher keeps.
	// See the file header for the race it closes and why it is not an authority.
	notices map[string]RevokedEvent
	// reported mirrors cursor for Status, so an operator asking where the stream is does not
	// block behind a poll that is waiting on the database -- which is precisely when they ask.
	reported lifecycle.Position
	lastAt   time.Time
	lastErr  error
	dropped  int
}

func NewRevocationWatcher(config RevocationConfig) (*RevocationWatcher, error) {
	switch {
	case config.Server == nil:
		return nil, errors.New("relay: a revocation watcher needs the server whose sockets it drops")
	case config.Store == nil:
		return nil, errors.New("relay: a revocation watcher needs a lifecycle store")
	case config.Reader == nil:
		return nil, errors.New("relay: a revocation watcher needs a read-only database handle")
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	interval := config.Interval
	if interval <= 0 {
		interval = DefaultRevocationPollInterval
	}
	lagWarn := config.LagWarn
	if lagWarn <= 0 {
		lagWarn = DefaultRevocationLagWarn
	}
	watcher := &RevocationWatcher{
		server:   config.Server,
		store:    config.Store,
		reader:   config.Reader,
		log:      logger,
		interval: interval,
		limit:    config.ReadLimit,
		lagWarn:  lagWarn,
		notices:  make(map[string]RevokedEvent),
	}
	// The server consults this watcher on every handshake, after the connection joins its room.
	// See Server.dropIfRevoked and the file header.
	//
	// The *first* watcher wins rather than the newest: a second one over the same server is a
	// test replaying the stream (revocation_test.go), and letting it take over would swap the
	// running relay's guard for one that has consumed nothing.
	config.Server.revocations.CompareAndSwap(nil, watcher)
	return watcher, nil
}

// Prime places the cursor at the head of the settled stream. Call it **before** the listener
// accepts connections.
//
// # Why the head and not the beginning
//
// The events this watcher acts on are the ones that invalidate a socket *this process is
// holding*. An event that settled before the listener opened cannot describe one: no socket
// existed. Its effect on authorization is not lost with it, because the floor is a live read of
// `authorization_epoch` rather than a fold of the stream -- so a principal revoked while this
// relay was down is refused at its next handshake whether or not this watcher ever saw the
// event.
//
// Starting from lifecycle.Start instead would be safe and wasteful: every restart would replay
// the whole outbox, which is append-only and never truncated, to sweep rooms that are empty.
//
// The ordering against the listener is what makes "cannot describe one" true, and it is the
// caller's obligation because only the caller knows when it starts listening. Prime reads the
// head under lifecycle.Store.Read's own watermark predicate, so an event whose transaction has
// not committed is *not* skipped -- it is above the head and will be delivered. See
// lifecycle.Store.LatestReleased.
func (w *RevocationWatcher) Prime(ctx context.Context) error {
	head, err := w.store.LatestReleased(ctx, w.reader)
	if err != nil {
		return err
	}
	w.pollMu.Lock()
	defer w.pollMu.Unlock()
	w.cursor = head
	w.mu.Lock()
	w.primed = true
	w.reported = head
	w.mu.Unlock()
	return nil
}

// Run polls until the context is cancelled. Blocks; start it in a goroutine.
func (w *RevocationWatcher) Run(ctx context.Context) {
	ticker := time.NewTicker(w.interval)
	defer ticker.Stop()
	lagTicker := time.NewTicker(w.lagWarn)
	defer lagTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := w.Poll(ctx); err != nil {
				if ctx.Err() != nil {
					return
				}
				// Fail open and say so. The floor is unaffected -- it is read per handshake --
				// so what has stopped is the dropping of sockets already open, and a relay that
				// refused to serve over this would trade a database blip for an outage.
				w.log.Error("relay: the revocation watcher could not read the lifecycle outbox; "+
					"tokens are still checked against the epoch floor, but sockets already open "+
					"are no longer being dropped on revocation",
					"cursor", w.Status().Cursor, "error", err)
			}
		case <-lagTicker.C:
			w.reportLag(ctx)
		}
	}
}

// reportLag turns a stalled stream into a log line.
//
// Read withholds every event at or above the cluster-wide transaction watermark, so a stall
// looks exactly like an idle system: both return no rows. lifecycle.Store.Lag is the only thing
// that tells them apart, and the number that matters is the age of the oldest withheld event --
// that is how long a revocation could sit undelivered.
func (w *RevocationWatcher) reportLag(ctx context.Context) {
	status := w.Status()
	report, err := w.store.Lag(ctx, w.reader, status.Cursor)
	if err != nil {
		if ctx.Err() == nil {
			w.log.Warn("relay: cannot measure lifecycle outbox lag", "error", err)
		}
		return
	}
	if report.OldestWithheld < w.lagWarn {
		return
	}
	w.log.Warn("relay: the lifecycle outbox is stalled, so revocations are not reaching live "+
		"sockets. Some transaction on this Postgres instance is holding the commit watermark "+
		"back; look in pg_stat_activity for a backend idle in transaction, then in "+
		"pg_prepared_xacts, which no session timeout can reach",
		"oldestWithheld", report.OldestWithheld, "withheld", report.Withheld,
		"ready", report.Ready, "watermark", report.Watermark, "cursor", status.Cursor)
}

// Poll reads one catch-up of the outbox and drops whatever it invalidates. Returns how many
// connections were dropped.
//
// Loops until a short batch, so a watcher that has been blocked catches up in one call rather
// than one batch per tick.
//
// # The cursor advances per event, not per batch
//
// An event whose sweep fails leaves the cursor *behind it*, so the next poll re-reads it. That
// is the at-least-once side of the contract, and it is free here because a sweep is idempotent:
// see sweep. Advancing per batch would either lose an event on a mid-batch failure or redo the
// whole batch, and only one of those is a silent failure.
func (w *RevocationWatcher) Poll(ctx context.Context) (int, error) {
	w.pollMu.Lock()
	defer w.pollMu.Unlock()

	dropped := 0
	for {
		batch, err := w.store.Read(ctx, w.reader, w.cursor, w.limit)
		if err != nil {
			w.record(err)
			return dropped, err
		}
		for _, e := range batch {
			count, err := w.apply(ctx, e)
			if err != nil {
				w.record(err)
				return dropped, err
			}
			dropped += count
			w.countDropped(count)
			w.cursor = e.Position
		}
		w.record(nil)
		if len(batch) < effectiveReadLimit(w.limit) {
			return dropped, nil
		}
	}
}

// effectiveReadLimit mirrors what lifecycle.Store.Read does with a limit, so "a short batch
// means the stream is drained" is judged against the limit that was actually applied. Reading
// this wrong would either stop a catch-up early or loop forever on a full batch.
func effectiveReadLimit(limit int) int {
	switch {
	case limit <= 0:
		return lifecycle.DefaultReadLimit
	case limit > lifecycle.MaxReadLimit:
		return lifecycle.MaxReadLimit
	default:
		return limit
	}
}

// apply acts on one event.
//
// Everything that is not an epoch bump is read past without inspection: the tombstone events
// belong to §10.1.2's confirmer, which this slice does not implement, and an unrecognised type
// is skipped rather than refused so a newer `cadre-api` can add one without a coordinated deploy
// (architecture §2.2). Nothing here infers state from arrival order.
func (w *RevocationWatcher) apply(ctx context.Context, e lifecycle.Event) (int, error) {
	if e.Type != lifecycle.EventEpochBumped {
		return 0, nil
	}
	room, ok := roomForSubject(e.Subject)
	if !ok {
		// A resource kind cannot carry an epoch at all. Routing it at `user:<id>` would address
		// another principal's room.
		return 0, nil
	}
	return w.sweep(ctx, e.Subject, room, e.Reason)
}

// sweep drops the connections in one room that no longer clear the principal's floor.
//
// # The event's epoch is deliberately not used
//
// The floor swept against is read from `authorization_epoch`, not taken from the event. The
// event is the *trigger*; the table is the truth, and it is the same value `auth.LifecycleFloor`
// refuses tokens against, so a socket cannot survive a floor its own token would now fail. Three
// things fall out of that:
//
//   - **Redelivery is invisible.** A replayed event re-reads the same epoch and finds every
//     remaining connection already above it, so nothing is dropped twice. There is no "did this
//     rise on this node" bookkeeping to get wrong.
//   - **A batch that arrives late is not stale.** If two bumps are delivered together, the first
//     already sweeps against the second's epoch. The second then finds nothing left to do.
//   - **A malformed event cannot mis-sweep.** The `epoch` column is never read, so a row with a
//     nonsensical epoch -- which the schema's CHECKs make unreachable, but which a restore or an
//     incident repair could produce -- costs nothing.
//
// # Only below-floor connections, never the whole principal
//
// A client that has already reconnected with a token at the new epoch is in the same room as the
// one being revoked. Dropping the room would drop it too -- a revocation that disconnects the
// session it just authorized -- so the filter is per connection, on the `aze` each one
// authenticated with. A connection with no `aze` at all is dropped whenever a floor exists,
// matching the token rule: once a principal has a floor, a token that omits the claim must not
// be a way around it.
//
// # The epoch is read before the room is looked at, and that ordering is load-bearing
//
// Reading the room first and skipping the query when it is empty would be cheaper -- most bumps
// are for principals not connected to this node -- and it would reopen the publish race the file
// header describes, because an empty room would leave nothing remembered for the handshake that
// is halfway through joining it. Bumps are rare; the query is a primary-key probe.
func (w *RevocationWatcher) sweep(ctx context.Context, subject lifecycle.Subject, room string, reason lifecycle.Reason) (int, error) {
	floor, err := w.store.CurrentEpoch(ctx, w.reader, subject)
	if err != nil {
		return 0, err
	}
	if floor <= 0 {
		// An epoch bump event with no row behind it. Unreachable through lifecycle.BumpEpoch,
		// which writes both in one transaction, so this is an inconsistency in a database this
		// service only reads.
		//
		// Logged and **passed over**, not failed. The table is the authority: it says this
		// principal has no floor, which is also what every token check for it will conclude, so
		// there is no connection this sweep could honestly drop. Refusing to advance the cursor
		// would leave a poison pill that stops every *later* revocation from reaching a live
		// socket, in exchange for enforcing a revocation the authority does not claim.
		w.log.Error("relay: an epoch bump event has no row in authorization_epoch, so no floor is "+
			"enforced for this principal and nothing is being disconnected for it. The relay reads "+
			"this table and does not write it; the inconsistency is in cadre-api's data",
			"principal", subject.String(), "reason", string(reason))
		return 0, nil
	}

	notice := RevokedEvent{
		Type:          "authorization.revoked",
		PrincipalKind: string(subject.Kind),
		PrincipalID:   subject.ID,
		Epoch:         floor,
		Reason:        string(reason),
	}
	// Remembered *before* the room is read. See the file header: this is the half of the
	// publish-then-re-check pair that a handshake in flight will find.
	w.remember(room, notice)

	members := w.server.hub.membersIn(room)
	doomed := make([]*Conn, 0, len(members))
	for _, conn := range members {
		// A connection that is already going away is still in its room until its read loop
		// unwinds, and one an earlier sweep claimed has not even begun closing yet. Both would
		// otherwise be counted a second time and sent a second terminal event. See
		// Conn.claimTerminal.
		if conn.closing() {
			continue
		}
		if clearsFloor(conn.principal, subject.Kind, floor) {
			continue
		}
		if !conn.claimTerminal() {
			continue
		}
		doomed = append(doomed, conn)
	}
	if len(doomed) == 0 {
		return 0, nil
	}

	payload := event("revoked", notice)
	for _, conn := range doomed {
		conn.send(payload)
	}
	// One goroutine **per connection**, not one for the batch.
	//
	// Deferred at all for the same reason `live-core.ts` defers its close to a `setTimeout(0)`:
	// closeWith waits for the queued `revoked` to reach the wire (bounded by CloseDrainTimeout),
	// and a peer that has stopped reading would otherwise hold the poll loop -- and therefore
	// every other principal's revocation -- for two seconds. One goroutine for the whole batch
	// merely moved that off the poll loop: the closes would still be serial, so the last of N
	// wedged peers would stay fully live, still sending frames, for N x CloseDrainTimeout. Caught
	// by an independent review.
	for _, conn := range doomed {
		go conn.closeWith(CloseRevoked, "revoked")
	}

	w.log.Info("relay: revoked a principal's live connections",
		"principal", subject.String(), "epoch", floor, "reason", string(reason), "dropped", len(doomed))
	return len(doomed), nil
}

// remember records the highest notice applied to a room.
//
// A maximum, not an assignment, for the reason the floor itself is one: events can be applied in
// any order and more than once, and a notice that could go *down* would tell a joining connection
// it clears a floor it does not.
func (w *RevocationWatcher) remember(room string, notice RevokedEvent) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if previous, ok := w.notices[room]; ok && previous.Epoch >= notice.Epoch {
		return
	}
	w.notices[room] = notice
}

// notice reports the highest notice this watcher has applied to a room.
func (w *RevocationWatcher) notice(room string) (RevokedEvent, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	notice, ok := w.notices[room]
	return notice, ok
}

// clearsFloor reports whether a connection's token is still at or above a principal's floor.
//
// A `device` floor is compared with the token's `dze` (#869) and every other with its `aze`:
// a device room holds user connections, whose `aze` is the *user's* epoch and says nothing about
// the device. A connection with no epoch for the kind never clears a floor, matching the token
// rule.
func clearsFloor(principal auth.Principal, kind lifecycle.Kind, floor int64) bool {
	epoch := principal.Aze
	if kind == lifecycle.KindDevice {
		epoch = principal.DeviceAze
	}
	return epoch != nil && *epoch >= floor
}

// roomForSubject maps an outbox subject onto the room its connections hold, and reports whether
// it has one at all.
//
// A switch rather than a string concatenation, and the same reasoning as auth.lifecycleSubject:
// a kind this relay does not seat -- `workspace`, `workspace_project` -- must produce *no room*,
// and certainly not a `user:<id>` built from an id out of a different namespace. A `device` is
// seated (#869): a user connection whose token names a device also holds that device's room.
func roomForSubject(subject lifecycle.Subject) (string, bool) {
	switch subject.Kind {
	case lifecycle.KindUser:
		return "user:" + subject.ID, true
	case lifecycle.KindMachine:
		return "uplink:" + subject.ID, true
	case lifecycle.KindDevice:
		return deviceRoom(subject.ID), true
	default:
		return "", false
	}
}

// deviceRoom is the room a device-bound user connection holds besides `user:<id>` (#869), so a
// device revocation can drop that device's sockets and no others. Named once, for the reason
// principalRoom is.
func deviceRoom(deviceID string) string { return "device:" + deviceID }

// RevocationStatus is what an operator can learn about the watcher without a database round
// trip. Diagnostics only: nothing authorization-affecting is decided from it, because the floor
// does not come from this watcher.
type RevocationStatus struct {
	// Primed is false until Prime has succeeded. A watcher that is not primed has never read
	// the stream.
	Primed bool
	// Cursor is where the next read resumes from.
	Cursor lifecycle.Position
	// LastPollAt is when a poll last completed without error.
	LastPollAt time.Time
	// LastError is the most recent poll failure, cleared by the next success.
	LastError error
	// Dropped counts connections this watcher has closed since start.
	Dropped int
}

func (w *RevocationWatcher) Status() RevocationStatus {
	w.mu.Lock()
	defer w.mu.Unlock()
	return RevocationStatus{
		Primed: w.primed, Cursor: w.reported,
		LastPollAt: w.lastAt, LastError: w.lastErr, Dropped: w.dropped,
	}
}

// record publishes the poll's outcome. Called from inside Poll, which holds pollMu, so `cursor`
// is stable while it is copied.
func (w *RevocationWatcher) record(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.reported = w.cursor
	if err != nil {
		w.lastErr = err
		return
	}
	w.lastErr = nil
	w.lastAt = time.Now()
}

func (w *RevocationWatcher) countDropped(n int) {
	if n == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.dropped += n
}

// principalRoom is the room a connection holds from its handshake, kept next to
// roomForSubject so the two spellings of one fact cannot drift apart.
func principalRoom(kind tokens.Kind, id string) (string, bool) {
	switch kind {
	case tokens.KindUser:
		return "user:" + id, true
	case tokens.KindMachine:
		return "uplink:" + id, true
	default:
		return "", false
	}
}
