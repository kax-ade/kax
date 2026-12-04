package registry

import "testing"

func TestScrubErasedAccountsBatchesAndRetriesLockedRows(t *testing.T) {
	f := openStoreWithIdentity(t, "registry_erasure_batch")
	seedUser(t, f.dsn, "user_active", false)
	for name, owner := range map[string]string{
		"locked": "former_owner",
		"empty":  "another_former_owner",
		"live":   "user_active",
		"older":  "older_former_owner",
	} {
		if _, err := f.store.ClaimPublisher(f.ctx, name, owner); err != nil {
			t.Fatal(err)
		}
	}
	lock, err := f.database.Writer.BeginTx(f.ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Rollback() }()
	if _, err := lock.ExecContext(f.ctx, `SELECT 1 FROM publisher WHERE name = 'locked' FOR UPDATE`); err != nil {
		t.Fatal(err)
	}

	sweep := func(want int64) {
		t.Helper()
		if got, err := f.store.ScrubErasedAccounts(f.ctx, 1); err != nil || got != want {
			t.Fatalf("scrubbed %d rows, want %d: %v", got, want, err)
		}
	}
	sweep(1)
	sweep(1)
	sweep(0)
	if err := lock.Rollback(); err != nil {
		t.Fatal(err)
	}
	sweep(1)
	sweep(0)
	if count := f.count(t, "publisher", "owner_user_id = $1", erasedAccount); count != 3 {
		t.Errorf("reserved publisher rows = %d, want 3", count)
	}
	if count := f.count(t, "publisher", "owner_user_id = 'user_active'"); count != 1 {
		t.Errorf("active publisher rows = %d, want 1", count)
	}
}
