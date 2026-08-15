package cuid

import (
	"sort"
	"strings"
	"sync"
	"testing"
)

// The property the recovery share tables depend on: ids minted in sequence sort in that
// sequence, so a quorum inserted inside one transaction -- where `now()` is constant and every
// row therefore ties on `createdAt` -- reads back in the order it was written.
func TestIdsMintedInSequenceSortInThatSequence(t *testing.T) {
	const count = 200
	ids := make([]string, 0, count)
	for range count {
		id, err := New()
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		ids = append(ids, id)
	}

	sorted := append([]string(nil), ids...)
	sort.Strings(sorted)
	for i := range ids {
		if ids[i] != sorted[i] {
			t.Fatalf("id %d sorts at a different position: minted %q, sorted %q. "+
				"internal/recovery orders a quorum's shares by id alone, because every share "+
				"of one provisioning ties on createdAt", i, ids[i], sorted[i])
		}
	}
}

// Fixed width, so the base-36 blocks keep their positional significance -- a short counter
// block that was not padded would sort a later id before an earlier one.
func TestIdsHaveAConstantShape(t *testing.T) {
	first, err := New()
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	for range 50 {
		id, err := New()
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		if len(id) != len(first) {
			t.Fatalf("id %q is %d characters, %q is %d; the blocks are not padded to a fixed width",
				id, len(id), first, len(first))
		}
		if !strings.HasPrefix(id, "c") {
			t.Fatalf("id %q does not carry cuid's leading 'c'", id)
		}
	}
}

func TestIdsAreUniqueUnderConcurrency(t *testing.T) {
	const goroutines, each = 16, 100

	var mu sync.Mutex
	seen := make(map[string]bool, goroutines*each)

	var wg sync.WaitGroup
	for range goroutines {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range each {
				id, err := New()
				if err != nil {
					t.Errorf("New: %v", err)
					return
				}
				mu.Lock()
				if seen[id] {
					t.Errorf("duplicate id %q", id)
				}
				seen[id] = true
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
}
