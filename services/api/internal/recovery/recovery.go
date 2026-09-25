// Package recovery reads the account-recovery tables the relay still owns, and holds the
// generation-gated write path that will take them over.
//
// # Two types, and the boundary between them
//
// Repository (this file) is **read-only and stays that way**. It is built over `db.DB.Reader`,
// whose sessions run `default_transaction_read_only=on`; it has no write path at all, asserted
// by reflection over its method set; and no method hands out its pool.
//
// A deployment that wants a capability boundary under that -- a Postgres role holding SELECT and
// nothing else -- can still have one; there is no longer a committed script for it, because the
// pair that existed (`deploy/sql/cadre-api-{reader,writer}-role.sql`) were shaped around the
// writer-generation cutover and went with it.
//
// Writer (writer.go) is the other half. It is a separate type over
// `db.DB.Writer`, and the only way to write through it is inside a callback that
// Writer.Do has opened a transaction for **on that same transaction**. The relay holds
// generation 1 of the `identity` group, so today every call is refused; the flip is an
// operational `Bump`, not a deploy of this package.
//
// The split is a type boundary rather than a convention for the reason internal/relay's
// IdentityReader / RegistryWriter split states: the difference between the two handles is the
// whole of the safety argument, and putting both on one type would make the read routes'
// server-side read-only layer negotiable.
//
// # The payloads are opaque and must stay that way
//
// Every blob below -- `sealedShare`, `boxed`, `recoveryCodeWrap`, `recoveryPublicKey`,
// `orgRecoveryPublicKey` -- is client-side ciphertext or key material that neither service can
// open. The relay validates them as `z.string().min(1)` and nothing more, so **no format
// validation happens here either**, on the read path or the write one: not base64, not JSON,
// not a length. A stricter reader would reject rows the relay accepted and wrote; a stricter
// *writer* would reject payloads a client already sends successfully, which is worse -- the
// divergence would surface as a recovery that could be provisioned before the migration and
// not after it, during the one flow a user reaches when they have already lost access to
// everything else. TestOpaquePayloadsRoundTripByteForByte is the fence on the read side and
// TestWrittenPayloadsAreStoredByteForByte on the write side.
//
// # Quoted identifiers, and Prisma's timestamps
//
// See internal/identity's package doc: PascalCase tables, camelCase columns, everything
// double-quoted and schema-qualified as `public` because `search_path` deliberately excludes
// it, and `DateTime` is `timestamp(3) without time zone` rather than timestamptz.
//
// # What is *not* here
//
// The *read* path's device list. `GET /auth/recovery/status` and the two guardian filters need
// the caller's devices, and internal/identity already reads them (DevicesByUser) with its own
// tests; duplicating that query here would be a second spelling of one read that could drift
// from the first.
//
// The write path does read device ids (Session.OwnDeviceIDs), and that is not the same query
// wearing a different hat: it must run **inside the write transaction**, because it is the gate
// deciding whether the write happens, and identity.Repository is bound to the read-only pool.
// It also selects only ids, where the identity read returns whole devices.
package recovery

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"time"
)

// ErrNotFound is returned when a lookup matches no row, distinct from a query failure so a
// route can answer 404 without inspecting driver errors.
var ErrNotFound = errors.New("recovery: not found")

// ErrLastRootWrap is returned when removing a wrap would leave the account with no way to reach
// its root key, which would destroy every archive that account owns. Distinct from ErrNotFound so
// the route can answer 409 rather than 404: the request named something real and was refused,
// which is a different sentence for the user than "there was nothing there".
var ErrLastRootWrap = errors.New("recovery: that is the last root wrap")

// ErrSecureTierChosen is returned for a password-wrap write to an account that chose secure tier,
// unless the write is the user's explicit switch back (#872). See [Session.UpsertRootWrap].
var ErrSecureTierChosen = errors.New("recovery: this account chose secure tier")

// ErrUndeletableRootWrap is returned for a delete of a `code` wrap, which is refused for as long
// as the legacy column behind it is the rollback path. See [Session.DeleteRootWrap].
var ErrUndeletableRootWrap = errors.New("recovery: that kind of root wrap cannot be removed")

