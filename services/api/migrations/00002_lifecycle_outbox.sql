-- The durable lifecycle outbox: §4.3's authorization epoch and §10.1.2's tombstone-then-reap,
-- built on one mechanism because they need the same thing -- a durable, ordered, replayable
-- record of authorization-affecting changes, written atomically with the change itself.
--
-- Every identifier here is **unqualified**, for the reason migration 00001 states at length:
-- the migrating connection's `search_path` is the single schema `cadre-api` owns, so an
-- unqualified CREATE cannot land in `public`. Nothing in this file references `public` either,
-- which is the standing rule from the constraint inventory §7/§9.1: a cross-schema foreign key
-- from `api` into `public` is **silently cascade-dropped** by a Prisma reset -- the table
-- survives without its constraint, so nothing reports the missing integrity guarantee. The
-- foreign keys below are all `api`-internal and therefore safe.
--
-- No pgcrypto, no `gen_random_uuid()` from an extension, no view over a relay table. See the
-- same section.

-- +goose Up

-- ---------------------------------------------------------------------------------------
-- authorization_epoch -- the durable `aze` counter of §4.3
-- ---------------------------------------------------------------------------------------
--
-- Lives here, in `api`, rather than as a column on `User`/`Device`/`Machine`, for two reasons
-- and only the second is temporary:
--
--  1. `cadre-api` does not own those tables yet (migration 00001 seeds the identity group as
--     held by `cadre-relay`), so adding a column to them would be DDL on another service's
--     tables *and* Prisma drift in `public` -- the two things this schema exists to avoid.
--  2. Even after the write flip, a principal's epoch has to survive the principal's row. A
--     token minted for a user is rejected against a floor; if the floor's storage is deleted
--     along with the user, a token issued before the deletion has nothing left to fail
--     against. Keeping the counter in a separate table keyed by (kind, id) means the epoch
--     outlives the row, which is exactly what a *deletion* bump has to do to mean anything.
--
-- +goose StatementBegin
CREATE TABLE authorization_epoch (
  -- Which kind of principal: 'user', 'device', 'machine'. Not enumerated by a CHECK -- see the
  -- note on lifecycle_event.event_type for why the vocabulary is enforced in Go rather than in
  -- DDL.
  principal_kind TEXT NOT NULL,
  principal_id   TEXT NOT NULL,

  -- Monotonic, starts at 1 on the first bump. A principal with **no row** is epoch 0, which is
  -- the state every principal is in before anything authorization-affecting happens to it, so
  -- absence is a meaningful value rather than a missing one and the table stays small.
  --
  -- Never decremented, for the same ABA reason writer_generation.generation is never
  -- decremented: a floor that can go down lets a token that was already refused start
  -- verifying again.
  epoch BIGINT NOT NULL,

  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (principal_kind, principal_id),

  CONSTRAINT authorization_epoch_positive CHECK (epoch > 0),
  CONSTRAINT authorization_epoch_kind_nonempty CHECK (principal_kind <> ''),
  CONSTRAINT authorization_epoch_id_nonempty CHECK (principal_id <> '')
);
-- +goose StatementEnd

