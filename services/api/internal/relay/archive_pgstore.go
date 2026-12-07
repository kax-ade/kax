package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
)

// PostgresArchiveStore is the archive control plane against Postgres.
//
// # Two handles, and which query lands on which
//
// dbhandles.go's split holds here and is what the field names say. `reader` is the read-only
// IdentityReader and answers exactly two questions, both about tables `cadre-api` owns:
// `public."Workspace"`'s §6 archive settings and `public."User"`'s recovery key. `writer` is the
// RegistryWriter and carries everything else -- `public."SessionArchive"`, `public."ArchiveChunk"`,
// `public."ArchiveKeyWrap"` and the `public."KeyGrant"` read.
//
// So this file **widens the relay's write set** from `Session` + `MachineFence` to those three
// archive tables. That is a deliberate extension of §10.1's split rather than a leak across it: the
// archive control plane is relay-owned by the same three tests the split applies -- `cadre-api` has
// no route that reads or writes any of them, the identity transfer does not name them, and the only
// writer any of them has ever had is this control plane (here and in `packages/relay`).
//
// # Quoted identifiers, `public` written out
//
// Same rule and the same reason as PostgresRegistryStore: the Writer pool's `search_path` is
// `cadre-api`'s own schema and deliberately does not contain `public`, so an unqualified
// `"ArchiveChunk"` would not resolve at all.
type PostgresArchiveStore struct {
	reader IdentityReader
	writer RegistryWriter
}

// NewPostgresArchiveStore builds the archive store over one `*db.DB`, pairing the handles itself.
//
// A separate constructor from NewPostgresStores rather than a third return value, because the two
// are wired at different times: a relay with no object store still serves seven archive routes, and
// a relay built by a test that wants only the lattice should not be made to construct this. The
// pairing argument NewPostgresStores makes still applies and is why this takes the whole `*db.DB`
// rather than two pools -- a call site cannot express "read settings through the writer".
func NewPostgresArchiveStore(database *db.DB) *PostgresArchiveStore {
	if database == nil {
		panic("relay.NewPostgresArchiveStore: a *db.DB is required")
	}
	return &PostgresArchiveStore{
		reader: newIdentityReader(database.Reader),
		writer: newRegistryWriter(database.Writer),
	}
}

// ---- §6 settings and the owner's recovery key: read-only, identity handle ----

// FindWorkspaceArchiveSettings reads the settings `cadre-api` owns and this service enforces.
func (s *PostgresArchiveStore) FindWorkspaceArchiveSettings(ctx context.Context, workspaceID string) (WorkspaceArchiveSettings, error) {
	settings := WorkspaceArchiveSettings{WorkspaceID: workspaceID}
	var orgKey sql.NullString
	var archiveMode string
	err := s.reader.queryRow(ctx,
		`SELECT "archiveEnabled", "archiveMode", "archiveRetentionDays", "archiveQuotaBytes",
		        "recoveryMode", "orgRecoveryPublicKey", "trustMode" = 'trusted'
		   FROM public."Workspace" WHERE "id" = $1`,
		workspaceID,
	).Scan(&settings.ArchiveEnabled, &archiveMode, &settings.ArchiveRetentionDays,
		&settings.ArchiveQuotaBytes, &settings.RecoveryMode, &orgKey, &settings.Trusted)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceArchiveSettings{}, fmt.Errorf("%w: workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return WorkspaceArchiveSettings{}, fmt.Errorf("relay: reading the archive settings of workspace %q: %w", workspaceID, err)
	}
	if archiveMode == "" {
		settings.ArchiveMode = ArchiveModeEncrypted
	} else {
		settings.ArchiveMode = ArchiveMode(archiveMode)
	}
	if orgKey.Valid {
		settings.OrgRecoveryPublicKey = pointer(orgKey.String)
	}
	return settings, nil
}

// FindUserRecoveryPublicKey reads the owner's recovery public key.
//
// **Both** columns must be present, matching `getUserRecoveryKey`: a user with a public key and no
// code wrap has half a recovery setup, and an archive created against it would be sealed to a key
// nobody can reconstruct. ErrNotFound covers "no such user" and "no recovery key" alike, because
// the route answers 412 to both.
func (s *PostgresArchiveStore) FindUserRecoveryPublicKey(ctx context.Context, userID string) (string, error) {
	var publicKey, codeWrap sql.NullString
	err := s.reader.queryRow(ctx,
		`SELECT "recoveryPublicKey", "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`,
		userID,
	).Scan(&publicKey, &codeWrap)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: user %q", ErrNotFound, userID)
	}
	if err != nil {
		return "", fmt.Errorf("relay: reading the recovery key of user %q: %w", userID, err)
	}
	if !publicKey.Valid || !codeWrap.Valid {
		return "", fmt.Errorf("%w: user %q has no recovery key", ErrNotFound, userID)
	}
	return publicKey.String, nil
}

// ---- the archive tables: read-write, registry handle ----

// archiveColumns is the row shape every SessionArchive read scans, written once so the four call
// sites cannot disagree about the order.
const archiveColumns = `"id", "sessionId", "workspaceId", "ownerUserId", "machineId", "vendor", ` +
	`"status", "currentKeyId", "chunkCount", "totalBytes", "parentSessionId", "createdAt", "updatedAt"`

// CreateSessionArchive creates an archive, or hands back the one that already exists for this
// session.
//
// A new machine-backed archive must use the machine's current workspace. The insert locks the
// matching machine row through the end of the statement so it cannot move between the check and
// the write. If the move gets the row first, PostgreSQL rechecks the workspace after waiting.
//
// # Idempotent, because a lost response is the ordinary case
//
// `ON CONFLICT ("sessionId") DO NOTHING` then a read, which is `store-prisma.ts`'s catch-P2002-and-
// re-read in one round trip. A daemon whose response was lost retries, and must be told about the
// archive it already created rather than 409'd into giving up -- so the *existing* row is returned
// unchanged, including its `machineId` and `vendor`, even when this call named different ones.
//
// # The re-read is by session id alone, and the route is where that is reconciled
//
// `sessionId` is unique across the whole table rather than per workspace, so the row a conflict
// hands back may be in a workspace that has nothing to do with `input.WorkspaceID`. The comparison
// that catches that is in the route (archive_routes.go, createArchive), where it belongs: that is
// where the request was authorized, and `input.WorkspaceID` is the identifier it was authorized
// against. Adding a workspace predicate here as well would put the same verdict in two places and
// collapse "this session is archived elsewhere" into the same ErrNotFound a row deleted by the GC
// sweep would produce -- so the store keeps reporting what it found and the route decides.
//
// # `id` and `updatedAt` are minted here
//
// Prisma generates `@default(cuid())` and `@updatedAt` in the client, not in the database, so the
// migration leaves both columns bare `NOT NULL`. An INSERT that omitted either would fail rather
// than default, which is why newArchiveID exists.
func (s *PostgresArchiveStore) CreateSessionArchive(ctx context.Context, input CreateArchiveInput) (SessionArchive, error) {
	now := time.Now().UTC()
	id, err := newArchiveID()
	if err != nil {
		return SessionArchive{}, fmt.Errorf("relay: creating an archive for session %q: %w", input.SessionID, err)
	}
	row, err := scanArchive(s.writer.queryRow(ctx,
		`INSERT INTO public."SessionArchive"
		   ("id", "sessionId", "workspaceId", "ownerUserId", "machineId", "vendor", "status",
		    "currentKeyId", "chunkCount", "totalBytes", "parentSessionId", "createdAt", "updatedAt")
		 SELECT $1, $2, $3, $4, $5, $6, 'active', 0, 0, 0, $7, $8, $8
		 WHERE $5::text IS NULL OR EXISTS (
		     SELECT 1 FROM public."Machine"
		     WHERE "id" = $5 AND "workspaceId" = $3
		     FOR SHARE
		 )
		 ON CONFLICT ("sessionId") DO NOTHING
		 RETURNING `+archiveColumns,
		id, input.SessionID, input.WorkspaceID, input.OwnerUserID, nullString(input.MachineID),
		string(input.Vendor), nullString(input.ParentSessionID), now))
	if err == nil {
		return row, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return SessionArchive{}, fmt.Errorf("relay: creating an archive for session %q: %w", input.SessionID, err)
	}
	return s.FindSessionArchive(ctx, input.SessionID)
}

