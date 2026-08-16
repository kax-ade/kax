// Package org is the data layer of the workspace/project/member/checkout/auth-key/invite
// surface: the 31 routes spec §3 moves from the TypeScript relay to `cadre-api`.
//
// # The shape is internal/accounts' and internal/recovery's, not a third one
//
// Repository (this file and the domain files' read halves) is **read-only and stays that way**.
// It is built over `db.DB.Reader`, whose sessions run `default_transaction_read_only=on`, it has
// no write path, and TestRepositoryExposesNoWriteMethods asserts so by reflection over its
// method set.
//
// Writer/Session (writer.go) is the write half: a separate type over `db.DB.Writer`, where the
// only way to reach a row is inside a callback writergen.AssertWriter has already vetted **on
// that same transaction**. See internal/recovery/writer.go's preamble for the full argument
// about why the assertion has to be inside the transaction; it is not repeated here.
//
// # Why containment is in the signatures
//
// This package exists as a separate slice from the routes for one reason, recorded in
// `docs/superpowers/notes/2026-08-16-authorization-matrix.md` §B.3 "Twelfth" and §C-7: three of
// the Prisma methods being ported are **authorization decisions with the authorization missing**.
// `revokeAuthKey` is `updateMany where: {id}` with no workspace predicate; the only thing stopping
// a manager of workspace A revoking workspace B's key is a list-scan in the handler
// (`app.ts:1564`). `createCheckout` inserts whatever machine it is handed; the machine/project
// workspace agreement is checked at `app.ts:1253`. A faithful port of either produces a Go method
// that looks complete and is not, and the guard is then one refactor away from being lost.
//
// So the containment is a parameter here:
//
//   - RevokeAuthKey takes the workspace id **and** the key id, and the predicate carries both.
//   - CreateCheckout refuses unless the machine and the project agree on a workspace, in the same
//     statement that inserts.
//
// `upsertKeyGrant`'s path-vs-body machine id is the third of the class and lives in
// internal/relay (relay.PostgresRegistryStore.UpsertKeyGrant), which got the same treatment.
//
// Each is fenced by a test that a wrong-scope call is refused, and each of those tests has been
// watched go red with the predicate removed. That is the acceptance criterion for this package:
// not that the guard is present, but that deleting it fails a test.
//
// # Quoted identifiers, and Prisma's timestamps
//
// See internal/identity's package doc: PascalCase tables, camelCase columns, everything
// double-quoted and schema-qualified as `public` because `search_path` deliberately excludes it.
// `DateTime` is `timestamp(3) without time zone` holding UTC, so every instant bound below is
// `.UTC()`-converted first -- a process in a non-UTC zone must not write local wall-clock time
// into a column every other reader treats as UTC.
//
// Ids are minted here with internal/cuid: Prisma's `@default(cuid())` is generated *client-side*,
// so the columns have no database default and an INSERT omitting them fails.
package org

import (
	"context"
	"database/sql"
	"errors"
)

// ErrNotFound reports that a lookup or a scoped write matched no row.
//
// Deliberately **one** sentinel for "no such row" and "that row is not in this scope". §C-8 of
// the authorization matrix records that 29 of the 40 routes conceal with a uniform answer
// precisely so a probe cannot enumerate ids across a tenancy boundary; a store that distinguished
// the two would hand every caller the oracle back and rely on each handler to throw it away.
// RevokeAuthKey is the clearest case: "no such key" and "that key belongs to another workspace"
// must be indistinguishable, and they are, because both are this.
var ErrNotFound = errors.New("org: not found")

// ErrScopeMismatch reports that two ids in one request name rows that do not belong together.
//
// Distinct from ErrNotFound because the relay answers it differently and visibly: a checkout
// whose machine is not in the project's workspace is `400 MACHINE_NOT_IN_WORKSPACE`
// (`app.ts:1254`), not the uniform 401. That is not a concealment leak -- the caller has already
// been proven a writer on the project by the time this can fire -- so the distinction is kept.
var ErrScopeMismatch = errors.New("org: those ids do not belong to the same workspace")

// ErrWorkspaceInUse reports a workspace that cannot be deleted because rows worth keeping still
// reference it -- session archives, or the organisation recovery shares that decrypt them.
//
// Separate from ErrScopeMismatch because the route's answer differs: this is the 409 the relay
// already gives for a workspace that still has machines, not a 400. Without it the caller gets a
// 23503 from the last statement of the cascade, which is a 500 describing a constraint name.
var ErrWorkspaceInUse = errors.New("org: that workspace still has rows that must not be deleted with it")