-- ---------------------------------------------------------------------------------------
-- lifecycle_event -- the transactional outbox
-- ---------------------------------------------------------------------------------------
--
-- §4.3 point 3: "Epoch bumps are published through a transactional outbox to an ordered,
-- replayable stream -- not bare pub/sub -- so a relay that was down catches up rather than
-- silently missing revocations." Postgres is the transport; there is deliberately no broker,
-- because a broker cannot be written to inside the same transaction as the state change and
-- that atomicity is the entire point.
--
-- +goose StatementBegin
CREATE TABLE lifecycle_event (
  -- Insertion order **within** a transaction. Not a safe reading order on its own: nextval()
  -- is non-transactional, so a transaction that takes seq 5 can commit *after* one that takes
  -- seq 6. A reader doing `WHERE seq > last` therefore consumes 6, records 6 as its position,
  -- and never sees 5 -- the classic outbox skip. commit_id below is what closes that.
  seq BIGSERIAL PRIMARY KEY,

  -- The visibility key. `pg_current_xact_id()` assigns this transaction a permanent 64-bit
  -- transaction id at INSERT time; `xid8` (unlike `xid`) does not wrap, so `<` is a plain
  -- unsigned comparison and it can be indexed and range-scanned.
  --
  -- A reader releases only rows whose commit_id is **below**
  -- `pg_snapshot_xmin(pg_current_snapshot())` -- the lowest transaction id still running. Any
  -- id below that watermark belongs to a transaction that has already committed or aborted, so
  -- its rows are settled: an aborted one is invisible, a committed one is visible, and no
  -- *new* row can ever appear below the watermark. The watermark is monotonically
  -- non-decreasing (new transactions always take higher ids), so a cursor of (commit_id, seq)
  -- is safe to persist and resume from. See internal/lifecycle/store.go for the query and the
  -- cost this buys.
  --
  -- Set by DEFAULT rather than by the INSERT statement so that a hand-written INSERT -- a
  -- backfill, a migration, a psql session during an incident -- cannot produce an event that
  -- the reader would mis-order.
  commit_id XID8 NOT NULL DEFAULT pg_current_xact_id(),

  -- 'authorization.epoch.bumped' | 'resource.tombstoned' | 'resource.reaped'.
  --
  -- **Deliberately not a CHECK-enumerated set**, matching writer_generation.holder, which is
  -- CHECKed only for non-emptiness while Go enumerates the two legal values. Architecture §2.2
  -- measured protocol churn as 97.4% additive and concluded that a lagging second-language
  -- consumer is safe precisely because unrecognized arms are dropped. An enumerating CHECK
  -- would invert that: adding a lifecycle cause would become a migration that must land before
  -- the code, in a schema shared with a service that reads this table. The vocabulary lives in
  -- internal/lifecycle, and the database enforces shape rather than membership.
  event_type TEXT NOT NULL,

  -- Who or what the event is about: a principal for an epoch bump, a resource for a tombstone.
  subject_kind TEXT NOT NULL,
  subject_id   TEXT NOT NULL,

  -- Why, from §4.3's lifecycle list: share revocation, membership change, ownership transfer,
  -- workspace/project move, deletion, suspension, credential rotation. Carried on the event so
  -- a consumer can log a revocation's cause without a second query into tables it does not own.
  reason TEXT NOT NULL,

  -- The epoch the principal reached, for 'authorization.epoch.bumped'. NULL for the tombstone
  -- events, which are not about a principal's epoch. A consumer's floor is the max of these.
  epoch BIGINT,

  -- Small, typed extra context (internal/lifecycle.Detail). JSONB rather than columns so that
  -- adding a field is additive on both sides -- Go's encoding/json ignores unknown fields, as
  -- does the relay's zod-derived parsing, which is the same additive-evolution property §2.2
  -- relies on for the wire protocol.
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,

  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT lifecycle_event_type_nonempty CHECK (event_type <> ''),
  CONSTRAINT lifecycle_event_subject_kind_nonempty CHECK (subject_kind <> ''),
  CONSTRAINT lifecycle_event_subject_id_nonempty CHECK (subject_id <> ''),
  CONSTRAINT lifecycle_event_reason_nonempty CHECK (reason <> ''),
  CONSTRAINT lifecycle_event_epoch_positive CHECK (epoch IS NULL OR epoch > 0),
  CONSTRAINT lifecycle_event_detail_is_object CHECK (jsonb_typeof(detail) = 'object'),

  -- The two shape rules for `epoch`, stated **one-directionally** so they constrain only the
  -- three event types that exist today and cannot refuse a fourth. That is the same reasoning as
  -- the note on event_type above: the vocabulary is open, the shape of a known member is not.
  --
  -- Without these, DDL permits an epoch event carrying no epoch -- a revocation a consumer would
  -- read as raising the floor to 0, i.e. to nothing -- and a tombstone carrying a spurious one.
  -- internal/lifecycle refuses both, but the point of a schema shared with another service is
  -- that it does not rely on one language's validator.
  CONSTRAINT lifecycle_event_bump_has_epoch
    CHECK (event_type <> 'authorization.epoch.bumped' OR epoch IS NOT NULL),
  CONSTRAINT lifecycle_event_tombstone_has_no_epoch
    CHECK (event_type NOT IN ('resource.tombstoned', 'resource.reaped') OR epoch IS NULL)
);
-- +goose StatementEnd

-- The reader's whole access path: filter on commit_id against the watermark, then range-scan
-- from the cursor in (commit_id, seq) order.
-- +goose StatementBegin
CREATE INDEX lifecycle_event_commit_order_idx ON lifecycle_event (commit_id, seq);
-- +goose StatementEnd

-- §4.3 point 2: "The floor is reconstructable from the stream." Reconstructing one principal's
-- floor after a consumer loses its state is a scan of that principal's events, which without
-- this index is a scan of the whole outbox.
-- +goose StatementBegin
CREATE INDEX lifecycle_event_subject_idx ON lifecycle_event (subject_kind, subject_id, seq);
-- +goose StatementEnd