// FindSessionArchive reads an archive by session id.
func (s *PostgresArchiveStore) FindSessionArchive(ctx context.Context, sessionID string) (SessionArchive, error) {
	row, err := scanArchive(s.writer.queryRow(ctx,
		`SELECT `+archiveColumns+` FROM public."SessionArchive" WHERE "sessionId" = $1`, sessionID))
	if errors.Is(err, sql.ErrNoRows) {
		return SessionArchive{}, fmt.Errorf("%w: archive for session %q", ErrNotFound, sessionID)
	}
	if err != nil {
		return SessionArchive{}, fmt.Errorf("relay: reading the archive of session %q: %w", sessionID, err)
	}
	return row, nil
}

// UpdateSessionArchiveStatus sets the status and returns the row it left behind.
func (s *PostgresArchiveStore) UpdateSessionArchiveStatus(ctx context.Context, archiveID string, status SessionArchiveStatus) (SessionArchive, error) {
	row, err := scanArchive(s.writer.queryRow(ctx,
		`UPDATE public."SessionArchive" SET "status" = $2, "updatedAt" = $3
		  WHERE "id" = $1 RETURNING `+archiveColumns,
		archiveID, string(status), time.Now().UTC()))
	if errors.Is(err, sql.ErrNoRows) {
		return SessionArchive{}, fmt.Errorf("%w: archive %q", ErrNotFound, archiveID)
	}
	if err != nil {
		return SessionArchive{}, fmt.Errorf("relay: updating the status of archive %q: %w", archiveID, err)
	}
	return row, nil
}

// IncrementArchiveKeyID advances the key epoch, idempotently when the caller names the operation.
//
// # The conditional update is what stops a retry burning an epoch
//
// A rotation whose response was lost is retried with the same `operationId`, and a second increment
// would leave the archive at an epoch nothing holds a wrap for. The UPDATE therefore fires only
// when this operation has not already been applied, and the epoch is read back afterwards either
// way -- so a retry is told the epoch its first attempt created.
//
// `"lastRotationId" IS NULL OR "lastRotationId" <> $2` rather than `<>` alone: SQL's three-valued
// logic makes `NULL <> 'x'` unknown, so the NULL arm has to be spelled out or the very first
// rotation of an archive never fires.
//
// # SERIALIZABLE here is defence in depth, and the measurement says so
//
// The isolation matches the TypeScript, and the honest account of what it buys is smaller than it
// looks. `TestARetriedRotationDoesNotBurnAnEpoch` races eight retries of one operation id and
// `TestConcurrentRotationsAreRetriedRatherThanRefused` races eight distinct ones, and **both stay
// green with the isolation dropped to the default** (re-measured after both were gated): under
// READ COMMITTED Postgres re-evaluates an UPDATE's WHERE against the row version a concurrent
// write left behind, so the losers re-check `lastRotationId`, see their own operation id, and
// update nothing -- and a racer that *does* update holds the row lock across its own read-back.
// The conditional predicate is what makes the rotation idempotent; the isolation is not.
//
// It is kept for the part the measurement does not cover: the UPDATE and the read-back below are
// two statements, and only the transaction makes the epoch a caller is told about the epoch its own
// UPDATE decided against. Under READ COMMITTED a *different* operation committing in between would
// be reported as this one's result -- and being told a *later* epoch is not a cosmetic error. The
// caller wraps its session key at the epoch it is handed, and UpsertArchiveKeyWrap replaces the
// wrap at `(archive, epoch, recipient)`: a rotation told someone else's epoch would overwrite that
// rotation's wrap with a key that seals none of the chunks stamped with it.
//
// # And SERIALIZABLE is only ever safe with a retry, which is what the loop is
//
// Postgres does not queue conflicting serializable transactions, it aborts one of them with
// SQLSTATE 40001. Two rotations of one archive that overlap therefore leave one caller holding
// `could not serialize access due to concurrent update` -- which `rotateKey` answers 500 to, so
// the idempotency this method exists for breaks in exactly the concurrent-retry case it is for.
// See retryArchiveRotation for the bound and the backoff.
//
// The retry re-runs the *whole* transaction, which is the part that has to be got right: a fresh
// snapshot, the guard re-evaluated against the winner's committed row, and the epoch read back
// inside the attempt that committed it. Nothing is carried across attempts -- re-applying an
// increment computed before the conflict is the bug this looks like a fix for.
//
// # What the retry does not fix, because it cannot
//
// `lastRotationId` is one column, so it remembers the **most recent** operation and not every
// operation. A retry of `A` that is separated from `A`'s first attempt by a *different* rotation
// `B` therefore finds `B` in the column, decides it has not been applied, and burns a second epoch.
// That is a property of the schema rather than of the loop: the *same* sequence reaches the *same*
// state on a caller-side retry, so it is neither introduced nor closed here, and closing it needs
// a durable `(archive, operationId) -> epoch` map with a uniqueness constraint rather than one
// column. What the loop changes is the size of the window -- the backoff holds a retry for tens of
// milliseconds where a caller-side retry held it for a round trip, so it is narrower than what was
// there before.
func (s *PostgresArchiveStore) IncrementArchiveKeyID(ctx context.Context, archiveID string, operationID *string) (int, error) {
	if operationID == nil {
		var newKeyID int
		err := s.writer.queryRow(ctx,
			`UPDATE public."SessionArchive"
			    SET "currentKeyId" = "currentKeyId" + 1, "updatedAt" = $2
			  WHERE "id" = $1 RETURNING "currentKeyId"`, archiveID, time.Now().UTC()).Scan(&newKeyID)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, fmt.Errorf("%w: archive %q", ErrNotFound, archiveID)
		}
		if err != nil {
			return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
		}
		return newKeyID, nil
	}
	return retryArchiveRotation(ctx, archiveID, func() (int, error) {
		return s.rotateArchiveKeyOnce(ctx, archiveID, *operationID)
	})
}

// rotateArchiveKeyOnce is one attempt at the conditional rotation: one transaction, opened and
// either committed or rolled back before it returns.
//
// Split out so the retry has something to re-run that holds no state of its own. `now` is minted
// here rather than passed in for the same reason -- a second attempt's `updatedAt` is the time
// that attempt issued its write, not the time the first attempt started. (Issued, not landed: the
// statement may then wait on the row lock. Close enough for a timestamp nothing branches on, and
// `now()` in the statement would be the transaction's start time rather than the write's anyway.)
func (s *PostgresArchiveStore) rotateArchiveKeyOnce(ctx context.Context, archiveID, operationID string) (int, error) {
	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`UPDATE public."SessionArchive"
		    SET "currentKeyId" = "currentKeyId" + 1, "lastRotationId" = $2, "updatedAt" = $3
		  WHERE "id" = $1 AND ("lastRotationId" IS NULL OR "lastRotationId" <> $2)`,
		archiveID, operationID, time.Now().UTC()); err != nil {
		return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
	}
	var newKeyID int
	err = tx.QueryRowContext(ctx,
		`SELECT "currentKeyId" FROM public."SessionArchive" WHERE "id" = $1`, archiveID).Scan(&newKeyID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("%w: archive %q", ErrNotFound, archiveID)
	}
	if err != nil {
		return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
	}
	return newKeyID, nil
}

