package relay

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"
)

// The daemon half of the org plane's reconciling backstop.
//
// # The gap this closes
//
// cluster.go states the rule the org bus is bound by: *pub/sub may carry a fact whose loss is
// corrected by the next fact; it may never carry a decision whose loss leaves something serving
// traffic it is no longer entitled to.* An org decision is squarely in the second category, and what
// made pub/sub an acceptable carrier for it anyway is that a **reconciling backstop already
// exists**: VisibilityWatcher re-derives every connected user's rooms from Postgres on a ticker, so a
// lost message degrades a revocation to *late* rather than to *never*.
//
// That argument covered the socket half only. orgbus.go's "what still does not cross" item 1 recorded
// the other half and named it as unmet: *"A dropped `share`/`share.revoked` leaves the daemon holding
// the role it was last told until its next reconnect, because nothing recomputes a machine's share
// set on this side."* This file is that computation.
//
// It is not a smaller problem than the socket half; it is a larger one. What a stale room costs is
// registry traffic a user should not see. What a stale share costs is a role the **daemon enforces**:
// issue #103 established that `forwarder.setDefaultRole` is authoritative and never re-checked, so a
// revoked collaborator keeps write access to sessions on somebody's actual machine. And "until its
// next reconnect" is not a bound -- §4.3 measured what that means for a long-lived connection.
//
// # Why a diff and not a broadcast
//
// The cheap implementation is to re-send every machine's whole roster every tick. It is rejected for
// the reason visibility.go rejects a version counter, inverted: a loop that always sends everything
// can never be observed to be wrong, so a derivation bug hides behind the noise, and every daemon
// re-applies its whole roster on a timer. A diff sends nothing when nothing changed, which makes
// "this sweep spoke" a signal rather than a heartbeat -- and makes ShareSweep's counters mean
// something to an operator.
//
// # Why the first sweep after an uplink appears is a full resync
//
// A machine seen for the first time is told its whole roster rather than having a baseline recorded
// silently. Silent seeding is the natural implementation and it reopens the gap at its narrowest
// point: a daemon reads `GET /machines/{id}/shares` at connect, and a revocation landing between that
// read and this loop's first look would be baked into the baseline and never sent. Re-sending is
// idempotent on the daemon (`setDefaultRole` replaces per user), so the cost is one frame per roster
// entry per daemon connect against a hole that would otherwise last for the life of the connection.
//
// # What this still does not close, stated rather than discovered
//
//  1. **A removal inside that same window is not corrected by this loop.** If a user is dropped
//     between the daemon's own `/shares` read and the first sweep, the first sweep's resync carries
//     grants and cannot carry a revocation for somebody this process never knew the daemon had. It is
//     corrected by the next change to that machine's roster, or by the daemon's next reconnect, whose
//     `syncShares` replaces the roster wholesale. Bounded by the sweep interval rather than by the
//     life of the connection, which is the whole difference between late and never.
//  2. **Only machines with an uplink *on this node*.** A daemon connected to another node is that
//     node's to correct, and every node runs this loop. A machine with no uplink anywhere is
//     corrected at its next connect.
//  3. **The announcement itself is best-effort.** emitToUplink writes to a room; if the frame is lost
//     the next sweep sends it again, because the snapshot only advances for entries that were
//     announced. That is the property that makes this a floor rather than a second thing that can
//     silently drop a decision.
//  4. **Nothing here is a token check.** A revoked *principal* is refused at the next handshake by
//     the epoch floor and has its live sockets dropped by the revocation watcher, neither of which
//     waits for this.

// DefaultShareInterval is how often each connected machine's derived share set is recomputed.
//
// The same arithmetic as DefaultVisibilityInterval and a longer default, deliberately. The cost is
// one derivation per machine with an uplink on this node -- three indexed reads plus one per
// workspace member -- which is heavier than the visibility sweep's two lookups per user, and the
// population is machines rather than people. Thirty seconds against a hundred connected machines with
// ten members each would be ~40 reads a second forever; two minutes makes it ~10, and the exposure it
// bounds is a *lost message*, not the ordinary path. The bus is what makes the ordinary revocation
// immediate; this is what makes the lost one finite.
const DefaultShareInterval = 2 * time.Minute

// shareMachineBudget bounds the store reads one machine's derivation may take. Per machine rather
// than per sweep, so one slow derivation delays that machine rather than cancelling everybody else's.
const shareMachineBudget = 10 * time.Second

// uplinkHolder is the set of machines this node holds an uplink for.
//
// `*machineRegistry` implements it, and it is the *same* input FenceGuard.Sweep takes -- derived from
// the uplink counter rather than from a scan of the hub's rooms, so this loop and the online/offline
// transitions cannot disagree about which machines are connected here.
type uplinkHolder interface {
	machinesWithUplinks() []string
}

