package relay

import (
	"context"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The orphan audit, and the four ways it could produce a wrong answer.
//
// This is a **report**, so a false positive here does not delete anything. It is still worth
// fencing hard, because the report is what an operator deletes from by hand -- so every property
// below is written as "the audit must not name X", and each one is a distinct way a future
// deleting reaper built on this diff would destroy live ciphertext.

var auditNow = time.Date(2026, 8, 20, 12, 0, 0, 0, time.UTC)

func auditClock() func() time.Time { return func() time.Time { return auditNow } }

// listedObject is one object as the bucket reports it, with an age rather than a timestamp so the
// tests read in the units the age floor is written in.
func listedObject(key string, size int64, age time.Duration) ArchiveObject {
	return ArchiveObject{Key: key, Size: size, LastModified: auditNow.Add(-age)}
}

// pagedLister hands out a fixed set of objects, one page at a time, and reports when it finished.
type pagedLister struct {
	pages    [][]ArchiveObject
	calls    int
	finished bool
	err      error
	// onPage runs after each page is served, which is how a test writes a row *during* the
	// listing rather than before or after it.
	onPage func(page int)
}

func (p *pagedLister) ListObjects(_ context.Context, _ string, cursor string) (ArchiveObjectPage, error) {
	if p.err != nil {
		return ArchiveObjectPage{}, p.err
	}
	index := 0
	if cursor != "" {
		parsed, err := strconv.Atoi(cursor)
		if err != nil {
			return ArchiveObjectPage{}, errors.New("the audit sent back a cursor this lister never minted")
		}
		index = parsed
	}
	if index >= len(p.pages) {
		return ArchiveObjectPage{}, errors.New("the audit asked for a page past the end")
	}
	p.calls++
	page := ArchiveObjectPage{Objects: p.pages[index]}
	if index+1 < len(p.pages) {
		page.NextCursor = strconv.Itoa(index + 1)
	} else {
		p.finished = true
	}
	if p.onPage != nil {
		p.onPage(index)
	}
	return page, nil
}

// keySetStore is the row half: the object keys some `ArchiveChunk` names right now.
type keySetStore struct {
	keys []string
	// readAfter records whether the bucket listing had finished when the rows were read. The audit
	// must read rows *after* the listing, so that a row written while the bucket was being
	// enumerated is still seen -- read them first and that row's object is reported as an orphan
	// while it is live.
	lister    *pagedLister
	readAfter bool
	reads     int
	err       error
}

func (k *keySetStore) EachReferencedObjectKey(_ context.Context, visit func(key string)) error {
	if k.err != nil {
		return k.err
	}
	if k.reads == 0 && k.lister != nil {
		k.readAfter = k.lister.finished
	}
	k.reads++
	for _, key := range k.keys {
		visit(key)
	}
	return nil
}

func auditKeys(report ArchiveOrphanReport) []string {
	keys := make([]string, 0, len(report.Orphans))
	for _, object := range report.Orphans {
		keys = append(keys, object.Key)
	}
	return keys
}

// The headline: an object no row names, and old enough that no upload can still be landing on it,
// is what the audit reports -- and nothing else is.
func TestTheOrphanAuditNamesOnlyObjectsNoRowReferences(t *testing.T) {
	lister := &pagedLister{pages: [][]ArchiveObject{{
		listedObject("ws/ws-1/sess/s-1/0-e1-0.bin", 100, 48*time.Hour),
		listedObject("ws/ws-1/sess/s-1/0-e2-0.bin", 200, 47*time.Hour),
	}}}
	store := &keySetStore{keys: []string{"ws/ws-1/sess/s-1/0-e2-0.bin"}, lister: lister}

	report, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: lister, Chunks: store, Now: auditClock(),
	})
	if err != nil {
		t.Fatalf("AuditArchiveOrphans: %v", err)
	}
	if got := auditKeys(report); !reflect.DeepEqual(got, []string{"ws/ws-1/sess/s-1/0-e1-0.bin"}) {
		t.Errorf("the audit reported %v, want the superseded epoch's object alone", got)
	}
	if report.OrphanBytes != 100 {
		t.Errorf("OrphanBytes = %d, want 100", report.OrphanBytes)
	}
	if report.ObjectsListed != 2 || report.BytesListed != 300 {
		t.Errorf("listed %d objects / %d bytes, want 2 / 300", report.ObjectsListed, report.BytesListed)
	}
	if report.Referenced != 1 {
		t.Errorf("Referenced = %d, want 1", report.Referenced)
	}
}

