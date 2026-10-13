package relay

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

// The orphaned-object audit: issue #157's other half, and deliberately **only** its reporting half.
//
// # What an orphan is, and why nothing in this repository could find one before this file
//
// Every archive object is addressed by `ArchiveChunk.objectKey`, and both sweeps in archive_gc.go
// delete by the key read off a row. An object whose row stopped naming it is therefore invisible to
// the whole binary -- nothing knows its key, so nothing can delete it, and the bucket keeps
// charging for it. Three ordinary things produce one:
//
//   - **A superseded writer's late upload.** A presigned PUT stays valid for its whole TTL whatever
//     the writer lease does afterwards, which is why chunkObjectKey carries a fence epoch: the
//     loser writes `…-e1-0.bin` while the holder's row names `…-e2-0.bin`. The collision is what
//     the epoch prevents; the loser's object is what it costs.
//   - **A re-claimed slot.** claimChunkSlot overwrites `keyId` and `objectKey` on a row that is
//     still unconfirmed, so anything the previous claim uploaded loses its only reference. A key
//     rotation orphans one the same way.
//   - **A restore.** deploy/backup.sh dumps Postgres before it tars the object store, so an object whose row
//     was claimed after the dump and whose upload landed before the tar comes back with no row.
//
// # This reports. It does not delete, and that is the decision rather than an unfinished edge
//
// A `ListObjects` sweep that deletes what it cannot find a row for is one bug away from destroying
// ciphertext no read path can reconstruct, to reclaim one object per rotation. So the diff is
// built, tested and handed to an operator, and the `DELETE` is theirs to issue against a list they
// have looked at. ArchiveObjectLister has one method and it enumerates;
// TestTheOrphanAuditSeamCannotDeleteOrWriteAnything fails if that stops being true, and
// ArchiveStorage -- the seam the nine archive routes hold -- still cannot enumerate *or* delete
// (TestTheObjectStoreSeamCannotDeleteObjects).
//
// # Why the diff is sound, and the one ordering it rests on
//
// A chunk row is committed **before** the presigned PUT that fills it exists: archive_routes.go
// calls Storage.PresignPut only after Archives.RegisterArchiveChunk has returned, and that
// registration is its own serializable transaction. So an object can never appear at a key that no
// committed row has named, and "in the bucket but in no row" can only mean the row stopped naming
// it -- never that it has not started yet.
//
// That argument holds only if the rows are read **after** the listing finishes. Read them first and
// a slot claimed in between yields an object whose row the snapshot never saw, which is exactly the
// false positive that turns into a deleted live archive further down the line. The order is
// therefore a tested property, not a convention: see
// TestTheOrphanAuditReadsRowsOnlyAfterTheListingFinishes.
//
// The row read is **one statement**, for the same reason in a second place: several paged reads are
// several snapshots, and a row committed between two of them can be missed entirely. See
// ArchiveOrphanStore, where the keyset version that was written first is described along with the
// two rows it loses.
//
// # The residual, stated rather than implied
//
// What the two rules above buy is that everything committed *before the row statement ran* is seen.
// They cannot cover a row committed **after** it: an object listed at 12:00 whose key is claimed
// again at 12:05 is on a report produced at 12:01. Reaching that state needs a key to be recomputed
// identically -- same workspace, session, `keyId`, fence epoch and index, after the row that held it
// was deleted -- because `SessionArchive.currentKeyId` and the fence epoch both only ever increase.
// It is narrow, and it is not zero, which is the honest reason this file produces a report a human
// reads rather than a list a timer deletes. The report says which instant it is from, and MinAge is
// the margin over the time between reading it and acting on it.
//
// Two further one-way filters, both erring towards *not* naming an object:
//
//   - **An age floor.** An object younger than MinAge is never named however unreferenced it looks.
//     The ordering argument above says this is not needed today; it is here because it is the
//     thing that keeps the report safe if a future write path ever mints a URL before committing
//     its row, and because the operator acting on the report does so minutes or hours after it was
//     produced.
//   - **A key-shape filter.** A key this build could not have written is counted as unrecognised
//     and never named -- the bucket may not be CADRE's alone, and a key shape a later version
//     introduces must read as "not mine" rather than as "collect me".
//
// # The epoch invariant is untouched
//
// The rule every chunk/key change must preserve is that the key which sealed a chunk is the key
// wrapped at `(archiveId, chunk.keyId, recipient)`. Nothing here writes a row, a wrap, a `keyId` or
// an `objectKey`, and nothing here deletes an object; the audit reads `ArchiveChunk."objectKey"`
// and the bucket's key listing and returns a difference. An orphan is by construction ciphertext
// wrapped at an epoch no row points at, so naming one cannot make a reachable chunk unreadable.