// userKeyProvisioned is what "this user is provisioned" means, in one place.
//
// Shared by the read path (Repository.UserKey) and the write path (Session.HasRecoveryKey,
// which is the 409 on `POST /auth/recovery/provision`) because the two must agree: a row with
// only one of the two columns set is *not* provisioned -- see UserKey -- and if the writer read
// that differently from the reader, an account could be re-provisioned through one service and
// refused by the other.
//
// An expression rather than a whole predicate, because the write path needs it as a *projection*
// (`SELECT <this> FROM "User" WHERE "id" = $1 FOR UPDATE`) so that it locks the user row whether
// or not the account is provisioned -- see Session.HasRecoveryKey.
const userKeyProvisioned = `"recoveryPublicKey" IS NOT NULL AND "recoveryCodeWrap" IS NOT NULL`

// userKeyPredicate is the read path's form: that user, and provisioned.
const userKeyPredicate = `"id" = $1 AND ` + userKeyProvisioned

// workspaceRoleQuery is the org-recovery authorization rule as a statement, shared by
// Repository.WorkspaceRole (which gates the two org read routes) and Session.WorkspaceRole
// (which gates the two org write routes). One spelling, because a recovery route with a subtly
// different authorization rule from its sibling is the failure this whole slice is trying not
// to produce.
const workspaceRoleQuery = `SELECT "role" FROM public."WorkspaceMember" ` +
	`WHERE "workspaceId" = $1 AND "userId" = $2`

// Key is a user's recovery key pair of blobs, from `public."User"`.
//
// Both columns are nullable and are only meaningful together, so this type cannot represent
// the half-provisioned state -- UserKey reports that as ErrNotFound, matching the relay.
type Key struct {
	// RecoveryPublicKey is the public half of the user's recovery keypair.
	RecoveryPublicKey string
	// RecoveryCodeWrap is the user's secret key sealed to their recovery code. Opaque: the
	// relay stores a JSON document here, and neither service parses it.
	RecoveryCodeWrap string
}

// Wrap is a row of `public."UserRecoveryWrap"`: the user's recovery secret sealed to one of
// their devices.
type Wrap struct {
	UserID   string
	DeviceID string
	// Boxed, Nonce and SenderPublicKey are the sealed box. Opaque.
	Boxed           string
	Nonce           string
	SenderPublicKey string
	CreatedAt       time.Time
}

// Share is a row of `public."RecoveryShare"`: one guardian's share of a user's recovery secret.
//
// Note what the schema does *not* give this row: `userId` and `guardianDeviceId` carry no
// foreign key (verified against `pg_constraint`, and consistent with the cross-boundary
// constraint inventory's class of unenforced references). So a share can name a device that no
// longer exists, and the guardian route's authorization has to be a filter over the caller's
// live devices rather than a join the database guarantees.
type Share struct {
	ID               string
	UserID           string
	GuardianDeviceID string
	Threshold        int
	TotalShares      int
	SealedShare      string
	Nonce            string
	SenderPublicKey  string
	CreatedAt        time.Time
}

// OrgShare is a row of `public."OrgRecoveryShare"`: one admin's share of a workspace's org
// recovery key.
type OrgShare struct {
	ID          string
	WorkspaceID string
	// OrgRecoveryPublicKey names which key generation this share reconstructs, and is NULL on
	// rows predating generations. Nullable rather than "" because the relay *omits* the field
	// entirely for a NULL, and an empty string would be a different document on the wire.
	OrgRecoveryPublicKey sql.NullString
	AdminDeviceID        string
	Threshold            int
	TotalShares          int
	SealedShare          string
	Nonce                string
	SenderPublicKey      string
	CreatedAt            time.Time
}

