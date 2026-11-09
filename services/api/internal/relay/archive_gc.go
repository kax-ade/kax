package relay

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"sync"
	"time"
)

// The archive garbage collector: `packages/relay/src/archive/gc.ts`, ported.
//
// Two sweeps on one timer:
//
//   - **Unconfirmed chunks.** A slot claimed by `POST /archives/{id}/chunks` whose upload never
//     completed. Without a sweep these accumulate forever, one row per abandoned upload, each
//     naming an object that may or may not exist.
//   - **Expired archives.** `Workspace.archiveRetentionDays` is a promise a workspace makes about
//     how long transcripts are kept. Nothing in the Go relay has ever enforced it: the column is
//     read at `archive_pgstore.go` and used for nothing, so a workspace that set 30 days kept
//     everything forever and had no way to find out.
//
// # This is the piece a route-parity check cannot see
//
// Every other behaviour the migration moves is reachable from an HTTP path or a WebSocket frame,
// so a missing one shows up as a 404 or an unanswered event. This one is a background timer. Its
// absence produces no error anywhere: retention silently stops being a promise and abandoned chunk
// slots are never reclaimed. That is why the *disabled* state below is on the startup line and
// in `/health` rather than being merely the default.
//
// Neither sweep collects an **orphan** -- an object no row names any more -- and no sweep ever
// will while both delete by the `objectKey` read off a row. That leak is real, bounded and
// uncollected; `cadre-relay archive-audit` reports one (internal/relay/archive_orphans.go), and
// deploy/README.md's "Orphaned archive objects" section is where an operator is told what it costs
// and what the three moves are.
//
// # Why it ships disabled, and what the flag replaces
//
// archive_routes.go argued the sweep should not be ported until the archive tables had a writer
// generation of their own (§10.1), because a sweep running in both binaries is two destructive
// writers on a table group nothing fences. That argument is answered here by a deployment switch
// rather than by a generation, and the switch is weaker in one specific way that is worth stating:
// The writer-generation fence *refused* a second writer, while CADRE_RELAY_ARCHIVE_GC only records
// that an operator promised there is not one.
//
// What makes the weaker mechanism sufficient for this particular sweep is that every step of it is
// idempotent and tolerant of having already happened:
//
//   - Deleting an object that is already gone is a success, not an error (see S3ArchiveStorage's
//     DeleteObject). A 404 during a retry -- or from the other relay having got there first -- is
//     the ordinary case.
//   - Every row delete is a *compare-and-delete*: it names the state the sweep observed, so a row
//     that changed under it is left alone, and a row that another sweeper already deleted reports
//     "nothing to do" rather than failing.
//
// So two sweepers on one database and one bucket produce duplicated work, not corruption. The flag
// exists because duplicated work here is still worth avoiding -- it doubles the destructive load
// on an unfenced table group, doubles the exposure to the confirm race described on
// sweepUnconfirmedChunks, and leaves no operator answer to "which binary is authoritative" -- and
// because the spec sequences code and activation as separate steps. It is not load-bearing for
// correctness, which is exactly why it can be a flag.
//
// The same reasoning answers the multi-replica question: two `cadre-relay` replicas with the flag
// on do not need a lease. They race, and the race is benign for the reasons above. A lease over
// RedisCluster (see fenceguard.go for the pattern) would buy a halving of the scan cost, which is
// one indexed query per workspace per hour; it is not bought here because a lease that can be held
// by a crashed holder is a sweep that silently stops, and a sweep that silently stops is the
// failure this whole file exists to end. If a future step of the sweep ever stops being idempotent
// -- a counter decrement, a "deleted" tombstone -- that trade flips and a lease becomes required.
//
// # Deletion order: objects first, then the row
//
// The two orders fail differently and only one of them is recoverable.
//
//   - **Row first.** A crash, or an object store that refuses, between the row delete and the
//     object delete leaves an object whose row is gone. The row was the only record of that
//     object's key, so no later sweep can ever find it: the leak is permanent, and reclaiming it
//     takes something outside this file -- `cadre-relay archive-audit` names such an object by
//     diffing the bucket against the rows (archive_orphans.go), and the deletion is then an
//     operator's, by hand. A bucket lifecycle rule is **not** the answer and deploy/README.md
//     says why: an orphan carries no marker separating it from live ciphertext at the same prefix
//     and any age, so an age-based expiry deletes archives people still expect to open.
//   - **Objects first.** The same interruption leaves a row whose objects are gone. That state is
//     *self-healing*: the archive is still past its retention, so the next sweep lists it again,
//     re-deletes the objects (all 404, all tolerated) and completes the row delete. Nothing is
//     ever unreclaimable.
//
// So: objects first. And the failure of an object delete **aborts that one archive** rather than
// proceeding to the row -- which is where this departs from gc.ts, whose `catch {}` swallows the
// failure and deletes the row anyway, converting every refused object delete into the permanent
// leak the order was chosen to avoid.
//
// The residual, stated rather than hidden: between listing an archive's chunks and deleting their
// objects, a writer could confirm a new chunk on that archive. The compare-and-delete then refuses
// the row (its `updatedAt` has moved past the cutoff) and the archive survives, but the objects
// already deleted are gone. The window is milliseconds against a retention measured in days, the
// alternative order trades it for a permanent leak, and the refusal is logged at error level
// rather than counted silently -- which is more than gc.ts does, where the row is deleted and the
// event has no trace at all.

