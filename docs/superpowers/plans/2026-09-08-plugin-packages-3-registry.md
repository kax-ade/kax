# Plugin Packages — Plan 3: the registry, the catalog, and namespaced ids

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One official registry a person can browse from the Plugin Store and install from; `cadre plugin publish` puts an archive in it; the six built-ins take their namespaced ids with a one-time migration.

**Architecture:** Spec `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` §4 (the whole section), §3.5 (the Catalog list, Update check, Registry URL setting), §1.3 (ids and the migration). Plan 1 built the package roster and loader; plan 2 built install-from-file/URL and `cadre plugin pack|install|list`. This plan adds the third install source (`registry`), the Go service that serves it, and the id rename that namespaces make necessary.

**Tech Stack:** Go 1.2x in `services/api` (a third `cmd/` binary in the same module — `internal/` packages cannot be imported from another module, the reason `cmd/cadre-relay/main.go:25-28` records), goose migrations embedded per-service, `santhosh-tekuri/jsonschema/v6` for manifest validation, the relay's `S3ArchiveStorage` presigner against MinIO, Postgres schema `registry`; TypeScript in the client for the catalog; Rust for `cadre plugin publish` and the daemon's `registry` install source; docker-compose + Caddy + `services-image.yml` for the deploy.

**Working rules:** as plans 1 and 2. Additionally: **Go DB tests skip silently without `DATABASE_URL`** — `go test ./...` prints `ok` while proving nothing, which has already cost one bad merge, so every task that touches SQL states the `DATABASE_URL` it ran under and asserts a row count that a skipped test could not have produced. `go test -race` cannot run on this machine (no gcc); say so rather than claiming a clean race run.

