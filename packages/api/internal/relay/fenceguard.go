package relay

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"
)

// F1's fence, enforced on the node that holds the *losing* uplink.
//
// # The hole this closes
//
// `Server.fenceOtherUplinks` disconnects a superseded writer by walking `uplink:<machineId>` -- a
// room, and therefore this process's sockets. With one node that is the whole population and the
// fence is exact. With two it is half of one: a state dir copied onto a second host produces two
// daemons that reconnect at the same moment through a load balancer, so the winner's hello and the
// loser's uplink land on *different* nodes about half the time. The winner's node claims the lease
// in Postgres, finds nothing to fence in its own room, and the loser goes on writing sessions for a
// machine it no longer holds -- over the top of the host that does. That is exactly the
// duplicate-writer state F1 exists to prevent, reintroduced by horizontal scaling.
//
// # Why this is not a broadcast
//
// The obvious fix is for the winner's node to publish "machine M was fenced" and for every node to
// close its own uplinks for M. It would work most of the time, and cluster.go's rule says that is
// not good enough: a pub/sub message is lost permanently if the loser's node is reconnecting its
// subscriber when it goes out, and what is lost here is not a stale UI -- it is a writer that keeps
// writing. Enforcement over a lossy channel is enforcement that fails silently.
//
// So the fence crosses the same way revocation and visibility cross, which is to say it does not
// cross at all. The authority is already durable and already shared: `public."MachineFence"` is a
// row, written in a serializable transaction, that both nodes can read. Each node therefore asks
// the row about *its own* uplinks and closes the ones the row has superseded. A node that was down
// when the claim happened enforces it when it comes back; a node partitioned from Redis enforces it
// anyway; a node partitioned from Postgres enforces nothing and says so at `/health`, which is the
// same failure mode -- and the same posture -- as the visibility sweep.
//
// # It runs on a single-node relay too
//
// Not because it is needed there -- `fenceOtherUplinks` is synchronous and exact within one process
// -- but because a guard that only runs in the rarer configuration is a guard nobody exercises. It
// is one query per interval regardless of how many machines are connected (see Sweep), so the cost
// of running it everywhere is a rounding error against the price of it being wrong the first time
// somebody adds a second replica.
//
// It also catches a case that has nothing to do with clustering: the TypeScript relay claiming the
// same machine's lease against the same database during the migration. That relay's uplinks are not
// in this process's rooms either.

// DefaultFenceInterval is how often each node re-reads the leases of the machines it holds uplinks
// for.
//
// Fifteen seconds. The exposure it bounds is a *second writer*, which is more urgent than a stale
// registry room and less urgent than a revoked token: the losing daemon can corrupt the session
// list for at most one interval, and the winner's writes take precedence in the store the moment
// they arrive. Shorter would be cheap -- it is one query -- but the number is chosen to be visibly
// tighter than the visibility sweep's 30s without pretending to be a synchronous guarantee, which
// it is not and cannot be across a process boundary.
const DefaultFenceInterval = 15 * time.Second

// fenceSweepBudget bounds the one query a sweep makes.
const fenceSweepBudget = 5 * time.Second

// FenceConfig wires a guard to the server whose uplinks it closes.
type FenceConfig struct {
	// Server owns the rooms, the machine registry and the registry store. Reached directly rather
	// than through an interface: they are one package, and a seam here would exist only to be
	// mocked.
	Server *Server
	Logger *slog.Logger
	// Interval defaults to DefaultFenceInterval.
	Interval time.Duration
}

// FenceGuard closes the uplinks on this node whose writer lease has been superseded.
type FenceGuard struct {
	server   *Server
	log      *slog.Logger
	interval time.Duration

	// sweepMu serialises Sweep against itself: Run calls it on a ticker and a test calls it
	// directly, and two in flight would each claim and close the same connection.
	sweepMu sync.Mutex

	mu        sync.Mutex
	startedAt time.Time
	lastAt    time.Time
	lastErr   error
	fenced    int
}

var errFenceNeedsServer = errors.New("relay: a fence guard needs the server whose uplinks it closes")

func NewFenceGuard(config FenceConfig) (*FenceGuard, error) {
	if config.Server == nil {
		return nil, errFenceNeedsServer
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	interval := config.Interval
	if interval <= 0 {
		interval = DefaultFenceInterval
	}
	return &FenceGuard{server: config.Server, log: logger, interval: interval, startedAt: time.Now()}, nil
}

// Run sweeps until the context is cancelled. Blocks; start it in a goroutine.
//
// A ticker, so a sweep that overruns on a slow database falls behind by one interval rather than
// stacking -- the same property VisibilityWatcher.Run relies on, for the same reason.
func (g *FenceGuard) Run(ctx context.Context) {
	ticker := time.NewTicker(g.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			g.Sweep(ctx)
		}
	}
}

// FenceSweep is what one sweep did. Diagnostics; nothing is authorized from it.
type FenceSweep struct {
	// Machines is how many machines this node holds an uplink for.
	Machines int
	// Uplinks is how many of those uplinks presented a writer lease and were therefore checkable.
	Uplinks int
	// Fenced is how many were closed. Non-zero is the duplicate-identity signature, and on this
	// path it specifically means the winner was on another node -- one on this node would have been
	// fenced synchronously by fenceOtherUplinks before this ever ran.
	Fenced int
	// Failed is true when the lease read did not come back. Nothing was closed.
	Failed bool
}