// DefaultArchiveGCInterval is how often the sweeps run. `config.ts`'s
// DEFAULT_ARCHIVE_GC_INTERVAL_MS, so both relays sweep on the same cadence.
const DefaultArchiveGCInterval = time.Hour

// maxRetentionDays is the longest retention window a time.Duration can represent. A larger
// `archiveRetentionDays` is accepted and stored, and the sweep reads it as "keep forever".
const maxRetentionDays = int(math.MaxInt64 / int64(24*time.Hour))

// DefaultArchiveUnconfirmedTTL is how long an unconfirmed chunk survives.
// `config.ts`'s DEFAULT_ARCHIVE_UNCONFIRMED_TTL_MS.
//
// Twenty-four hours is far longer than any upload, which is the point: the row is a *claim* on a
// slot, and a claim deleted while its writer is still working destroys an object nothing will
// re-upload. The cost of being generous is a row.
const DefaultArchiveUnconfirmedTTL = 24 * time.Hour

// archiveGCUnconfirmedScanLimit bounds one pass over the unconfirmed chunks.
//
// `listUnconfirmedChunksOlderThan` in the TypeScript store has no limit at all, so a relay coming
// back after a long outage reads every abandoned slot in the deployment into memory in one query.
// Bounded here, and the remainder is swept on the next tick rather than in one burst -- the rows
// are not going anywhere, and a sweep that has to succeed completely to make any progress makes
// none at all on the deployment that needs it most.
const archiveGCUnconfirmedScanLimit = 5000

// archiveGCItemBudget bounds the store and object-store calls for one item.
//
// Per item rather than per sweep, so one hung object delete costs that archive its pass rather
// than cancelling every archive behind it -- the same shape visibility.go uses per user, and for
// the same reason.
const archiveGCItemBudget = 30 * time.Second

// ArchiveGCStaleFactor is how many intervals a sweep may miss before `/health` reports it down.
//
// Three, matching VisibilitySweepBudgetFactor: a sweep's cost grows with the number of workspaces
// and archives, so one that lands late is ordinary and must not flap the status.
const ArchiveGCStaleFactor = 3

// ArchiveGCBudget is the staleness budget for a given sweep interval.
//
// Exported for the same reason VisibilitySweepBudget is: only the binary knows the configured
// interval, and a health route judging an hourly sweep against a fixed budget would be wrong in
// both directions the moment an operator moved it.
func ArchiveGCBudget(interval time.Duration) time.Duration {
	if interval <= 0 {
		interval = DefaultArchiveGCInterval
	}
	return ArchiveGCStaleFactor * interval
}

