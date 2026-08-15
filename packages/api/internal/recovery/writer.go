package recovery

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/cuid"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
)

/*
The write half of the recovery tables, and the gate in front of it.

# Why this is a separate type from Repository and not six more methods on it

Repository is read-only by construction and is asserted to be so by reflection over its method
set (TestRepositoryExposesNoWriteMethods), because it is built over `db.DB.Reader` -- a pool
whose sessions run `default_transaction_read_only=on`. A write method there would either fail
at runtime or force that pool to be relaxed, and relaxing it would remove the server-side layer
from the *read* routes as collateral. So the split is: Repository holds the reader and cannot
write; Writer holds `db.DB.Writer` and cannot be used without asserting the generation first.

This mirrors internal/relay's IdentityReader / RegistryWriter split, and for the same reason
stated there: the difference between the two handles is the whole of the safety argument, and a
comment saying so is worth nothing the first time somebody adds a method to the wrong one.

# The gate is structural, not a convention

There is exactly one way to obtain a *Session -- Writer.Do -- and Do asserts the writer
generation on the transaction *before* it calls back. Session wraps an unexported `*sql.Tx` and
hands it to nobody. So "every write asserts the generation inside its own transaction" is not a
rule this package documents and hopes callers follow; it is the only shape the types permit.

That matters more than it looks. §10.1's requirement is not "check who the writer is" -- it is
that **a stale writer's commit fails rather than races**. A check performed before a transaction,
or on a different connection, satisfies the first and not the second: a cutover could commit in
the gap and the stale write would follow it. writergen.AssertWriter takes the caller's `*sql.Tx`
precisely so that cannot be expressed, and Do is the one place in this service that calls it.

# Until the flip, this refuses

The relay holds generation 1 of the `identity` group (migration 00001 seeds it), so a Writer
configured for `cadre-api` is refused on every call. That is the designed state, not a fault:
§10.1's sequence is deploy read-only -> verify equivalence -> transfer the generation, and the
transfer is an operational `Bump`, not a deploy. The refusal surfaces as ErrNotWriter and the
routes answer it exactly as they answer "this service does not serve writes".
*/

// ErrNotWriter reports that `cadre-api` does not hold the writer generation for the identity
// table group, so the write was refused before anything was written.
//
// A sentinel rather than a bare `*writergen.Refusal` so the HTTP layer can map it without
// reaching into writergen's verdict vocabulary; the refusal itself is still wrapped, because
// *which* verdict fired is the difference between "the cutover has not happened yet" (ahead),
// "this pod lost a handoff" (stale) and "two services believe they hold one generation"
// (foreign), and an operator needs that distinction from one error string.
var ErrNotWriter = errors.New("recovery: cadre-api does not hold the writer generation for the identity tables")

// Writer is the write path for the recovery tables, gated by the writer generation.
//
// The pool is unexported, no method returns it, and no method returns a transaction: the only
// way to write through this type is inside a callback Do has already asserted for.
type Writer struct {
	pool *sql.DB
	gen  *writergen.Store
	// claim is what this process presents to the generation row. Fixed at construction, which
	// is the point -- see NewWriter.
	claim writergen.Claim
}

// NewWriter builds the write path.
//
// # Why the generation is configuration and the holder is not
//
// `holder` is pinned to `cadre-api` here and is not a parameter: this binary cannot honestly
// claim to be the relay, and a constructor that let it would turn the `foreign` verdict -- the
// duplicate-writer alarm -- into something a config typo could silence.
//
// `generation` *is* a parameter, and deliberately not read from the database. Deriving it from
// the row this assertion is about to compare against would make the comparison a tautology on
// everything but the holder, and would make writergen's `ahead` verdict unreachable -- yet
// `ahead` is documented as exactly this situation: "a service was configured for a cutover that
// has not been performed, so it is retryable once the bump lands". The cutover is therefore:
// deploy `cadre-api` configured for the generation it will hold, watch it refuse with `ahead`,
// then bump. The bump is the flip; nothing is redeployed to perform it.
//
// It also preserves the one property a derived generation would lose. `Store.Bump` documents
// bumping to the *same* holder as a legitimate way to fence every in-flight writer of that
// service. A process that re-read the generation per request would simply adopt the new number
// and carry on writing, which would make that fence decorative.
//
// Panics rather than returning an error: this is built once at startup from configuration that
// internal/config has already validated, so a bad value here is a programming error with no
// degraded mode worth offering.
func NewWriter(pool *sql.DB, gen *writergen.Store, generation int64) *Writer {
	if pool == nil {
		panic("recovery.NewWriter: a read-write *sql.DB is required (db.DB.Writer)")
	}
	if gen == nil {
		panic("recovery.NewWriter: a *writergen.Store is required; there is no ungated write path")
	}
	if generation <= 0 {
		panic("recovery.NewWriter: the claimed generation must be positive; generation 0 is not a " +
			"valid holder state (see the CHECK in migration 00001)")
	}
	return &Writer{
		pool:  pool,
		gen:   gen,
		claim: writergen.Claim{Generation: generation, Holder: writergen.ServiceAPI},
	}
}

