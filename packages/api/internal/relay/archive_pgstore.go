package relay

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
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
	err := s.reader.queryRow(ctx,
		`SELECT "archiveEnabled", "archiveRetentionDays", "recoveryMode", "orgRecoveryPublicKey"
		   FROM public."Workspace" WHERE "id" = $1`,
		workspaceID,
	).Scan(&settings.ArchiveEnabled, &settings.ArchiveRetentionDays, &settings.RecoveryMode, &orgKey)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceArchiveSettings{}, fmt.Errorf("%w: workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return WorkspaceArchiveSettings{}, fmt.Errorf("relay: reading the archive settings of workspace %q: %w", workspaceID, err)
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
// # Idempotent, because a lost response is the ordinary case
//
// `ON CONFLICT ("sessionId") DO NOTHING` then a read, which is `store-prisma.ts`'s catch-P2002-and-
// re-read in one round trip. A daemon whose response was lost retries, and must be told about the
// archive it already created rather than 409'd into giving up -- so the *existing* row is returned
// unchanged, including its `machineId` and `vendor`, even when this call named different ones.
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
		 VALUES ($1, $2, $3, $4, $5, $6, 'active', 0, 0, 0, $7, $8, $8)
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
// looks. `TestARetriedRotationDoesNotBurnAnEpoch` races eight retries of one operation id, and
// **that test stays green with the isolation dropped to the default**: under READ COMMITTED
// Postgres re-evaluates an UPDATE's WHERE against the row version a concurrent write left behind,
// so the losers re-check `lastRotationId`, see their own operation id, and update nothing. The
// conditional predicate is what makes the rotation idempotent; the isolation is not.
//
// It is kept for the part the measurement does not cover: the UPDATE and the read-back below are
// two statements, and only the transaction makes the epoch a caller is told about the epoch its own
// UPDATE decided against. Under READ COMMITTED a *different* operation committing in between would
// be reported as this one's result.
func (s *PostgresArchiveStore) IncrementArchiveKeyID(ctx context.Context, archiveID string, operationID *string) (int, error) {
	now := time.Now().UTC()
	if operationID == nil {
		var newKeyID int
		err := s.writer.queryRow(ctx,
			`UPDATE public."SessionArchive"
			    SET "currentKeyId" = "currentKeyId" + 1, "updatedAt" = $2
			  WHERE "id" = $1 RETURNING "currentKeyId"`, archiveID, now).Scan(&newKeyID)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, fmt.Errorf("%w: archive %q", ErrNotFound, archiveID)
		}
		if err != nil {
			return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
		}
		return newKeyID, nil
	}

	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return 0, fmt.Errorf("relay: rotating the key of archive %q: %w", archiveID, err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`UPDATE public."SessionArchive"
		    SET "currentKeyId" = "currentKeyId" + 1, "lastRotationId" = $2, "updatedAt" = $3
		  WHERE "id" = $1 AND ("lastRotationId" IS NULL OR "lastRotationId" <> $2)`,
		archiveID, *operationID, now); err != nil {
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

// chunkColumns is the row shape every ArchiveChunk read scans.
const chunkColumns = `"archiveId", "index", "keyId", "objectKey", "nonce", "size", "confirmed", "createdAt"`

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
func claimChunkSlot(ctx context.Context, runner sqlRunner, input RegisterChunkInput) (ArchiveChunk, error) {
	return scanChunk(runner.queryRow(ctx,
		`INSERT INTO public."ArchiveChunk" ("archiveId", "index", "keyId", "objectKey")
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT ("archiveId", "index") DO UPDATE SET
		   "keyId" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."keyId"
		                  ELSE EXCLUDED."keyId" END,
		   "objectKey" = CASE WHEN "ArchiveChunk"."confirmed" THEN "ArchiveChunk"."objectKey"
		                      ELSE EXCLUDED."objectKey" END
		 RETURNING `+chunkColumns,
		input.ArchiveID, input.Index, input.KeyID, input.ObjectKey))
}

// ConfirmArchiveChunk marks a chunk uploaded and advances the archive's counters.
//
// The counters move only when the UPDATE actually fired, so a repeated confirmation of the same
// chunk does not inflate `chunkCount` -- `"confirmed" = false` in the predicate is what makes the
// statement fire once. `expectedKeyId` in the same predicate skips the write when a later writer
// re-stamped this slot, and the route compares the row's epoch afterwards to tell the caller so.
func (s *PostgresArchiveStore) ConfirmArchiveChunk(ctx context.Context, input ConfirmChunkInput) (ArchiveChunk, error) {
	tx, err := s.writer.begin(ctx, nil)
	if err != nil {
		return ArchiveChunk{}, fmt.Errorf("relay: confirming chunk %d: %w", input.Index, err)
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC()
	result, err := tx.ExecContext(ctx,
		`UPDATE public."ArchiveChunk"
		    SET "nonce" = $3, "size" = $4, "confirmed" = true, "confirmedAt" = $5
		  WHERE "archiveId" = $1 AND "index" = $2 AND "confirmed" = false
		    AND ($6::int IS NULL OR "keyId" = $6)`,
		input.ArchiveID, input.Index, input.Nonce, input.Size, now, nullInt(input.ExpectedKeyID))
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
		var chunk ArchiveChunk
		var createdAt time.Time
		if err := rows.Scan(&chunk.ArchiveID, &chunk.Index, &chunk.KeyID, &chunk.ObjectKey,
			&chunk.Nonce, &chunk.Size, &chunk.Confirmed, &createdAt); err != nil {
			return nil, fmt.Errorf("relay: listing the chunks of archive %q: %w", archiveID, err)
		}
		chunk.CreatedAt = createdAt.UTC().UnixMilli()
		chunks = append(chunks, chunk)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the chunks of archive %q: %w", archiveID, err)
	}
	return chunks, nil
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
func (s *PostgresArchiveStore) ListKeyGrants(ctx context.Context, machineID, granteeUserID string) ([]KeyGrant, error) {
	rows, err := s.writer.query(ctx,
		`SELECT "scope", "machineId", "sessionId", "granteeUserId", "boxedKey", "nonce",
		        "senderPublicKey", "keyId"
		   FROM public."KeyGrant"
		  WHERE "machineId" = $1 AND "granteeUserId" = $2
		  ORDER BY "keyId" ASC`, machineID, granteeUserID)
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
			&grant.BoxedKey, &grant.Nonce, &grant.SenderPubKey, &keyID); err != nil {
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

func scanArchive(row *sql.Row) (SessionArchive, error) {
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

func scanChunk(row *sql.Row) (ArchiveChunk, error) {
	var chunk ArchiveChunk
	var createdAt time.Time
	if err := row.Scan(&chunk.ArchiveID, &chunk.Index, &chunk.KeyID, &chunk.ObjectKey,
		&chunk.Nonce, &chunk.Size, &chunk.Confirmed, &createdAt); err != nil {
		return ArchiveChunk{}, err
	}
	chunk.CreatedAt = createdAt.UTC().UnixMilli()
	return chunk, nil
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

// archiveIDCounter is cuid's per-process counter: it is what keeps two ids minted in the same
// millisecond apart even before the random block is considered.
var archiveIDCounter atomic.Uint64

// newArchiveID mints a `SessionArchive.id`.
//
// Cuid-shaped -- `c`, a base-36 millisecond timestamp, a base-36 counter, then random -- because
// every other id in these tables is a cuid from Prisma and an operator reading the table should not
// have to know which service wrote a row. The *shape* is cosmetic; what the uniqueness rests on is
// the 60 bits of `crypto/rand` at the end and the primary key that would refuse a collision anyway.
//
// Not a UUID, and not `gen_random_uuid()` in the DDL: the column is `TEXT` with no default in the
// migration Prisma generated, and adding one would be this service changing a table `packages/relay`
// also writes.
func newArchiveID() (string, error) {
	random, err := rand.Int(rand.Reader, big.NewInt(0).Exp(big.NewInt(36), big.NewInt(12), nil))
	if err != nil {
		return "", err
	}
	timestamp := strconv.FormatInt(time.Now().UnixMilli(), 36)
	counter := strconv.FormatUint(archiveIDCounter.Add(1)%1679616, 36)
	tail := random.Text(36)
	return "c" + timestamp + pad(counter, 4) + pad(tail, 12), nil
}

// pad left-fills a base-36 block to a fixed width, so the id has a constant length.
func pad(value string, width int) string {
	for len(value) < width {
		value = "0" + value
	}
	return value
}