// ArchiveObjectDeleter is the object store's destructive half, deliberately **not** part of
// ArchiveStorage.
//
// ArchiveStorage is what the nine archive routes hold, and it mints URLs and nothing else: no
// route has ever had a reason to destroy ciphertext, and TestTheObjectStoreSeamCannotDeleteObjects
// keeps it that way. This interface is the one seam that can, it is held only by the sweep below,
// and a route that wanted it would have to be handed a different value.
//
// Deleting a key that is not there is a **success**. That is not leniency: the sweep's whole
// recovery story is that a second pass re-deletes objects a first pass already removed, so a
// "missing" answer has to be indistinguishable from "deleted" or every retry would report a
// failure and hold the row hostage forever. It matches `deleteObject` in `s3.ts`, whose caller
// swallows the error outright.
type ArchiveObjectDeleter interface {
	DeleteObject(ctx context.Context, objectKey string) error
}

// ArchiveRetentionWindow is one workspace's retention promise, as the sweep needs it.
//
// Two fields rather than `org.Workspace`, so `internal/relay` does not take a dependency on
// `internal/org` for a name and a timestamp it never reads. The *query* is still org's --
// `cmd/cadre-relay` adapts `org.Repository` to this interface -- which is what keeps the `> 0`
// rule in one place with one test.
type ArchiveRetentionWindow struct {
	WorkspaceID string
	// RetentionDays is `Workspace.archiveRetentionDays`. **Zero means keep forever**, and so does
	// anything negative; only a positive value is a window. See sweepExpiredArchives.
	RetentionDays int
}

// ArchiveRetentionSource lists the workspaces that set a finite retention.
//
// Implemented in production by `internal/org.Repository.ListWorkspacesWithArchiveRetention`, whose
// SQL already filters `archiveRetentionDays > 0` and whose test
// (TestListWorkspacesWithArchiveRetentionSkipsTheUnboundedOnes) is the fence on that filter. The
// sweep applies the rule a second time anyway -- see sweepExpiredArchives.
type ArchiveRetentionSource interface {
	ListWorkspacesWithArchiveRetention(ctx context.Context) ([]ArchiveRetentionWindow, error)
}

// ArchiveGCStore is the row half of the sweep.
//
// Every delete is a compare-and-delete carrying the state the sweep observed, which is what makes
// the whole thing safe to run twice concurrently and safe to interrupt. `store.ts`'s equivalents
// take an id alone.
type ArchiveGCStore interface {
	// ListUnconfirmedChunksOlderThan reads unconfirmed chunk slots created before `cutoff`,
	// oldest first, at most `limit` of them.
	ListUnconfirmedChunksOlderThan(ctx context.Context, cutoff time.Time, limit int) ([]ArchiveChunk, error)
	// DeleteUnconfirmedArchiveChunk deletes one slot **only if it is still unconfirmed and still
	// names `objectKey`**. False means the row changed under the sweep or was already gone, and
	// is not an error.
	DeleteUnconfirmedArchiveChunk(ctx context.Context, archiveID string, index int, objectKey string) (bool, error)
	// ListUnconfirmedProjectionsOlderThan reads abandoned projection slots created before `cutoff`,
	// oldest first, at most `limit` of them. Projections get the same abandoned-upload sweep chunks
	// do: a register whose confirm never landed leaves an object nothing else will ever collect.
	ListUnconfirmedProjectionsOlderThan(ctx context.Context, cutoff time.Time, limit int) ([]ArchiveProjection, error)
	// DeleteUnconfirmedArchiveProjection deletes one revision **only if it is still unconfirmed and
	// still names `objectKey`**, with DeleteUnconfirmedArchiveChunk's contract.
	DeleteUnconfirmedArchiveProjection(ctx context.Context, archiveID string, revision int, objectKey string) (bool, error)
	// ListSessionArchivesByWorkspace reads a workspace's archives.
	ListSessionArchivesByWorkspace(ctx context.Context, workspaceID string) ([]SessionArchive, error)
	// ListArchiveChunks reads an archive's chunks, epoch then index ascending.
	ListArchiveChunks(ctx context.Context, archiveID string) ([]ArchiveChunk, error)
	// ListArchiveProjections reads an archive's portable-transcript revisions, confirmed or not.
	// Their objects go with the archive exactly as its chunks' do.
	ListArchiveProjections(ctx context.Context, archiveID string) ([]ArchiveProjection, error)
	// DeleteExpiredSessionArchive deletes one archive **only if it has not been updated since
	// `notUpdatedAfter`**, cascading to its chunks and key wraps. False means it was written to
	// after the cutoff was computed, or was already gone.
	DeleteExpiredSessionArchive(ctx context.Context, archiveID string, notUpdatedAfter time.Time) (bool, error)
}