// Claim is what this writer presents, for a startup log line. Carries no secret: both fields
// are already in the migration and in the database.
func (w *Writer) Claim() writergen.Claim { return w.claim }

// Do runs one write transaction: begin, assert the generation, call back, commit.
//
// The order is the mechanism and is asserted by a test that races a cutover against an
// in-flight write (TestARecoveryWriteHoldsTheGenerationForItsWholeTransaction). Moving the
// assertion after the callback, or onto the pool instead of the transaction, turns it into a
// check-then-act and that test goes red.
//
// A callback error rolls the transaction back and is returned unchanged, so the routes can use
// their own sentinels for the relay's 400/403/404/409 answers and still be sure nothing
// committed. A refusal is returned as ErrNotWriter *before the callback runs at all*, which is
// why a request that this service will not serve never reaches a validation rule, an
// authorization read, or a row.
func (w *Writer) Do(ctx context.Context, fn func(context.Context, *Session) error) error {
	tx, err := w.pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("recovery: opening a write transaction: %w", err)
	}
	// Unconditional, and harmless after a successful Commit (`sql.ErrTxDone`). It is also what
	// releases the generation row's share lock when the callback fails, so a refused or
	// rejected request does not leave a cutover blocked.
	defer func() { _ = tx.Rollback() }()

	if err := w.gen.AssertWriter(ctx, tx, writergen.GroupIdentity, w.claim); err != nil {
		var refusal *writergen.Refusal
		if errors.As(err, &refusal) {
			return fmt.Errorf("%w: %w", ErrNotWriter, refusal)
		}
		// Not a refusal: a missing generation row, a dead connection, a cancelled context.
		// Deliberately *not* ErrNotWriter -- those are broken infrastructure rather than the
		// designed pre-flip state, and collapsing them would hide an unmigrated database
		// behind the same answer a correctly configured one gives every day.
		return fmt.Errorf("recovery: asserting the identity writer generation: %w", err)
	}

	if err := fn(ctx, &Session{tx: tx}); err != nil {
		return err
	}
	return tx.Commit()
}

// Session is a transaction on which the writer generation has already been asserted.
//
// Constructed only by Do. The transaction is unexported and no method returns it, so a caller
// cannot smuggle it somewhere the assertion is not in force -- and cannot start a savepoint,
// which writergen.AssertWriter documents as the one thing that would silently release its
// fence while leaving the assertion looking successful.
type Session struct {
	tx *sql.Tx
}

// ---- the reads a write rule depends on ---------------------------------------------------
//
// These run on the *write* transaction rather than through Repository, and that is the point:
// a rule read on another connection can be stale by the time the write lands. The relay has
// exactly that race (it reads through Prisma, then writes in a separate statement), so this is
// stricter than what it reproduces -- in the only direction that is safe, since every one of
// them is a gate that decides whether the write happens at all.

