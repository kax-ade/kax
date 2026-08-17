// Package dbtest_test holds the one assertion that has to see both `internal/dbtest` and
// `internal/db`, which the in-package tests cannot: `internal/db`'s tests import `dbtest`, so
// `dbtest` importing `db` would be a cycle. An *external* test package has no such problem --
// nothing imports it -- which is why this single check lives in a file of its own.
package dbtest_test

import (
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
)

// TestTheTestHarnessAndTheServiceAgreeOnGoosesVersionTable fences the one constant dbtest has to
// duplicate.
//
// dbtest.migrateToHead writes goose's bookkeeping so that a test's own `db.Migrate` finds it and
// does nothing. That only works while both name the same table. If internal/db renamed it, goose
// would find an empty history, re-run migration 00003 and fail with 42P07 -- in six packages at
// once, with nothing in the error naming the cause. Compared through the exported
// GooseVersionTable rather than by reading the source, so the check is on the value in use.
func TestTheTestHarnessAndTheServiceAgreeOnGoosesVersionTable(t *testing.T) {
	if dbtest.GooseVersionTable != db.GooseTableName {
		t.Fatalf("dbtest applies migrations under the version table %q and internal/db reads %q. "+
			"A test that calls Create*Tables and then db.Migrate would migrate twice.",
			dbtest.GooseVersionTable, db.GooseTableName)
	}
}