// Role is a workspace membership role, as stored in `public."WorkspaceMember"."role"`.
//
// A named string rather than an enum because the column has **no CHECK constraint**: the relay
// writes "owner" | "admin" | "member" | "viewer" by convention, and the database would accept
// anything. Modelling it as a closed Go enum would mean deciding what an unrecognised value
// maps to, and the only safe answer is "not a role that can do anything" -- which CanManage
// already gives by comparing against the two names that can.
type Role string

// The four roles the relay writes, named so a comparison is not a bare string literal.
const (
	RoleOwner  Role = "owner"
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
	RoleViewer Role = "viewer"
)

// CanManage mirrors `canManage` in packages/relay/src/effective-role.ts exactly.
//
// It is the entire authorization decision for the org-recovery routes, so it is written as the
// same allowlist rather than as a rank comparison: an unrecognised role -- and the column can
// hold one -- must fall through to false rather than sort somewhere.
func CanManage(role Role) bool {
	return role == RoleOwner || role == RoleAdmin
}

// Repository reads the recovery tables. Construct with NewRepository.
//
// The pool is unexported and no method returns it, so a caller cannot borrow it to write.
type Repository struct {
	reader *sql.DB
}

// NewRepository wraps a read-only pool. Must be db.DB.Reader: passing the writer would still
// produce a repository that never writes, but would forfeit the server-side layer.
func NewRepository(reader *sql.DB) *Repository {
	if reader == nil {
		panic("recovery.NewRepository: a read-only *sql.DB is required")
	}
	return &Repository{reader: reader}
}

// UserKey reads a user's recovery key blobs.
//
// Reproduces `PrismaRelayStore.getUserRecoveryKey`, including the part that is easy to
// simplify away: a row with only *one* of the two columns set is reported as un-provisioned,
// not as a partially provisioned account. That decides whether `/auth/recovery/status` reports
// `provisioned: true` and whether `/auth/recovery/code-wrap` answers 404, and the two services
// have to agree.
//
// Implemented as a `WHERE ... IS NOT NULL` rather than as a null check in Go so that "no such
// user" and "not provisioned" are one query and one answer; the route does not distinguish
// them either.
func (r *Repository) UserKey(ctx context.Context, userID string) (Key, error) {
	var key Key
	err := r.reader.QueryRowContext(ctx,
		`SELECT "recoveryPublicKey", "recoveryCodeWrap" FROM public."User" WHERE `+userKeyPredicate,
		userID).Scan(&key.RecoveryPublicKey, &key.RecoveryCodeWrap)
	if errors.Is(err, sql.ErrNoRows) {
		return Key{}, fmt.Errorf("%w: no recovery key for that user", ErrNotFound)
	}
	if err != nil {
		// The user id is not quoted into the error: it is an account identifier and this
		// string may reach a log.
		return Key{}, fmt.Errorf("recovery: reading a user recovery key: %w", err)
	}
	return key, nil
}

// SecureTierChosen reports whether the user switched to secure tier on purpose (#872, migration
// 00018): what tells an account that must stay secure from one that is secure only because it has
// never adopted normal tier, which look the same in `UserRootWrap`. False for no such user.
func (r *Repository) SecureTierChosen(ctx context.Context, userID string) (bool, error) {
	var chosen bool
	err := r.reader.QueryRowContext(ctx,
		`SELECT "secureTierChosenAt" IS NOT NULL FROM public."User" WHERE "id" = $1`, userID).Scan(&chosen)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("recovery: reading the tier choice: %w", err)
	}
	return chosen, nil
}

// RootWrapKind names a passphrase that can open a user's root key.
//
// A named string rather than a Go enum for the reason [Role] is one: the closed set lives in the
// database (`UserRootWrap_kind_check`), and a reader that mapped an unrecognised kind to some
// default would turn a constraint violation into a silent security claim. See [RootWraps].
type RootWrapKind string

// The two kinds migration 00013 admits.
const (
	// RootWrapPassword is the root sealed under a key derived from the account password. Its
	// presence is exactly what makes an account *not* secure-tier.
	RootWrapPassword RootWrapKind = "password"
	// RootWrapCode is the root sealed under the one-time recovery code. This is what
	// `User."recoveryCodeWrap"` held before 00013, and is backfilled from it.
	RootWrapCode RootWrapKind = "code"
)