// HasRecoveryKey reproduces `getUserRecoveryKey(...) !== null`, which is the 409 on
// `POST /auth/recovery/provision`.
//
// Shares userKeyProvisioned with Repository.UserKey so the two cannot disagree about what
// "provisioned" means -- a half-provisioned row (one column set) is *not* provisioned, and if
// the write path read that differently from the read path an account could be re-provisioned
// through one service and not the other.
//
// # Why FOR UPDATE, and why the lock is taken as a projection rather than a predicate
//
// The generation row's share lock does **not** serialise two `cadre-api` writers against each
// other -- that is the point of it being a share lock, and Store.AssertWriter says so. So
// without a lock here, two concurrent provisions of the same account both read "not
// provisioned", both pass the 409, and the second one's `UPDATE` waits for the first and then
// overwrites its key. Both answer 200, and the device wraps the first request wrote are now
// sealed to a key nobody holds -- an account that reports `provisioned: true` and cannot be
// recovered. Found in review; an earlier version of this claimed being inside the transaction
// was enough, which was wrong.
//
// `FOR UPDATE` on the user row closes it: the second transaction blocks here until the first
// commits, then sees the key and is refused with the 409 the route exists to give.
//
// The lock has to be taken on `WHERE "id" = $1` alone, which is why the provisioned test is a
// *projection*. Locking `WHERE "id" = $1 AND <provisioned>` would take no lock at all in the
// case that matters, because an unprovisioned row does not match that predicate and FOR UPDATE
// cannot lock rows a query did not return.
//
// This is stricter than the relay, which reads through Prisma outside any transaction and has
// the same race in a wider form. Stricter in the direction the 409 already promises
// ("provisions once"), and invisible to any client that is not double-submitting.
func (s *Session) HasRecoveryKey(ctx context.Context, userID string) (bool, error) {
	var provisioned bool
	err := s.tx.QueryRowContext(ctx,
		`SELECT `+userKeyProvisioned+` FROM public."User" WHERE "id" = $1 FOR UPDATE`,
		userID).Scan(&provisioned)
	if errors.Is(err, sql.ErrNoRows) {
		// No such user. Reported as un-provisioned rather than as an error, because that is what
		// the relay's `getUserRecoveryKey` returns for it and the route does not distinguish.
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("recovery: checking whether a user is provisioned: %w", err)
	}
	return provisioned, nil
}

// OwnDeviceIDs is the caller's device ids, **revoked ones included**.
//
// Unfiltered because the relay is unfiltered: `store.listDevices` has no revocation filter, and
// both `POST /auth/recovery/provision` and `POST /auth/recovery/wrap` use it as a bare
// ownership test. Filtering here would refuse a wrap for a device the relay accepts one for,
// which a user would discover while recovering an account.
func (s *Session) OwnDeviceIDs(ctx context.Context, userID string) (map[string]bool, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT "id" FROM public."Device" WHERE "userId" = $1`, userID)
	if err != nil {
		return nil, fmt.Errorf("recovery: listing a user's devices: %w", err)
	}
	defer func() { _ = rows.Close() }()

	ids := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("recovery: scanning a device id: %w", err)
		}
		ids[id] = true
	}
	// Checked explicitly. A truncated result here reads as "you do not own that device", which
	// would turn a transient database error into a 400 on a recovery route.
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("recovery: listing a user's devices: %w", err)
	}
	return ids, nil
}

// WorkspaceRole is Repository.WorkspaceRole against the write transaction, and the whole of the
// org-recovery authorization rule. See that method for why one membership read is the complete
// reduction of the relay's `effectiveRole` for a workspace-only scope, and when that reduction
// would stop holding.
func (s *Session) WorkspaceRole(ctx context.Context, workspaceID, userID string) (Role, error) {
	var role Role
	err := s.tx.QueryRowContext(ctx, workspaceRoleQuery, workspaceID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: not a member of that workspace", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("recovery: reading a workspace role: %w", err)
	}
	return role, nil
}

// ---- the writes --------------------------------------------------------------------------
//
// Every payload below is opaque. `sealedShare`, `boxed`, `recoveryCodeWrap`,
// `recoveryPublicKey`, `orgRecoveryPublicKey` are client-side ciphertext or key material that
// neither service can open, and the relay validates them as `z.string().min(1)` and nothing
// more. So there is **no format validation here either** -- not base64, not JSON, not a length
// beyond the non-empty check the schema already makes. A stricter writer would refuse payloads
// the relay accepts and writes, producing a recovery that worked before the migration and 400s
// after it.

// SetUserRecoveryKey writes a user's recovery key pair of blobs.
//
// Mirrors `setUserRecoveryKey`, including that the route ignores whether a row matched: the
// relay's `updateMany` returns a count the handler never inspects and answers `{ok:true}`
// either way. A user id that matches nothing cannot occur behind an authenticated route, and
// inventing a 404 the relay does not send would be a client-visible divergence.
func (s *Session) SetUserRecoveryKey(ctx context.Context, userID, recoveryPublicKey, recoveryCodeWrap string) error {
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."User"
		    SET "recoveryPublicKey" = $2, "recoveryCodeWrap" = $3
		  WHERE "id" = $1`,
		userID, recoveryPublicKey, recoveryCodeWrap); err != nil {
		return fmt.Errorf("recovery: writing a user recovery key: %w", err)
	}
	return nil
}

