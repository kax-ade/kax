package db

import (
	"context"

	"github.com/AlayaCapybara/gear-cadre/services/api/migrations"
)

// GooseTableName is the unqualified name of goose's own version table, for `cadre-api`'s set.
//
// It is created inside the schema `cadre-api` owns, never in `public`. That is not tidiness:
// a `goose_db_version` table in `public` is a table Prisma's drift detection would see, and
// the `prisma migrate dev` at deploy/README.md:640 would offer to reset the database over it.
// The version table is the one object goose creates without being asked, so it is the one
// most easily left in the wrong schema.
//
// One name per migration *set*, not one per process: `cadre-registry` records its own set under
// its own name through MigrateFS, because two sets sharing a version table would each read the
// other's applied versions as their own.
const GooseTableName = "goose_db_version"

// Migrate applies every pending migration in `cadre-api`'s embedded set, in the owned schema.
//
// This is MigrateFS with `cadre-api`'s two values filled in -- its embedded set and its version
// table -- and it is deliberately the whole of the difference: a second service migrating a
// second schema goes through MigrateFS rather than through a second copy of this body.
//
// Idempotent: goose applies only what its version table says is missing, so calling this on
// every boot is the intended usage -- the same posture the deleted TypeScript relay had with
// `prisma migrate deploy` on start.
func (d *DB) Migrate(ctx context.Context) error {
	return d.migrateFS(ctx, migrations.FS, GooseTableName, migrateAll)
}

// migrate is Migrate with an optional ceiling, which exists for one test rather than for callers.
//
// The "goose creates nothing in public" fence (migrate_test.go) is a property of the migrations
// written with *unqualified* DDL -- 00001 and 00002, which rely on the pool's search_path to land
// in the owned schema. 00003 is the deliberate exception: it qualifies every identifier as
// `public."Name"` because it is the schema takeover from Prisma, so it lands in public *by
// design*. Asserting the fence against the whole set would either fail on 00003 or need an
// allow-list of its 23 tables and their indexes, which would then have to be maintained in step
// with the migration and would be green when both drifted together. Applying up to 00002 and
// checking public is untouched keeps the original property exactly, with nothing to maintain.
//
// A caller's set has no 00003, so the same fence over MigrateFS runs the whole set -- see
// migratefs_test.go.
func (d *DB) migrate(ctx context.Context, upTo int64) error {
	return d.migrateFS(ctx, migrations.FS, GooseTableName, upTo)
}

// MigrationVersion reports `cadre-api`'s applied version, for the startup log line.
//
// MigrationVersionFS with the same two values Migrate uses, for the same reason.
func (d *DB) MigrationVersion(ctx context.Context) (int64, error) {
	return d.MigrationVersionFS(ctx, migrations.FS, GooseTableName)
}
