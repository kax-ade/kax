-- Writer generation: how ownership of a table group transfers without two writers (§10.1).
--
-- Every identifier in this file is deliberately **unqualified**. The connection that applies
-- these migrations has `search_path` set to the single schema `cadre-api` owns (see
-- internal/db.Migrate), so an unqualified CREATE lands there and cannot land in `public` --
-- the schema Prisma diffs. That is mechanical enforcement of the design's central claim
-- rather than a convention: with `public` absent from the search path, a migration that
-- forgets to qualify a name fails loudly instead of silently creating Prisma drift.
--
-- The schema itself is created in Go, not here, for two reasons: its name is configuration
-- (CADRE_API_DB_SCHEMA) and static SQL cannot carry a configurable identifier, and goose's
-- own version table lives in that schema, so it must exist before goose runs the first
-- migration at all.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE writer_generation (
  -- The table group whose ownership this row governs, e.g. 'identity'. Ownership transfers
  -- per group, not per table, because a group is the unit that must flip atomically: moving
  -- `User` without `Device` would leave a foreign key with a writer on each side.
  table_group TEXT PRIMARY KEY,

  -- Bumped once per handoff. Monotonic, and the reason a stale writer's commit fails: a
  -- writer asserts the generation it believes it holds in the same transaction as its write,
  -- so a bump that has already committed makes the assertion mismatch, and a bump that has
  -- not yet committed blocks behind the assertion's row lock.
  generation BIGINT NOT NULL,

  -- Which service may write the group at this generation: 'cadre-relay' or 'cadre-api'.
  -- Held alongside the counter rather than derived from its parity, so a reverse handoff
  -- (§10.1 point 3 keeps rollback possible for a release) is another bump rather than a
  -- decrement -- decrementing would break monotonicity and let a superseded writer's
  -- assertion start matching again, which is the ABA case the fence design refuses.
  holder TEXT NOT NULL,

  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Generation 0 is not a valid holder state, so a row that somehow lost its value cannot
  -- read as "generation 0, everyone is stale" -- it fails the write instead.
  CONSTRAINT writer_generation_generation_positive CHECK (generation > 0),
  CONSTRAINT writer_generation_holder_nonempty CHECK (holder <> '')
);
-- +goose StatementEnd

-- The identity group starts held by the relay, at generation 1.
--
-- This is the true state of the world at the end of this slice, and stating it in the
-- migration is the point: `cadre-api` ships reading these tables and holding no generation,
-- so if its read-only repository ever grew a write path, the assertion would refuse it.
-- §10.1's sequence is "deploys read-only against it -> verify equivalence -> transfer the
-- writer generation"; this row is step one, and the transfer is an operational bump, not a
-- migration.
-- +goose StatementBegin
INSERT INTO writer_generation (table_group, generation, holder)
VALUES ('identity', 1, 'cadre-relay');
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE writer_generation;
-- +goose StatementEnd