// UpsertUserRecoveryWrap writes one device's wrap, replacing any existing one.
//
// `ON CONFLICT ("userId","deviceId") DO UPDATE` is Prisma's `upsert` on the composite primary
// key. `createdAt` is deliberately left alone on the update path, exactly as the relay's
// `update:` clause leaves it: it records when the device was first wrapped, and re-wrapping
// after a key rotation should not make an old device look new.
func (s *Session) UpsertUserRecoveryWrap(ctx context.Context, userID, deviceID, boxed, nonce, senderPublicKey string) error {
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."UserRecoveryWrap"
		   ("userId", "deviceId", "boxed", "nonce", "senderPublicKey")
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT ("userId", "deviceId") DO UPDATE
		   SET "boxed" = EXCLUDED."boxed",
		       "nonce" = EXCLUDED."nonce",
		       "senderPublicKey" = EXCLUDED."senderPublicKey"`,
		userID, deviceID, boxed, nonce, senderPublicKey); err != nil {
		return fmt.Errorf("recovery: writing a device recovery wrap: %w", err)
	}
	return nil
}

// NewShare is one guardian share to be written. Threshold and TotalShares are carried per share
// rather than per call because that is the shape of the relay's `replaceRecoveryShares`, and
// the columns are per row.
type NewShare struct {
	GuardianDeviceID string
	Threshold        int
	TotalShares      int
	SealedShare      string
	Nonce            string
	SenderPublicKey  string
}

// ReplaceRecoveryShares replaces a user's whole quorum, and is also how it is deleted (an empty
// slice, which is exactly what `DELETE /auth/recovery/shares` passes).
//
// Delete-then-insert, in one transaction, mirroring `replaceRecoveryShares`. A quorum is
// meaningless partially applied: a threshold-of-3 set half replaced by a threshold-of-2 set
// cannot be reconstructed by either.
//
// # Two columns Prisma would have filled in
//
//   - `id`: `@default(cuid())` is generated client-side, so the column has no database default
//     and an INSERT that omitted it would fail. internal/cuid mints it.
//   - `createdAt`: omitted here on purpose, so the column's `DEFAULT CURRENT_TIMESTAMP` fills
//     it -- which is what Prisma does too. `CURRENT_TIMESTAMP` is constant within a
//     transaction, so every share of one quorum shares a timestamp to the millisecond and the
//     read order collapses onto the id. That is why cuid's monotonicity is load-bearing rather
//     than cosmetic: it is what makes SharesByUser return the quorum in provisioning order,
//     which is the order the relay's own test asserts.
func (s *Session) ReplaceRecoveryShares(ctx context.Context, userID string, shares []NewShare) error {
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."RecoveryShare" WHERE "userId" = $1`, userID); err != nil {
		return fmt.Errorf("recovery: clearing guardian shares: %w", err)
	}
	for _, share := range shares {
		id, err := cuid.New()
		if err != nil {
			return fmt.Errorf("recovery: minting a guardian share id: %w", err)
		}
		if _, err := s.tx.ExecContext(ctx,
			`INSERT INTO public."RecoveryShare"
			   ("id", "userId", "guardianDeviceId", "threshold", "totalShares",
			    "sealedShare", "nonce", "senderPublicKey")
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			id, userID, share.GuardianDeviceID, share.Threshold, share.TotalShares,
			share.SealedShare, share.Nonce, share.SenderPublicKey); err != nil {
			return fmt.Errorf("recovery: writing a guardian share: %w", err)
		}
	}
	return nil
}

// NewOrgShare is one org recovery share to be written.
type NewOrgShare struct {
	AdminDeviceID   string
	Threshold       int
	TotalShares     int
	SealedShare     string
	Nonce           string
	SenderPublicKey string
}

// ProvisionOrgRecovery sets a workspace's org recovery key and replaces that generation's
// shares. Reports false when no such workspace exists, which is the relay's 404.
//
// # Only this generation's shares are deleted
//
// `WHERE "workspaceId" = $1 AND "orgRecoveryPublicKey" = $2`, reproducing the relay's
// `deleteMany` filter exactly -- and the comment there is the reason: archives stay wrapped to
// whichever org key was current when they were written, so deleting a superseded generation's
// shares makes that ciphertext permanently unrecoverable.
//
// Note the consequence of SQL equality that Prisma's filter has too: rows with a NULL
// `orgRecoveryPublicKey` -- the ones predating key generations -- never match `= $2`, so they
// survive every provisioning. That is the same behaviour and, given the paragraph above, the
// safe one.
func (s *Session) ProvisionOrgRecovery(ctx context.Context, workspaceID, orgRecoveryPublicKey string, shares []NewOrgShare) (bool, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."Workspace"
		    SET "recoveryMode" = 'org-key', "orgRecoveryPublicKey" = $2
		  WHERE "id" = $1`,
		workspaceID, orgRecoveryPublicKey)
	if err != nil {
		return false, fmt.Errorf("recovery: setting a workspace org recovery key: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("recovery: setting a workspace org recovery key: %w", err)
	}
	if affected == 0 {
		// The relay returns null from `provisionOrgRecovery` and the route answers 404. The
		// caller rolls this transaction back, so the DELETE and INSERTs below never run.
		return false, nil
	}

	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."OrgRecoveryShare"
		  WHERE "workspaceId" = $1 AND "orgRecoveryPublicKey" = $2`,
		workspaceID, orgRecoveryPublicKey); err != nil {
		return false, fmt.Errorf("recovery: clearing an org recovery generation's shares: %w", err)
	}
	for _, share := range shares {
		id, err := cuid.New()
		if err != nil {
			return false, fmt.Errorf("recovery: minting an org recovery share id: %w", err)
		}
		if _, err := s.tx.ExecContext(ctx,
			`INSERT INTO public."OrgRecoveryShare"
			   ("id", "workspaceId", "orgRecoveryPublicKey", "adminDeviceId", "threshold",
			    "totalShares", "sealedShare", "nonce", "senderPublicKey")
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			id, workspaceID, orgRecoveryPublicKey, share.AdminDeviceID, share.Threshold,
			share.TotalShares, share.SealedShare, share.Nonce, share.SenderPublicKey); err != nil {
			return false, fmt.Errorf("recovery: writing an org recovery share: %w", err)
		}
	}
	return true, nil
}