-- ---------------------------------------------------------------------------------------
-- resource_tombstone -- §10.1.2's tombstone-then-reap registry
-- ---------------------------------------------------------------------------------------
--
-- A registry keyed by (kind, id), **not** a `deletedAt` column on `User`/`Device`/`Machine`.
-- Those tables live in `public` and are still written by the relay: adding a column to them
-- would be DDL on another service's tables and would be Prisma drift, and the constraint
-- inventory §9.1 shows an `api` object that reaches into `public` loses its constraints
-- silently on a reset. So the marker lives beside the mechanism that consumes it.
--
-- The cost is real and is recorded here rather than discovered later: nothing in the database
-- prevents a `DELETE FROM public."User"` that never consults this table. Postgres will not
-- object, exactly as §10.1.2 point 1 says it will not object to the five unenforced Class B
-- references. This registry is therefore the *service's* delete path, not the *database's*.
-- The database-level guarantee arrives with the write flip, when the relay's DELETE routes are
-- gone and `cadre-api` is the only writer -- at which point the writer generation (00001)
-- makes any other writer's delete fail.
--
-- +goose StatementBegin
CREATE TABLE resource_tombstone (
  resource_kind TEXT NOT NULL,
  resource_id   TEXT NOT NULL,
  reason        TEXT NOT NULL,

  -- The seq of the 'resource.tombstoned' event that announced this tombstone. Three jobs:
  -- it proves the announcement is durable (the foreign key cannot be satisfied by an event
  -- that was rolled back), it gives a consumer a position to confirm *against*, and it pins
  -- the outbox row so a future retention policy cannot prune an announcement whose reap has
  -- not happened.
  --
  -- **What the key does not check**, noted because the surrounding comments could be read as
  -- claiming more: it constrains the referenced row to *exist*, not to be a
  -- 'resource.tombstoned' event *for this resource*. Enforcing that needs a composite key
  -- against (seq, event_type, subject_kind, subject_id), which means a four-column unique index
  -- on the outbox and therefore a write cost on every append -- paid on the hot path to close a
  -- hole reachable only by SQL that bypasses internal/lifecycle, which already writes the
  -- announcement and this row in one statement pair. Recorded as a deliberate trade.
  announced_seq BIGINT NOT NULL REFERENCES lifecycle_event (seq),

  tombstoned_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Set when the hard delete actually happens. The row is kept afterwards rather than deleted:
  -- it is the record that this id was reaped rather than never existing, and a second reap of
  -- the same id is then a detectable error instead of a silent no-op.
  reaped_at  TIMESTAMPTZ,
  reaped_seq BIGINT REFERENCES lifecycle_event (seq),

  PRIMARY KEY (resource_kind, resource_id),

  CONSTRAINT resource_tombstone_kind_nonempty CHECK (resource_kind <> ''),
  CONSTRAINT resource_tombstone_id_nonempty CHECK (resource_id <> ''),
  CONSTRAINT resource_tombstone_reason_nonempty CHECK (reason <> ''),
  -- Reaped means both columns, or neither. A half-set pair would read as "reaped, but we
  -- cannot say when or under which event", which is worse than either state.
  CONSTRAINT resource_tombstone_reap_pair CHECK ((reaped_at IS NULL) = (reaped_seq IS NULL)),

  -- Exists so tombstone_confirmation can reference the *triple*. See below.
  CONSTRAINT resource_tombstone_announced_key UNIQUE (resource_kind, resource_id, announced_seq)
);
-- +goose StatementEnd

-- ---------------------------------------------------------------------------------------
-- tombstone_confirmation -- one row per consumer that has finished reaping its dependents
-- ---------------------------------------------------------------------------------------
--
-- §10.1.2's reaper "must consult `KeyGrant` and `SessionArchive` -- two tables whose FKs give
-- no hint that they care", and `cadre-api` cannot see either. So it cannot decide for itself
-- that a hard delete is safe; the service that owns the dependents has to say so, and that
-- statement has to be durable.
--
-- The foreign key is on the **triple** (kind, id, announced_seq), not the pair. That makes a
-- stale confirmation fail in the database rather than in Go: a consumer that read a tombstone
-- announcement, went away, and came back to confirm against an older announcement cannot
-- satisfy the constraint. Expressing it as a CHECK would not work -- a CHECK cannot see another
-- row -- and expressing it as a Go comparison would make it caller discipline.
--
-- +goose StatementBegin
CREATE TABLE tombstone_confirmation (
  resource_kind TEXT NOT NULL,
  resource_id   TEXT NOT NULL,

  -- Which consumer confirmed: 'cadre-relay' today. A name rather than a boolean because the
  -- deployment decides how many consumers must confirm, and "somebody confirmed" is not the
  -- same statement as "the service that owns KeyGrant confirmed".
  confirmer TEXT NOT NULL,

  announced_seq BIGINT NOT NULL,
  confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (resource_kind, resource_id, confirmer),

  CONSTRAINT tombstone_confirmation_confirmer_nonempty CHECK (confirmer <> ''),

  CONSTRAINT tombstone_confirmation_announcement_fkey
    FOREIGN KEY (resource_kind, resource_id, announced_seq)
    REFERENCES resource_tombstone (resource_kind, resource_id, announced_seq)
    ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose Down

-- Dropped in dependency order: confirmations reference tombstones, tombstones reference events.
-- +goose StatementBegin
DROP TABLE tombstone_confirmation;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE resource_tombstone;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE lifecycle_event;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE authorization_epoch;
-- +goose StatementEnd