// How the rotation retry is bounded, and why these numbers.
const (
	// archiveRotationAttempts is the ceiling on attempts, not a target: the ordinary rotation makes
	// one and the loop never runs.
	//
	// The floor it has to clear is the **contention depth**, because a serialization failure here is
	// a lock queue wearing an error's clothing. N rotations of one archive that overlap resolve one
	// per round -- the holder commits, every waiter aborts with 40001, one of the survivors takes
	// the row next -- so the unluckiest caller needs about N attempts.
	//
	// Measured rather than assumed, on PostgreSQL 17 with archive_pgstore_test.go's eight-way race
	// run fifteen times (1200 rotations): the attempt counts were 2 (90), 3 (65), 4 (82), 5 (98),
	// 6 (48), 7 (7), 8 (2), and nothing above 8. So the ceiling is twice the worst depth an eight-
	// way race produced, and a production depth -- a revoking device, a daemon retrying a lost
	// response, a second uplink -- is an order of magnitude below that.
	//
	// It is a ceiling rather than "loop until it works" because the failure it must not become is
	// an unbounded one: a caller that never returns holds an HTTP handler, a connection, and a
	// daemon waiting on a rotation it will never be told the result of.
	archiveRotationAttempts = 16
	// archiveRotationBackoff is the first pause, and archiveRotationBackoffCap the largest.
	//
	// Small on purpose. The waiting that matters is done *inside* Postgres -- a retried attempt
	// blocks on the row lock rather than spinning -- so the pause is not there to relieve load, it
	// is there to keep sixteen attempts from being sixteen collisions in the same microsecond. Full
	// jitter over the window (rather than the window itself) is what actually breaks up the herd
	// that a synchronised abort produces; a fixed pause would wake every loser together again.
	//
	// Worst case is a bounded ~0.2s of sleeping, against a rotation that already costs a round trip.
	archiveRotationBackoff    = time.Millisecond
	archiveRotationBackoffCap = 20 * time.Millisecond
)

// retryArchiveRotation runs `attempt` until it settles, it fails for a reason that is not a
// serialization conflict, the context ends, or the attempt ceiling is reached.
//
// Only SQLSTATE 40001 is retried. 40P01 (deadlock detected) is not, deliberately: this transaction
// touches one row of one table, so a deadlock would mean the statements had changed shape and the
// right response to that is a visible failure rather than a loop that hides it.
//
// The give-up error does not re-name the archive, because the error it wraps already does; the
// context error does, because `context.Canceled` names nothing.
func retryArchiveRotation(ctx context.Context, archiveID string, attempt func() (int, error)) (int, error) {
	var lastErr error
	for attempts := 1; attempts <= archiveRotationAttempts; attempts++ {
		newKeyID, err := attempt()
		if err == nil {
			return newKeyID, nil
		}
		if !isSerializationFailure(err) {
			return 0, err
		}
		lastErr = err
		if attempts == archiveRotationAttempts {
			break
		}
		if err := pauseBeforeRotationRetry(ctx, attempts); err != nil {
			return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
		}
	}
	return 0, fmt.Errorf("gave up after %d serialization failures: %w", archiveRotationAttempts, lastErr)
}

// pauseBeforeRotationRetry sleeps a jittered, exponentially growing, capped interval, and gives up
// the moment the caller's context ends -- a client that has hung up must not keep a connection
// asleep on its behalf.
//
// The `ctx.Err()` check is not redundant with the select below it: when a timer and a done channel
// are both ready, `select` picks between them at random, so without it a cancelled caller could
// still be sent into one more attempt.
func pauseBeforeRotationRetry(ctx context.Context, attempts int) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	window := archiveRotationBackoffCap
	if shift := attempts - 1; shift < 32 {
		if grown := archiveRotationBackoff << shift; grown > 0 && grown < window {
			window = grown
		}
	}
	timer := time.NewTimer(time.Duration(rand.Int64N(int64(window)) + 1))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// isSerializationFailure reports whether an error is SQLSTATE 40001, which is how Postgres refuses
// the loser of a conflict between serializable transactions.
//
// The SQLSTATE alone, with no constraint name to narrow it by (which is what isUniqueViolation in
// internal/accounts has): 40001 has exactly one meaning and it is always the caller's to retry.
func isSerializationFailure(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "40001"
}

// chunkColumns is the row shape every ArchiveChunk read scans.
const chunkColumns = `"archiveId", "index", "keyId", "objectKey", "fenceEpoch", "encoding", "sha256", "nonce", "size", "confirmed", "createdAt"`

// RegisterArchiveChunk claims a chunk slot, comparing the archive's epoch **inside the same
// transaction as the write**.
//
// # Why the comparison has to be transactional
//
// The route already rejects a stale `expectedKeyId` before it gets here, and that check is a fast
// path with no authority: between reading `currentKeyId` and writing the chunk, a `rotate-key` can
// commit. The chunk would then be stamped with the pre-rotation epoch while its object key carries
// the fence epoch of the writer that registered it, and the wraps for that epoch hold a *different*
// session key -- ciphertext the relay cannot detect is unreadable, discovered at restore.
//
// SERIALIZABLE rather than a `WHERE "currentKeyId" = $n` on the chunk write, because the condition
// spans two tables: the epoch lives on `SessionArchive` and the write lands on `ArchiveChunk`. A
// rotation committing between them is refused with SQLSTATE 40001 and surfaces as an error, which
// the route answers 500 to and the daemon retries -- rather than a chunk that looks written and is
// not readable.
//
// # No retry here, unlike IncrementArchiveKeyID
//
// The difference is who the caller is. A rotation's caller is a route with nothing above it that
// retries, so the store has to. A chunk registration's caller is the daemon's uploader, which
// already retries every failure this route can produce and must re-check the epoch before it does
// -- a serialization failure means the epoch may have moved, and re-running the transaction in
// here would answer the daemon's *stale* `expectedKeyId` a round trip later rather than sending it
// back to re-seal. See ErrArchiveKeyEpochChanged.
//
// With no `expectedKeyId` there is nothing to compare and the slot claim runs on its own, which is
// what `store-prisma.ts` does: a caller that did not say which epoch it sealed under has not given
// the relay anything to protect.
func (s *PostgresArchiveStore) RegisterArchiveChunk(ctx context.Context, input RegisterChunkInput) (ArchiveChunk, error) {
	if input.ExpectedKeyID == nil {
		chunk, err := claimChunkSlot(ctx, s.writer, input)
		if err != nil {
			return ArchiveChunk{}, fmt.Errorf("relay: registering chunk %d: %w", input.Index, err)
		}
		return chunk, nil
	}

	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: registering chunk %d: %w", input.Index, err)
	}
	defer func() { _ = tx.Rollback() }()

	var currentKeyID int
	err = tx.QueryRowContext(ctx,
		`SELECT "currentKeyId" FROM public."SessionArchive" WHERE "id" = $1`, input.ArchiveID).Scan(&currentKeyID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && currentKeyID != *input.ExpectedKeyID) {
		// An archive that vanished and one that rotated are one verdict, which is what
		// `archive === null || archive.currentKeyId !== expectedKeyId` says: either way the epoch
		// the caller sealed under is not the archive's, and re-sealing is the only way forward.
		return ArchiveChunk{}, ErrArchiveKeyEpochChanged
	}
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: registering chunk %d: %w", input.Index, err)
	}

	chunk, err := claimChunkSlot(ctx, txRunner{tx}, input)
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: registering chunk %d: %w", input.Index, err)
	}
	if err := tx.Commit(); err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: registering chunk %d: %w", input.Index, err)
	}
	return chunk, nil
}

// sqlRunner is the two things claimChunkSlot needs, so it can run inside a transaction or on the
// pool without a second copy of the statement.
type sqlRunner interface {
	queryRow(ctx context.Context, query string, args ...any) *sql.Row
}

// txRunner adapts a `*sql.Tx` to sqlRunner.
type txRunner struct{ tx *sql.Tx }