// ClearOrgRecovery turns a workspace's org recovery off and deletes **every** generation's
// shares. Reports false when no such workspace exists, which is the relay's 404.
//
// Every generation, unlike ProvisionOrgRecovery: `clearOrgRecovery`'s `deleteMany` filters on
// `workspaceId` alone. That asymmetry is the relay's and is deliberate on its side -- clearing
// org recovery is a decision to stop holding the quorum at all, whereas re-provisioning is a
// rotation that must leave older archives openable.
//
// The relay's own note applies unchanged: existing archives' "org" key wraps are not rewritten
// here, so this makes them unrecoverable through the org quorum. That is the documented
// behaviour of the route being reproduced, not a defect introduced by reproducing it.
func (s *Session) ClearOrgRecovery(ctx context.Context, workspaceID string) (bool, error) {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."Workspace"
		    SET "recoveryMode" = 'none', "orgRecoveryPublicKey" = NULL
		  WHERE "id" = $1`,
		workspaceID)
	if err != nil {
		return false, fmt.Errorf("recovery: clearing a workspace org recovery key: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("recovery: clearing a workspace org recovery key: %w", err)
	}
	if affected == 0 {
		return false, nil
	}
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."OrgRecoveryShare" WHERE "workspaceId" = $1`, workspaceID); err != nil {
		return false, fmt.Errorf("recovery: clearing a workspace's org recovery shares: %w", err)
	}
	return true, nil
}