// ArchiveObject is one object as the bucket reports it.
type ArchiveObject struct {
	Key          string
	Size         int64
	LastModified time.Time
}

// ArchiveObjectPage is one page of a bucket listing.
type ArchiveObjectPage struct {
	Objects []ArchiveObject
	// NextCursor is empty on the last page. Opaque: S3's continuation token.
	NextCursor string
}

// ArchiveObjectLister is the object store's enumerating half, deliberately **not** part of
// ArchiveStorage and deliberately unable to destroy anything.
//
// ArchiveStorage is what the nine archive routes hold: it mints URLs and nothing else, and
// TestTheObjectStoreSeamCannotDeleteObjects keeps it that way. Enumeration is a real capability --
// a LIST over the bucket is every workspace's chunk addresses at once -- so it lives here, on a
// seam held by the audit alone, for the same reason ArchiveObjectDeleter is held by the sweep
// alone.
type ArchiveObjectLister interface {
	// ListObjects returns one page of objects under prefix, starting at cursor. An empty cursor
	// starts at the beginning.
	ListObjects(ctx context.Context, prefix, cursor string) (ArchiveObjectPage, error)
}

// ArchiveOrphanStore is the row half: every object key some `ArchiveChunk` names.
//
// # A visitor, not a page cursor, and the difference is soundness rather than style
//
// The obvious shape is keyset pagination -- `(after, limit)`, walked until a short page. It was
// written that way first and it is **wrong here**, because nothing holds the table still between
// pages and each page is its own snapshot. Two rows are lost by it:
//
//   - one committed after a short page ended the walk, and
//   - one inserted with a key that sorts *behind* the cursor, which the `>` predicate can never
//     reach again.
//
// Either loss makes a live object look unreferenced, which is the one direction this whole file is
// arranged to avoid. A single statement has neither: `rows.Next()` streams one result set from one
// snapshot, so a row is in the answer or it was not committed when the statement began. The caller
// still holds the set it builds -- that is the diff, and unavoidable -- but nothing is *missed*.
type ArchiveOrphanStore interface {
	// EachReferencedObjectKey calls visit once per object key a chunk row names. One statement,
	// one snapshot; order is not promised and is not needed.
	EachReferencedObjectKey(ctx context.Context, visit func(key string)) error
}

// DefaultArchiveOrphanMinAge is how old an object must be before the audit will name it.
//
// DefaultArchiveUnconfirmedTTL, which is itself "far longer than any upload" and is the window the
// sweep already trusts for the same judgement. Anything younger is indistinguishable, from outside,
// from an upload that is still landing.
const DefaultArchiveOrphanMinAge = DefaultArchiveUnconfirmedTTL

// DefaultArchiveOrphanObjectLimit bounds how many chunk objects one audit holds in memory.
//
// The listing has to be complete *before* the rows are read, so the candidate keys cannot be
// streamed against the row set -- they are held. Two million keys is roughly 150 MB of strings;
// past that the audit stops and says so rather than being killed by the OOM reaper mid-report.
const DefaultArchiveOrphanObjectLimit = 2_000_000

// ArchiveObjectPrefix is where every chunk object lives, and what the audit lists under.
const ArchiveObjectPrefix = "ws/"

// chunkObjectKeyPattern is chunkObjectKey's output, spelled as a matcher.
//
// Both shapes: `{keyId}-e{epoch}-{index}.bin` and the pre-F1 `{keyId}-{index}.bin`, which archives
// written before the fence epoch existed still use and which chunkObjectKey still emits when no
// fence resolves -- each optionally `p`-prefixed, which is a portable-transcript revision rather
// than a chunk (migration 00022). A key that does not match is not this build's and is never named.
var chunkObjectKeyPattern = regexp.MustCompile(`^ws/[^/]+/sess/[^/]+/p?[0-9]+-(e[0-9]+-)?[0-9]+\.bin$`)

// isChunkObjectKey reports whether a key is one chunkObjectKey could have produced.
func isChunkObjectKey(key string) bool { return chunkObjectKeyPattern.MatchString(key) }