// Sweep re-reads the leases of the machines this node holds uplinks for, and closes the uplinks
// those leases have superseded.
//
// # One query, whatever the fleet size
//
// The machine ids come from this node's own uplink counts, so the read is `WHERE "machineId" =
// ANY($1)` over the machines *connected here* rather than a scan. A node holding no uplinks issues
// no query at all, which is the common case for a node that is only serving clients.
//
// # An uplink that presented no lease is left alone
//
// `uplink.hello` may omit `fenceEpoch`/`writerId` -- `live-core.ts` admits such a hello and so does
// onUplinkHello, because refusing it would disconnect daemons the TypeScript relay serves. An
// uplink with no claim is not ordered by the fence, so there is nothing to compare and nothing to
// enforce. Closing it on the strength of somebody else's lease would disconnect a working daemon
// for a claim it never made.
//
// **This is asymmetric with the synchronous guard, and the asymmetry is real rather than an
// oversight.** `fenceOtherUplinks` closes every other uplink in the room at the moment a claim
// supersedes, lease or no lease, because at that instant it *knows* a newer writer has just taken
// over. A periodic sweep knows no such thing: it sees a lease-less uplink and a row, and cannot
// tell a pre-F1 daemon that connected after the claim -- which must be left alone -- from one that
// connected before it, which should go. So a pre-F1 daemon on node A, superseded by a claim that
// landed on node B, keeps its uplink. Closing that would need the fence row observed at *this*
// connection's hello kept as a baseline, which is one more read on every hello for a case that
// needs a pre-F1 daemon, a duplicated state dir and two nodes at once. Named rather than closed.
// Found by an independent review.
//
// # Failing to read fails open
//
// The uplinks are left exactly as they are and the next tick retries, which is the visibility
// sweep's posture and the same argument: absence of evidence of supersession is not evidence of
// supersession, and inventing one out of a timeout would disconnect the only writer a machine has.
// The synchronous guard is unaffected -- a fence claimed through this node still closes this node's
// losers immediately, without waiting for a sweep.
func (g *FenceGuard) Sweep(ctx context.Context) FenceSweep {
	g.sweepMu.Lock()
	defer g.sweepMu.Unlock()

	machineIDs := g.server.machines.machinesWithUplinks()
	sweep := FenceSweep{Machines: len(machineIDs)}
	if len(machineIDs) == 0 {
		g.record(sweep, nil)
		return sweep
	}

	readCtx, cancel := context.WithTimeout(ctx, fenceSweepBudget)
	fences, err := g.server.registry.ReadMachineFences(readCtx, machineIDs)
	cancel()
	if err != nil {
		sweep.Failed = true
		if ctx.Err() == nil {
			g.log.Error("relay: could not re-read machine writer leases, so an uplink superseded "+
				"on another node is still writing to this one's registry. The synchronous fence is "+
				"unaffected for claims made through this node",
				"machines", len(machineIDs), "error", err)
		}
		g.record(sweep, err)
		return sweep
	}

	for _, machineID := range machineIDs {
		fence, known := fences[machineID]
		if !known {
			// No row: nothing has ever claimed this machine's lease, so nothing is superseded.
			continue
		}
		for _, conn := range g.server.hub.membersIn("uplink:" + machineID) {
			lease := conn.lease.Load()
			if lease == nil || conn.closing() {
				continue
			}
			sweep.Uplinks++
			if DecideFenceClaim(fence.state(), *lease) != FenceFenced {
				continue
			}
			if !conn.claimTerminal() {
				continue
			}
			sweep.Fenced++
			conn.send(event("fenced", machineFencedEvent{
				Type: "machine.fenced", MachineID: machineID, Reason: "identity-fenced",
				FenceEpoch: fence.FenceEpoch,
			}))
			// One goroutine per connection, deferred, for the reason the revocation sweep gives:
			// closeWith waits for the queued event to reach the wire, and a peer that has stopped
			// reading must not hold this loop -- and therefore every other machine's fence -- for
			// two seconds each.
			go conn.closeWith(int(CloseRevoked), "identity-fenced")
			g.log.Warn("relay: identity-fenced: closing an uplink whose writer lease was superseded "+
				"elsewhere. The winning claim was made against the database by another relay node "+
				"or another relay process; this machine's state dir appears to be running on more "+
				"than one host",
				"machine", machineID, "connection", conn.id,
				"claimed", lease.FenceEpoch, "holds", fence.FenceEpoch)
		}
	}

	g.record(sweep, nil)
	return sweep
}

// FenceStatus is what an operator can learn without a database round trip.
type FenceStatus struct {
	// StartedAt is when the guard was constructed, and is the baseline staleness is measured from
	// until the first sweep completes.
	StartedAt time.Time
	// LastSweepAt is when a sweep last completed without a read failure.
	LastSweepAt time.Time
	// LastError is the most recent failure, cleared by the next success.
	LastError error
	// Fenced counts uplinks this guard has closed since start.
	Fenced int
}

func (g *FenceGuard) Status() FenceStatus {
	g.mu.Lock()
	defer g.mu.Unlock()
	return FenceStatus{StartedAt: g.startedAt, LastSweepAt: g.lastAt, LastError: g.lastErr, Fenced: g.fenced}
}

func (g *FenceGuard) record(sweep FenceSweep, err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.fenced += sweep.Fenced
	if err != nil {
		g.lastErr = err
		return
	}
	g.lastErr = nil
	g.lastAt = time.Now()
}