// The ordering fence, and the reason this file exists.
//
// A chunk row is committed *before* the presigned PUT that fills it is even minted
// (`RegisterArchiveChunk` returns, then archive_routes.go calls PresignPut), so an object can never
// exist at a key no row has named. That one-way ordering is what makes a bucket-minus-rows diff
// sound -- but only if the rows are read **after** the listing finishes. Read them first and a slot
// claimed in between yields an object the audit calls an orphan while its row sits right there.
func TestTheOrphanAuditReadsRowsOnlyAfterTheListingFinishes(t *testing.T) {
	store := &keySetStore{}
	lister := &pagedLister{pages: [][]ArchiveObject{
		{listedObject("ws/ws-1/sess/s-1/0-e1-0.bin", 10, 30*time.Hour)},
		{listedObject("ws/ws-1/sess/s-1/0-e1-1.bin", 10, 30*time.Hour)},
	}}
	store.lister = lister
	// A writer claims both slots while page one is being served. A read-then-list audit would
	// have taken its row snapshot before this happened.
	lister.onPage = func(page int) {
		if page == 0 {
			store.keys = []string{"ws/ws-1/sess/s-1/0-e1-0.bin", "ws/ws-1/sess/s-1/0-e1-1.bin"}
		}
	}

	report, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: lister, Chunks: store, Now: auditClock(),
	})
	if err != nil {
		t.Fatalf("AuditArchiveOrphans: %v", err)
	}
	if !store.readAfter {
		t.Errorf("the rows were read before the bucket listing finished. A row written during the " +
			"listing is then invisible, and its live object is reported as an orphan")
	}
	if got := auditKeys(report); len(got) != 0 {
		t.Errorf("the audit reported %v as orphaned; both are referenced by rows written during "+
			"the listing", got)
	}
}

// An object young enough that an upload could still be landing on it is never named, whatever the
// rows say. Belt and braces over the ordering argument above: if a write path ever mints a URL
// before committing its row, the floor is what keeps that object out of the report.
func TestTheOrphanAuditSkipsObjectsYoungerThanTheFloor(t *testing.T) {
	lister := &pagedLister{pages: [][]ArchiveObject{{
		listedObject("ws/ws-1/sess/s-1/0-e1-0.bin", 5, time.Minute),
		listedObject("ws/ws-1/sess/s-1/0-e1-1.bin", 7, 25*time.Hour),
	}}}
	store := &keySetStore{lister: lister}

	report, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: lister, Chunks: store, Now: auditClock(),
	})
	if err != nil {
		t.Fatalf("AuditArchiveOrphans: %v", err)
	}
	if got := auditKeys(report); !reflect.DeepEqual(got, []string{"ws/ws-1/sess/s-1/0-e1-1.bin"}) {
		t.Errorf("the audit reported %v, want the object past the floor alone", got)
	}
	if report.Recent != 1 || report.RecentBytes != 5 {
		t.Errorf("Recent = %d / %d bytes, want 1 / 5", report.Recent, report.RecentBytes)
	}
	if report.MinAge != DefaultArchiveOrphanMinAge {
		t.Errorf("MinAge = %v, want the default %v", report.MinAge, DefaultArchiveOrphanMinAge)
	}
}

