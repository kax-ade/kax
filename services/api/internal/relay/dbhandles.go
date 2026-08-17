package relay

import (
	"context"
	"database/sql"
)

// The two database handles this service holds, and why they are two *types* rather than two
// variables of one type.
//
// # The ownership split this encodes
//
// §10.1's transfer sends **identity** to `cadre-api` -- `User`, `Device`, `RefreshToken`, the
// machine's identity half and the org model -- and leaves the **registry** with the relay:
// `public."Session"`, and the machine's liveness half plus `public."MachineFence"` (the `Machine`
// model was split in §10.1.2 for exactly this, which is why the fence has a table of its own).
//
// So this binary is not uniformly read-only any more. It writes two tables and reads a dozen, and
// the difference between those two sets is the whole of the safety argument. A comment saying so
// would be worth nothing the first time someone adds a method to the wrong store.
//
// # What is actually enforced, and what is not
//
// Enforced by the compiler:
//
//  1. **The identity handle cannot write.** IdentityReader exposes `queryRow` and `query` and
//     nothing else -- no Exec, no BeginTx, no accessor that hands the `*sql.DB` back. A write from
//     the lattice path is not a review failure, it is a compile failure.
//  2. **The two handles are not interchangeable.** PostgresStore takes an IdentityReader and
//     PostgresRegistryStore takes a RegistryWriter; neither converts to the other, and both wrap
//     an unexported field.
//  3. **Neither can be built over the wrong pool from outside this package.** The constructors are
//     unexported. NewPostgresStores is the only exported way to get either store, it takes the
//     whole `*db.DB`, and it does the pairing itself -- `Reader` to identity, `Writer` to registry.
//     A call site cannot express the mistake.
//
// Not enforced, and stated rather than implied: a RegistryWriter can still *execute any SQL*,
// because it holds a Postgres connection and Go cannot type a table name. What stops a registry
// query from touching `public."User"` is that PostgresRegistryStore has five methods, all in one
// file, all naming `public."Session"` or `public."MachineFence"`. The capability boundary that
// would make it impossible is a database role with `GRANT SELECT` on identity and
// `GRANT INSERT, UPDATE, DELETE` on the registry -- a deployment action, not a code change, and
// the same gap internal/db.DB.Reader already documents for its own read-only setting.
//
// # Why the read-only pool is still the read-only pool
//
// Nothing here relaxes it. `internal/db` opens Reader with `default_transaction_read_only=on`, so
// Postgres answers SQLSTATE 25006 to a write on it whatever this code asks for, and IdentityReader
// is constructed over that pool alone. The registry writes go to the *other* pool, which is the
// one that was always read-write. The change is not "the relay may now write"; it is "the relay may
// now write, through a handle that cannot reach the lattice".

// IdentityReader is a read-only handle on the tables §10.1 hands to `cadre-api` (plus the registry
// tables the lattice *reads*, which is not the same as writing them).
//
// It wraps `internal/db.DB.Reader` and exposes no method that could write. Constructed only by
// NewPostgresStores.
type IdentityReader struct{ pool *sql.DB }

func newIdentityReader(pool *sql.DB) IdentityReader {
	if pool == nil {
		panic("relay: an identity reader needs a read-only *sql.DB")
	}
	return IdentityReader{pool: pool}
}

func (r IdentityReader) queryRow(ctx context.Context, query string, args ...any) *sql.Row {
	return r.pool.QueryRowContext(ctx, query, args...)
}

func (r IdentityReader) query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return r.pool.QueryContext(ctx, query, args...)
}

// RegistryWriter is a read-write handle on the registry tables the relay keeps: `public."Session"`
// and `public."MachineFence"`.
//
// It wraps `internal/db.DB.Writer`. Constructed only by NewPostgresStores.
type RegistryWriter struct{ pool *sql.DB }

func newRegistryWriter(pool *sql.DB) RegistryWriter {
	if pool == nil {
		panic("relay: a registry writer needs a read-write *sql.DB")
	}
	return RegistryWriter{pool: pool}
}

func (w RegistryWriter) exec(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return w.pool.ExecContext(ctx, query, args...)
}

// queryRow runs a statement expected to produce at most one row.
//
// On the *writer*, and used for `RETURNING` as much as for `SELECT`: the archive store's inserts
// and updates read their own result back, which is what lets an upsert report the row it left
// behind in one round trip instead of a write followed by a racing read.
func (w RegistryWriter) queryRow(ctx context.Context, query string, args ...any) *sql.Row {
	return w.pool.QueryRowContext(ctx, query, args...)
}

func (w RegistryWriter) query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return w.pool.QueryContext(ctx, query, args...)
}

// begin opens a transaction at the isolation the caller names.
//
// Every caller names SERIALIZABLE, and there are three: PostgresRegistryStore.ClaimMachineFence,
// PostgresArchiveStore.RegisterArchiveChunk and the conditional half of
// PostgresArchiveStore.IncrementArchiveKeyID. Each has a doc comment saying why the isolation is
// load-bearing rather than cautious.
//
// **A serializable transaction is only ever half of a design; the other half is what happens on
// SQLSTATE 40001**, because Postgres refuses the loser rather than queueing it. The three answer
// that differently and all three say so where they open the transaction: the rotation retries (it
// has no caller that would), and the other two surface the failure to a caller that does.
func (w RegistryWriter) begin(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	return w.pool.BeginTx(ctx, opts)
}
