// Package registry carries `cadre-registry`'s goose migrations inside the binary.
//
// A second set beside `migrations/`, not more files in it. The two services own different
// Postgres schemas and deploy as different containers, so they apply at different times and roll
// back independently; one set would mean `cadre-api` creating the registry's tables in its own
// schema on the next boot, and a registry deploy could not be reverted without reverting the api.
// The version table is separated for the same reason -- see db.MigrateFS on why one table name
// per set is not optional.
//
// Embedded rather than read from disk so that a deployed container needs no migrations directory
// mounted next to it, which is how a rolling deploy ends up running new code against a schema
// whose DDL it does not carry.
//
// The files live in this directory rather than under internal/ because `//go:embed` cannot reach
// outside the package directory (no `..` in an embed pattern), and the migration set is a
// deployment artifact worth being visible at the top of the package rather than buried.
//
// The package is named for its directory, which collides with `internal/registry` -- the service
// proper. Import it aliased (`registrymigrations "…/migrations/registry"`) wherever both are in
// scope; `cmd/cadre-registry/main.go` needs both.
package registry

import "embed"

// FS holds every `.sql` migration. Consumed by internal/db.MigrateFS, which sets goose's dialect
// and its version-table name before applying these.
//
// The pattern is `*.sql`, not `all:*`, so an editor's stray `.swp` or a `README.md` in here can
// never be handed to goose as a migration.
//
//go:embed *.sql
var FS embed.FS