// ShareConfig wires a watcher. Store, Uplinks and Announce are required: a watcher missing any of
// them is a correctness floor that silently does nothing, which is worse than not having one, because
// `orgbus`'s argument for pub/sub assumes this loop is running.
type ShareConfig struct {
	Store    Store
	Uplinks  uplinkHolder
	Announce uplinkAnnouncer
	Logger   *slog.Logger
	// Interval defaults to DefaultShareInterval.
	Interval time.Duration
}

// ShareWatcher re-derives every connected machine's share set on an interval and announces the
// difference.
type ShareWatcher struct {
	store    Store
	uplinks  uplinkHolder
	announce uplinkAnnouncer
	log      *slog.Logger
	interval time.Duration

	// sweepMu serialises Sweep against itself: Run calls it on a ticker and a test calls it
	// directly, and two in flight would diff the same machine against a snapshot the other is
	// halfway through replacing.
	sweepMu sync.Mutex

	mu sync.Mutex
	// known is machineId -> the roster this node last announced, keyed by user id. Absent means "no
	// uplink has been seen for this machine since it was last dropped", which is what makes the next
	// sweep a full resync.
	known     map[string]map[string]MachineShareInfo
	startedAt time.Time
	lastAt    time.Time
	lastErr   error
	granted   int
	revoked   int
}

var errShareWatcherNeedsDeps = errors.New(
	"relay: a share watcher needs a store, an uplink view and an announcer; without all three it is " +
		"a correctness floor that does nothing")

