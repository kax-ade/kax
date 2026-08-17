-- Drop the writer generation: the fence has nothing left to fence.
--
-- `writer_generation` was created by 00001 and existed for one purpose -- to make ownership of
-- the `identity` table group transfer from `cadre-relay` to `cadre-api` without ever having two
-- writers. Every write on `cadre-api` asserted its claimed generation against this row inside its
-- own transaction, so a stale writer's commit failed rather than racing. With the TypeScript
-- relay deleted there is one writer, and a row naming it is a row that can only ever agree.
--
-- # Why this is a new migration and not an edit to 00001
--
-- 00001 has been applied. A migration that has run is a historical fact, and rewriting it makes
-- `goose status` report a database is at a version whose contents it no longer describes -- which
-- is the same class of problem as editing a commit that has been pushed. Every deployed database
-- reaches the end state by running this file; a fresh one reaches it by running 00001 and then
-- this, creating a table and dropping it, which costs a few milliseconds once.
--
-- # The Down path restores the row, not just the table
--
-- Recreating an empty `writer_generation` would leave `cadre-api` starting against a database
-- whose fence exists and names nobody, and the fence's own design refuses that: generation 0 is
-- not a valid holder state. So Down reproduces 00001's seed exactly -- `identity` at generation 1
-- held by `cadre-relay` -- which is the state a rollback of this migration is a rollback *to*.
--
-- It is also the only honest thing a Down can do here. Nothing records what generation the row
-- held when it was dropped, because the code that read it is gone in the same commit; restoring
-- the seed puts the database back where 00001 left it and leaves an operator to bump from there.

-- +goose Up

-- +goose StatementBegin
DROP TABLE IF EXISTS writer_generation;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
CREATE TABLE writer_generation (
  table_group TEXT PRIMARY KEY,
  generation BIGINT NOT NULL,
  holder TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT writer_generation_generation_positive CHECK (generation > 0),
  CONSTRAINT writer_generation_holder_nonempty CHECK (holder <> '')
);
-- +goose StatementEnd

-- +goose StatementBegin
INSERT INTO writer_generation (table_group, generation, holder)
VALUES ('identity', 1, 'cadre-relay');
-- +goose StatementEnd