func (t txRunner) queryRow(ctx context.Context, query string, args ...any) *sql.Row {
	return t.tx.QueryRowContext(ctx, query, args...)
}

// claimChunkSlot writes the slot, leaving a confirmed one untouched.
//
// # One statement, and the CASE is the whole of it
//
// A confirmed chunk is immutable -- its ciphertext is already sealed under the epoch it carries --
// so the conflict arm returns it *unchanged* and the route answers `chunk_already_confirmed`.
// An unconfirmed one is a predecessor's abandoned slot and is re-stamped: returning it as-is would
// hand back the old epoch and object key while the caller uploads ciphertext sealed under the
// current key.
//
// `store-prisma.ts` spells this as insert / catch / read / branch / update, which is four round
// trips and a window in which another writer confirms the row between the read and the update. The
// CASE collapses it into one statement, so the branch is evaluated under the row lock the upsert
// already takes.
//
// The existing row is referenced by the *unqualified* table name inside `DO UPDATE SET`, because
// that is the only spelling Postgres accepts for a conflict target.
//
// # Why the re-claim moves `createdAt`
//
// `store-prisma.ts` leaves that column alone, and until this relay grew a sweeper it did not
// matter: nothing read `createdAt` for anything but display. `ArchiveGC`'s unconfirmed sweep
// selects on `"confirmed" = false AND "createdAt" < cutoff`, and the moment that exists, a slot
// first claimed before the TTL is eligible again *the instant it is re-claimed*, however recently
// -- so the sweep deletes the row out from under the writer currently uploading to it. What would
// be a millisecond race becomes a permanent one, because the timestamp never moves.
//
// Confirmed rows keep theirs along with everything else about them: they are immutable, and the
// sweep does not look at them.
func claimChunkSlot(ctx context.Context, runner sqlRunner, input RegisterChunkInput) (ArchiveChunk, error) {
	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	return scanChunk(runner.queryRow(ctx,
		`INSERT INTO public."ArchiveChunk" ("archiveId", "index", "keyId", "objectKey", "fenceEpoch", "encoding")
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT ("archiveId", "index") DO UPDATE SET
		   "keyId" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."keyId"
		                  ELSE EXCLUDED."keyId" END,
		   "objectKey" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."objectKey"
		                      ELSE EXCLUDED."objectKey" END,
		   "fenceEpoch" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."fenceEpoch"
		                       ELSE EXCLUDED."fenceEpoch" END,
		   "encoding" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."encoding"
		                     ELSE EXCLUDED."encoding" END,
		   -- A re-claim is a new claim, so its age restarts. See the doc comment.
		   "createdAt" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."createdAt"
		                      ELSE now() END
		 RETURNING `+chunkColumns,
		input.ArchiveID, input.Index, input.KeyID, input.ObjectKey, nullInt(input.FenceEpoch), string(encoding)))
}

// ConfirmArchiveChunk marks a chunk uploaded and advances the archive's counters.
//
// The counters move only when the UPDATE actually fired, so a repeated confirmation of the same
// chunk does not inflate `chunkCount` -- `"confirmed" = false` in the predicate is what makes the
// statement fire once. `expectedKeyId`, `fenceEpoch` (#156 1c.1) and `encoding` (#169 §4.1) in the
// same transactional predicate skip the write when a later writer re-stamped this slot or the
// asserted encoding disagrees with registration, and the route compares the read-back row to
// tell the caller which check failed.
func (s *PostgresArchiveStore) ConfirmArchiveChunk(ctx context.Context, input ConfirmChunkInput) (ArchiveChunk, error) {
	tx, err := s.writer.begin(ctx, nil)
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
	}
	defer func() { _ = tx.Rollback() }()

	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	now := time.Now().UTC()
	result, err := tx.ExecContext(ctx,
		`UPDATE public."ArchiveChunk"
		    SET "nonce" = $3, "size" = $4, "sha256" = $5, "confirmed" = true, "confirmedAt" = $6
		  WHERE "archiveId" = $1 AND "index" = $2 AND "confirmed" = false
		    AND ($7::int IS NULL OR "keyId" = $7)
		    AND ($8::int IS NULL OR "fenceEpoch" = $8)
		    AND "encoding" = $9`,
		input.ArchiveID, input.Index, input.Nonce, input.Size, input.SHA256, now,
		nullInt(input.ExpectedKeyID), nullInt(input.FenceEpoch), string(encoding))
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
	}
	if affected > 0 {
		if _, err := tx.ExecContext(ctx,
			`UPDATE public."SessionArchive"
			    SET "chunkCount" = "chunkCount" + 1, "totalBytes" = "totalBytes" + $2, "updatedAt" = $3
			  WHERE "id" = $1`, input.ArchiveID, input.Size, now); err != nil {
			return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
		}
	}

	chunk, err := scanChunk(tx.QueryRowContext(ctx,
		`SELECT `+chunkColumns+` FROM public."ArchiveChunk" WHERE "archiveId" = $1 AND "index" = $2`,
		input.ArchiveID, input.Index))
	if errors.Is(err, sql.ErrNoRows) {
		return ArchiveChunk{}, fmt.Errorf("%w: chunk %d of archive %q", ErrNotFound, input.Index, input.ArchiveID)
	}
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
	}
	if err := tx.Commit(); err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
	}
	return chunk, nil
}

// ListArchiveChunks reads an archive's chunks, epoch then index ascending.
func (s *PostgresArchiveStore) ListArchiveChunks(ctx context.Context, archiveID string) ([]ArchiveChunk, error) {
	rows, err := s.writer.query(ctx,
		`SELECT `+chunkColumns+` FROM public."ArchiveChunk"
		  WHERE "archiveId" = $1 ORDER BY "keyId" ASC, "index" ASC`, archiveID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the chunks of archive %q: %w", archiveID, err)
	}
	defer func() { _ = rows.Close() }()

	chunks := []ArchiveChunk{}
	for rows.Next() {
		chunk, err := scanChunk(rows)
		if err != nil {
			return nil, fmt.Errorf("relay: listing the chunks of archive %q: %w", archiveID, err)
		}
		chunks = append(chunks, chunk)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the chunks of archive %q: %w", archiveID, err)
	}
	return chunks, nil
}

// ---- portable-transcript revisions (migration 00022) ----

// projectionColumns is the row shape every ArchiveProjection read scans.
const projectionColumns = `"archiveId", "revision", "keyId", "objectKey", "fenceEpoch", "encoding", "sha256", "nonce", "size", ` +
	`"coversBytes", "confirmed", "createdAt"`

func scanProjection(row rowScanner) (ArchiveProjection, error) {
	var projection ArchiveProjection
	var fenceEpoch sql.NullInt32
	var encoding string
	var createdAt time.Time
	if err := row.Scan(&projection.ArchiveID, &projection.Revision, &projection.KeyID,
		&projection.ObjectKey, &fenceEpoch, &encoding, &projection.SHA256,
		&projection.Nonce, &projection.Size, &projection.CoversBytes,
		&projection.Confirmed, &createdAt); err != nil {
		return ArchiveProjection{}, err
	}
	if fenceEpoch.Valid {
		epoch := int(fenceEpoch.Int32)
		projection.FenceEpoch = &epoch
	}
	if encoding == "" {
		projection.Encoding = EncodingSealed
	} else {
		projection.Encoding = ArchiveChunkEncoding(encoding)
	}
	projection.CreatedAt = createdAt.UTC().UnixMilli()
	return projection, nil
}