// A key this repository could not have written is never named, however old and however unreferenced.
//
// The bucket may not be CADRE's alone, and a future key shape this build has never heard of must
// read as "not mine" rather than as "collect me". Both directions of that are one-way on purpose:
// an unrecognised key is counted and skipped.
func TestTheOrphanAuditIgnoresKeysThatAreNotChunkObjects(t *testing.T) {
	lister := &pagedLister{pages: [][]ArchiveObject{{
		listedObject("ws/ws-1/sess/s-1/0-e1-0.bin", 1, 40*time.Hour),
		listedObject("ws/ws-1/sess/s-1/0-e1-0.bin.tmp", 2, 40*time.Hour),
		listedObject("backups/nightly.tar.gz", 4, 40*time.Hour),
		listedObject("ws/ws-1/sess/s-1/manifest.json", 8, 40*time.Hour),
		listedObject("ws/ws-1/sess/s-1/0-e1-0-v2.bin", 16, 40*time.Hour),
	}}}
	store := &keySetStore{lister: lister}

	report, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: lister, Chunks: store, Now: auditClock(),
	})
	if err != nil {
		t.Fatalf("AuditArchiveOrphans: %v", err)
	}
	if got := auditKeys(report); !reflect.DeepEqual(got, []string{"ws/ws-1/sess/s-1/0-e1-0.bin"}) {
		t.Errorf("the audit reported %v, want the one key this build can spell", got)
	}
	if report.Unrecognised != 4 || report.UnrecognisedBytes != 30 {
		t.Errorf("Unrecognised = %d / %d bytes, want 4 / 30", report.Unrecognised, report.UnrecognisedBytes)
	}

	// The legacy pre-fence shape is a chunk object too: archives written before the epoch segment
	// existed still have objects at `{keyId}-{index}.bin`, and calling those unrecognised would
	// hide a real leak rather than protect anything.
	if !isChunkObjectKey("ws/ws-1/sess/s-1/0-0.bin") {
		t.Errorf("the pre-fence key shape was not recognised as a chunk object")
	}
}

// The bucket is paged; the rows are **not**, and the asymmetry is the point.
//
// A deployment with one page of objects proves nothing about one with a thousand, so the listing
// walks its continuation tokens. The row side is the opposite: it is asked exactly once, because a
// paged read of a table nothing is holding still is not a snapshot. Two ways a keyset walk loses a
// row -- a row committed after a short page ends the walk, and a row inserted with a key that sorts
// *behind* the cursor -- and either one leaves a live object looking unreferenced. One statement
// has neither, which is why the interface takes a visitor rather than an offset.
func TestTheOrphanAuditPagesTheBucketAndReadsTheRowsInOneStatement(t *testing.T) {
	lister := &pagedLister{pages: [][]ArchiveObject{
		{listedObject("ws/ws-1/sess/s-1/0-e1-0.bin", 1, 40*time.Hour)},
		{listedObject("ws/ws-1/sess/s-1/0-e1-1.bin", 1, 40*time.Hour)},
		{listedObject("ws/ws-1/sess/s-1/0-e1-2.bin", 1, 40*time.Hour)},
	}}
	store := &keySetStore{lister: lister, keys: []string{
		"ws/ws-1/sess/s-1/0-e1-0.bin", "ws/ws-1/sess/s-1/0-e1-2.bin",
	}}

	report, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: lister, Chunks: store, Now: auditClock(),
	})
	if err != nil {
		t.Fatalf("AuditArchiveOrphans: %v", err)
	}
	if lister.calls != 3 {
		t.Errorf("the lister was called %d times, want one call per page", lister.calls)
	}
	if store.reads != 1 {
		t.Errorf("the rows were read in %d calls, want exactly 1. Several reads are several "+
			"snapshots, and a row committed between two of them can be missed entirely", store.reads)
	}
	if got := auditKeys(report); !reflect.DeepEqual(got, []string{"ws/ws-1/sess/s-1/0-e1-1.bin"}) {
		t.Errorf("the audit reported %v, want the middle page's unreferenced object", got)
	}
}

// A failure on either half is an error, never a short report.
//
// A truncated diff is the dangerous shape: rows that could not be read look exactly like rows that
// do not exist, so every object in the bucket becomes an "orphan". That must not be a report an
// operator can act on.
func TestTheOrphanAuditRefusesToReportOnAHalfReadDatabase(t *testing.T) {
	lister := &pagedLister{pages: [][]ArchiveObject{{
		listedObject("ws/ws-1/sess/s-1/0-e1-0.bin", 1, 40*time.Hour),
	}}}
	store := &keySetStore{lister: lister, err: errors.New("connection refused")}

	if _, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: lister, Chunks: store, Now: auditClock(),
	}); err == nil {
		t.Fatalf("a database that could not be read produced a report rather than an error")
	}

	failing := &pagedLister{err: errors.New("503 slow down")}
	if _, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: failing, Chunks: &keySetStore{}, Now: auditClock(),
	}); err == nil {
		t.Fatalf("a bucket that could not be listed produced a report rather than an error")
	}
}