// ArchiveOrphanAuditConfig wires one audit. Every field it holds is a reader.
type ArchiveOrphanAuditConfig struct {
	// Objects enumerates the bucket. Required.
	Objects ArchiveObjectLister
	// Chunks reads the keys rows name. Required -- a nil one would be indistinguishable from a
	// deployment with no chunks, which reports the entire bucket as garbage.
	Chunks ArchiveOrphanStore
	// Prefix defaults to ArchiveObjectPrefix.
	Prefix string
	// MinAge defaults to DefaultArchiveOrphanMinAge. Objects younger are counted, never named.
	MinAge time.Duration
	// ObjectLimit defaults to DefaultArchiveOrphanObjectLimit.
	ObjectLimit int
	// Now is the clock, injectable so the floor can be tested without waiting a day.
	Now func() time.Time
}

// ArchiveOrphanReport is what one audit found. Diagnostics: nothing is authorized from it, and
// nothing acts on it except a human reading it.
type ArchiveOrphanReport struct {
	// ListStartedAt, ListEndedAt and RowsReadAt are the three instants the soundness argument is
	// written in, reported so the ordering can be checked from the output rather than believed.
	ListStartedAt time.Time
	ListEndedAt   time.Time
	RowsReadAt    time.Time

	// ObjectsListed and BytesListed count everything the bucket returned under the prefix.
	ObjectsListed int
	BytesListed   int64

	// Unrecognised counts keys no version of chunkObjectKey could have produced. Skipped, never
	// named.
	Unrecognised      int
	UnrecognisedBytes int64

	// Referenced is how many distinct object keys `ArchiveChunk` rows name, across the whole
	// deployment rather than just the listed prefix.
	Referenced int

	// Recent counts unreferenced objects held back by the age floor.
	Recent      int
	RecentBytes int64

	// Orphans are the objects no row names and that are past the floor, ascending by key.
	Orphans     []ArchiveObject
	OrphanBytes int64

	// Truncated is true when the listing hit ObjectLimit. The orphans named are still orphans --
	// the row half was read in full -- but the totals are a partial view of the bucket.
	Truncated bool

	// MinAge is the floor that was applied, echoed so a report carries its own parameters.
	MinAge time.Duration
}

var (
	errOrphanAuditNeedsLister = errors.New("relay: an orphan audit needs an object lister")
	// errOrphanAuditNeedsStore is refused rather than defaulted for the same reason
	// errArchiveGCNeedsStorage is: "no rows could be read" and "no rows exist" produce opposite
	// answers from the same diff, and the second one names every object in the bucket.
	errOrphanAuditNeedsStore = errors.New("relay: an orphan audit needs a chunk store: a diff with " +
		"no rows on one side reports the entire bucket as unreferenced")
)