// RootWrap is a row of `public."UserRootWrap"`: one passphrase's wrap of the user's root key.
type RootWrap struct {
	UserID string
	Kind   RootWrapKind
	// Wrap is the sealed root. Opaque -- a JSON document written by the client, which neither
	// service parses and neither can open.
	Wrap      string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// RootWraps reads every wrap of a user's root key.
//
// # The legacy column is read through, and when the two differ **the column wins**
//
// Migration 00013 backfills `User."recoveryCodeWrap"` into `kind = 'code'` and leaves the column
// in place, so for one release two places can answer "what is this user's code wrap". The
// tie-break is the column, and the reasoning is worth writing down because the obvious answer is
// the other one.
//
// Every writer *in this release* pairs the two: UpsertRootWrap and ReplaceUserRecoveryCodeWrap
// each write the table and the column together, so after any write by this binary the two are
// **equal**. The only way they can differ is a write that touched one and not the other, and the
// only writer that does that is a **previous release's binary** -- which knows nothing about the
// table and updates the column alone. So a difference is not ambiguous: the column is the newer
// value, every time.
//
// Preferring the table instead would break recovery-code rotation during a rolling deploy, which
// is how this was found (raised in review). An old instance serves
// `PUT /auth/recovery/code-wrap`, writes the column, and the new reader keeps answering the
// pre-rotation wrap from the table -- so the code the user has just written down opens nothing,
// and the only symptom arrives the day they try to use it.
//
// The column is also consulted when the table has no `code` row at all, for a user the backfill
// skipped or one provisioned by an old binary after it ran. Without that, such an account reads as
// unprovisioned: told to set up recovery it already has, and then refused by the once-only 409.
//
// Returned as a slice ordered by kind rather than a map, so the response body is stable for a
// client that diffs it and for a test that compares it.
func (r *Repository) RootWraps(ctx context.Context, userID string) ([]RootWrap, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT "userId", kind, wrap, "createdAt", "updatedAt"
		   FROM public."UserRootWrap" WHERE "userId" = $1 ORDER BY kind`, userID)
	if err != nil {
		return nil, fmt.Errorf("recovery: listing root wraps: %w", err)
	}
	defer func() { _ = rows.Close() }()

	wraps := make([]RootWrap, 0, 2)
	codeAt := -1
	for rows.Next() {
		var wrap RootWrap
		if err := rows.Scan(&wrap.UserID, &wrap.Kind, &wrap.Wrap, &wrap.CreatedAt, &wrap.UpdatedAt); err != nil {
			return nil, fmt.Errorf("recovery: scanning a root wrap: %w", err)
		}
		if wrap.Kind == RootWrapCode {
			codeAt = len(wraps)
		}
		wraps = append(wraps, wrap)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("recovery: iterating root wraps: %w", err)
	}

	// Not an error when the account is unprovisioned: that is a legitimate state, and so is an
	// account whose only wrap is a password one.
	key, err := r.UserKey(ctx, userID)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, err
	}
	column := ""
	if err == nil {
		column = key.RecoveryCodeWrap
	}
	switch {
	case column == "":
		// Nothing to read through. A table row with no column behind it is a `code` wrap whose
		// column was cleared by an older release; the table is all there is, so it stands.
	case codeAt < 0:
		wraps = append(wraps, RootWrap{UserID: userID, Kind: RootWrapCode, Wrap: column})
		sortRootWraps(wraps)
	case wraps[codeAt].Wrap != column:
		// The column wins -- see the header. Only a previous release's binary can write one
		// without the other, so a difference means the column is the newer value.
		wraps[codeAt].Wrap = column
	}
	return wraps, nil
}

// sortRootWraps restores the `ORDER BY kind` the read-through appended past.
func sortRootWraps(wraps []RootWrap) {
	sort.Slice(wraps, func(i, j int) bool { return wraps[i].Kind < wraps[j].Kind })
}

// SecureTier reports whether the password cannot reach this user's root.
//
// The tier is derived from the wraps rather than stored beside them, so there is no flag to
// contradict the rows -- an account cannot advertise "secure" while a password wrap sits in the
// table. Note the polarity: *no* password wrap is secure, and an account with neither wrap is
// vacuously secure because nothing can open its root at all (it is either unprovisioned or
// unrecoverable, which `provisioned` answers separately).
func SecureTier(wraps []RootWrap) bool {
	for _, wrap := range wraps {
		if wrap.Kind == RootWrapPassword {
			return false
		}
	}
	return true
}

const wrapColumns = `"userId", "deviceId", "boxed", "nonce", "senderPublicKey", "createdAt"`

// WrapForDevice reads one device's wrap. Mirrors `findUserRecoveryWrap`: the lookup is on the
// composite primary key, so a user can only ever read their own device's wrap.
func (r *Repository) WrapForDevice(ctx context.Context, userID, deviceID string) (Wrap, error) {
	var wrap Wrap
	err := r.reader.QueryRowContext(ctx,
		`SELECT `+wrapColumns+` FROM public."UserRecoveryWrap"
		 WHERE "userId" = $1 AND "deviceId" = $2`,
		userID, deviceID,
	).Scan(&wrap.UserID, &wrap.DeviceID, &wrap.Boxed, &wrap.Nonce, &wrap.SenderPublicKey, &wrap.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Wrap{}, fmt.Errorf("%w: no wrap for that device", ErrNotFound)
	}
	if err != nil {
		return Wrap{}, fmt.Errorf("recovery: reading a device recovery wrap: %w", err)
	}
	return wrap, nil
}

// WrappedDeviceIDs reads which of a user's devices have a wrap.
//
// A set rather than a list, because that is what the one caller does with it -- the relay
// builds `new Set(...)` and asks `!wraps.has(d.id)` -- and returning a slice would push that
// conversion into the handler where an O(n*m) scan could quietly appear instead.
//
// Only the device id is selected: the blobs are not needed to answer "which devices are
// missing a wrap", and a status route that loaded every sealed box to count them would be
// moving key material for nothing.
func (r *Repository) WrappedDeviceIDs(ctx context.Context, userID string) (map[string]bool, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT "deviceId" FROM public."UserRecoveryWrap" WHERE "userId" = $1`, userID)
	if err != nil {
		return nil, fmt.Errorf("recovery: listing recovery wraps: %w", err)
	}
	defer func() { _ = rows.Close() }()

	wrapped := map[string]bool{}
	for rows.Next() {
		var deviceID string
		if err := rows.Scan(&deviceID); err != nil {
			return nil, fmt.Errorf("recovery: scanning a recovery wrap: %w", err)
		}
		wrapped[deviceID] = true
	}
	// Checked explicitly: rows.Next returning false is ambiguous between "done" and "failed",
	// and here a truncated result reads as "these devices are missing a wrap" -- i.e. the
	// status route would tell a user to re-wrap devices that are already wrapped.
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("recovery: listing recovery wraps: %w", err)
	}
	return wrapped, nil
}

