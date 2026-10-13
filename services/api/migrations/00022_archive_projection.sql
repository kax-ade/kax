-- Portable CADRE transcripts: one sealed object per revision, beside an archive's raw chunks.
--
-- # What a row is
--
-- The daemon seals its session's reconstructed history (`packages/protocol/src/portable-history.ts`)
-- under the same per-archive session key it seals chunks with, and registers / uploads / confirms
-- it exactly as it does a chunk. This table is that slot: the epoch the relay stamped, the object
-- key it minted, the nonce and plaintext size the daemon confirmed. The relay never reads the
-- object, so it never learns what the projection says -- only that one exists.
--
-- # Why not a row in "ArchiveChunk"
--
-- `ArchiveChunk` is the vendor's transcript byte for byte, and every reader -- the fork restore,
-- the browser's raw reader, every client already shipped -- reassembles it by concatenating every
-- confirmed row in order. A projection there would be spliced into the middle of the transcript
-- those readers rebuild. A table of its own is one no existing reader has heard of.
--
-- # Revisions are immutable once confirmed
--
-- `(archiveId, revision)` is the key, and the register statement re-stamps an *unconfirmed* slot
-- only (the same CASE `claimChunkSlot` uses), so a confirmed revision's ciphertext is never
-- re-addressed. A newer reconstruction is a newer revision.
--
-- # `coversBytes`, and the staleness it exists to expose
--
-- A projection renders whatever raw history existed when the daemon built it. A **resumed** session
-- appends more raw chunks afterwards, and its own projection seal can fail -- so revision 1 can
-- describe only the first run while the archive holds the second. The browser compares this column
-- against the manifest's own chunk sizes and falls back to the raw transcript when the projection no
-- longer covers what is archived, rather than silently dropping the newer turns. Defaulted to 0 so a
-- row written by a daemon that does not send it reads as "covers nothing known", which the reader
-- treats as unknown rather than as empty.
--
-- # Cascade
--
-- `ON DELETE CASCADE` on `archiveId`, like `ArchiveChunk` and `ArchiveKeyWrap`, so the retention
-- sweep's one-statement archive delete removes these rows too. The sweep deletes their *objects*
-- first (archive_gc.go), for the reason it deletes chunk objects first.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."ArchiveProjection" (
    "archiveId" text NOT NULL,
    revision integer NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL,
    "objectKey" text NOT NULL,
    nonce text DEFAULT ''::text NOT NULL,
    size integer DEFAULT 0 NOT NULL,
    "coversBytes" bigint DEFAULT 0 NOT NULL,
    confirmed boolean DEFAULT false NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "confirmedAt" timestamp(3) without time zone,
    CONSTRAINT "ArchiveProjection_pkey" PRIMARY KEY ("archiveId", revision),
    CONSTRAINT "ArchiveProjection_revision_positive" CHECK (revision > 0),
    CONSTRAINT "ArchiveProjection_archiveId_fkey" FOREIGN KEY ("archiveId")
        REFERENCES public."SessionArchive"(id) ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."ArchiveProjection";
-- +goose StatementEnd