// AuditArchiveOrphans lists the bucket, reads the keys rows name, and returns the difference.
//
// **Read-only.** It deletes nothing and writes nothing; see the file header for why that is the
// deliberate shape and for the ordering the diff rests on.
//
// A failure on either half is returned as an error rather than as a short report: a half-read row
// set looks exactly like an empty one, and an operator cannot tell a truncated diff from a real
// leak by reading it.
func AuditArchiveOrphans(ctx context.Context, config ArchiveOrphanAuditConfig) (ArchiveOrphanReport, error) {
	if config.Objects == nil {
		return ArchiveOrphanReport{}, errOrphanAuditNeedsLister
	}
	if config.Chunks == nil {
		return ArchiveOrphanReport{}, errOrphanAuditNeedsStore
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	prefix := config.Prefix
	if prefix == "" {
		prefix = ArchiveObjectPrefix
	}
	minAge := config.MinAge
	if minAge <= 0 {
		minAge = DefaultArchiveOrphanMinAge
	}
	objectLimit := config.ObjectLimit
	if objectLimit <= 0 {
		objectLimit = DefaultArchiveOrphanObjectLimit
	}

	report := ArchiveOrphanReport{MinAge: minAge, ListStartedAt: now().UTC()}

	// Step one: the bucket, in full, before a single row is read. The order is the whole
	// soundness argument -- see the file header.
	candidates := make([]ArchiveObject, 0, 1024)
	cursor := ""
	for {
		page, err := config.Objects.ListObjects(ctx, prefix, cursor)
		if err != nil {
			return ArchiveOrphanReport{}, fmt.Errorf("relay: listing the archive bucket: %w", err)
		}
		for _, object := range page.Objects {
			report.ObjectsListed++
			report.BytesListed += object.Size
			if !isChunkObjectKey(object.Key) {
				report.Unrecognised++
				report.UnrecognisedBytes += object.Size
				continue
			}
			candidates = append(candidates, object)
		}
		if page.NextCursor == "" {
			break
		}
		if page.NextCursor == cursor {
			// A store that repeats its cursor would spin here forever. Refused rather than
			// bounded, because a listing that cannot advance has not enumerated the bucket and
			// its diff is not a diff.
			return ArchiveOrphanReport{}, errors.New("relay: listing the archive bucket: the object " +
				"store returned the same continuation token twice")
		}
		if len(candidates) >= objectLimit {
			report.Truncated = true
			break
		}
		cursor = page.NextCursor
	}
	report.ListEndedAt = now().UTC()

	// Step two, and only now: the keys rows name, in one statement. A row written while the listing
	// ran is in this snapshot, which is what stops its object being called an orphan.
	referenced := make(map[string]struct{}, len(candidates))
	if err := config.Chunks.EachReferencedObjectKey(ctx, func(key string) {
		referenced[key] = struct{}{}
	}); err != nil {
		return ArchiveOrphanReport{}, fmt.Errorf("relay: reading the object keys chunk rows name: %w", err)
	}
	report.Referenced = len(referenced)
	report.RowsReadAt = now().UTC()

	cutoff := now().UTC().Add(-minAge)
	for _, object := range candidates {
		if _, ok := referenced[object.Key]; ok {
			continue
		}
		if !object.LastModified.Before(cutoff) {
			report.Recent++
			report.RecentBytes += object.Size
			continue
		}
		report.Orphans = append(report.Orphans, object)
		report.OrphanBytes += object.Size
	}
	sort.Slice(report.Orphans, func(i, j int) bool { return report.Orphans[i].Key < report.Orphans[j].Key })
	return report, nil
}

// FormatArchiveOrphanReport renders one report for a terminal.
//
// Every number is qualified rather than left to be read as a verdict: an operator who takes
// "unreferenced" for "safe to delete" is the failure mode this whole file is arranged around, so
// the output says what was *not* checked and states outright that nothing was deleted. `withKeys`
// prints the key list, which is what makes a by-hand reclaim possible -- and is why the caveat is
// printed above it rather than in the manual.
func FormatArchiveOrphanReport(report ArchiveOrphanReport, withKeys bool) string {
	var out strings.Builder
	fmt.Fprintf(&out, "archive orphan audit -- nothing was deleted, this is a report\n\n")
	fmt.Fprintf(&out, "  bucket listed      %s .. %s\n",
		report.ListStartedAt.Format(time.RFC3339), report.ListEndedAt.Format(time.RFC3339))
	fmt.Fprintf(&out, "  rows read at       %s (after the listing, deliberately)\n",
		report.RowsReadAt.Format(time.RFC3339))
	fmt.Fprintf(&out, "  objects listed     %d (%d bytes)\n", report.ObjectsListed, report.BytesListed)
	fmt.Fprintf(&out, "  not chunk objects  %d (%d bytes) -- skipped, never named below\n",
		report.Unrecognised, report.UnrecognisedBytes)
	fmt.Fprintf(&out, "  keys named by rows %d\n", report.Referenced)
	fmt.Fprintf(&out, "  held back as young %d (%d bytes) -- newer than the %s floor\n",
		report.Recent, report.RecentBytes, report.MinAge)
	fmt.Fprintf(&out, "  unreferenced       %d (%d bytes)\n", len(report.Orphans), report.OrphanBytes)
	if report.Truncated {
		fmt.Fprintf(&out, "\n  the listing was truncated at the object limit, so the totals above are a "+
			"partial\n  view of the bucket. The keys named are still unreferenced; there may be more.\n")
	}
	if !withKeys {
		if len(report.Orphans) > 0 {
			fmt.Fprintf(&out, "\nRe-run with -keys to print them.\n")
		}
		return out.String()
	}
	if len(report.Orphans) == 0 {
		return out.String()
	}
	fmt.Fprintf(&out, "\nThe keys below were in the bucket and in no chunk row when this ran. CADRE "+
		"does not\ndelete them and cannot: nothing in the relay knows their keys any more. Before "+
		"deleting\nany of them by hand, know that this is a report from one instant -- a row written "+
		"since\nthe scan above could name one of these.\n\n")
	for _, object := range report.Orphans {
		fmt.Fprintf(&out, "%s\t%d\t%s\n", object.Key, object.Size, object.LastModified.Format(time.RFC3339))
	}
	return out.String()
}