const shareColumns = `"id", "userId", "guardianDeviceId", "threshold", "totalShares", ` +
	`"sealedShare", "nonce", "senderPublicKey", "createdAt"`

// SharesByUser lists a user's guardian shares in creation order.
//
// `ORDER BY "createdAt", "id"` reproduces `listRecoveryShares`'s `orderBy: { createdAt: "asc" }`,
// with `id` added as a tiebreak the relay does not have. That is not a divergence in *rule*
// but it is one in *behaviour*: `replaceRecoveryShares` inserts a whole quorum inside one
// transaction, and `now()` is constant within a transaction, so every share of one provisioning
// shares a `createdAt` to the millisecond and Postgres is free to return them in any order. The
// relay's list is therefore unordered within a quorum and this one is not. Deterministic is the
// safe direction: a client rendering "guardian 2 of 3" against a list that reshuffles between
// requests is a bug this cannot have.
func (r *Repository) SharesByUser(ctx context.Context, userID string) ([]Share, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+shareColumns+` FROM public."RecoveryShare"
		 WHERE "userId" = $1 ORDER BY "createdAt", "id"`, userID)
	if err != nil {
		return nil, fmt.Errorf("recovery: listing guardian shares: %w", err)
	}
	defer func() { _ = rows.Close() }()

	// Non-nil, so a user with no shares marshals to `[]` rather than `null`. The relay answers
	// `[]` and a client mapping over the response would throw on null.
	shares := []Share{}
	for rows.Next() {
		var share Share
		if err := rows.Scan(&share.ID, &share.UserID, &share.GuardianDeviceID,
			&share.Threshold, &share.TotalShares, &share.SealedShare, &share.Nonce,
			&share.SenderPublicKey, &share.CreatedAt); err != nil {
			return nil, fmt.Errorf("recovery: scanning a guardian share: %w", err)
		}
		shares = append(shares, share)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("recovery: listing guardian shares: %w", err)
	}
	return shares, nil
}

