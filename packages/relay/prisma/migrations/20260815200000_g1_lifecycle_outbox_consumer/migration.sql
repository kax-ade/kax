-- G1: the relay's half of the lifecycle outbox (go-services-migration architecture §4.3).
--
-- Two tables, both **relay-owned**, both in `public`. The events they are derived from live in
-- the `api` schema that `cadre-api` migrates with goose; nothing here references that schema and
-- nothing there references this one. That is the standing rule from the constraint inventory
-- §7/§9.1 -- a cross-schema foreign key between the two is silently cascade-dropped by a Prisma
-- reset, so the table survives without its constraint and nothing reports the missing guarantee.
-- The coupling between the halves is a SELECT and a persisted string, and deliberately nothing
-- more.
--
-- Additive only: no existing table is touched, so a relay that deploys this migration and does
-- not set CADRE_API_OUTBOX_SCHEMA behaves exactly as it did before, with two empty tables.

-- Where this consumer has read to, as one opaque `<commitId>:<seq>` string. One row per consumer
-- identity, so two relay processes each keep their own cursor and each sees every event.
-- CreateTable
CREATE TABLE "LifecycleOutboxCursor" (
    "consumer" TEXT NOT NULL,
    "position" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LifecycleOutboxCursor_pkey" PRIMARY KEY ("consumer")
);

-- The durable per-principal floor of §4.3 point 2: the lowest `aze` still accepted. Raised only
-- by GREATEST, never lowered -- a floor that can fall lets a token that was already refused
-- start verifying again. BIGINT to match `api.authorization_epoch.epoch`, so a floor can never
-- be silently truncated into a revocation that does not hold.
-- CreateTable
CREATE TABLE "AuthorizationFloor" (
    "principalKind" TEXT NOT NULL,
    "principalId" TEXT NOT NULL,
    "epoch" BIGINT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AuthorizationFloor_pkey" PRIMARY KEY ("principalKind","principalId")
);
