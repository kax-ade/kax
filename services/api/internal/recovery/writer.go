package recovery

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"

	"github.com/kax-ade/kax/services/api/internal/cuid"
	"github.com/kax-ade/kax/services/api/internal/lifecycle"
)

/*
The write half of the recovery tables.

# Why this is a separate type from Repository and not six more methods on it

Repository is read-only by construction and is asserted to be so by reflection over its method
set (TestRepositoryExposesNoWriteMethods), because it is built over `db.DB.Reader` -- a pool
whose sessions run `default_transaction_read_only=on`. A write method there would either fail
at runtime or force that pool to be relaxed, and relaxing it would remove the server-side layer
from the *read* routes as collateral. So the split is: Repository holds the reader and cannot
write; Writer holds `db.DB.Writer`.

This mirrors internal/relay's IdentityReader / RegistryWriter split, and for the same reason
stated there: the difference between the two handles is the whole of the safety argument, and a
comment saying so is worth nothing the first time somebody adds a method to the wrong one.

# One request, one transaction, structurally

There is exactly one way to obtain a *Session -- Writer.Do -- and Session wraps an unexported
`*sql.Tx` and hands it to nobody. So "every write runs inside the transaction opened for its
request" is not a rule this package documents and hopes callers follow; it is the only shape the
types permit. The reads below depend on it: each of them is a rule read on the write
transaction, because a rule read on another connection can be stale by the time the write lands.

# What Do used to assert first

A writer generation. A row in `writer_generation` named which service owned the identity tables,
Do asserted this process's claim against it on the transaction before calling back, and a stale
writer's commit failed rather than racing -- which is a stronger property than "check who the
writer is", and the reason the assertion took the caller's `*sql.Tx` rather than a pool.

It was there because the TypeScript relay wrote the same tables during the cutover, and it is
gone with that relay. internal/accounts/writer.go carries the fuller note, including why the
fence outlived the routes it guarded by exactly one step.
*/

// Writer is the write path for the recovery tables.
//
// The pool is unexported, no method returns it, and no method returns a transaction: the only
// way to write through this type is inside a callback Do opened a transaction for.
type Writer struct {
	pool *sql.DB
}

// NewWriter builds the write path.
//
// Panics rather than returning an error: this is built once at startup from configuration that
// internal/config has already validated, so a bad value here is a programming error with no
// degraded mode worth offering.
func NewWriter(pool *sql.DB) *Writer {
	if pool == nil {
		panic("recovery.NewWriter: a read-write *sql.DB is required (db.DB.Writer)")
	}
	return &Writer{pool: pool}
}

// Do runs one write transaction: begin, call back, commit.
//
// A callback error rolls the transaction back and is returned unchanged, so the routes can use
// their own sentinels for the 400/403/404/409 answers and still be sure nothing committed.
func (w *Writer) Do(ctx context.Context, fn func(context.Context, *Session) error) error {
	tx, err := w.pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("recovery: opening a write transaction: %w", err)
	}
	// Unconditional, and harmless after a successful Commit (`sql.ErrTxDone`).
	defer func() { _ = tx.Rollback() }()

	if err := fn(ctx, &Session{tx: tx}); err != nil {
		return err
	}
	return tx.Commit()
}

// Session is one write transaction.
//
// Constructed only by Do. The transaction is unexported and no method returns it, so a caller
// cannot smuggle it out of the request that opened it.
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
// The generation row's share lock does **not** serialise two `kax-api` writers against each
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