const orgShareColumns = `"id", "workspaceId", "orgRecoveryPublicKey", "adminDeviceId", ` +
	`"threshold", "totalShares", "sealedShare", "nonce", "senderPublicKey", "createdAt"`

// OrgSharesByWorkspace lists a workspace's org recovery shares in creation order.
//
// Every generation is returned, not just the current one, exactly as `listOrgRecoveryShares`
// does. That is load-bearing rather than lazy: archives stay wrapped to whichever org key was
// current when they were written, so a recovering admin needs the superseded generations'
// shares too. Filtering to the workspace's current `orgRecoveryPublicKey` would silently make
// older archives unrecoverable.
func (r *Repository) OrgSharesByWorkspace(ctx context.Context, workspaceID string) ([]OrgShare, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+orgShareColumns+` FROM public."OrgRecoveryShare"
		 WHERE "workspaceId" = $1 ORDER BY "createdAt", "id"`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("recovery: listing org recovery shares: %w", err)
	}
	defer func() { _ = rows.Close() }()

	shares := []OrgShare{}
	for rows.Next() {
		var share OrgShare
		if err := rows.Scan(&share.ID, &share.WorkspaceID, &share.OrgRecoveryPublicKey,
			&share.AdminDeviceID, &share.Threshold, &share.TotalShares, &share.SealedShare,
			&share.Nonce, &share.SenderPublicKey, &share.CreatedAt); err != nil {
			return nil, fmt.Errorf("recovery: scanning an org recovery share: %w", err)
		}
		shares = append(shares, share)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("recovery: listing org recovery shares: %w", err)
	}
	return shares, nil
}

// WorkspaceRole reads a user's role in a workspace, or ErrNotFound when they are not a member.
//
// # Why this one read is the whole of the org-recovery authorization rule
//
// The relay gates those routes on `canManage(await effectiveRole(deps.store, userId, {
// workspaceId }))`. `effectiveRole` is a four-layer most-specific-wins resolver, but its layers
// are driven by what the *scope* carries, and this scope carries only a workspace id:
//
//   - the session layer is not implemented relay-side at all ("session-layer grants live on
//     the daemon");
//   - the machine layer runs only `if (scope.machineId)`, which is absent;
//   - the project layer runs only `if (scope.projectId)`, which is absent;
//   - the workspace layer runs `store.findWorkspaceMember(workspaceId, userId)` and returns
//     `member.role`, or null.
//
// So for this scope `effectiveRole` reduces to exactly this query, and reproducing it does not
// require reading `Machine`, `Share`, `WorkspaceProject` or `ProjectMember`. Re-check this if a
// recovery route ever gains a machine or project scope -- at that point the reduction stops
// holding and the resolver has to be ported in full rather than approximated.
func (r *Repository) WorkspaceRole(ctx context.Context, workspaceID, userID string) (Role, error) {
	var role Role
	err := r.reader.QueryRowContext(ctx, workspaceRoleQuery, workspaceID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: not a member of that workspace", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("recovery: reading a workspace role: %w", err)
	}
	return role, nil
}