// claimProjectionSlot is claimChunkSlot for a revision: one upsert whose CASE leaves a confirmed
// row untouched and re-stamps an abandoned one. See claimChunkSlot for why each arm is what it is.
func claimProjectionSlot(ctx context.Context, runner sqlRunner, input RegisterProjectionInput) (ArchiveProjection, error) {
	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	return scanProjection(runner.queryRow(ctx,
		`INSERT INTO public."ArchiveProjection" ("archiveId", "revision", "keyId", "objectKey", "fenceEpoch", "encoding", "coversBytes")
		 VALUES ($1, $2, $3, $4, $5, $6, $7)
		 ON CONFLICT ("archiveId", "revision") DO UPDATE SET
		   "keyId" = CASE WHEN "ArchiveProjection"."confirmed" THEN "ArchiveProjection"."keyId"
		                  ELSE EXCLUDED."keyId" END,
		   "objectKey" = CASE WHEN "ArchiveProjection"."confirmed" THEN "ArchiveProjection"."objectKey"
		                      ELSE EXCLUDED."objectKey" END,
		   "fenceEpoch" = CASE WHEN "ArchiveProjection"."confirmed" THEN "ArchiveProjection"."fenceEpoch"
		                       ELSE EXCLUDED."fenceEpoch" END,
		   "encoding" = CASE WHEN "ArchiveProjection"."confirmed" THEN "ArchiveProjection"."encoding"
		                     ELSE EXCLUDED."encoding" END,
		   "coversBytes" = CASE WHEN "ArchiveProjection"."confirmed" THEN "ArchiveProjection"."coversBytes"
		                        ELSE EXCLUDED."coversBytes" END,
		   "createdAt" = CASE WHEN "ArchiveProjection"."confirmed" THEN "ArchiveProjection"."createdAt"
		                      ELSE now() END
		 RETURNING `+projectionColumns,
		input.ArchiveID, input.Revision, input.KeyID, input.ObjectKey,
		nullInt(input.FenceEpoch), string(encoding), input.CoversBytes))
}

// RegisterArchiveProjection claims a revision's slot, comparing the archive's epoch inside the same
// SERIALIZABLE transaction as the write -- RegisterArchiveChunk's argument applies word for word,
// because the projection is sealed with the same session key a rotation replaces.
func (s *PostgresArchiveStore) RegisterArchiveProjection(ctx context.Context, input RegisterProjectionInput) (ArchiveProjection, error) {
	if input.ExpectedKeyID == nil {
		projection, err := claimProjectionSlot(ctx, s.writer, input)
		if err != nil {
			return ArchiveProjection{}, fmt.Errorf("relay: registering projection %d: %w", input.Revision, err)
		}
		return projection, nil
	}
	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: registering projection %d: %w", input.Revision, err)
	}
	defer func() { _ = tx.Rollback() }()

	var currentKeyID int
	err = tx.QueryRowContext(ctx,
		`SELECT "currentKeyId" FROM public."SessionArchive" WHERE "id" = $1`, input.ArchiveID).Scan(&currentKeyID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && currentKeyID != *input.ExpectedKeyID) {
		return ArchiveProjection{}, ErrArchiveKeyEpochChanged
	}
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: registering projection %d: %w", input.Revision, err)
	}
	projection, err := claimProjectionSlot(ctx, txRunner{tx}, input)
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: registering projection %d: %w", input.Revision, err)
	}
	if err := tx.Commit(); err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: registering projection %d: %w", input.Revision, err)
	}
	return projection, nil
}

// ConfirmArchiveProjection marks a revision uploaded.
//
// Fires once (`"confirmed" = false` in the predicate) and only for the epoch the caller registered
// under, as ConfirmArchiveChunk does. A confirmation moves the archive's `updatedAt` -- it is a
// write, and the retention sweep must not take an archive that is being written to -- but not its
// chunk counters, which count the raw transcript and nothing else.
func (s *PostgresArchiveStore) ConfirmArchiveProjection(ctx context.Context, input ConfirmProjectionInput) (ArchiveProjection, error) {
	tx, err := s.writer.begin(ctx, nil)
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: confirming projection %d: %w", input.Revision, err)
	}
	defer func() { _ = tx.Rollback() }()

	encoding := input.Encoding
	if encoding == "" {
		encoding = EncodingSealed
	}
	now := time.Now().UTC()
	result, err := tx.ExecContext(ctx,
		`UPDATE public."ArchiveProjection"
		    SET "nonce" = $3, "size" = $4, "sha256" = $5, "confirmed" = true, "confirmedAt" = $6
		  WHERE "archiveId" = $1 AND "revision" = $2 AND "confirmed" = false
		    AND ($7::int IS NULL OR "keyId" = $7)
		    AND ($8::int IS NULL OR "fenceEpoch" = $8)
		    AND "encoding" = $9`,
		input.ArchiveID, input.Revision, input.Nonce, input.Size, input.SHA256, now,
		nullInt(input.ExpectedKeyID), nullInt(input.FenceEpoch), string(encoding))
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: confirming projection %d: %w", input.Revision, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: confirming projection %d: %w", input.Revision, err)
	}
	if affected > 0 {
		if _, err := tx.ExecContext(ctx,
			`UPDATE public."SessionArchive" SET "updatedAt" = $2 WHERE "id" = $1`,
			input.ArchiveID, now); err != nil {
			return ArchiveProjection{}, fmt.Errorf("relay: confirming projection %d: %w", input.Revision, err)
		}
	}
	projection, err := scanProjection(tx.QueryRowContext(ctx,
		`SELECT `+projectionColumns+` FROM public."ArchiveProjection" WHERE "archiveId" = $1 AND "revision" = $2`,
		input.ArchiveID, input.Revision))
	if errors.Is(err, sql.ErrNoRows) {
		return ArchiveProjection{}, fmt.Errorf("%w: projection %d of archive %q", ErrNotFound, input.Revision, input.ArchiveID)
	}
	if err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: confirming projection %d: %w", input.Revision, err)
	}
	if err := tx.Commit(); err != nil {
		return ArchiveProjection{}, fmt.Errorf("relay: confirming projection %d: %w", input.Revision, err)
	}
	return projection, nil
}

// ListArchiveProjections reads every revision of an archive, ascending.
func (s *PostgresArchiveStore) ListArchiveProjections(ctx context.Context, archiveID string) ([]ArchiveProjection, error) {
	rows, err := s.writer.query(ctx,
		`SELECT `+projectionColumns+` FROM public."ArchiveProjection"
		  WHERE "archiveId" = $1 ORDER BY "revision" ASC`, archiveID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the projections of archive %q: %w", archiveID, err)
	}
	defer func() { _ = rows.Close() }()

	projections := []ArchiveProjection{}
	for rows.Next() {
		projection, err := scanProjection(rows)
		if err != nil {
			return nil, fmt.Errorf("relay: listing the projections of archive %q: %w", archiveID, err)
		}
		projections = append(projections, projection)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the projections of archive %q: %w", archiveID, err)
	}
	return projections, nil
}

// ---- the GC sweeps' reads and deletes (archive_gc.go) ----
//
// These four are the first *destructive* statements this store has ever carried, and every one of
// them is a compare-and-delete rather than a delete by id. `store-prisma.ts`'s equivalents
// (`deleteArchiveChunk`, `deleteSessionArchive`) take an id alone, which is safe only if nothing
// can change the row between the sweep reading it and deleting it -- and something can: a daemon
// resuming an archive, another relay's sweep, or this relay's own next tick. See archive_gc.go for
// the ordering argument the guards complete.