func NewShareWatcher(config ShareConfig) (*ShareWatcher, error) {
	if config.Store == nil || config.Uplinks == nil || config.Announce == nil {
		return nil, errShareWatcherNeedsDeps
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	interval := config.Interval
	if interval <= 0 {
		interval = DefaultShareInterval
	}
	return &ShareWatcher{
		store: config.Store, uplinks: config.Uplinks, announce: config.Announce,
		log: logger, interval: interval,
		known: map[string]map[string]MachineShareInfo{}, startedAt: time.Now(),
	}, nil
}

// Run sweeps until the context is cancelled. Blocks; start it in a goroutine.
//
// A ticker rather than a sleep loop, so a sweep that overruns its interval falls behind by at most one
// interval instead of accumulating a backlog that re-reads the same rows.
func (w *ShareWatcher) Run(ctx context.Context) {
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

// ShareSweep is what one sweep did. Diagnostics; nothing is authorized from it.
type ShareSweep struct {
	// Machines is how many machines with an uplink on this node were examined.
	Machines int
	// Granted and Revoked count frames sent. Revoked is the number that matters: it is access the
	// daemon was still serving and is no longer entitled to.
	Granted int
	Revoked int
	// Failed is how many machines' share sets could not be derived. Their daemons are unchanged.
	Failed int
}

// Sweep re-derives every connected machine's share set once and announces the difference.
//
// # One machine at a time
//
// Sequential, for Sweep's reason in visibility.go: a goroutine per machine turns each tick into a
// burst of concurrent queries against a pool sized for the connection path, which is how a periodic
// task becomes the thing that saturates the database.
//
// # A failed derivation changes nothing at all
//
// Not the snapshot, not the daemon. The snapshot is what a revocation is measured against, so
// recording a partial or empty answer would revoke everything missing from it -- an unreachable
// database read as a fleet-wide lockout. Fails open, exactly as VisibilityWatcher does, and says so
// loudly for the same reason: what stops is the *enforcement of lost decisions*, and that has to be
// visible rather than left for an operator to notice.
func (w *ShareWatcher) Sweep(ctx context.Context) ShareSweep {
	w.sweepMu.Lock()
	defer w.sweepMu.Unlock()

	live := w.uplinks.machinesWithUplinks()
	sweep := ShareSweep{Machines: len(live)}
	var lastErr error
	present := make(map[string]struct{}, len(live))
	for _, machineID := range live {
		present[machineID] = struct{}{}
		if ctx.Err() != nil {
			break
		}
		granted, revoked, err := w.sweepMachine(ctx, machineID)
		if err != nil {
			sweep.Failed++
			lastErr = err
			continue
		}
		sweep.Granted += granted
		sweep.Revoked += revoked
	}
	w.forgetAbsent(present)

	if sweep.Failed > 0 {
		w.log.Error("relay: could not re-derive every connected machine's share set, so their "+
			"daemons are unchanged; a share revoked while this is failing is still being enforced "+
			"at the role the daemon was last told. Token checks are unaffected",
			"machines", sweep.Machines, "failed", sweep.Failed, "error", lastErr)
	}
	if sweep.Revoked > 0 || sweep.Granted > 0 {
		// Info rather than debug, and the revocation count first: a non-zero Revoked means a
		// decision reached the daemon by this loop rather than by the bus, which is the bus failing.
		w.log.Info("relay: corrected a daemon's share set from the database",
			"machines", sweep.Machines, "revoked", sweep.Revoked, "granted", sweep.Granted)
	}
	w.record(sweep, lastErr)
	return sweep
}

// sweepMachine derives one machine's share set and announces what changed.
func (w *ShareWatcher) sweepMachine(ctx context.Context, machineID string) (granted, revoked int, err error) {
	derivedCtx, cancel := context.WithTimeout(ctx, shareMachineBudget)
	shares, err := computeMachineShares(derivedCtx, w.store, machineID)
	cancel()
	if err != nil {
		return 0, 0, err
	}

	current := make(map[string]MachineShareInfo, len(shares))
	for _, share := range shares {
		current[share.UserID] = share
	}

	w.mu.Lock()
	previous, seen := w.known[machineID]
	w.mu.Unlock()

	for _, share := range shares {
		// The whole value is compared, not the role: `displayName` moves when somebody renames
		// themselves, and `devices` moves when they enrol or revoke one -- a daemon holding the old
		// set seals session material a device the user is actually holding cannot open. See
		// sameShare for why this is not `==` any more and why the replacement had to be a whole-value
		// comparison rather than a field list.
		//
		// **This is also the re-seal path for a device enrolled after a grant was sealed.** Nothing
		// emits an event when a `Device` row appears, so the newly enrolled device is dark until
		// something re-announces the share -- and this loop is that something, within one tick,
		// because the enlarged device set is a diff. (The owner's own new device is not covered:
		// `GET /machines/{id}/owner` is a pull, so a daemon picks that up at its next reconnect.)
		if seen {
			if held, ok := previous[share.UserID]; ok && sameShare(held, share) {
				continue
			}
		}
		w.announce.emitToUplink(machineID, machineShareEvent, share)
		granted++
	}
	if seen {
		for userID := range previous {
			if _, still := current[userID]; still {
				continue
			}
			w.announce.emitToUplink(machineID, machineRevokedEvent,
				ShareRevoked{MachineID: machineID, UserID: userID})
			revoked++
		}
	}

	// Recorded only after the announcements, so a snapshot never claims a daemon was told something
	// this sweep did not send.
	w.mu.Lock()
	w.known[machineID] = current
	w.mu.Unlock()
	return granted, revoked, nil
}

// forgetAbsent drops the snapshots of machines with no uplink here.
//
// Two reasons, and the second is the correctness one: it bounds the map to the machines this node is
// actually holding, and it makes the *next* connect a full resync -- which is how a change made while
// a daemon was disconnected reaches it, since nothing was sent to it in the meantime.
func (w *ShareWatcher) forgetAbsent(present map[string]struct{}) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for machineID := range w.known {
		if _, live := present[machineID]; !live {
			delete(w.known, machineID)
		}
	}
}

// ShareStatus is what an operator can learn about the watcher without a database round trip.
type ShareStatus struct {
	// StartedAt is when the watcher was constructed, and is the baseline staleness is measured from
	// until the first sweep completes.
	StartedAt time.Time
	// LastSweepAt is when a sweep last completed with every machine re-derived.
	LastSweepAt time.Time
	// LastError is the most recent sweep's failure, cleared by the next fully successful sweep.
	LastError error
	// Granted and Revoked are cumulative since start. A rising Revoked is the org bus dropping
	// decisions, not this loop working as intended.
	Granted int
	Revoked int
}

func (w *ShareWatcher) Status() ShareStatus {
	w.mu.Lock()
	defer w.mu.Unlock()
	return ShareStatus{
		StartedAt: w.startedAt, LastSweepAt: w.lastAt, LastError: w.lastErr,
		Granted: w.granted, Revoked: w.revoked,
	}
}

// record publishes a sweep's outcome. `lastAt` advances only on a sweep in which *every* machine was
// re-derived: a partial sweep is exactly the condition an operator has to see, and treating it as a
// success would hide a database answering some queries and not others.
func (w *ShareWatcher) record(sweep ShareSweep, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.granted += sweep.Granted
	w.revoked += sweep.Revoked
	if err != nil {
		w.lastErr = err
		return
	}
	w.lastErr = nil
	w.lastAt = time.Now()
}

// ShareWatcher builds the backstop over a running Server, reading this node's uplinks and announcing
// through its hub.
//
// The same pairing argument MachinePlane makes: the machines this loop corrects must be exactly the
// machines this node holds uplinks for, and the frames must go to the same rooms every other
// announcement uses. A call site that could choose either would be able to build a watcher that
// swept one set and spoke to another, which is a backstop that reports success and corrects nothing.
func (s *Server) ShareWatcher(logger *slog.Logger, interval time.Duration) (*ShareWatcher, error) {
	return NewShareWatcher(ShareConfig{
		Store: s.store, Uplinks: s.machines, Announce: s,
		Logger: logger, Interval: interval,
	})
}
