package dbtest

// The one thing the frozen reference cannot notice by itself: Prisma moving on.
//
// `testdata/prisma-reference.sql` is a dump taken at one moment, and `baseline_test.go` diffs the
// goose baseline against it. That pair is airtight in one direction -- the baseline cannot drift
// from the reference -- and blind in the other: if someone adds a migration under
// `packages/relay/prisma/migrations`, the relay's schema moves, the reference does not, and the
// drift check stays green while the two schemas separate.
//
// `realschema.go` and `equivalence_test.go` used to cover this by running `prisma migrate deploy`
// live on every test run. Deleting them (2026-08-16) removed a Node/pnpm/Prisma dependency from
// `go test` and 900 lines of machinery, and gave this up in exchange. This file is the cheap half
// of what was given up: it does not need Prisma, Node, or a database -- it counts directories.
//
// # This fence is designed to be deleted
//
// `packages/relay` is being removed entirely (see the migration spec). When it goes, this test
// skips rather than fails, because at that point there is no second schema to drift from and the
// frozen reference simply becomes the historical record of what Prisma last produced.

import (
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
)

// The state of `packages/relay/prisma/migrations` when `testdata/prisma-reference.sql` was dumped.
//
// Both are recorded, not just the newest name: a count alone misses a rename, and a name alone
// misses a migration inserted with an earlier timestamp -- which sounds impossible until someone
// resolves a rebase by hand.
const (
	referenceMigrationCount  = 22
	referenceNewestMigration = "20260815210000_registry_share_by_user"
)

func TestThePrismaReferenceIsStillCurrent(t *testing.T) {
	dir := relayMigrationsDir(t)
	if dir == "" {
		t.Skip("packages/relay/prisma/migrations is gone: the relay has been deleted, so there is " +
			"no second schema for the reference to drift from and this fence has done its job")
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("reading %s: %v", dir, err)
	}
	var names []string
	for _, entry := range entries {
		// Directories only. `migration_lock.toml` sits beside them and is not a migration --
		// counting it is how the "23 migrations" that appeared in the spec and in this package's
		// README came about, when the real number has always been 22.
		if entry.IsDir() {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)

	if len(names) == 0 {
		t.Fatalf("%s contains no migration directories, which cannot be right", dir)
	}

	newest := names[len(names)-1]
	if len(names) == referenceMigrationCount && newest == referenceNewestMigration {
		return
	}

	added := make([]string, 0, len(names))
	for _, name := range names {
		if name > referenceNewestMigration {
			added = append(added, name)
		}
	}

	t.Errorf("the relay's Prisma migrations have moved since testdata/prisma-reference.sql was "+
		"frozen:\n"+
		"  reference: %d migrations, newest %q\n"+
		"  on disk:   %d migrations, newest %q\n"+
		"  appearing after the frozen point: %s\n\n"+
		"The goose baseline is diffed against that reference, so it is now being checked against "+
		"a schema the relay no longer has, and TestGooseBaselineMatchesThePrismaReference will "+
		"stay green while the two schemas separate.\n\n"+
		"Regenerate the reference and update the two constants in this file -- the command is in "+
		"migrations/testdata/README.md -- and then re-run the baseline drift check, which will "+
		"tell you what the new migration changed and therefore what 00003 must also do.",
		referenceMigrationCount, referenceNewestMigration,
		len(names), newest,
		strings.Join(added, ", "))
}

// relayMigrationsDir resolves `packages/relay/prisma/migrations` from this file's own location,
// returning "" when it does not exist.
//
// runtime.Caller rather than a working-directory guess: `go test` runs with the package directory
// as the working directory, but that is a convention this fence should not depend on when its
// whole job is to notice a path changing.
func relayMigrationsDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller could not locate this test file")
	}
	// .../services/api/internal/dbtest/reference_freshness_test.go -> the repository root.
	// Five levels, not four: this module moved from `packages/api` to `services/api`, so the
	// directory it is looking for is no longer a sibling of this module's own parent.
	repoRoot := filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(thisFile)))))
	dir := filepath.Join(repoRoot, "packages", "relay", "prisma", "migrations")
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return ""
	}
	return dir
}