**Amendments this plan inherits (binding):**
- `icon` on a manifest is `{ glyph, tone }` (upstream #645's client-bundled art); a package's icon *file* is the daemon-discovered `MachinePluginState.iconFile`. So spec §3.5's "each built-in ships its glyph as `icon.svg`; the per-id glyph table is deleted" is **superseded**: the glyph table stays, the package file is the third-party path. The registry stores and serves a package's icon file (`GET /plugins/{id}/icon`) for catalog rows, whose plugins the client has never seen and can have no glyph for; a catalog row with neither falls back to the contribution kind.
- The Store's **Install/Uninstall already mean the app-wide `installedPlugins` layer**; package verbs are named apart (plan 2: *Add from file…*, *Add from URL…*, *Delete package*). A catalog row's button is ***Get*** — it downloads, installs on the machine, and records the app layer — never "Install".
- `MachinePluginBroken.directory` and `machine.plugins.uninstall`'s `directory` are root-relative (plan 2).
- Publisher-namespaced ids arrive here; the `PluginId` regex already admits both forms (plan 1), so no schema change is needed to *accept* them — Task 12 is about renaming the built-ins and migrating state, not about grammar.

---

## File structure

**New (Go)**
- `services/api/cmd/cadre-registry/main.go` — boot: config, `db.Open` + `MigrateFS`, `auth.NewRemoteKeySet`/`NewVerifier`/`NewLifecycleFloor`, `ratelimit.New`, `relay.NewS3ArchiveStorage`, `/health`, HTTP server, graceful shutdown. Modelled line-for-line on `cmd/cadre-relay/main.go` (config at 60-140, `openDatabases` at 541-650, key set at 823).
- `services/api/migrations/registry/00001_registry_baseline.sql` + `embed.go` — the four tables of spec §4.2 in schema-unqualified DDL (the pool's `search_path` is the owned schema; see `internal/db/migrate.go:66-80`).
- `services/api/internal/registry/` — the service proper, one file per concern:
  - `config.go` — env parsing (`CADRE_REGISTRY_DB_SCHEMA` with no default and `schema.Validate`d, `S3_REGISTRY_BUCKET`, `CADRE_REGISTRY_ADDR`, the api base URL and audience)
  - `store.go` (+ `store_test.go`) — every SQL query, one method each, `pgx` against the writer pool
  - `publish.go` (+ `publish_test.go`) — archive unpack in memory, manifest validation, immutability, asset+icon storage
  - `manifest_schema.go` + `manifest.schema.json` (embedded copy) + `manifest_schema_test.go` — the freshness test holding the copy equal to `packages/protocol/schema/generated/protocol.schema.json`
  - `routes.go` (+ `routes_test.go`) — the ten routes of spec §4.3, `http.ServeMux` patterns
  - `auth.go` (+ `auth_test.go`) — bearer → user, publisher ownership, `public."User"."isAdmin"`
  - `catalog.go` (+ `catalog_test.go`) — search, cursor pagination, latest-non-yanked-per-plugin
- `services/api/internal/db/migratefs.go` (+ test) — `MigrateFS(ctx, fs.FS, tableName)`; `Migrate` keeps its meaning for `cadre-api`
- `deploy/cadre-registry.Dockerfile`

**New (client)**
- `packages/client/src/plugins/registryClient.ts` (+ test) — `searchCatalog`, `readCatalogEntry`, `readCatalogVersion`, `catalogIconUrl`; `fetch` with an abort signal, a 10 s timeout and a typed refusal
- `packages/client/src/plugins/pluginUpdates.ts` (+ test) — pure: given installed roster entries, catalog entries and a daemon version, which have a compatible newer version
- `packages/client/src/components/workspacePages/PluginCatalogList.tsx` (+ test)
- `packages/client/e2e/plugin-catalog.spec.ts`, scenarios for a stubbed catalog

**New (Rust)**
- `crates/cadre-cli/src/verbs/plugin_publish.rs` (+ tests)

**Modified**
- `packages/protocol/src/plugins.ts` — `DEFAULT_REGISTRY_URL`, `PluginCatalogEntry`/`PluginCatalogVersion` (the registry's JSON, so the client and the Go tests share one shape), `PluginPublisher`
- `packages/client/src/settings/*` + Settings › Connection — the Registry URL field
- `packages/client/src/components/workspacePages/PluginStorePage.tsx` — the Catalog list, *Get*, *Update*, the nav badge
- `crates/cadred/src/plugins/install.rs` — the `registry` source: resolve version → download → the same verify/unpack/publish path plan 2 built
- `crates/cadre-cli/src/{cli.rs,verbs/mod.rs}`
- `plugins/*/manifest.json` (six ids), `plugins/*/contract.ts`, the client's contract constants, `crates/cadred/src/plugins/mod.rs` (`migrate_plugin_ids`), `crates/cadred/src/paths.rs`
- `docker-compose.yml`, `docker-compose.dev.yml`, `deploy/Caddyfile`, `.github/workflows/services-image.yml`, the MinIO provisioning entrypoint
- The spec (§3.5 icon amendment, §1.3 outcome)

---

## Phase A — the Go service

### Task 1: `db.MigrateFS`, and the registry's migration set

**Files:** create `services/api/internal/db/migratefs.go`, `migratefs_test.go`, `services/api/migrations/registry/00001_registry_baseline.sql`, `services/api/migrations/registry/embed.go`; modify `internal/db/migrate.go` (extract the shared body).

- [ ] Test first (`migratefs_test.go`, `dbtest` harness): `MigrateFS` against a throwaway schema with a two-file `fs.FS` built by `fstest.MapFS` applies both and records them under the goose table name it was given; a second call is a no-op; the "goose creates nothing in public" fence still holds for the registry set (the property `migrate_test.go` states for 00001-00002 — assert `public` gained no table). State the `DATABASE_URL` you ran under and fail the test when it is unset rather than skipping — this is new SQL, and a silent skip here is the failure mode the working rules name.
- [ ] Implement: pull `migrate`'s body into `func (d *DB) migrateFS(ctx, set fs.FS, table string, upTo int64) error`, keeping the `gooseMu` discipline **and its comment** (goose's configuration is process-global; the mutex is held across the setters and the call that reads them). `Migrate` becomes `d.migrateFS(ctx, migrations.FS, GooseTableName, migrateAll)`. Export `MigrateFS(ctx, set fs.FS, table string)`. `MigrationVersion` takes the same treatment or gains a `MigrationVersionFS` — whichever keeps one code path.
- [ ] The baseline SQL: the four tables of spec §4.2 verbatim, unqualified, plus the indexes the routes need — `plugin(publisher_name)`, `plugin_version(plugin_id, published_at desc)`, and a text-search index for `?q=` (`gin` on `to_tsvector('simple', display_name || ' ' || coalesce(description,''))`, or a `pg_trgm` index if the module is available; pick one and say which in the migration's comment). `-- +goose Up` / `Down` as the existing files do. `embed.go` mirrors `migrations/embed.go`'s comment about why the files sit outside `internal/`.
- [ ] `cd services/api && go build ./... && go vet ./... && go test ./internal/db/...` with `DATABASE_URL` exported. Commit: `feat(relay): migrate a schema from a caller's own migration set`.

### Task 2: the registry's config and boot

**Files:** create `services/api/internal/registry/config.go` (+ test), `services/api/cmd/cadre-registry/main.go`.

- [ ] Test first: config parsing refuses an empty `CADRE_REGISTRY_DB_SCHEMA` (no default — the relay's discipline), refuses a schema `schema.Validate` rejects, refuses an empty `S3_REGISTRY_BUCKET`, defaults the address to `:8792`, and reports the redacted database URL in its `String()` (never the password — copy `redactError`'s reasoning).
- [ ] `main.go`: the relay's boot sequence with the registry's pieces — parse config; `db.Open` for the api schema (to read `public."User"` and the lifecycle floor) and for the registry schema; `MigrateFS(registryMigrations.FS, "goose_db_version_registry")`; `auth.NewRemoteKeySet` + `auth.NewVerifier` + `auth.NewLifecycleFloor` exactly as `cmd/cadre-relay/main.go:108,823,639` do; `ratelimit.New`; `relay.NewS3ArchiveStorage`; mount `registry.Routes(...)`; `/health` reporting database and object store (a `HeadBucket`-equivalent or a presign round-trip — say which and why); `signal.NotifyContext` shutdown. One startup log line naming the schema and the applied migration version, as the relay's does.
- [ ] `go build ./cmd/cadre-registry && go vet ./...`. A boot smoke test if the relay has one to copy; otherwise say there is none. Commit: `feat(relay): a registry service that migrates and serves nothing yet`.

### Task 3: the store — every query behind one type

**Files:** create `services/api/internal/registry/store.go`, `store_test.go`.

- [ ] Tests first (real Postgres via `dbtest`, `DATABASE_URL` required, not skipped): `ClaimPublisher` inserts and returns `ErrPublisherTaken` on a duplicate (case-insensitively — `"Cadre"` must not sit beside `"cadre"`; enforce with a unique index on `lower(name)` in the migration and add it there if Task 1 missed it); `PublishersOf` lists a user's names; `UpsertPlugin`; `InsertVersion` returns `ErrVersionExists` for a `(plugin, version)` that already has an asset for that platform; `LatestVersions` returns the newest non-yanked version per plugin **ordered by semver, not by `published_at`** (publish 1.0.10 before 1.0.9 and assert 1.0.10 wins — the test that catches lexical ordering); `Search` matches name and description, excludes unpublished plugins and yanked-only plugins, and paginates by an opaque cursor that is stable across an insert (assert no row is seen twice); `Yank` and `Unpublish` set their timestamps and leave assets in place; `IsAdmin` reads `public."User"."isAdmin"`.
- [ ] Implement with `pgx` named queries, one method per test, `context` on every call. Semver ordering in SQL is the one real decision: store a sortable key alongside the text (`version_sort text` written by the service from a normalized version, or three integer columns + a prerelease tail), because Postgres cannot order semver and comparing in Go means fetching every version. Add the column in Task 1's migration and say in its comment why the text column alone is not enough.
- [ ] `go test ./internal/registry/... -run Store` with `DATABASE_URL`; report the pass line and the row counts. Commit: `feat(relay): the registry's tables behind one store`.

### Task 4: manifest validation against the emitted schema

**Files:** create `services/api/internal/registry/manifest_schema.go`, `manifest.schema.json`, `manifest_schema_test.go`.

- [ ] Test first: the embedded copy is **byte-identical** to `packages/protocol/schema/generated/protocol.schema.json` (read the artifact by relative path from the test — the same freshness discipline `packages/protocol/go` uses; if that package already has a helper for locating the artifact, use it rather than a second `../../..` chain). A second test compiles the `PluginManifest` definition with `santhosh-tekuri/jsonschema/v6` and accepts a real bundled manifest, then refuses: a missing `id`, a bad `version`, an unknown `runtime`, an entry that is not `frame/*.html`.
- [ ] Implement `ValidateManifest(raw []byte) error` returning a message naming the first failing path (a publisher needs to know *which* field). Commit: `feat(relay): validate a published manifest against the emitted schema`.

### Task 5: publish — unpack, validate, store

**Files:** create `services/api/internal/registry/publish.go`, `publish_test.go`.

- [ ] Tests first, with an in-memory object store fake (an interface `objectStore { PresignPut(string) (string, error); Put(ctx, key string, body []byte, contentType string) error; PresignGet(string) (string, error); DeleteObject(ctx, key string) error }` that `S3ArchiveStorage` satisfies via a thin adapter that PUTs to the presigned URL): a valid `.tgz` publishes, storing `plugins/<id>/<version>/<platform>.tgz` and the icon beside it, with the sha256 and size recorded; the same for `.zip`; each of these is refused **and stores nothing** (assert the fake is empty and no row was written): an archive over 256 MiB; a `..`, absolute or symlink entry; a manifest failing Task 4; `manifest.id != {id}`; `manifest.version != {version}`; an entry/style/service/icon named but absent from the archive; a second publish of the same (id, version, platform) → `409`. A publish whose object store PUT fails leaves no row (order: store the bytes, then the row; and delete the object if the row insert fails — test both directions).
- [ ] Implement. Read the body with `http.MaxBytesReader`; unpack with `archive/tar`+`compress/gzip` or `archive/zip` into memory with a total-bytes cap; the traversal/symlink refusals are the Go twin of plan 2's `unpack.rs` — put them in one helper with their own tests so the two languages' refusals can be compared.
- [ ] Commit: `feat(relay): publish validates an archive before it stores anything`.

### Task 6: the ten routes

**Files:** create `services/api/internal/registry/routes.go`, `auth.go`, `catalog.go` (+ tests).

- [ ] Tests first, `httptest` over the real store (`DATABASE_URL`) and the fake object store, one case per row of spec §4.3 plus these refusals: an anonymous caller on any `POST`/`PUT`/`DELETE` → `401`; a user publishing under someone else's publisher → the **byte-identical** refusal that "no such plugin" returns (assert the two response bodies and statuses are equal — the discipline `internal/server/org_test.go:26-45` explains); an admin yanking someone else's version → allowed; a yanked version absent from search and from the plugin's version list but still downloadable by exact version (existing installs untouched); `?platform=` defaulting to `any`; `/icon` → `302` and `404` when none; rate limiting engaged on publish. Assert the `Cache-Control` on the anonymous GETs.
- [ ] Implement with `http.ServeMux` patterns (Go 1.22 method+wildcard patterns), one handler per route, every handler ≤ 40 lines with the work in `store.go`/`publish.go`. JSON shapes must match the Zod types Task 7 adds — write the Go structs with explicit `json:` tags and add a test that unmarshals a golden file that Task 7's test also reads.
- [ ] `go test ./internal/registry/...` and `go build ./...`; report the counts. Commit: `feat(relay): the registry's ten routes`.

## Phase B — the client

### Task 7: protocol types and the registry client

**Files:** `packages/protocol/src/plugins.ts` (+ test), regenerate; create `packages/client/src/plugins/registryClient.ts` (+ test).

- [ ] Protocol: `DEFAULT_REGISTRY_URL` (the official URL; the dev stack's `http://localhost:8792` is a *setting*, not the default), `PluginPublisher`, `PluginCatalogEntry { id, publisher, displayName, description?, iconUrl?, latest: { version, engines, publishedAt } }`, `PluginCatalogVersion { manifest, assets: [{ platform, sha256, sizeBytes, url }] }`, `PluginCatalogPage { entries, nextCursor? }`. A golden fixture shared with Task 6's Go test. Regenerate artifacts (`generate`, `build`, `cargo run -p cadre-protocol --bin generate`) and update the census.
- [ ] `registryClient.ts`: `createRegistryClient(baseUrl, { fetch, timeoutMs = 10_000 })` with the four reads, parsing every response through the Zod types (a registry is a *remote* service — an unvalidated shape reaching the page is the bug this prevents), an `AbortController` timeout, and a typed `RegistryError { kind: "offline" | "refused" | "malformed", status?, message }`. Tests: each read against a stubbed `fetch`; a 500, a timeout, and a body that fails the schema each surface the right `kind`; the base URL is joined without ever producing `//registry`.
- [ ] Commit: `feat(protocol): the registry's catalog shapes, validated where they land`.

### Task 8: the Registry URL setting

**Files:** the settings module + Settings › Connection page (+ tests), i18n.

- [ ] Test first: the field defaults to `DEFAULT_REGISTRY_URL`, persists into the `~/.cadre/gui` config document through the existing `ConfigStore` seam (**never a new localStorage key** — the config-storage policy), refuses a non-http(s) value inline, and trims. One registry at a time (no list).
- [ ] Implement beside the other Connection fields, following whatever that page's existing field pattern is. Commit: `feat(desktop): a registry URL in Settings › Connection`.

### Task 9: the catalog list, *Get*, and the update check

**Files:** create `PluginCatalogList.tsx` (+ test), `pluginUpdates.ts` (+ test); modify `PluginStorePage.tsx` (+ test), the workspace nav badge, i18n both catalogs; scenarios.

- [ ] `pluginUpdates.ts` first (pure, so it is the cheap place to be exact): `updatesFor(installed, catalog, daemonVersion)` returns one entry per installed `registry`-sourced plugin that has a newer version whose `engines.cadre` admits `daemonVersion`. Tests: a newer version that fails `engines` is not an update; a prerelease is not an update unless the installed version is one; a bundled or sideloaded plugin is never an update (the catalog does not own it); equal versions are not an update; `1.0.10 > 1.0.9`.
- [ ] `PluginCatalogList.tsx`: rows with icon (`catalogIconUrl` → the registry's `/icon`, with the kind fallback), name, publisher, description, latest compatible version, and ***Get*** → the plan-2 confirmation dialog (now with name, publisher, version, sha256) → `installMachinePlugin(machineId, { kind: "registry", registry, pluginId, version })` → on success record the app layer. Search box drives `?q=`; an offline/refused registry renders one quiet line ("The registry could not be reached"), never a thrown error, and the Installed list keeps working — test that.
- [ ] `PluginStorePage.tsx`: the Catalog list under the Installed one; **Update** on an installed row when `updatesFor` says so, running the same `registry` install; the workspace nav's Plugins entry shows the update count. The check runs when the Store opens and at most once a day while it stays open (a timestamp in the config document, not a timer that fires on remount — test that a second open within the day does not refetch). Nothing installs on its own.
- [ ] Tests + a scenario with a stubbed catalog (`plugin-store-catalog`, `plugin-store-catalog-offline`, `plugin-store-update`), e2e `plugin-catalog.spec.ts` over the scenarios. Commit: `feat(desktop): browse the registry and update from it in the Plugin Store`.

### Task 10: the daemon's `registry` install source

**Files:** `crates/cadred/src/plugins/install.rs` (+ tests).

- [ ] Tests first: a `registry` source resolves `GET {registry}/registry/v1/plugins/{id}/versions/{version}` over a fake HTTP seam, picks the asset for this platform (falling back to `any`), downloads it, verifies the **sha256 from the registry response** and refuses a mismatch (assert nothing is published), then lands exactly as plan 2's path does with `source: "registry"`, the registry URL and the sha256 recorded; a 404 refuses by name; a registry that answers a manifest whose id/version disagree with the request refuses (the client is not the only thing that can be wrong).
- [ ] Implement over plan 2's `InstallDeps.downloader`, replacing plan 2's "registry installs arrive with the catalog" refusal. Commit: `feat(cadred): install a plugin package from the registry`.

## Phase C — publishing and ids

### Task 11: `cadre plugin publish`

**Files:** create `crates/cadre-cli/src/verbs/plugin_publish.rs` (+ tests); modify `cli.rs`, `verbs/mod.rs`.

- [ ] Tests first over a fake HTTP seam: `publish <archive> --platform any` resolves the account with `resolve_account`, mints a bearer with `RelayRest::authenticate`, `PUT`s to `{registry}/registry/v1/plugins/{id}/versions/{version}?platform=any` with the right content type, and prints the download URL and sha256; a `409` prints "that version is already published; publish a new version" and exits non-zero; a `401` prints the sign-in hint; the id and version come from the archive's own manifest (read it, do not ask the user to repeat it) and a mismatch with `--platform`'s vocabulary is refused locally.
- [ ] Commit: `feat(cli): publish a plugin package to the registry`.

### Task 12: namespaced ids and the one-time migration

**Files:** `plugins/*/manifest.json` (six), each plugin's `contract.ts`, the client's contract constants, `crates/cadred/src/plugins/mod.rs`, `paths.rs`, the scenarios and fixtures that name ids, the e2e specs that select by id.

- [ ] Test first, in `mod.rs` beside `migrate_pixel_studio`: `migrate_plugin_ids` renames the enabled set in `plugins.json`, `<state_dir>/<old>.json` → `<new>.json` and `<old>.secrets.json` likewise, runs **once** (a second call is a no-op and does not resurrect a file the user deleted), leaves a pre-existing new-name file untouched and the old one in place beside it, and touches nothing under `.dsh/` (those directories are keyed by name, not id — assert one exists before and after). The app-wide `installedPlugins` set lives in the *client's* config document, so it needs its own migration on the client side — test that a stored old id is read as the new one exactly once and rewritten.
- [ ] Rename the six: `cadre.asset-studio`, `cadre.3d-previewer`, `cadre.ui-studio`, `cadre.godot-play`, `cadre.desktop-pet`, `cadre.zero-theme`. Contribution ids keep their local suffix (`cadre.asset-studio.editor`). `gear-zero-sync` — decide and record: it is a built-in too, so it becomes `cadre.gear-zero-sync` unless it is meant to be third-party, and this plan renames it with the rest.
- [ ] Grep for every literal old id across `packages/`, `crates/`, `plugins/`, `docs/` and the e2e specs; the client's contract constants and the frame documents' own ids must move together, and `plugin-frames.json`'s keys with them.
- [ ] `cargo test -p cadred`, `pnpm --filter @cadre/client test`, the plugin e2e specs, and the real-daemon specs (which name ids through the roster). Commit: `feat(cadred): the built-ins take their namespaced ids`.

## Phase D — deploy

### Task 13: compose, Caddy, MinIO, CI

**Files:** `docker-compose.yml`, `docker-compose.dev.yml`, `deploy/Caddyfile`, `deploy/cadre-registry.Dockerfile`, the MinIO provisioning entrypoint, `.github/workflows/services-image.yml`.

- [ ] `deploy/cadre-registry.Dockerfile`: the relay's with the binary name changed. Compose: the service on `:8792`, depending on postgres, cadre-api and minio all `service_healthy`, with `CADRE_REGISTRY_DB_SCHEMA`, `S3_REGISTRY_BUCKET=cadre-plugins`, the api base URL and the S3 credentials; a healthcheck on `/health`. The dev stack keeps the project name pinned (`name: cadre-dev`) — do not add a second one.
- [ ] MinIO entrypoint: create `cadre-plugins` beside `cadre-archives`.
- [ ] Caddy: `@registry path /registry/v1 /registry/v1/*` → `cadre-registry:8792`; add the name to the `NO_PROXY` lists (a missing entry sends container-to-container traffic through the proxy, which is the failure that reads as the registry being down).
- [ ] `services-image.yml`: a fourth build step and a health probe mirroring the existing three.
- [ ] Bring the dev stack up and prove the route end to end from the host: claim a publisher, `cadre plugin pack` a fixture, `cadre plugin publish` it, `GET /registry/v1/plugins?q=`, and install it into a daemon by `registry` source. Paste the commands and their output into the commit body — this is the only test that covers Caddy and compose. Commit: `build(relay): deploy the registry beside the relay`.

### Task 14: spec amendments, review gate, PR (held unmerged)

- [ ] Spec: §3.5's icon paragraph replaced by the `{glyph, tone}` + `iconFile` reconciliation; §1.3 marked done with the id list as shipped; §4 amended wherever the build diverged (say where, do not quietly diverge).
- [ ] Every suite: `cd services/api && go test ./...` **with `DATABASE_URL` exported** (and say so — an unset one silently skips every DB test), `go build ./... && go vet ./...`; `cd crates && cargo test --workspace --locked --no-fail-fast` (`CADRE_LIVE_RELAY=skip`, the two Windows `gear_zero_sync` mode tests known-red); `pnpm test`; `pnpm --filter @cadre/client test:e2e` on your own vite port.
- [ ] Own review pass, then one independent pass from the other harness (Codex CLI, diff piped in chunks — it cannot reach the filesystem on this machine) or a fresh session of this one; triage every finding as confirmed / rejected-with-reason / needs-a-decision; fix and re-verify.
- [ ] Push; `gh pr create` with the review route, the known non-green list, and **"Held unmerged at the author's request."** Do not merge.

## Self-review against the spec (plan 3 scope)
- §4.1 shape, port, schema, own migration set, api-token verification, rate limit, health, S3 bucket and key layout, presign-and-send writes, `302` downloads — Tasks 1, 2, 5, 6, 13.
- §4.2 four tables, publisher-as-prefix, `isAdmin` — Tasks 1, 3.
- §4.3 all ten routes, publish validation, immutability, byte-identical refusals — Tasks 4, 5, 6.
- §4.4 `publish` — Task 11; `pack`/`install`/`list` — plan 2; the `registry` install source `install` needs — Task 10.
- §3.5 Catalog list, *Get*, confirmation dialog reuse, Update check + nav badge, icons, Registry URL setting — Tasks 7, 8, 9.
- §1.3 ids and the one-time migration, `.dsh/` untouched — Task 12.
- Deploy (§4.1's compose/Caddy/CI sentences) — Task 13.
- **Not in this plan, on purpose:** the permission model (deferred by the user for this release — every listed permission is granted), publishing to any public registry (internal use only), and daemon↔daemon or multi-registry support.