// ListSessionArchivesByWorkspace reads a workspace's archives, oldest first.
//
// The retention sweep's per-workspace input. Ordered by `createdAt` to match
// `listSessionArchivesByWorkspace`, which matters only for the log's determinism -- the sweep
// filters on `updatedAt`.
func (s *PostgresArchiveStore) ListSessionArchivesByWorkspace(ctx context.Context, workspaceID string) ([]SessionArchive, error) {
	rows, err := s.writer.query(ctx,
		`SELECT `+archiveColumns+` FROM public."SessionArchive"
		  WHERE "workspaceId" = $1 ORDER BY "createdAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the archives of workspace %q: %w", workspaceID, err)
	}
	defer func() { _ = rows.Close() }()

	archives := []SessionArchive{}
	for rows.Next() {
		archive, err := scanArchive(rows)
		if err != nil {
			return nil, fmt.Errorf("relay: listing the archives of workspace %q: %w", workspaceID, err)
		}
		archives = append(archives, archive)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the archives of workspace %q: %w", workspaceID, err)
	}
	return archives, nil
}

// ListUnconfirmedChunksOlderThan reads abandoned chunk slots, oldest first.
//
// `LIMIT`, where `listUnconfirmedChunksOlderThan` has none: a relay coming back after a long
// outage would otherwise read every abandoned slot in the deployment into memory in one query, and
// a sweep that has to succeed completely to make any progress makes none at all on the deployment
// that needs it most. The remainder is taken on the next tick.
func (s *PostgresArchiveStore) ListUnconfirmedChunksOlderThan(ctx context.Context, cutoff time.Time, limit int) ([]ArchiveChunk, error) {
	if limit <= 0 {
		limit = archiveGCUnconfirmedScanLimit
	}
	rows, err := s.writer.query(ctx,
		`SELECT `+chunkColumns+` FROM public."ArchiveChunk"
		  WHERE "confirmed" = false AND "createdAt" < $1
		  ORDER BY "createdAt" ASC LIMIT $2`, cutoff.UTC(), limit)
	if err != nil {
		return nil, fmt.Errorf("relay: listing unconfirmed archive chunks: %w", err)
	}
	defer func() { _ = rows.Close() }()

	chunks := []ArchiveChunk{}
	for rows.Next() {
		chunk, err := scanChunk(rows)
		if err != nil {
			return nil, fmt.Errorf("relay: listing unconfirmed archive chunks: %w", err)
		}
		chunks = append(chunks, chunk)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing unconfirmed archive chunks: %w", err)
	}
	return chunks, nil
}

// ListUnconfirmedProjectionsOlderThan reads abandoned projection slots, oldest first.
//
// The twin of ListUnconfirmedChunksOlderThan, with the same `LIMIT` and for the same reason. A
// projection slot is abandoned the same way a chunk slot is: the object store never gets the
// confirmation. Without this sweep its object is referenced by a row no reader will ever use, so it
// survives until the whole archive expires -- which on a workspace with retention disabled is never.
func (s *PostgresArchiveStore) ListUnconfirmedProjectionsOlderThan(ctx context.Context, cutoff time.Time, limit int) ([]ArchiveProjection, error) {
	if limit <= 0 {
		limit = archiveGCUnconfirmedScanLimit
	}
	rows, err := s.writer.query(ctx,
		`SELECT `+projectionColumns+` FROM public."ArchiveProjection"
		  WHERE "confirmed" = false AND "createdAt" < $1
		  ORDER BY "createdAt" ASC LIMIT $2`, cutoff.UTC(), limit)
	if err != nil {
		return nil, fmt.Errorf("relay: listing unconfirmed archive projections: %w", err)
	}
	defer func() { _ = rows.Close() }()

	projections := []ArchiveProjection{}
	for rows.Next() {
		projection, err := scanProjection(rows)
		if err != nil {
			return nil, fmt.Errorf("relay: listing unconfirmed archive projections: %w", err)
		}
		projections = append(projections, projection)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing unconfirmed archive projections: %w", err)
	}
	return projections, nil
}

// DeleteUnconfirmedArchiveProjection deletes one abandoned revision, and only if it is still that
// slot. DeleteUnconfirmedArchiveChunk's predicate and argument, per revision rather than per index.
func (s *PostgresArchiveStore) DeleteUnconfirmedArchiveProjection(ctx context.Context, archiveID string, revision int, objectKey string) (bool, error) {
	result, err := s.writer.exec(ctx,
		`DELETE FROM public."ArchiveProjection"
		  WHERE "archiveId" = $1 AND "revision" = $2 AND "confirmed" = false AND "objectKey" = $3`,
		archiveID, revision, objectKey)
	if err != nil {
		return false, fmt.Errorf("relay: deleting abandoned projection %d of archive %q: %w", revision, archiveID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: deleting abandoned projection %d of archive %q: %w", revision, archiveID, err)
	}
	return affected > 0, nil
}

// EachReferencedObjectKey visits every object key a chunk row names. The row half of// AuditArchiveOrphans; archive_orphans.go has what the other half is and why the two run in that
// order.
//
// # Read-only, on the read-only handle
//
// The one query in this file that goes through `reader` rather than `writer`, and deliberately: the
// audit never writes, and a read-only session is the cheapest way to say so in a form the server
// enforces rather than the reviewer. `public.` is written out for the reason the file header gives
// -- neither pool's `search_path` contains it.
//
// # One statement, streamed, and no cursor of our own
//
// A keyset walk was the first shape and is unsound here, for the reason on ArchiveOrphanStore: each
// page is its own snapshot, so a row committed between two of them can be missed, and a row whose
// key sorts behind the cursor is missed permanently. Either miss makes a live object look
// unreferenced.
//
// So: one `SELECT`, read through `rows.Next()`, which streams one result set from one snapshot. No
// `ORDER BY` -- the caller builds a set and does not care -- which also lets the planner answer the
// `DISTINCT` by hash aggregate rather than by sorting the table. `DISTINCT` rather than de-duping in
// Go so the wire carries each key once; two rows naming one key is rare but not impossible.
//
// The unbounded row *count* is the deliberate cost, and it is bounded in the only place that
// matters: nothing is accumulated here, the visitor decides. There is no index on `"objectKey"` and
// none is added -- an index maintained on every chunk write to speed up a hand-run audit would be
// paid on the hot path to save on the cold one.
func (s *PostgresArchiveStore) EachReferencedObjectKey(ctx context.Context, visit func(key string)) error {
	// Both families of object, in one statement and therefore one snapshot: a projection object no
	// chunk row names is referenced all the same, and a second statement would be a second snapshot.
	rows, err := s.reader.query(ctx,
		`SELECT "objectKey" FROM public."ArchiveChunk"
		 UNION SELECT "objectKey" FROM public."ArchiveProjection"`)
	if err != nil {
		return fmt.Errorf("relay: reading the object keys chunk rows name: %w", err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return fmt.Errorf("relay: reading the object keys chunk rows name: %w", err)
		}
		visit(key)
	}
	// Checked rather than assumed: a connection dropped mid-stream ends the loop exactly like the
	// last row does, and a partial answer here reports referenced objects as orphans.
	if err := rows.Err(); err != nil {
		return fmt.Errorf("relay: reading the object keys chunk rows name: %w", err)
	}
	return nil
}

// DeleteUnconfirmedArchiveChunk deletes one abandoned slot, and only if it is still that slot.
//
// # Why the predicate carries `confirmed` and `objectKey`
//
// The sweep deletes the object before the row (archive_gc.go says why), so between the listing and
// this statement a writer can confirm the slot or `claimChunkSlot` can re-stamp it with a new
// object key. A delete by `(archiveId, index)` alone -- which is what `deleteArchiveChunk` does --
// would then remove a *live* chunk's row: the archive's `chunkCount` would still count it, and the
// daemon's next `confirm` would 404 on a slot it holds.
//
// With the predicate, a row that changed under the sweep survives and the sweep reports it. The
// object is still gone in that case, which is the residual archive_gc.go states rather than hides;
// what this closes is the row half, where the damage is silent and permanent.
//
// False means "no such row, or not that row any more", which is not an error: on a deployment
// running two sweepers it is the ordinary outcome for whichever loses.
func (s *PostgresArchiveStore) DeleteUnconfirmedArchiveChunk(ctx context.Context, archiveID string, index int, objectKey string) (bool, error) {
	result, err := s.writer.exec(ctx,
		`DELETE FROM public."ArchiveChunk"
		  WHERE "archiveId" = $1 AND "index" = $2 AND "confirmed" = false AND "objectKey" = $3`,
		archiveID, index, objectKey)
	if err != nil {
		return false, fmt.Errorf("relay: deleting abandoned chunk %d of archive %q: %w", index, archiveID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: deleting abandoned chunk %d of archive %q: %w", index, archiveID, err)
	}
	return affected > 0, nil
}

// DeleteExpiredSessionArchive deletes one archive, and only if it has not been written to since
// the cutoff the sweep computed.
//
// # The predicate is what stops an archive being swept out from under a resuming session
//
// `updatedAt` moves on every chunk confirmation and every status change, so an archive being
// written to is by definition inside its retention window. The sweep filters on that when it
// lists, and re-asserts it here, because the two are separated by however long it took to delete
// the archive's objects. `deleteSessionArchive` in the TypeScript store has no such predicate:
// there, a session that resumed mid-sweep has its archive deleted anyway.
//
// # One statement, because the cascade is one
//
// `ArchiveChunk` and `ArchiveKeyWrap` are both `ON DELETE CASCADE` on `archiveId`, so this removes
// the chunks and the wraps atomically. `gc.ts` deletes the chunk rows one at a time first, which
// is a loop of round trips and leaves an interruptible state -- some chunk rows gone, the archive
// still there -- that this does not have.
func (s *PostgresArchiveStore) DeleteExpiredSessionArchive(ctx context.Context, archiveID string, notUpdatedAfter time.Time) (bool, error) {
	result, err := s.writer.exec(ctx,
		`DELETE FROM public."SessionArchive" WHERE "id" = $1 AND "updatedAt" <= $2`,
		archiveID, notUpdatedAfter.UTC())
	if err != nil {
		return false, fmt.Errorf("relay: deleting expired archive %q: %w", archiveID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: deleting expired archive %q: %w", archiveID, err)
	}
	return affected > 0, nil
}

// UpsertArchiveKeyWrap deposits one boxed session key.
//
// The conflict target is the whole primary key, `keyId` included, so a **rotation adds a wrap
// rather than replacing one**. That is the property a reader's access to older chunks rests on:
// `readContents` asks for a wrap per epoch the chunks span, and a store that dropped `keyId` from
// the target would leave exactly one wrap per (archive, recipient) and make every chunk written
// before the last rotation unreadable, with nothing anywhere to say so.
func (s *PostgresArchiveStore) UpsertArchiveKeyWrap(ctx context.Context, input UpsertKeyWrapInput) error {
	_, err := s.writer.exec(ctx,
		`INSERT INTO public."ArchiveKeyWrap"
		   ("archiveId", "keyId", "recipient", "boxed", "nonce", "senderPublicKey")
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT ("archiveId", "keyId", "recipient") DO UPDATE SET
		   "boxed" = EXCLUDED."boxed",
		   "nonce" = EXCLUDED."nonce",
		   "senderPublicKey" = EXCLUDED."senderPublicKey"`,
		input.ArchiveID, input.KeyID, string(input.Recipient), input.Boxed, input.Nonce, input.SenderPublicKey)
	if err != nil {
		// `boxed` and `nonce` are key material and never go into an error a caller logs.
		return fmt.Errorf("relay: writing the %s key wrap of archive %q at epoch %d: %w",
			input.Recipient, input.ArchiveID, input.KeyID, err)
	}
	return nil
}

// FindArchiveKeyWrap reads one wrap.
func (s *PostgresArchiveStore) FindArchiveKeyWrap(ctx context.Context, archiveID string, recipient ArchiveKeyWrapRecipient, keyID int) (ArchiveKeyWrap, error) {
	wrap := ArchiveKeyWrap{ArchiveID: archiveID, KeyID: keyID, Recipient: recipient}
	err := s.writer.queryRow(ctx,
		`SELECT "boxed", "nonce", "senderPublicKey" FROM public."ArchiveKeyWrap"
		  WHERE "archiveId" = $1 AND "keyId" = $2 AND "recipient" = $3`,
		archiveID, keyID, string(recipient),
	).Scan(&wrap.Boxed, &wrap.Nonce, &wrap.SenderPublicKey)
	if errors.Is(err, sql.ErrNoRows) {
		return ArchiveKeyWrap{}, fmt.Errorf("%w: %s key wrap of archive %q at epoch %d",
			ErrNotFound, recipient, archiveID, keyID)
	}
	if err != nil {
		return ArchiveKeyWrap{}, fmt.Errorf("relay: reading a key wrap of archive %q: %w", archiveID, err)
	}
	return wrap, nil
}

// ListKeyGrants reads every grant a machine has boxed for one grantee, epoch ascending.
//
// Ascending, matching `store-prisma.ts`: a consumer that keeps only one live key per session must
// end up holding the newest, not an arbitrary older one.
//
// **Every grantee *device*, not one of them.** A user signed in on two machines now has two grants
// per (scope, session, epoch) -- one per device -- and this returns both, because the caller is
// `GET /machines/{id}/keys` and the caller's job is to find the one its own private key opens. It
// cannot be narrowed to the requesting device: the relay has no idea which device is asking (a
// user token names a user), and a grantee that received only somebody else's box would be back in
// issue #180 by a different road. `granteeDeviceId` breaks the epoch tie so the order is total --
// two devices' grants at one epoch would otherwise come back in plan order, and this body is
// diffed by clients.
func (s *PostgresArchiveStore) ListKeyGrants(ctx context.Context, machineID, granteeUserID string) ([]KeyGrant, error) {
	rows, err := s.writer.query(ctx,
		`SELECT "scope", "machineId", "sessionId", "granteeUserId", "granteeDeviceId", "boxedKey",
		        "nonce", "senderPublicKey", "keyId"
		   FROM public."KeyGrant"
		  WHERE "machineId" = $1 AND "granteeUserId" = $2
		  ORDER BY "keyId" ASC, "granteeDeviceId" ASC, "scope" ASC, "sessionId" ASC`,
		machineID, granteeUserID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the key grants of machine %q: %w", machineID, err)
	}
	defer func() { _ = rows.Close() }()

	grants := []KeyGrant{}
	for rows.Next() {
		var grant KeyGrant
		var sessionID string
		var keyID int
		if err := rows.Scan(&grant.Scope, &grant.MachineID, &sessionID, &grant.GranteeUserID,
			&grant.GranteeDeviceID, &grant.BoxedKey, &grant.Nonce, &grant.SenderPubKey,
			&keyID); err != nil {
			return nil, fmt.Errorf("relay: listing the key grants of machine %q: %w", machineID, err)
		}
		// `""` in the column is a machine-scoped grant with no session, and `toKeyGrant` in the
		// TypeScript store maps it back to absent. Kept, so Session() round-trips to the same value
		// the row holds.
		if sessionID != "" {
			grant.SessionID = pointer(sessionID)
		}
		grant.KeyID = pointer(keyID)
		if grant.Scope != "machine" {
			grant.Scope = "session"
		}
		grants = append(grants, grant)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the key grants of machine %q: %w", machineID, err)
	}
	return grants, nil
}

// ---- scanning ----

// rowScanner is the one method scanArchive and scanChunk need, so the same scan serves a
// `QueryRow` and a row of a `Query` result. Both `*sql.Row` and `*sql.Rows` satisfy it.
//
// Introduced when the sweeps arrived: they are the first reads here that return *many* archives,
// and a second copy of the column order is exactly the drift `archiveColumns` exists to prevent.
type rowScanner interface{ Scan(dest ...any) error }

func scanArchive(row rowScanner) (SessionArchive, error) {
	var archive SessionArchive
	var machineID, parentSessionID sql.NullString
	var vendor, status string
	var createdAt, updatedAt time.Time
	if err := row.Scan(&archive.ID, &archive.SessionID, &archive.WorkspaceID, &archive.OwnerUserID,
		&machineID, &vendor, &status, &archive.CurrentKeyID, &archive.ChunkCount,
		&archive.TotalBytes, &parentSessionID, &createdAt, &updatedAt); err != nil {
		return SessionArchive{}, err
	}
	archive.Vendor = ArchiveVendor(vendor)
	archive.Status = SessionArchiveStatus(status)
	if machineID.Valid {
		archive.MachineID = pointer(machineID.String)
	}
	if parentSessionID.Valid {
		archive.ParentSessionID = pointer(parentSessionID.String)
	}
	archive.CreatedAt = createdAt.UTC().UnixMilli()
	archive.UpdatedAt = updatedAt.UTC().UnixMilli()
	return archive, nil
}

func scanChunk(row rowScanner) (ArchiveChunk, error) {
	var chunk ArchiveChunk
	var fenceEpoch sql.NullInt32
	var encoding string
	var createdAt time.Time
	if err := row.Scan(&chunk.ArchiveID, &chunk.Index, &chunk.KeyID, &chunk.ObjectKey,
		&fenceEpoch, &encoding, &chunk.SHA256,
		&chunk.Nonce, &chunk.Size, &chunk.Confirmed, &createdAt); err != nil {
		return ArchiveChunk{}, err
	}
	if fenceEpoch.Valid {
		epoch := int(fenceEpoch.Int32)
		chunk.FenceEpoch = &epoch
	}
	if encoding == "" {
		chunk.Encoding = EncodingSealed
	} else {
		chunk.Encoding = ArchiveChunkEncoding(encoding)
	}
	chunk.CreatedAt = createdAt.UTC().UnixMilli()
	return chunk, nil
}

// ---- durable sessions extensions (#169): audit, quotas, workspace list, delete, machine seal ----

// RecordArchiveAuditEvent appends one row to `public."ArchiveAuditEvent"` (#169 decision 2 / §D Q3).
func (s *PostgresArchiveStore) RecordArchiveAuditEvent(ctx context.Context, event ArchiveAuditEvent) error {
	id := event.ID
	if id == "" {
		minted, err := newArchiveID()
		if err != nil {
			return fmt.Errorf("relay: minting an archive audit id: %w", err)
		}
		id = minted
	}
	_, err := s.writer.exec(ctx,
		`INSERT INTO public."ArchiveAuditEvent"
		   ("id", "workspaceId", "archiveId", "sessionId", "actorUserId", "action", "encoding", "chunkCount", "ttlSeconds")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		id, event.WorkspaceID, nullString(event.ArchiveID), event.SessionID,
		event.ActorUserID, event.Action, event.Encoding, event.ChunkCount, event.TTLSeconds)
	if err != nil {
		return fmt.Errorf("relay: recording archive audit event %q: %w", event.Action, err)
	}
	return nil
}