// ArchiveGCConfig wires the sweep. The zero value is **disabled**, which is the default the
// migration needs: see the file header.
type ArchiveGCConfig struct {
	// Enabled turns the sweep on. False makes Run return immediately and Sweep a no-op that asks
	// the store nothing at all.
	Enabled bool
	// Interval defaults to DefaultArchiveGCInterval.
	Interval time.Duration
	// UnconfirmedTTL defaults to DefaultArchiveUnconfirmedTTL.
	UnconfirmedTTL time.Duration
	// Archives is the row half. Required when Enabled.
	Archives ArchiveGCStore
	// Workspaces is the retention half. Nil runs the unconfirmed sweep alone, which is what a
	// deployment gets if it has no way to read `Workspace` -- stated rather than silent, because
	// "retention is not enforced" must never be indistinguishable from "nothing has expired".
	Workspaces ArchiveRetentionSource
	// Storage is the object store. **Required when Enabled**: see NewArchiveGC.
	Storage ArchiveObjectDeleter
	Logger  *slog.Logger
	// Now is the clock, injectable so a cutoff can be tested without waiting for one.
	Now func() time.Time
}

// ArchiveSweep is what one pass did. Diagnostics; nothing is authorized from it.
type ArchiveSweep struct {
	// UnconfirmedChunks is how many abandoned slots were deleted.
	UnconfirmedChunks int
	// ExpiredArchives is how many archives were deleted for exceeding their workspace's retention.
	ExpiredArchives int
	// Objects is how many object keys were deleted (or confirmed already gone).
	Objects int
	// Failed is how many items -- a chunk, an archive, a workspace listing -- could not be
	// completed. Their rows are unchanged and the next sweep retries them.
	Failed int
	// Refused is how many compare-and-deletes were declined because the row had changed. Not a
	// failure: it is the guard doing its job. Counted separately because a non-zero value on a
	// quiet deployment means a writer and the sweep are contending, which is worth seeing.
	Refused int
}

// ArchiveGCStatus is what `/health` and an operator can learn without a database round trip.
type ArchiveGCStatus struct {
	// Enabled is false for a relay that has not been told to sweep. `/health` reports that as
	// `disabled` and **degrades**, because on a deployment past the cutover it means retention is
	// not being enforced by anything.
	Enabled bool
	// Interval is the configured cadence, from which the staleness budget is derived.
	Interval time.Duration
	// StartedAt is when the sweeper was built; staleness is measured from it until the first
	// sweep completes, so a relay does not report stale for the first interval of its life.
	StartedAt time.Time
	// LastSweepAt is when a sweep last completed with nothing failed.
	LastSweepAt time.Time
	// LastError is the most recent sweep's failure, cleared by the next fully successful one.
	LastError error
	// Sweeps, Chunks, Archives and Objects are cumulative since start.
	Sweeps   int
	Chunks   int
	Archives int
	Objects  int
}

// ArchiveGC runs both sweeps on an interval.
type ArchiveGC struct {
	config ArchiveGCConfig

	// sweepMu serialises Sweep against itself: Run calls it on a ticker and a test calls it
	// directly, and two passes in flight would each delete objects the other is about to.
	sweepMu sync.Mutex

	mu        sync.Mutex
	startedAt time.Time
	lastAt    time.Time
	lastErr   error
	sweeps    int
	chunks    int
	archives  int
	objects   int
}

var (
	errArchiveGCNeedsStore = errors.New("relay: an enabled archive sweep needs an archive store")
	// errArchiveGCNeedsStorage is refused rather than degraded on purpose. A sweep that deleted
	// rows it cannot delete objects for would turn every expiry into an object nothing can ever
	// find again -- the row is the only place its key is written down. `gc.ts` tolerates
	// `storage === undefined` and deletes the rows anyway.
	errArchiveGCNeedsStorage = errors.New("relay: an enabled archive sweep needs an object store: " +
		"deleting an archive row whose objects cannot be deleted leaks ciphertext no later sweep " +
		"can address")
)