// The audit is a reader. Nothing it is handed can destroy an object, and that is checked rather
// than asserted in a comment -- the deleting reaper this diff deliberately does not build would
// start by widening exactly this seam.
func TestTheOrphanAuditSeamCannotDeleteOrWriteAnything(t *testing.T) {
	listerType := reflect.TypeOf((*ArchiveObjectLister)(nil)).Elem()
	if listerType.NumMethod() != 1 || listerType.Method(0).Name != "ListObjects" {
		t.Errorf("ArchiveObjectLister has methods beyond ListObjects. The audit reports and never " +
			"deletes; a destructive method belongs on relay.ArchiveObjectDeleter, which the sweep " +
			"holds and the audit does not")
	}
	storeType := reflect.TypeOf((*ArchiveOrphanStore)(nil)).Elem()
	if storeType.NumMethod() != 1 || storeType.Method(0).Name != "EachReferencedObjectKey" {
		t.Errorf("ArchiveOrphanStore grew a method beyond EachReferencedObjectKey")
	}
	configType := reflect.TypeOf(ArchiveOrphanAuditConfig{})
	for i := 0; i < configType.NumField(); i++ {
		field := configType.Field(i)
		if field.Type.Implements(reflect.TypeOf((*ArchiveObjectDeleter)(nil)).Elem()) {
			t.Errorf("ArchiveOrphanAuditConfig.%s can delete objects. The audit is a report: a "+
				"deleter reachable from it is the half-safe reaper issue #157 says not to ship",
				field.Name)
		}
	}
}

// The report an operator actually reads.
//
// Two things it must never do: imply that something was deleted, and print a key list an operator
// could pipe into a delete without having been told what the list is worth.
func TestTheOrphanReportSaysWhatItIsAndWhatItIsNot(t *testing.T) {
	report := ArchiveOrphanReport{
		ListStartedAt: auditNow.Add(-2 * time.Minute), ListEndedAt: auditNow.Add(-time.Minute),
		RowsReadAt: auditNow, ObjectsListed: 9, BytesListed: 900, Unrecognised: 1,
		UnrecognisedBytes: 100, Referenced: 6, Recent: 1, RecentBytes: 50, MinAge: 24 * time.Hour,
		Orphans: []ArchiveObject{
			{Key: "ws/ws-1/sess/s-1/0-e1-0.bin", Size: 200, LastModified: auditNow.Add(-72 * time.Hour)},
		},
		OrphanBytes: 200,
	}

	summary := FormatArchiveOrphanReport(report, false)
	for _, want := range []string{"9", "unreferenced", "200", "nothing was deleted"} {
		if !strings.Contains(summary, want) {
			t.Errorf("the summary does not mention %q:\n%s", want, summary)
		}
	}
	if strings.Contains(summary, "ws/ws-1/sess/s-1/0-e1-0.bin") {
		t.Errorf("the summary printed a key without -keys being asked for:\n%s", summary)
	}

	full := FormatArchiveOrphanReport(report, true)
	if !strings.Contains(full, "ws/ws-1/sess/s-1/0-e1-0.bin") {
		t.Errorf("the key list omitted the one orphan:\n%s", full)
	}

	// A truncated listing must not read as a complete one: the totals are then a partial view of
	// the bucket, and an operator comparing them against a bill would be comparing the wrong thing.
	report.Truncated = true
	if !strings.Contains(FormatArchiveOrphanReport(report, false), "truncated") {
		t.Errorf("a truncated listing was reported as a complete one")
	}
}

// A configuration with a half missing fails loudly. An audit that quietly treated a nil store as
// "no rows" would report the whole bucket as garbage.
func TestTheOrphanAuditNeedsBothHalves(t *testing.T) {
	if _, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Chunks: &keySetStore{}, Now: auditClock(),
	}); err == nil {
		t.Errorf("an audit with no object store was accepted")
	}
	if _, err := AuditArchiveOrphans(context.Background(), ArchiveOrphanAuditConfig{
		Objects: &pagedLister{}, Now: auditClock(),
	}); err == nil {
		t.Errorf("an audit with no chunk store was accepted")
	}
}