// Role is `WorkspaceMember.role`, `WorkspaceProjectMember.role`, `AuthKey.role` and
// `WorkspaceInvite.role`: the four-tier workspace vocabulary of `packages/relay/src/store.ts`.
//
// # Why this is not internal/relay's Role
//
// They are the same four strings, and the duplication is deliberate. relay.Role is the *decision*
// vocabulary of the room lattice, resolved from four layers and collapsed from a share; this is a
// *column* vocabulary read straight off a row. The two packages become two binaries (spec §3), so
// a shared type would be a dependency from the org data layer onto the relay server for four
// constants. What must not drift is the spelling, and the spelling is the column's.
//
// The empty string is "no such membership", the `null` of `effectiveRole`, spelled as a zero value.
type Role string

const (
	RoleNone   Role = ""
	RoleOwner  Role = "owner"
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
	RoleViewer Role = "viewer"
)

// redeemableRoles is `RedeemableRole` (`packages/protocol/src/relay.ts:494`): the workspace roles
// minus `owner`.
//
// A set rather than `role != RoleOwner`, and the difference is the whole rule. `RedeemableRole` is
// `WorkspaceRole.exclude(["owner"])` -- a *closed* enum -- so a stored role outside the vocabulary
// is not redeemable either. `Share.role` and every `role` column here are free `text` with no CHECK
// constraint, so a row carrying `"admin "` or `"Owner"` is reachable, and a negative test would
// admit both.
var redeemableRoles = map[Role]struct{}{
	RoleAdmin:  {},
	RoleMember: {},
	RoleViewer: {},
}

// IsRedeemable reports whether a credential carrying this role may be redeemed at all.
//
// Ported from `isRedeemableRole` (`store.ts:198`) *including its call site inside the store*: the
// mint-time refusal is a Zod bound on the route, and a stored row is not evidence that the bound
// was in force when it was written. Rows predating the check, and a database an attacker can
// write to, both reach redemption carrying `owner`. So ConsumeWorkspaceInvite re-checks rather
// than trusting the row -- a credential is only as bounded as its least-checked end.
func IsRedeemable(role Role) bool {
	_, ok := redeemableRoles[role]
	return ok
}

// queryer is the subset of `*sql.DB` and `*sql.Tx` this package uses.
//
// An interface rather than the concrete `*sql.DB` for one reason, and it is a test one: spec §8
// requires the two member lists to stop being N+1 reads, and "stopped being N+1" is only a claim
// unless something counts the statements. TestListWorkspaceMembersIsOneQuery wraps this interface
// with a counter and asserts the number. A concrete pool could not be observed without a driver
// wrapper, and a hand-incremented counter inside each method would be counting the convention
// rather than the queries.
//
// It is unexported and NewRepository still takes `*sql.DB`, so no caller outside this package's
// tests can supply anything else -- in particular nothing can hand Repository a writable pool.
type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// Repository reads the org tables through the read-only pool.
//
// No write method, no method that returns the pool: the capability boundary behind it is the
// SELECT-only role in deploy/sql/cadre-api-reader-role.sql, and a write method here would either
// fail at runtime or force that role to be relaxed for the read routes as collateral.
type Repository struct {
	reader queryer
}

// NewRepository builds the read path over `db.DB.Reader`.
//
// Panics rather than returning an error: this is built once at startup, and a nil pool is a
// programming error with no degraded mode worth offering.
func NewRepository(reader *sql.DB) *Repository {
	if reader == nil {
		panic("org.NewRepository: a read-only *sql.DB is required (db.DB.Reader)")
	}
	return &Repository{reader: reader}
}

// closeRows reports the error a `rows.Close`/`rows.Err` pair produced, so a partially consumed
// result set cannot be returned as a complete one.
//
// `rows.Err()` is the load-bearing half: a connection dropped mid-stream ends the `for rows.Next()`
// loop exactly as exhaustion does, so a list read that ignores it returns a *truncated* slice with
// no error -- which on `ListWorkspaceMembers` is a member silently missing from an access list.
func closeRows(rows *sql.Rows) error {
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	return rows.Close()
}