// WorkspaceArchiveBytes returns the sum of `SessionArchive.totalBytes` across one workspace (#169 §D Q8).
func (s *PostgresArchiveStore) WorkspaceArchiveBytes(ctx context.Context, workspaceID string) (int64, error) {
	var total int64
	if err := s.writer.queryRow(ctx,
		`SELECT COALESCE(SUM("totalBytes"), 0)::bigint FROM public."SessionArchive" WHERE "workspaceId" = $1`,
		workspaceID).Scan(&total); err != nil {
		return 0, fmt.Errorf("relay: summing archive bytes for workspace %q: %w", workspaceID, err)
	}
	return total, nil
}

// ListWorkspaceArchivesWithEncodings lists a workspace's archives newest-updated first alongside
// whether each archive contains confirmed raw and/or sealed chunks.
func (s *PostgresArchiveStore) ListWorkspaceArchivesWithEncodings(ctx context.Context, workspaceID string) ([]SessionArchive, map[string]archiveEncodingFlags, error) {
	rows, err := s.writer.query(ctx,
		`SELECT `+archiveColumns+` FROM public."SessionArchive"
		  WHERE "workspaceId" = $1 ORDER BY "updatedAt" DESC`, workspaceID)
	if err != nil {
		return nil, nil, fmt.Errorf("relay: listing workspace archives for %q: %w", workspaceID, err)
	}
	defer func() { _ = rows.Close() }()

	archives := []SessionArchive{}
	for rows.Next() {
		a, err := scanArchive(rows)
		if err != nil {
			return nil, nil, fmt.Errorf("relay: listing workspace archives for %q: %w", workspaceID, err)
		}
		archives = append(archives, a)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("relay: listing workspace archives for %q: %w", workspaceID, err)
	}

	flags := make(map[string]archiveEncodingFlags, len(archives))
	if len(archives) == 0 {
		return archives, flags, nil
	}
	encRows, err := s.writer.query(ctx,
		`SELECT c."archiveId",
		        bool_or(c."encoding" = 'raw') AS has_raw,
		        bool_or(c."encoding" = 'sealed') AS has_sealed
		   FROM public."ArchiveChunk" c
		   JOIN public."SessionArchive" a ON a."id" = c."archiveId"
		  WHERE a."workspaceId" = $1 AND c."confirmed" = true
		  GROUP BY c."archiveId"`, workspaceID)
	if err != nil {
		return nil, nil, fmt.Errorf("relay: summarizing chunk encodings for workspace %q: %w", workspaceID, err)
	}
	defer func() { _ = encRows.Close() }()
	for encRows.Next() {
		var archiveID string
		var f archiveEncodingFlags
		if err := encRows.Scan(&archiveID, &f.HasRaw, &f.HasSealed); err != nil {
			return nil, nil, fmt.Errorf("relay: scanning chunk encodings for workspace %q: %w", workspaceID, err)
		}
		flags[archiveID] = f
	}
	if err := encRows.Err(); err != nil {
		return nil, nil, fmt.Errorf("relay: summarizing chunk encodings for workspace %q: %w", workspaceID, err)
	}
	return archives, flags, nil
}