// OwnDeviceIDs is the caller's **live** device ids, revoked ones excluded.
//
// # Excluded by decision (issue #97)
//
// "Own devices" was asked in six places and they disagreed: five ownership gates ignored
// revocation and `/auth/recovery/status` filtered on it. The source established no intent, so
// this was decided rather than discovered -- revocation means one thing, and the safer reading
// is the one where revoking actually removes. Do not restore the unfiltered form.
//
// It also removes the discrepancy the issue was filed about: the two write routes here would
// store a wrap for a revoked device, and `/auth/recovery/status` would then never list that
// device as missing one -- a wrap no live device can open and no client can reconcile.
// `POST /auth/recovery/provision` now skips such a wrap and `POST /auth/recovery/wrap` refuses
// it with the 400 an unowned device already gets.
//
// # No row lock, deliberately
//
// The rows are read without `FOR SHARE`, so a device revoked between this read and the upsert
// still gets its wrap written. Raised in review and left as it is, for two reasons. It closes
// nothing: a revocation arriving a moment *after* the commit leaves the identical stale row,
// and no lock can prevent that -- in both cases the result is a wrap `/auth/recovery/status`
// never lists and no live device can present a credential for. And it would cost a deadlock:
// `registerDevice` locks a Device row and then takes the FK's KEY SHARE lock on `User`, while
// this transaction already holds `User FOR UPDATE` from HasRecoveryKey -- so locking devices
// here inverts the order and lets a concurrent re-registration of the same device abort one of
// the two with a 500. The gate is a check on the caller's request, not a serialisation point.
func (s *Session) OwnDeviceIDs(ctx context.Context, userID string) (map[string]bool, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT "id" FROM public."Device" WHERE "userId" = $1 AND "revokedAt" IS NULL`, userID)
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
	if recoveryCodeWrap != "" {
		if _, err := s.tx.ExecContext(ctx,
			`INSERT INTO public."UserRootWrap" ("userId", kind, wrap)
			 VALUES ($1, 'code', $2)
			 ON CONFLICT ("userId", kind) DO UPDATE SET wrap = EXCLUDED.wrap`,
			userID, recoveryCodeWrap); err != nil {
			return fmt.Errorf("recovery: writing the code root wrap: %w", err)
		}
	}
	return nil
}

// CodeWrapETag binds a rotation to both the root and the previous wrap.
// PostgreSQL text cannot contain NUL, so the separator is unambiguous.
func (key Key) CodeWrapETag() string {
	return fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(key.RecoveryPublicKey+"\x00"+key.RecoveryCodeWrap)))
}

// LockCodeWrap checks the reviewed version and holds the User row lock until
// the caller's transaction commits. A concurrent reset or rotation must either
// complete before this check or wait for the replacement.
func (s *Session) LockCodeWrap(ctx context.Context, userID, expected string) (bool, error) {
	var key Key
	err := s.tx.QueryRowContext(ctx,
		`SELECT "recoveryPublicKey", "recoveryCodeWrap" FROM public."User" WHERE `+userKeyPredicate+` FOR UPDATE`,
		userID).Scan(&key.RecoveryPublicKey, &key.RecoveryCodeWrap)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("recovery: locking code wrap: %w", err)
	}
	return key.CodeWrapETag() == expected, nil
}

// ReplaceUserRecoveryCodeWrap re-seals an already-provisioned account's recovery secret under a
// new code: it replaces `recoveryCodeWrap` and **nothing else**. ErrNotFound when the account has
// no recovery key to re-wrap, which is the 404 on `PUT /auth/recovery/code-wrap`.
//
// # Why `recoveryPublicKey` is not in this statement, and must never be
//
// Rotating the *code* is a re-wrap of the same secret; rotating the *key* is a different and much
// larger operation. Every archive epoch key is sealed to `recoveryPublicKey`, every other device's
// `UserRecoveryWrap` carries the same secret, and every guardian `RecoveryShare` splits it -- so
// writing a new public key beside a new wrap orphans all of it, silently and unrecoverably. The
// route's body has no field that could carry one (`RecoveryCodeWrapReplaceRequest`), and this
// statement has no column for one either. Both halves of that are deliberate: the mistake is
// unrepresentable rather than guarded against. SetUserRecoveryKey above is the only writer of
// `recoveryPublicKey`, and provisioning is the only thing that calls it.
//
// # No FOR UPDATE, deliberately -- unlike HasRecoveryKey
//
// The provisioned test is in the `WHERE` clause rather than in a preceding read, so this is one
// statement and there is no read-then-write window for a lock to close: Postgres evaluates the
// predicate against the row it is already locking to update. HasRecoveryKey needs `FOR UPDATE`
// because `provision` *decides between* an insert and a 409 across two statements, which is a
// check-then-act; a single conditional UPDATE is not.
//
// Two concurrent rotations therefore both commit and the last one wins, leaving the loser holding
// a code that does not work. Accepted on the record (design §2, "Idempotency"): a lock would not
// fix the real race, which is two people having written down two codes, and the loss is repaired
// by rotating again from either device.
//
// # Why this one reports RowsAffected and SetUserRecoveryKey does not
//
// Not an inconsistency. SetUserRecoveryKey reproduces a relay route that answers `{ok:true}`
// whatever its `updateMany` matched, so inventing a 404 there would be a client-visible
// divergence. This route is new, its predicate is a real precondition -- an un-provisioned account
// has no secret to re-seal -- and answering 204 to a request that changed nothing would tell a
// user their old code is dead when it is not.
func (s *Session) ReplaceUserRecoveryCodeWrap(ctx context.Context, userID, recoveryCodeWrap string) error {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."User"
		    SET "recoveryCodeWrap" = $2
		  WHERE "id" = $1 AND `+userKeyProvisioned,
		userID, recoveryCodeWrap)
	if err != nil {
		return fmt.Errorf("recovery: replacing a user recovery code wrap: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("recovery: replacing a user recovery code wrap: %w", err)
	}
	if affected == 0 {
		// No such user, or a user with no recovery key -- including the half-provisioned row
		// userKeyProvisioned defines as un-provisioned. The route does not distinguish them, and
		// neither does `GET /auth/recovery/code-wrap`'s 404 on the same path.
		return fmt.Errorf("%w: no recovery key to re-wrap", ErrNotFound)
	}
	/*
	 * The pairing, in the other direction -- and without it this route silently stops working.
	 *
	 * Repository.RootWraps prefers the *table*, so an update that touched only the column would
	 * leave the pre-migration wrap winning: the relay would keep answering the old wrap, the code
	 * the user has just written down would open nothing, and the only symptom would arrive the day
	 * they tried to recover with it. Rotation is exactly the flow reached by someone who has
	 * already lost their other options.
	 *
	 * `UpsertRootWrap` is not reused here: it re-runs HasRecoveryKey, whose `FOR UPDATE` the
	 * statement above has already taken, and it would map its own miss to ErrNotFound after this
	 * function has already established the precondition.
	 */
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."UserRootWrap" ("userId", kind, wrap)
		 VALUES ($1, $2, $3)
		 ON CONFLICT ("userId", kind) DO UPDATE
		   SET wrap = EXCLUDED.wrap, "updatedAt" = CURRENT_TIMESTAMP`,
		userID, string(RootWrapCode), recoveryCodeWrap); err != nil {
		return fmt.Errorf("recovery: pairing a rotated code wrap to the root wrap table: %w", err)
	}
	return nil
}

// UpsertRootWrap writes one wrap of the user's root key, replacing any existing one of that kind.
//
// # Paired with the legacy column while it survives
//
// A `code` wrap is written to **both** `UserRootWrap` and `User."recoveryCodeWrap"`, for the
// release in which migration 00013's read-through is live. The reader prefers the table, so a
// divergence would not be *read* wrongly -- but a rollback to the previous binary reads only the
// column, and an un-paired write would hand that binary a stale code. Pairing costs one statement
// and makes the rollback lossless.
//
// A `password` wrap has no column to pair with and is written to the table alone. That asymmetry
// is the honest shape of a rollback: the previous binary cannot know about password wraps, so an
// account that adopted normal tier falls back to its recovery code, which is where it started.
//
// Provisioned is a real precondition, as it is for [Session.ReplaceUserRecoveryCodeWrap]: without
// a `recoveryPublicKey` there is no root for a wrap to be a wrap *of*, and accepting one would
// store key material that opens to a key nobody can name.
//
// # A chosen secure tier is not undone by accident (#872)
//
// A `password` wrap written to an account that chose secure tier is refused with
// ErrSecureTierChosen unless chooseNormalTier says this write *is* the user's switch back, which
// then clears the choice. So the automatic adoption a password sign-in performs -- from this
// release's clients and from every earlier one -- cannot put a password wrap back behind the
// user's back. The flag is read under the `User` row lock HasRecoveryKey takes, so it cannot
// change between the read and the write.
func (s *Session) UpsertRootWrap(ctx context.Context, userID string, kind RootWrapKind, wrap string, chooseNormalTier bool) error {
	provisioned, err := s.HasRecoveryKey(ctx, userID)
	if err != nil {
		return err
	}
	if !provisioned {
		return fmt.Errorf("%w: no recovery key for a root wrap to wrap", ErrNotFound)
	}
	if kind == RootWrapPassword {
		var chosen bool
		if err := s.tx.QueryRowContext(ctx,
			`SELECT "secureTierChosenAt" IS NOT NULL FROM public."User" WHERE "id" = $1`, userID).Scan(&chosen); err != nil {
			return fmt.Errorf("recovery: reading the tier choice: %w", err)
		}
		if chosen && !chooseNormalTier {
			return ErrSecureTierChosen
		}
		if chosen {
			if _, err := s.tx.ExecContext(ctx,
				`UPDATE public."User" SET "secureTierChosenAt" = NULL WHERE "id" = $1`, userID); err != nil {
				return fmt.Errorf("recovery: clearing the tier choice: %w", err)
			}
		}
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."UserRootWrap" ("userId", kind, wrap)
		 VALUES ($1, $2, $3)
		 ON CONFLICT ("userId", kind) DO UPDATE
		   SET wrap = EXCLUDED.wrap, "updatedAt" = CURRENT_TIMESTAMP`,
		userID, string(kind), wrap); err != nil {
		return fmt.Errorf("recovery: writing a root wrap: %w", err)
	}
	if kind == RootWrapCode {
		// Deliberately not `ReplaceUserRecoveryCodeWrap`: that reports ErrNotFound on a
		// zero-row update, and the provisioned check above has already established the
		// precondition. Re-deriving it here would turn a lost race into a confusing 404.
		if _, err := s.tx.ExecContext(ctx,
			`UPDATE public."User" SET "recoveryCodeWrap" = $2 WHERE "id" = $1`,
			userID, wrap); err != nil {
			return fmt.Errorf("recovery: pairing a root wrap to the legacy column: %w", err)
		}
	}
	return nil
}

