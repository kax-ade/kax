# `prisma-reference.sql` — the schema Prisma produced, frozen

This is the `public` schema built by applying all 22 of the relay's Prisma migrations to an
empty database, dumped and normalised. **26 tables, 34 indexes, 24 foreign keys, 0 enums.**

## Why it is committed

`packages/api/migrations/` is the sole owner of the schema, replacing Prisma
(see `docs/superpowers/specs/2026-08-16-delete-the-typescript-relay.md` §8). Collapsing 23
incremental migrations into one goose baseline is a rewrite, and the failure mode of a
rewrite is a silently dropped column: a `NOT NULL` that became nullable, a default that
vanished, an index that is no longer unique. Every one of those passes `go build`, passes
most tests, and raises `42703` or a duplicate-key violation in production.

A since-deleted `internal/dbtest/realschema.go` used to close that gap by rebuilding the test
database from the relay's real migrations. That works only while Prisma exists. This file is
the same guarantee made durable: the reference survives the tool that produced it, so the
drift check still runs now that `packages/relay` is deleted -- which it is, as of 2026-08-16.

**This file cannot be regenerated.** The command under Provenance below names a package and a
CLI that no longer exist, and is kept as the record of how the bytes were produced rather than
as an instruction. Nothing in the repository can rebuild it, which is the whole reason it is
committed; treat it as a fixture, and change it only alongside a migration that deliberately
moves the schema, with the allow-list in `internal/dbtest/baseline_test.go` updated in the same
commit to name the difference.

`internal/dbtest/reference_freshness_test.go` was the fence against Prisma moving underneath it.
It **skips** now, by design: with no `packages/relay/prisma/migrations` to count there is no
second schema for this file to drift from.

The test databases themselves no longer need it either — `dbtest.Create*Tables` runs the
goose migrations (`internal/dbtest/migrate.go`), so every database-backed suite in
`packages/api` already exercises the schema this reference is guarding.

## Provenance

```sh
docker exec cadre-dev-postgres-1 psql -U cadre -d postgres -c 'CREATE DATABASE cadre_baseline_test'
DATABASE_URL=postgresql://…/cadre_baseline_test pnpm --filter cadre-relay exec prisma migrate deploy
docker exec cadre-dev-postgres-1 pg_dump -U cadre -d cadre_baseline_test \
  --schema-only --no-owner --no-privileges --no-comments -T _prisma_migrations \
  | python packages/api/migrations/testdata/normalize.py > prisma-reference.sql
```

Taken 2026-08-16 against Postgres 17.10, at relay migration `20260815210000_registry_share_by_user`.

## Why the normaliser exists

`pg_dump` 17 writes a `\restrict <random-token>` line and a version banner, so two dumps of
one database are not byte-equal. `normalize.py` strips those four lines, right-strips
trailing whitespace, collapses blank runs, and writes **LF to a binary stdout** — on Windows
Python's text stdout would emit CRLF and make every line differ. Determinism was verified by
dumping twice and comparing: byte-identical.

`.gitattributes` pins `*.sql` here to `eol=lf` for the same reason.

## How it is used

The drift check applies this file to one throwaway database and the goose baseline to
another, then compares the two catalogs — not the two SQL texts, which differ in ways that
do not matter (statement order, `ALTER TABLE ADD CONSTRAINT` versus inline). Differences that
are intended carry an entry in the allow-list beside the test; anything else fails.

Three differences are intended, per §2.4 of the spec:

| Object | Why it is gone |
|---|---|
| `AuthorizationFloor` | TypeScript-only. Go reads `authorization_epoch` directly (`internal/auth/floor.go:23`); it never accumulated a floor from the outbox stream. |
| `LifecycleOutboxCursor` | TypeScript-only, same reason — it is the consumer's cursor, and Go is not that consumer. |
| `Invite` | Backs `POST /invites`, which has been a permanent `410 Gone` tombstone since before this migration (`packages/relay/src/app.ts:1478`). The route survives; the table does not. |