// DeleteSessionArchiveByID deletes one SessionArchive row (cascading chunks, projections and wraps).
func (s *PostgresArchiveStore) DeleteSessionArchiveByID(ctx context.Context, archiveID string) (bool, error) {
	result, err := s.writer.exec(ctx,
		`DELETE FROM public."SessionArchive" WHERE "id" = $1`, archiveID)
	if err != nil {
		return false, fmt.Errorf("relay: deleting archive %q: %w", archiveID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: deleting archive %q: %w", archiveID, err)
	}
	return affected > 0, nil
}

// SealActiveMachineArchives marks every `active` archive produced by machineID as `partial` (#169 §B Q4).
func (s *PostgresArchiveStore) SealActiveMachineArchives(ctx context.Context, machineID string) (int, error) {
	result, err := s.writer.exec(ctx,
		`UPDATE public."SessionArchive"
		    SET "status" = 'partial', "updatedAt" = $2
		  WHERE "machineId" = $1 AND "status" = 'active'`,
		machineID, time.Now().UTC())
	if err != nil {
		return 0, fmt.Errorf("relay: sealing active archives for machine %q: %w", machineID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("relay: sealing active archives for machine %q: %w", machineID, err)
	}
	return int(affected), nil
}

func nullString(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func nullInt(value *int) any {
	if value == nil {
		return nil
	}
	return *value
}

// ---- id minting ----

// newArchiveID mints a `SessionArchive.id`.
//
// The minting itself lives in internal/cuid, which has the full reasoning: Prisma generates
// `@default(cuid())` client-side so the column has no database default, and the shape is copied
// so an operator cannot tell from a primary key which service wrote a row. This alias stays
// because the *reason* the archive store needs one is local -- see CreateSessionArchive -- and a
// bare `cuid.New()` at that call site would read as decoration.
//
// Shared with internal/recovery's share tables rather than copied, because the ordering guarantee
// (ids minted in sequence sort in that sequence) is one property with one test.
func newArchiveID() (string, error) { return cuid.New() }