func NewArchiveGC(config ArchiveGCConfig) (*ArchiveGC, error) {
	if config.Enabled {
		if config.Archives == nil {
			return nil, errArchiveGCNeedsStore
		}
		if config.Storage == nil {
			return nil, errArchiveGCNeedsStorage
		}
	}
	if config.Logger == nil {
		config.Logger = slog.New(slog.DiscardHandler)
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.Interval <= 0 {
		config.Interval = DefaultArchiveGCInterval
	}
	if config.UnconfirmedTTL <= 0 {
		config.UnconfirmedTTL = DefaultArchiveUnconfirmedTTL
	}
	return &ArchiveGC{config: config, startedAt: config.Now()}, nil
}

// Run sweeps until the context is cancelled. Blocks; start it in a goroutine.
//
// **The first sweep is eager**, before the first tick, which is what `server.ts` does with its
// trailing `void sweep()`. With an hourly interval a lazy first tick is an hour of unenforced
// retention after every deploy, and on a relay restarted more often than the interval retention
// would never be enforced at all.
//
// A ticker rather than a sleep loop, so a sweep that overruns its interval falls behind by one
// interval instead of accumulating a backlog of passes that each re-read the same rows.
func (g *ArchiveGC) Run(ctx context.Context) {
	if !g.config.Enabled {
		// Loud, and specific about the consequence rather than the setting. A relay that is not
		// sweeping looks identical from every other angle to one with nothing to sweep.
		g.config.Logger.Warn("relay: the archive sweep is disabled, so Workspace.archiveRetentionDays " +
			"is not enforced by this relay and unconfirmed chunk slots accumulate. Set " +
			EnvArchiveGC + "=true once the TypeScript relay is stopped")
		return
	}
	g.Sweep(ctx)
	ticker := time.NewTicker(g.config.Interval)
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

// Sweep runs both passes once.
//
// A disabled sweep asks the store nothing -- not "reads and discards", nothing -- which is what
// TestTheArchiveSweepIsOffUnlessAskedFor asserts by counting store calls rather than surviving
// rows.
func (g *ArchiveGC) Sweep(ctx context.Context) ArchiveSweep {
	if !g.config.Enabled {
		return ArchiveSweep{}
	}
	g.sweepMu.Lock()
	defer g.sweepMu.Unlock()

	var sweep ArchiveSweep
	var lastErr error

	chunks, chunkErr := g.sweepUnconfirmedChunks(ctx, &sweep)
	sweep.UnconfirmedChunks = chunks
	if chunkErr != nil {
		lastErr = chunkErr
	}

	archives, archiveErr := g.sweepExpiredArchives(ctx, &sweep)
	sweep.ExpiredArchives = archives
	if archiveErr != nil {
		lastErr = archiveErr
	}

	if sweep.Failed > 0 {
		// Loud, and specific about what has stopped: the rows survive, so nothing has been lost --
		// what has stopped is reclamation, and an operator who does not hear about it learns of it
		// as a bucket bill.
		g.config.Logger.Error("relay: the archive sweep could not complete every item; those rows "+
			"and their objects are unchanged and will be retried on the next pass",
			"failed", sweep.Failed, "chunks", sweep.UnconfirmedChunks,
			"archives", sweep.ExpiredArchives, "error", lastErr)
	}
	if sweep.UnconfirmedChunks > 0 || sweep.ExpiredArchives > 0 {
		g.config.Logger.Info("relay: archive sweep",
			"unconfirmed_chunks", sweep.UnconfirmedChunks, "expired_archives", sweep.ExpiredArchives,
			"objects", sweep.Objects, "refused", sweep.Refused)
	}
	g.record(sweep, lastErr)
	return sweep
}

// sweepUnconfirmedChunks deletes abandoned chunk slots older than the TTL.
//
// # The order, and the one race the guard cannot close
//
// Object first, then the row, for the reason in the file header. The row delete is conditional on
// the slot still being unconfirmed and still naming the object key the sweep observed, so a slot
// that a writer re-stamped or confirmed in the meantime is left intact.
//
// The guard does not undo an object delete that already happened, and that residual is worth
// naming because it is inherited: `claimChunkSlot` re-stamps an abandoned slot **without moving
// its `createdAt`**, so a slot first claimed more than a TTL ago stays eligible for this sweep
// however recently it was re-claimed. A daemon resuming a long-dormant archive can therefore have
// its fresh upload's object deleted by a sweep that read the row a moment earlier. `gc.ts` has the
// identical exposure and no guard at all: there the *row* goes too, so the daemon's `confirm`
// answers 404 and the archive is short a chunk. Here the row survives and the failure is a chunk
// whose object is missing, which `confirm` cannot detect either -- so it is logged.
//
// Fixing it properly means bumping `createdAt` on re-stamp, which is a change to the registration
// path rather than to the sweep, and is not made here.
func (g *ArchiveGC) sweepUnconfirmedChunks(ctx context.Context, sweep *ArchiveSweep) (int, error) {
	cutoff := g.config.Now().Add(-g.config.UnconfirmedTTL)
	stale, err := g.config.Archives.ListUnconfirmedChunksOlderThan(ctx, cutoff, archiveGCUnconfirmedScanLimit)
	if err != nil {
		sweep.Failed++
		return 0, err
	}

	deleted := 0
	var lastErr error
	for _, chunk := range stale {
		if ctx.Err() != nil {
			return deleted, ctx.Err()
		}
		itemCtx, cancel := context.WithTimeout(ctx, archiveGCItemBudget)
		err := g.config.Storage.DeleteObject(itemCtx, chunk.ObjectKey)
		if err != nil {
			cancel()
			// Isolated to this chunk. Its row stays, so the object remains addressable and the
			// next pass retries it -- which is the whole reason the object goes first.
			sweep.Failed++
			lastErr = err
			g.config.Logger.Warn("relay: could not delete an abandoned chunk's object; its row is "+
				"kept so the next sweep can retry",
				"archive", chunk.ArchiveID, "index", chunk.Index, "error", err)
			continue
		}
		sweep.Objects++
		removed, err := g.config.Archives.DeleteUnconfirmedArchiveChunk(itemCtx, chunk.ArchiveID, chunk.Index, chunk.ObjectKey)
		cancel()
		if err != nil {
			sweep.Failed++
			lastErr = err
			continue
		}
		if !removed {
			// The slot was confirmed or re-stamped between the listing and now, and its object has
			// just been deleted. Error rather than debug: this is ciphertext loss that no route
			// can detect, and an operator seeing it repeatedly has a writer contending with the
			// sweep.
			sweep.Refused++
			g.config.Logger.Error("relay: an abandoned chunk slot changed while the sweep was "+
				"deleting its object; the row was left alone but the object is gone",
				"archive", chunk.ArchiveID, "index", chunk.Index, "object_key", chunk.ObjectKey)
			continue
		}
		deleted++
	}
	// Projection slots, on the same cutoff and in the same pass: an abandoned register/confirm
	// leaves an object no reader will ever be handed (the contents route hands out confirmed
	// revisions only) and that no other sweep can address. See sweepUnconfirmedProjections.
	removed, err := g.sweepUnconfirmedProjections(ctx, cutoff, sweep)
	deleted += removed
	if err != nil {
		lastErr = err
	}
	return deleted, lastErr
}

// sweepUnconfirmedProjections is sweepUnconfirmedChunks for the portable-transcript table.
//
// Separate function rather than a loop over both row kinds, because the two are addressed
// differently -- an index for a chunk, a revision for a projection -- and the fused version would
// carry a sum type for the privilege of one `for`.
//
// Three things are deliberately *not* shared with the chunk sweep. The cutoff, which is passed in so
// both halves of one pass measure from the same instant. The guard semantics, which are the same and
// are re-stated rather than factored out: a slot that was confirmed or re-stamped under the sweep
// keeps its row. And the failure isolation, which has to be per item here too -- one unreachable
// object must not stop the rest of the archive's abandoned revisions from being collected.
func (g *ArchiveGC) sweepUnconfirmedProjections(ctx context.Context, cutoff time.Time, sweep *ArchiveSweep) (int, error) {
	stale, err := g.config.Archives.ListUnconfirmedProjectionsOlderThan(ctx, cutoff, archiveGCUnconfirmedScanLimit)
	if err != nil {
		sweep.Failed++
		return 0, err
	}

	deleted := 0
	var lastErr error
	for _, projection := range stale {
		if ctx.Err() != nil {
			return deleted, ctx.Err()
		}
		itemCtx, cancel := context.WithTimeout(ctx, archiveGCItemBudget)
		err := g.config.Storage.DeleteObject(itemCtx, projection.ObjectKey)
		if err != nil {
			cancel()
			sweep.Failed++
			lastErr = err
			g.config.Logger.Warn("relay: could not delete an abandoned projection's object; its "+
				"row is kept so the next sweep can retry",
				"archive", projection.ArchiveID, "revision", projection.Revision, "error", err)
			continue
		}
		sweep.Objects++
		removed, err := g.config.Archives.DeleteUnconfirmedArchiveProjection(
			itemCtx, projection.ArchiveID, projection.Revision, projection.ObjectKey)
		cancel()
		if err != nil {
			sweep.Failed++
			lastErr = err
			continue
		}
		if !removed {
			sweep.Refused++
			g.config.Logger.Error("relay: an abandoned projection slot changed while the sweep "+
				"was deleting its object; the row was left alone but the object is gone",
				"archive", projection.ArchiveID, "revision", projection.Revision,
				"object_key", projection.ObjectKey)
			continue
		}
		deleted++
	}
	return deleted, lastErr
}

// sweepExpiredArchives deletes archives whose workspace retention window has elapsed.
//
// Measured from the archive's **`updatedAt`**, matching gc.ts, so an archive still being written
// to is never swept out from under its session however old it is.
//
// The `retentionDays <= 0` guard is applied here as well as in the source's SQL, and that
// duplication is deliberate: ArchiveRetentionSource is a seam, a second implementation of it is a
// dozen lines, and reading zero as a cutoff deletes every archive in every workspace that never
// configured retention. A rule whose only enforcement is somebody else's WHERE clause is a rule
// waiting to be dropped.
func (g *ArchiveGC) sweepExpiredArchives(ctx context.Context, sweep *ArchiveSweep) (int, error) {
	if g.config.Workspaces == nil {
		return 0, nil
	}
	windows, err := g.config.Workspaces.ListWorkspacesWithArchiveRetention(ctx)
	if err != nil {
		sweep.Failed++
		return 0, err
	}

	deleted := 0
	var lastErr error
	for _, window := range windows {
		if ctx.Err() != nil {
			return deleted, ctx.Err()
		}
		// Zero is the column default and means "keep forever". So does anything negative, which
		// only a corrupt row or a second implementation could produce -- and which read as a
		// cutoff would place it in the *future* and expire everything.
		if window.RetentionDays <= 0 {
			continue
		}
		// A window longer than a time.Duration can hold (about 292 years) would overflow the
		// multiplication below into a *future* cutoff and expire everything. Nothing that old
		// exists, so such a window keeps forever -- the same answer as zero.
		if window.RetentionDays > maxRetentionDays {
			continue
		}
		cutoff := g.config.Now().Add(-time.Duration(window.RetentionDays) * 24 * time.Hour)
		archives, err := g.config.Archives.ListSessionArchivesByWorkspace(ctx, window.WorkspaceID)
		if err != nil {
			// One workspace's unreadable list must not cost the workspaces behind it.
			sweep.Failed++
			lastErr = err
			g.config.Logger.Warn("relay: could not list a workspace's archives; its retention is "+
				"not enforced this pass", "workspace", window.WorkspaceID, "error", err)
			continue
		}
		for _, archive := range archives {
			if ctx.Err() != nil {
				return deleted, ctx.Err()
			}
			// Another workspace's archive is never this window's to expire, whatever the store
			// returned (#169 §D). The Postgres listing already filters by workspace; this is the
			// same belt-and-braces rule as the `<= 0` guard above, for a seam with one
			// implementation today and two tomorrow.
			if archive.WorkspaceID != window.WorkspaceID {
				continue
			}
			if archive.UpdatedAt > cutoff.UnixMilli() {
				continue
			}
			removed, err := g.expireArchive(ctx, archive, cutoff, sweep)
			if err != nil {
				lastErr = err
				continue
			}
			if removed {
				deleted++
			}
		}
	}
	return deleted, lastErr
}

// expireArchive deletes one archive's objects and then its row.
//
// A single failed object delete **aborts this archive** and leaves the row, which is the departure
// from gc.ts described in the file header: a row deleted after a failed object delete is an object
// no sweep can ever address again.
func (g *ArchiveGC) expireArchive(ctx context.Context, archive SessionArchive, cutoff time.Time, sweep *ArchiveSweep) (bool, error) {
	itemCtx, cancel := context.WithTimeout(ctx, archiveGCItemBudget)
	defer cancel()

	chunks, err := g.config.Archives.ListArchiveChunks(itemCtx, archive.ID)
	if err != nil {
		sweep.Failed++
		return false, err
	}
	for _, chunk := range chunks {
		if err := g.config.Storage.DeleteObject(itemCtx, chunk.ObjectKey); err != nil {
			sweep.Failed++
			g.config.Logger.Warn("relay: could not delete an expired archive's object; the archive "+
				"is kept whole so the next sweep can retry",
				"archive", archive.ID, "index", chunk.Index, "error", err)
			return false, err
		}
		sweep.Objects++
	}
	// Projection objects too, before the row, for the same reason: the cascade below removes the
	// only rows that name them, and an object no row names is one no sweep can ever reach.
	projections, err := g.config.Archives.ListArchiveProjections(itemCtx, archive.ID)
	if err != nil {
		sweep.Failed++
		return false, err
	}
	for _, projection := range projections {
		if err := g.config.Storage.DeleteObject(itemCtx, projection.ObjectKey); err != nil {
			sweep.Failed++
			g.config.Logger.Warn("relay: could not delete an expired archive's projection object; "+
				"the archive is kept whole so the next sweep can retry",
				"archive", archive.ID, "revision", projection.Revision, "error", err)
			return false, err
		}
		sweep.Objects++
	}

	// The chunk, projection and key-wrap rows go with it: both tables are ON DELETE CASCADE on `archiveId`, so
	// this is one statement rather than gc.ts's row-per-chunk loop, and it is atomic -- there is no
	// state in which some of an archive's chunk rows are gone and the archive is not.
	removed, err := g.config.Archives.DeleteExpiredSessionArchive(itemCtx, archive.ID, cutoff)
	if err != nil {
		sweep.Failed++
		return false, err
	}
	if !removed {
		// Either another sweeper got here first (benign, and expected while two relays run), or a
		// writer touched the archive after its objects were listed. The second is ciphertext loss
		// and cannot be told apart from the first here, so it is reported at error level.
		sweep.Refused++
		g.config.Logger.Error("relay: an expired archive was not deleted after its objects were; "+
			"it was either already gone or written to during the sweep",
			"archive", archive.ID, "objects", len(chunks))
		return false, nil
	}
	return true, nil
}

func (g *ArchiveGC) Status() ArchiveGCStatus {
	g.mu.Lock()
	defer g.mu.Unlock()
	return ArchiveGCStatus{
		Enabled:   g.config.Enabled,
		Interval:  g.config.Interval,
		StartedAt: g.startedAt,
		// The zero value while nothing has swept yet, which health reads as "measure from
		// StartedAt" rather than as "stale since 1970".
		LastSweepAt: g.lastAt,
		LastError:   g.lastErr,
		Sweeps:      g.sweeps,
		Chunks:      g.chunks,
		Archives:    g.archives,
		Objects:     g.objects,
	}
}

// record publishes a sweep's outcome.
//
// `lastAt` advances only on a pass in which *nothing* failed. A partial sweep is exactly the
// condition `/health` has to report: an object store refusing one key in ten looks, by row counts
// alone, like a deployment where nothing has expired.
func (g *ArchiveGC) record(sweep ArchiveSweep, err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sweeps++
	g.chunks += sweep.UnconfirmedChunks
	g.archives += sweep.ExpiredArchives
	g.objects += sweep.Objects
	if err != nil || sweep.Failed > 0 {
		if err == nil {
			err = errors.New("relay: the archive sweep could not complete every item")
		}
		g.lastErr = err
		return
	}
	g.lastErr = nil
	g.lastAt = g.config.Now()
}
