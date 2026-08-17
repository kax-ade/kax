// Package migrations carries `cadre-api`'s goose migrations inside the binary.
//
// Embedded rather than read from disk so that a deployed container needs no migrations
// directory mounted next to it, which is how a rolling deploy ends up running new code
// against a schema whose DDL it does not carry. The relay reaches the same place by a
// different route: it runs `prisma migrate deploy` from its image, which contains
// `prisma/migrations/` (packages/relay/package.json).
//
// The files live in this directory rather than under internal/ because `//go:embed` cannot
// reach outside the package directory (no `..` in an embed pattern), and the migration set
// is a deployment artifact worth being visible at the top of the package rather than buried.
package migrations

import "embed"

// FS holds every `.sql` migration. Consumed by internal/db.Migrate, which sets goose's
// dialect and its version-table name before applying these.
//
// The pattern is `*.sql`, not `all:*`, so an editor's stray `.swp` or a `README.md` in here
// can never be handed to goose as a migration.
//
//go:embed *.sql
var FS embed.FS