// DeleteRootWrap removes a `password` wrap. **Only `password`** -- see below.
//
// # Two refusals, and the second one is why this takes a `kind` at all
//
// The first is the last-wrap guard: a root wrap is the only server-side copy of the root key, so
// deleting the last one destroys every archive that user owns -- silently, because nothing fails
// until someone tries to read one months later.
//
// The second is that **a `code` wrap cannot be deleted through this route while the legacy column
// survives**, and this is a rollback constraint rather than a product one. Raised in review, as a
// concrete data-loss path: an account could add a password wrap, delete its code wrap (permitted
// by the last-wrap guard, since one wrap remained), and then a `goose down` -- which drops
// `UserRootWrap` -- or a rollback to a binary that reads only the column would leave it with *no*
// usable wrap at all. The migration's own note claimed such an account "falls back to its
// recovery code", which was false precisely for the accounts that had used this route.
//
// Refusing is better than making the down-migration clever, and it costs nothing: no caller wants
// this. Adopting secure tier deletes the *password* wrap; adopting normal tier *adds* one. The
// code wrap is the durable floor for as long as the column behind it is the rollback path, and the
// migration that drops the column is the change that may lift this.
//
// Reports ErrNotFound when there was no such wrap, ErrLastRootWrap when there was and it was the
// only one, and ErrUndeletableRootWrap for a `code` wrap. The caller distinguishes them: the first
// is idempotent success from the user's point of view, the others are 409s.
func (s *Session) DeleteRootWrap(ctx context.Context, userID string, kind RootWrapKind) error {
	if kind != RootWrapPassword {
		return fmt.Errorf("%w: only a password wrap can be removed", ErrUndeletableRootWrap)
	}
	/*
	 * The `User` row lock comes first, and the order is the whole point.
	 *
	 * ReplaceUserRecoveryCodeWrap locks `User` (its UPDATE) and *then* upserts `UserRootWrap`.
	 * This function used to lock `UserRootWrap` rows first, so the two took the same pair of locks
	 * in opposite orders and could deadlock -- raised in review. Postgres would detect it and abort
	 * one transaction, so the cost was a 500 rather than corruption, but a consistent lock order is
	 * cheaper than an incident. Every writer in this file now takes `User` before `UserRootWrap`.
	 */
	if _, err := s.HasRecoveryKey(ctx, userID); err != nil {
		return err
	}
	// Counted in Go over locked rows rather than by an aggregate, and that is forced rather than
	// chosen: Postgres refuses `FOR UPDATE` beside an aggregate ("FOR UPDATE is not allowed with
	// aggregate functions"), and without the lock two concurrent deletes of *different* kinds each
	// see two wraps, each delete one, and the account is left with none.
	//
	// Row locks on the wraps are the right granularity: the second transaction's `SELECT ... FOR
	// UPDATE` blocks on the first, then re-reads under READ COMMITTED and sees the survivor, so it
	// refuses. A concurrent *insert* is not blocked, which is harmless -- it can only raise the
	// count, and refusing a delete because a third wrap appeared is the safe direction.
	rows, err := s.tx.QueryContext(ctx,
		`SELECT kind FROM public."UserRootWrap" WHERE "userId" = $1 FOR UPDATE`, userID)
	if err != nil {
		return fmt.Errorf("recovery: locking root wraps: %w", err)
	}
	var total, matching int
	for rows.Next() {
		var found RootWrapKind
		if err := rows.Scan(&found); err != nil {
			_ = rows.Close()
			return fmt.Errorf("recovery: scanning a root wrap kind: %w", err)
		}
		total++
		if found == kind {
			matching++
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return fmt.Errorf("recovery: iterating root wraps: %w", err)
	}
	// Closed before the writes below: the rows are on the same transaction, and leaving the
	// cursor open would have the DELETE contend with a live portal on its own locks.
	if err := rows.Close(); err != nil {
		return fmt.Errorf("recovery: closing the root wrap cursor: %w", err)
	}
	if matching == 0 {
		return fmt.Errorf("%w: no root wrap of that kind", ErrNotFound)
	}
	if total <= 1 {
		return fmt.Errorf("%w: refusing to leave the account with no way to reach its root key", ErrLastRootWrap)
	}
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."UserRootWrap" WHERE "userId" = $1 AND kind = $2`,
		userID, string(kind)); err != nil {
		return fmt.Errorf("recovery: deleting a root wrap: %w", err)
	}
	// Removing the password wrap is the switch to secure tier -- the only thing that removes it --
	// so it is recorded as the user's choice, in the same transaction (#872, migration 00018).
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."User" SET "secureTierChosenAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, userID); err != nil {
		return fmt.Errorf("recovery: recording the tier choice: %w", err)
	}
	// No legacy-column pairing here, and none is needed: `kind` is `password` by the guard at the
	// top, and the column only ever holds a code wrap. The branch that used to clear it went with
	// the ability to delete a code wrap at all.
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

// DeviceWrapInput is one device wrap submitted alongside a rung-4 account reset.
type DeviceWrapInput struct {
	DeviceID        string
	Boxed           string
	Nonce           string
	SenderPublicKey string
}

// AccountResetReport summarizes what rung-4 account reset changed (#996 §4).
type AccountResetReport struct {
	RevokedDevices       int `json:"revokedDevices"`
	DeregisteredMachines int `json:"deregisteredMachines"`
	TombstonedArchives   int `json:"tombstonedArchives"`
}

// ArchiveUnopenableMessage is the honest tombstone detail recorded when an account resets its
// root key (#996 §4): clients render this rather than a generic decryption failure.
const ArchiveUnopenableMessage = "encrypted with a key that no longer exists"

// ErrLifecycleRequired is returned by ResetAccountRecovery when no lifecycle store is configured.
// Failing closed ensures a deployment never claims devices/machines/archives were tombstoned
// without recording the tombstones and bumping the user's authorization epoch.
var ErrLifecycleRequired = errors.New("recovery: lifecycle store is required for account reset")

// ResetAccountRecovery implements rung 4 of the account recovery ladder (#996 §4):
//
//  1. Locks the User row and replaces its root recoveryPublicKey and recoveryCodeWrap (plus
//     UserRootWrap rows) with the newly minted root keypair.
//  2. Clears all previous UserRecoveryWrap and RecoveryShare rows (sealed to the lost root).
//  3. Revokes all other live devices (keeping keepDeviceID if non-empty and owned by userID),
//     deletes their refresh tokens and key grants, and tombstones each revoked device.
//  4. De-registers all machines owned by userID (and their shares/grants/checkouts/sessions/fences)
//     and tombstones each machine.
//  5. Honestly tombstones all existing SessionArchive rows owned by userID via resource_tombstone
//     with reason `root_key_lost` ("encrypted with a key that no longer exists"), preserving the
//     plaintext routing metadata on the archive row.
//  6. Bumps the user's authorization epoch so pre-reset tokens cannot survive the reset.
//  7. Upserts any deviceWraps targeting the caller's remaining live devices.
func (s *Session) ResetAccountRecovery(
	ctx context.Context,
	store *lifecycle.Store,
	userID, recoveryPublicKey, recoveryCodeWrap, keepDeviceID string,
	deviceWraps []DeviceWrapInput,
) (AccountResetReport, error) {
	var report AccountResetReport
	if store == nil {
		return report, ErrLifecycleRequired
	}

	var found string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."User" WHERE "id" = $1 FOR UPDATE`, userID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return report, ErrNotFound
	}
	if err != nil {
		return report, fmt.Errorf("recovery: locking user for account reset: %w", err)
	}

	// Replace root key material and reset root wraps to the new code wrap.
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."User"
		    SET "recoveryPublicKey" = $2, "recoveryCodeWrap" = $3
		  WHERE "id" = $1`,
		userID, recoveryPublicKey, recoveryCodeWrap); err != nil {
		return report, fmt.Errorf("recovery: replacing user recovery key: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."UserRootWrap" WHERE "userId" = $1`, userID); err != nil {
		return report, fmt.Errorf("recovery: clearing previous root wraps: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."UserRootWrap" ("userId", kind, wrap) VALUES ($1, 'code', $2)`,
		userID, recoveryCodeWrap); err != nil {
		return report, fmt.Errorf("recovery: writing replacement code root wrap: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."UserRecoveryWrap" WHERE "userId" = $1`, userID); err != nil {
		return report, fmt.Errorf("recovery: clearing previous device wraps: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."RecoveryShare" WHERE "userId" = $1`, userID); err != nil {
		return report, fmt.Errorf("recovery: clearing previous recovery shares: %w", err)
	}

	// Revoke all other live devices.
	revokedIDs, err := s.queryIDList(ctx,
		`SELECT "id" FROM public."Device"
		  WHERE "userId" = $1 AND "revokedAt" IS NULL AND ($2 = '' OR "id" <> $2)
		  ORDER BY "id" FOR UPDATE`,
		userID, keepDeviceID)
	if err != nil {
		return report, fmt.Errorf("recovery: listing devices to revoke: %w", err)
	}
	if len(revokedIDs) > 0 {
		if _, err := s.tx.ExecContext(ctx,
			`UPDATE public."Device" SET "revokedAt" = now() WHERE "id" = ANY($1::text[])`,
			revokedIDs); err != nil {
			return report, fmt.Errorf("recovery: revoking devices: %w", err)
		}
		if _, err := s.tx.ExecContext(ctx,
			`DELETE FROM public."RefreshToken" WHERE "deviceId" = ANY($1::text[])`,
			revokedIDs); err != nil {
			return report, fmt.Errorf("recovery: clearing revoked device refresh tokens: %w", err)
		}
		if _, err := s.tx.ExecContext(ctx,
			`DELETE FROM public."KeyGrant" WHERE "granteeDeviceId" = ANY($1::text[])`,
			revokedIDs); err != nil {
			return report, fmt.Errorf("recovery: clearing revoked device key grants: %w", err)
		}
		for _, devID := range revokedIDs {
			if _, err := store.Tombstone(ctx, s.tx,
				lifecycle.Subject{Kind: lifecycle.KindDevice, ID: devID},
				lifecycle.ReasonDeviceRevoked,
				lifecycle.Detail{ActorUserID: userID},
			); err != nil {
				return report, fmt.Errorf("recovery: tombstoning revoked device %s: %w", devID, err)
			}
		}
		report.RevokedDevices = len(revokedIDs)
	}

	// De-register all machines owned by this account.
	machineIDs, err := s.queryIDList(ctx,
		`SELECT "id" FROM public."Machine" WHERE "ownerUserId" = $1 ORDER BY "id" FOR UPDATE`,
		userID)
	if err != nil {
		return report, fmt.Errorf("recovery: listing machines to deregister: %w", err)
	}
	if len(machineIDs) > 0 {
		for _, stmt := range []struct {
			what string
			sql  string
		}{
			{"machine key grants", `DELETE FROM public."KeyGrant" WHERE "machineId" = ANY($1::text[])`},
			{"machine shares", `DELETE FROM public."Share" WHERE "machineId" = ANY($1::text[])`},
			{"machine checkouts", `DELETE FROM public."ProjectCheckout" WHERE "machineId" = ANY($1::text[])`},
			{"machine sessions", `DELETE FROM public."Session" WHERE "machineId" = ANY($1::text[])`},
			{"machine fences", `DELETE FROM public."MachineFence" WHERE "machineId" = ANY($1::text[])`},
			{"machines", `DELETE FROM public."Machine" WHERE "id" = ANY($1::text[])`},
		} {
			if _, err := s.tx.ExecContext(ctx, stmt.sql, machineIDs); err != nil {
				return report, fmt.Errorf("recovery: deleting %s during account reset: %w", stmt.what, err)
			}
		}
		for _, machineID := range machineIDs {
			if _, err := store.Tombstone(ctx, s.tx,
				lifecycle.Subject{Kind: lifecycle.KindMachine, ID: machineID},
				lifecycle.ReasonDeleted,
				lifecycle.Detail{ActorUserID: userID},
			); err != nil {
				return report, fmt.Errorf("recovery: tombstoning deregistered machine %s: %w", machineID, err)
			}
		}
		report.DeregisteredMachines = len(machineIDs)
	}

	// Honestly tombstone all existing archives owned by this user so readers see why they cannot
	// be opened ("encrypted with a key that no longer exists") instead of a generic decrypt error.
	archiveIDs, err := s.queryIDList(ctx,
		`SELECT "id" FROM public."SessionArchive" WHERE "ownerUserId" = $1 ORDER BY "id"`,
		userID)
	if err != nil {
		return report, fmt.Errorf("recovery: listing archives to tombstone: %w", err)
	}
	for _, archiveID := range archiveIDs {
		res, err := store.Tombstone(ctx, s.tx,
			lifecycle.Subject{Kind: lifecycle.KindSessionArchive, ID: archiveID},
			lifecycle.ReasonRootKeyLost,
			lifecycle.Detail{
				ActorUserID: userID,
				Message:     ArchiveUnopenableMessage,
			},
		)
		if err != nil {
			return report, fmt.Errorf("recovery: tombstoning archive %s: %w", archiveID, err)
		}
		if !res.Already {
			report.TombstonedArchives++
		}
	}

	if _, err := store.BumpEpoch(ctx, s.tx,
		lifecycle.Subject{Kind: lifecycle.KindUser, ID: userID},
		lifecycle.ReasonCredentialRotated,
		lifecycle.Detail{ActorUserID: userID},
	); err != nil {
		return report, fmt.Errorf("recovery: bumping user epoch during account reset: %w", err)
	}

	if len(deviceWraps) > 0 {
		ownDevices, err := s.OwnDeviceIDs(ctx, userID)
		if err != nil {
			return report, err
		}
		for _, wrap := range deviceWraps {
			if !ownDevices[wrap.DeviceID] {
				continue
			}
			if err := s.UpsertUserRecoveryWrap(ctx, userID, wrap.DeviceID, wrap.Boxed, wrap.Nonce, wrap.SenderPublicKey); err != nil {
				return report, err
			}
		}
	}

	return report, nil
}

func (s *Session) queryIDList(ctx context.Context, query string, args ...any) ([]string, error) {
	rows, err := s.tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return ids, nil
}
