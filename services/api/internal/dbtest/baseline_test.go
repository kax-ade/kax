package dbtest

// The drift check for the goose baseline: does `migrations/00003_public_baseline.sql` build the
// schema Prisma built?
//
// # Why this exists at all
//
// `services/api/migrations/` is taking schema ownership of `public` from the relay's 23 Prisma
// migrations (spec 2026-08-16-delete-the-typescript-relay §8). Collapsing 23 incremental
// migrations into one baseline is a rewrite, and the failure mode of a rewrite is silent: a
// `NOT NULL` that became nullable, a `timestamp(3)` that widened to `timestamp`, a unique index
// that is merely an index. Each of those compiles, passes most tests, and raises 23502 / 23505 /
// a millisecond of drift in production.
//
// A deleted `realschema.go` closed the same gap by rebuilding the test database from Prisma
// itself. That works only while Prisma exists, and step 10 of the spec deletes it.
// `migrations/testdata/prisma-reference.sql` is the same guarantee made durable -- a frozen dump
// that outlives the tool -- and this file is what reads it.
//
// # Catalogs, not text
//
// The two SQL texts differ in ways that mean nothing: pg_dump emits every constraint as a
// separate `ALTER TABLE ... ADD CONSTRAINT` while a hand-written baseline declares primary keys
// inline, and statement order differs throughout. So the comparison applies both to a throwaway
// database and asks Postgres what it ended up with -- `information_schema.columns`, `pg_indexes`,
// `pg_constraint`, `pg_extension`. Two schemas are equal here when Postgres describes them
// identically, which is the only definition that matters to a query.
//
// # The allow-list is three tables, and nothing else
//
// Any difference outside `intentionallyDropped` fails. That is the whole value: an unexplained
// difference is indistinguishable from a transcription bug, so widening this list is a decision
// that has to be argued in a diff rather than a knob to turn when the test goes red.

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/pressly/goose/v3"

	"github.com/AlayaGear/gear-cadre/services/api/migrations"
)

// intentionallyDropped names every table the baseline deliberately does **not** create, and why.
//
// Three, all of them from §2.4 of the spec, and each is dead code rather than a simplification:
// dropping a table that anything reads is data loss, so the bar for an entry here is that no Go
// code path can reach it.
//
// A table listed here may be absent from the baseline; its columns, indexes and constraints may
// be absent with it. Nothing else may differ in either direction -- in particular a table here
// that the baseline *does* create is a failure too, because then the list is lying about what
// the migration does.
var intentionallyDropped = map[string]string{
	// TypeScript-only. Go reads its own `authorization_epoch` table in the `api` schema
	// (internal/auth/floor.go:23) and never accumulated a floor from the outbox stream, so no
	// Go query names this table.
	"AuthorizationFloor": "TypeScript-only; Go reads api.authorization_epoch instead " +
		"(internal/auth/floor.go:23)",
	// The consumer cursor for the TypeScript lifecycle-outbox reader. Go is not that consumer:
	// it has its own cursor in the `api` schema, written by migration 00002.
	"LifecycleOutboxCursor": "TypeScript-only consumer cursor; Go is not that consumer",
	// Backs `POST /invites`, which has been a permanent 410 tombstone since before the port
	// (packages/relay/src/app.ts:1478). The route survives so old clients get the documented
	// status; the table has nothing to store. Its one foreign key -- Invite_createdByUserId_fkey
	// -> User -- goes with it, which is why the baseline has 23 foreign keys and not 24.
	"Invite": "backs POST /invites, a permanent 410 tombstone (packages/relay/src/app.ts:1478)",
}

// addedAfterBaseline is intentionallyDropped's mirror: tables the migrations create that the
// frozen Prisma dump has never heard of.
//
// The list exists because this test is named for the baseline and actually compares the
// migration **head** -- gooseBaselineDatabase calls migrateToHead. That was invisible while
// every migration after 00003 either worked in the `api` schema (00002's outbox cursor) or
// dropped something outside `public` (00004's writer generation), because the catalog it reads
// is `public` only. The first migration to add a `public` table makes it visible.
//
// Keeping the check and listing the exception, rather than pinning the comparison to 00003:
// the reference is what the relay's Prisma schema built, and the useful question this test
// answers is "does this database still contain that, unmodified". A new table is allowed to be
// new. A *column* appearing on `User`, or an index quietly changing shape, is the drift worth
// failing on, and narrowing the comparison to one migration would stop catching it.
//
// A table here that the migrations do **not** create is a failure too, for intentionallyDropped's
// reason: then the list is lying.
var addedAfterBaseline = map[string]string{
	"ClerkIdentity": "migration 00023; stable Clerk issuer and subject bindings",
	// Migration 00005. Makes an altcha proof of work single-use; nothing in the relay's Prisma
	// schema corresponds to it because the proof of work did not exist there.
	"AltchaSolution": "migration 00005; single-use record for the register proof of work",
	// Migration 00020 (#880). The address-reclaim link; the relay had no reclaim flow.
	"EmailReclaim": "migration 00020; single-use address-reclaim links (#880)",
	// Migration 00007. The per-machine role grid. Prisma had no equivalent because the
	// workspace-role -> machine-permission mapping was hardcoded in `toDaemonShareRole`; this
	// table is that mapping made per-machine and owner-controlled.
	"MachineRolePolicy": "migration 00007; per-machine permission for each workspace role",
	// Migration 00009. The durable @-mention index. Prisma had no equivalent because @-mentions did
	// not exist there; it holds counts and no message text, the content staying in the end-to-end
	// encrypted event log.
	"Mention": "migration 00009; who is owed an answer to an @-mention, and in which conversation",
	// Migration 00013. Several independent wraps of one unchanged root key, replacing the single
	// `User."recoveryCodeWrap"` column -- which is deliberately still there and read through for
	// one release, so this table is additive rather than a move. Prisma had no equivalent because
	// there was exactly one wrap and exactly one passphrase kind.
	"UserRootWrap": "migration 00013; one row per passphrase that can open a user's root key",
	// Migration 00022. One sealed revision of an archive's portable CADRE transcript
	// (`packages/protocol/src/portable-history.ts`), sealed with the same session key as the raw
	// chunks and kept out of `ArchiveChunk` because those rows are the vendor's transcript
	// reassembled by concatenation -- a projection among them would corrupt every reader that
	// predates it. Prisma had no equivalent because the format did not exist.
	"ArchiveProjection": "migration 00022; one sealed revision of an archive's portable CADRE transcript",
	// Migration 00028 (#999 §1). Addressed workspace invitations live in their own table (never a
	// `status` column on `WorkspaceMember`), and public workspace join requests track pending and
	// decided requests including post-denial cooldown timestamps.
	"WorkspaceInvitation":  "migration 00028; addressed workspace invitations (#999 §1)",
	"WorkspaceJoinRequest": "migration 00028; public workspace join requests and denial cooldown history (#999 §1)",
	// Migration 00029 (#999 §2). Multi-use, longer-lived, revocable workspace invite links and
	// per-redemption audit rows, separate from single-use short-TTL `WorkspaceInvite`.
	"WorkspaceInviteLink":           "migration 00029; multi-use workspace invite links (#999 §2)",
	"WorkspaceInviteLinkRedemption": "migration 00029; per-user redemption log for multi-use invite links (#999 §2)",
	// Migration 00030 (#2064). Per-user roaming scope selection memory with lineage concurrency.
	"UserSelectionMemory": "migration 00030; per-user roaming scope selection memory (#2064)",
	// Migration 00031 (#981, #941). Owner-root-signed share-list manifest per machine for private workspaces.
	"MachineShareManifest": "migration 00031; owner-signed share-list manifest per machine (#981, #941)",
	// Migration 00033 (#169). Per-mint and per-delete archive audit log retained after archive deletion.
	"ArchiveAuditEvent": "migration 00033; per-mint and per-delete archive audit trail (#169)",
}

// columnsAddedAfterBaseline is the same list for columns a later migration adds to a table the
// reference already had.
//
// The check this suppresses is a valuable one -- its own message says an invented column is usually
// a mis-spelled one -- so an entry here has to say why the column is not that. Keyed
// `Table.column`.
var columnsAddedAfterBaseline = map[string]string{
	// Migration 00008. The workspace a checkout's project belongs to, denormalised onto the checkout
	// so a unique index can be keyed on `("daemonProjectId", "workspaceId")` -- Postgres cannot build
	// one across the `projectId -> WorkspaceProject` join. It cannot drift from its source: the
	// composite foreign key below makes the pair itself what Postgres checks.
	"ProjectCheckout.workspaceId": "migration 00008; the workspace this checkout's project is in, " +
		"so the uniqueness of a folder can be scoped to one workspace",
	// Migration 00010, all three. A profile picture: the bytes, the `Content-Type` to serve them
	// under, and the content-addressed version token that rides on every `PresenceViewer` and makes
	// `GET /users/{id}/avatar` immutably cacheable. Nullable together -- see the migration's
	// all-or-none constraint below -- so every pre-existing row reads as "no picture" without a
	// backfill.
	// Migration 00014, both. The account root's signature over this device's key, so "whose device
	// is this" stops being a question only the relay answers. Nullable together and with no
	// backfill possible: only a device holding the account root can sign one, and the server does
	// not hold it -- so absent means uncertified rather than invalid.
	"Device.cert":             "migration 00014; the canonical body the account root signed over this device key",
	"Device.certSig":          "migration 00014; the detached signature over that body",
	"User.avatarData":         "migration 00010; the profile picture bytes",
	"User.avatarMime":         "migration 00010; the Content-Type the picture is served under",
	"User.avatarVersion":      "migration 00010; hex SHA-256 of avatarData, the cache key clients fetch by",
	"User.secureTierChosenAt": "migration 00018; when the user switched to secure tier on purpose, so a password sign-in cannot undo it (#872)",
	// Migration 00011. The sharing switch: whether a machine is on offer to anybody but its owner.
	// Prisma had no equivalent because there was no such question there -- a machine in a workspace
	// was reachable by its members the moment it enrolled, and the only instrument for taking that
	// back was the role grid, which answers "who may do what here" and presupposes the machine is on
	// offer at all. NOT NULL with a `false` default and deliberately no backfill, so every
	// pre-existing row reads as "not shared" and every existing exposure ends on upgrade.
	"Machine.shared": "migration 00011; whether this machine is on offer to anybody but its owner",
	// Migration 00012. A workspace's own name for a machine, layered over the name its daemon
	// advertises. Prisma had no equivalent because a machine's name was fixed at enrolment there --
	// nothing in that relay could rename one. Nullable, and NULL is "follows the daemon", so every
	// pre-existing row reads correctly without a backfill.
	"Machine.nameOverride": "migration 00012; this workspace's own name for the machine, NULL when " +
		"it follows the name the daemon advertises",
	// Migration 00021. Who a workspace trusts with its sessions. NOT NULL with a `trusted` default,
	// which is the backfill: every workspace that predates it becomes a trusted-relay workspace.
	"Workspace.trustMode": "migration 00021; who the workspace trusts with its sessions -- always " +
		"`trusted` until private (zero-trust) mode ships",
	// Migration 00026 (#95). The rotation family a refresh token belongs to, so a detected replay
	// can revoke every live descendant from the same login without touching other sessions.
	"RefreshToken.familyId": "migration 00026; rotation family id for refresh-token replay revocation (#95)",
	// Migration 00028 (#999 §1). Workspace discoverability (`private` | `public`, default `private`)
	// and an optional description shown in settings and public workspace discovery.
	"Workspace.visibility":  "migration 00028; private or public discoverability for a workspace (#999 §1)",
	"Workspace.description": "migration 00028; optional human-readable workspace description (#999 §1)",
	// Migration 00031 (#140). Request origin metadata shown to the approving device before consent.
	"DeviceAuthRequest.requestedFrom": "migration 00031; resolved client address from /auth/device/start for phone approval context (#140)",
	"DeviceAuthRequest.userAgent":     "migration 00031; bounded User-Agent from /auth/device/start for phone approval context (#140)",
	// Migration 00033 (#169). Durable sessions: archive modes (`raw` vs `encrypted`), per-chunk
	// admitting writer fence epoch, encoding marker, SHA-256 digest, and per-workspace archive quota.
	"ArchiveChunk.encoding":       "migration 00033; chunk payload encoding (raw or sealed) bound at registration (#169)",
	"ArchiveChunk.fenceEpoch":     "migration 00033; admitting writer fence epoch verified on chunk confirmation (#169)",
	"ArchiveChunk.sha256":         "migration 00033; hex SHA-256 digest of chunk payload bytes (#169)",
	"Workspace.archiveMode":       "migration 00033; workspace archive storage mode (raw or encrypted) (#169)",
	"Workspace.archiveQuotaBytes": "migration 00033; per-workspace archive byte quota, 0 for unlimited (#169)",
}

// constraintsAddedAfterBaseline is the same list for constraints, and it is the one to be most
// careful with: the message it suppresses says a constraint the reference lacks "refuses rows
// production accepts", which is a real class of outage.
var constraintsAddedAfterBaseline = map[string]string{
	// Migration 00008. Refuses exactly one thing, and it is a thing no correct writer does: a
	// checkout whose denormalised `workspaceId` is not its project's workspace. Every insert derives
	// the value from the project it is filing under (`CreateCheckout`, and `dbtest.SeedCheckout`), so
	// this cannot refuse a row any caller can construct -- it exists so the column cannot rot.
	"ProjectCheckout.ProjectCheckout_projectId_workspaceId_fkey": "migration 00008; makes the " +
		"denormalised workspaceId unable to disagree with its project",
	// Migration 00010, both. Neither can refuse a row any writer here constructs: the route sets
	// the avatar trio together or clears it together, and it caps the body at the same 256 KiB the
	// size check names. They exist so the columns cannot rot -- a half-set avatar is a picture no
	// client can fetch, and an uncapped `bytea` is a 1 GB row waiting for a RAW file.
	"User.User_avatar_all_or_none": "migration 00010; the avatar trio is set together or not at all",
	"User.User_avatarData_size":    "migration 00010; caps a picture at the 256 KiB the route accepts",
	// Migration 00012. Refuses exactly one thing no correct writer does: an empty override. The
	// route already rejects a blank rename and spells the reset as NULL, so this cannot refuse a row
	// any caller can construct -- it exists so the column cannot rot into a machine that renders as
	// a blank row instead of falling back to its default.
	"Machine.Machine_nameOverride_nonempty": "migration 00012; an override is a real name or it is " +
		"NULL, never the empty string",
	// Migration 00031 (#981). Widens 00021's trusted-only constraint to admit private workspaces
	// and forbids combining `trustMode = 'private'` with `visibility = 'public'`.
	"Workspace.Workspace_trustMode_valid":    "migration 00031; trustMode is always trusted or private (#981)",
	"Workspace.Workspace_private_not_public": "migration 00031; private workspaces cannot be public (#981)",
	// Migration 00026 (#95). Refuses an empty familyId, which would otherwise collapse unrelated
	// tokens into one shared family.
	"RefreshToken.RefreshToken_familyId_nonempty": "migration 00026; every refresh token carries a non-empty family id (#95)",
	// Migration 00028 (#999 §1). Constrains Workspace.visibility to `private` or `public`.
	"Workspace.Workspace_visibility_check": "migration 00028; visibility is always private or public (#999 §1)",
	// Migration 00033 (#169). Constrains archive encoding, workspace archive mode, and non-negative quota.
	"ArchiveChunk.ArchiveChunk_encoding_check":    "migration 00033; ArchiveChunk.encoding is always raw or sealed (#169)",
	"Workspace.Workspace_archiveMode_check":       "migration 00033; Workspace.archiveMode is always raw or encrypted (#169)",
	"Workspace.Workspace_archiveQuotaBytes_check": "migration 00033; Workspace.archiveQuotaBytes is non-negative (#169)",
}

// indexesAddedAfterBaseline is addedAfterBaseline's narrower sibling: indexes a later migration
// puts on a table the reference *does* have.
//
// Keyed `Table.indexname`, the way publicCatalog.indexes is. The table allow-list cannot cover
// these -- it excuses every object on a table the reference never had, and `ProjectCheckout` is a
// table the reference has had all along; only the index is new.
//
// The bar for an entry is the same, and it is high: an index the reference does not have is
// normally either a renamed one (in which case the original is reported missing) or a constraint
// invented during the rewrite, and a *unique* one refuses rows production accepts. So each entry
// says which migration adds it and what it enforces, and an index here that no migration creates
// fails too.
var indexesAddedAfterBaseline = map[string]string{
	// Migration 00019 (#880): one account per address whatever its case, and the lookups that
	// compare case-insensitively.
	"User.User_email_lower_key": "migration 00019; one account per email address up to case (#880)",
	"User.User_email_lower_idx": "migration 00019; the case-insensitive email lookups (#880)",
	// Migration 00008, narrowing 00006. Prisma gave `ProjectCheckout` a primary key and two
	// non-unique indexes, so one folder could be filed under two projects; 00006 made the rule an
	// invariant (#368) and 00008 scoped it to a workspace, so one directory can serve two workspaces
	// while still belonging to one project inside each.
	"ProjectCheckout.ProjectCheckout_daemonProjectId_workspaceId_key": "migration 00008; one " +
		"checkout per daemon project per workspace (#368, narrowed)",
	// Exists only so 00008's composite foreign key has a unique key to reference; `id` is already
	// the primary key, so it constrains nothing new.
	"WorkspaceProject.WorkspaceProject_id_workspaceId_key": "migration 00008; the referenced pair " +
		"for ProjectCheckout's composite foreign key",
	// Same shape as the entry above and for the same reason: `Session."id"` is already the primary
	// key, so this unique pair constrains nothing new -- it exists only so 00009's composite foreign
	// key from `Mention` has a unique key to reference, which is what stops a badge outliving the
	// conversation it points at.
	"Session.Session_id_machineId_key": "migration 00009; the referenced pair for Mention's " +
		"composite foreign key",
	// Migration 00024 (#1769): non-unique hot-path indexes for account erasure, suspension, and
	// grant lookups. None constrains data.
	"AuthKey.AuthKey_createdByUserId_idx":            "migration 00024; hot-path index for account erasure and key lookups (#1769)",
	"DeviceAuthRequest.DeviceAuthRequest_userId_idx": "migration 00024; hot-path index for device-auth lookups (#1769)",
	"KeyGrant.KeyGrant_granteeDeviceId_idx":          "migration 00024; hot-path index for grantee device lookups (#1769)",
	"KeyGrant.KeyGrant_granteeUserId_idx":            "migration 00024; hot-path index for grantee user lookups (#1769)",
	"Machine.Machine_ownerUserId_idx":                "migration 00024; hot-path index for owner machine lookups (#1769)",
	"RefreshToken.RefreshToken_deviceId_idx":         "migration 00024; hot-path index for device token revocation (#1769)",
	// Migration 00026 (#95). Partial index over live tokens by family, backing the replay-detection
	// check and family revocation without keeping historically rotated rows in the index.
	"RefreshToken.RefreshToken_familyId_live_idx": "migration 00026; live refresh tokens by family id for replay revocation (#95)",
	// Migration 00027 (#203 §C). Enforces per-workspace `(machineId, path, workspaceId)` uniqueness
	// even when `daemonProjectId` is NULL, with a supporting lookup index for collision checks.
	"ProjectCheckout.ProjectCheckout_machineId_path_workspaceId_idx": "migration 00027; lookup index for (machineId, path, workspaceId) checkout uniqueness (#203)",
	"ProjectCheckout.ProjectCheckout_machineId_path_workspaceId_key": "migration 00027; one checkout per (machineId, path) within a workspace (#203)",
	// Migration 00033 (#169). Partial index over unconfirmed archive chunks for orphan cleanup sweeps.
	"ArchiveChunk.ArchiveChunk_unconfirmed_createdAt_idx": "migration 00033; partial index over unconfirmed archive chunks by createdAt for cleanup sweeps (#169)",
}

// prismaReferencePath is the frozen dump, relative to this package's directory (which is the
// working directory of a Go test).
var prismaReferencePath = filepath.Join("..", "..", "migrations", "testdata", "prisma-reference.sql")

// TestGooseBaselineMatchesThePrismaReference is the check.
//
// Two throwaway databases, one query set each:
//
//	DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre' \
//	  go test -count=1 -run Baseline -v ./internal/dbtest/
//
// It needs no Prisma, no Node and no relay checkout -- only a Postgres this user may
// CREATE DATABASE on. That is the point of freezing the dump.
func TestGooseBaselineMatchesThePrismaReference(t *testing.T) {
	reference := readPublicCatalog(t, prismaReferenceDatabase(t, "baseline_reference"))
	baseline := readPublicCatalog(t, gooseBaselineDatabase(t, "baseline_goose"))

	if len(reference.tables) == 0 {
		t.Fatalf("the reference database has no tables in public; %s did not apply",
			prismaReferencePath)
	}
	if len(baseline.tables) == 0 {
		t.Fatal("the goose baseline created no tables in public. Either " +
			"migrations/00003_public_baseline.sql does not exist yet, or it forgot to qualify its " +
			"identifiers as public.\"Name\" and its tables landed in the api schema instead.")
	}

	compareTables(t, reference, baseline)
	compareOtherObjects(t, reference, baseline)
	compareColumns(t, reference, baseline)
	compareIndexes(t, reference, baseline)
	compareConstraints(t, reference, baseline)
	compareExtensions(t, reference, baseline)

	t.Logf("baseline: %d tables, %d columns, %d indexes, %d constraints in public",
		len(baseline.tables), len(baseline.columns), len(baseline.indexes), len(baseline.constraints))
}

// TestGooseBaselineDownDropsEverythingItCreated exercises the `-- +goose Down` half.
//
// A Down nobody runs is a Down nobody has checked, and this one makes a claim that is easy to get
// wrong and impossible to see by reading: the tables are dropped in reverse dependency order, with
// no `CASCADE` anywhere. A single misplaced name raises 2BP01 ("other objects depend on it"), and
// with `CASCADE` it would instead silently take a foreign key from a table it was not dropping --
// which is why the migration does not use it.
//
// The assertion is that `public` comes back empty *and* that the `api` schema still holds tables:
// the revert stops at version 2, so 00001 and 00002 -- a different schema and a different
// migration -- must be untouched by it.
func TestGooseBaselineDownDropsEverythingItCreated(t *testing.T) {
	dsn := gooseBaselineDatabase(t, "baseline_down")
	migrateDSN := withSearchPath(t, dsn, ownedSchema)

	conn, err := sql.Open("pgx", migrateDSN)
	if err != nil {
		t.Fatalf("cannot open the migrating connection: %v", redact(err, migrateDSN))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// Same process-global goose configuration migrateToHead sets, under the same lock. See
	// migrate.go.
	gooseMu.Lock()
	defer gooseMu.Unlock()

	goose.SetBaseFS(migrations.FS)
	if err := goose.SetDialect("postgres"); err != nil {
		t.Fatalf("goose dialect: %v", err)
	}
	goose.SetTableName(GooseVersionTable)
	goose.SetLogger(goose.NopLogger())
	// Down **to version 2**, not one step. 00003 stopped being the newest migration when 00004
	// dropped the writer-generation table, so a single step now reverts 00004 -- recreating a
	// table in `api` and leaving all 23 of `public` standing, which is what this test was
	// measured failing with. DownTo names the boundary instead of counting from the end, so a
	// migration added after 00004 cannot silently change what is being reverted here.
	//
	// It also keeps the second half of the assertion honest: the `api` schema must survive, and
	// at version 2 both 00001 and 00002 are still applied.
	if err := goose.DownToContext(ctx, conn, ".", 2); err != nil {
		t.Fatalf("reverting the baseline: %v\nA 2BP01 here is the drop order: a table was dropped "+
			"while something still referenced it.", redact(err, migrateDSN))
	}

	// The database was created empty, so "public is empty" is exactly its pre-Up state. Every
	// object class the comparison knows about is checked, not just tables: a Down that dropped the
	// tables and left a sequence or a type behind would otherwise pass.
	after := readPublicCatalog(t, dsn)
	if len(after.tables) > 0 {
		t.Errorf("public still holds %d tables after the baseline's Down: %v",
			len(after.tables), sortedKeys(after.tables))
	}
	if len(after.others) > 0 {
		t.Errorf("public still holds non-table relations after the baseline's Down: %v",
			sortedKeys(after.others))
	}
	if len(after.types) > 0 {
		t.Errorf("public still holds types after the baseline's Down: %v", sortedKeys(after.types))
	}
	if len(after.indexes) > 0 {
		t.Errorf("public still holds indexes after the baseline's Down: %v",
			sortedKeys(after.indexes))
	}
	if len(after.extensions) > 0 {
		t.Errorf("public still holds extensions after the baseline's Down: %v",
			sortedKeys(after.extensions))
	}

	// Migrations 00001 and 00002 are a different schema and a different migration; Down must not
	// have touched them.
	var survivors int
	if err := conn.QueryRowContext(ctx,
		`SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		  WHERE n.nspname = $1 AND c.relkind = 'r'`, ownedSchema).Scan(&survivors); err != nil {
		t.Fatalf("counting tables in %q: %v", ownedSchema, redact(err, migrateDSN))
	}
	if survivors == 0 {
		t.Errorf("the %q schema is empty after reverting the baseline. The revert stops at "+
			"version 2; it must not reach what 00001 and 00002 created.", ownedSchema)
	}
}

// --- the four comparisons -----------------------------------------------------------------------

func compareTables(t *testing.T, reference, baseline publicCatalog) {
	t.Helper()

	for _, table := range sortedKeys(reference.tables) {
		if _, ok := baseline.tables[table]; ok {
			continue
		}
		why, allowed := intentionallyDropped[table]
		if !allowed {
			t.Errorf(`public."%s": the reference has this table and the goose baseline does not.`+
				"\nEvery query naming it raises 42P01. If the omission is deliberate, add it to "+
				"intentionallyDropped with the reason; if it is not, add the table to "+
				"migrations/00003_public_baseline.sql.", table)
			continue
		}
		t.Logf(`note: public."%s" is absent by design (%s).`, table, why)
	}

	for _, table := range sortedKeys(baseline.tables) {
		if _, ok := reference.tables[table]; ok {
			if why, dropped := intentionallyDropped[table]; dropped {
				t.Errorf(`public."%s": intentionallyDropped says this table is gone (%s), and the `+
					"baseline creates it. One of the two is wrong, and the allow-list is the "+
					"documentation, so this is a contradiction rather than a difference.", table, why)
			}
			continue
		}
		if why, added := addedAfterBaseline[table]; added {
			t.Logf(`note: public."%s" is newer than the reference (%s).`, table, why)
			continue
		}
		t.Errorf(`public."%s": the migrations create this table and the reference does not `+
			"have it. The baseline is a transcription of the reference, so an extra table is "+
			"either a typo in a name or a table invented during the rewrite."+
			"\nIf a migration after 00003 adds it on purpose, add it to addedAfterBaseline "+
			"with the reason.", table)
	}

	// The allow-list must not outlive the migration it documents.
	for _, table := range sortedKeys(addedAfterBaseline) {
		if _, ok := baseline.tables[table]; !ok {
			t.Errorf(`public."%s": addedAfterBaseline says a migration creates this table (%s), `+
				"and none does. The allow-list is the documentation, so this is a contradiction "+
				"rather than a difference.", table, addedAfterBaseline[table])
		}
	}
}

// compareOtherObjects covers the object classes both schemas have **none** of: sequences, views,
// materialized views, foreign tables, composite types, domains, enums and ranges.
//
// A probe over an empty set looks pointless and is not. The reference has no sequence because
// Prisma's ids are `text` cuids rather than `SERIAL`, and no enum because every status column is
// `text` -- both facts a rewrite could quietly "improve" on. Without this, a baseline that turned
// `Session.status` into an enum or gave a table an identity sequence would differ from the
// reference in a way no table, column, index or constraint query reports. Added in review.
func compareOtherObjects(t *testing.T, reference, baseline publicCatalog) {
	t.Helper()

	for _, name := range sortedKeys(reference.others) {
		if _, ok := baseline.others[name]; !ok {
			t.Errorf("public.%s (%s) is in the reference and not in the baseline.",
				name, relkindName(reference.others[name]))
		}
	}
	for _, name := range sortedKeys(baseline.others) {
		if _, ok := reference.others[name]; !ok {
			t.Errorf("the baseline creates public.%s (%s) and the reference has no such object.",
				name, relkindName(baseline.others[name]))
		}
	}
	for _, name := range sortedKeys(reference.types) {
		if _, ok := baseline.types[name]; !ok {
			t.Errorf("type public.%s (typtype=%s) is in the reference and not in the baseline.",
				name, reference.types[name])
		}
	}
	for _, name := range sortedKeys(baseline.types) {
		if _, ok := reference.types[name]; !ok {
			t.Errorf("the baseline creates type public.%s (typtype=%s) and the reference has no "+
				"such type. Prisma emitted 0 enums here; a text column that became an enum "+
				"refuses values production accepts.", name, baseline.types[name])
		}
	}
}

func relkindName(relkind string) string {
	switch relkind {
	case "S":
		return "sequence"
	case "v":
		return "view"
	case "m":
		return "materialized view"
	case "f":
		return "foreign table"
	case "c":
		return "composite type"
	default:
		return "relkind=" + relkind
	}
}

func compareColumns(t *testing.T, reference, baseline publicCatalog) {
	t.Helper()

	for _, key := range sortedKeys(reference.columns) {
		want := reference.columns[key]
		if droppedByDesign(want.table) {
			continue
		}
		got, ok := baseline.columns[key]
		if !ok {
			t.Errorf(`public."%s"."%s": the reference has this column and the baseline does not. `+
				"It is %s. Every query naming it raises 42703.",
				want.table, want.column, want.summary())
			continue
		}
		for _, field := range columnFields {
			wantValue, gotValue := field.read(want), field.read(got)
			if wantValue == gotValue {
				continue
			}
			t.Errorf(`public."%s"."%s": %s differs -- reference %s, baseline %s.%s`,
				want.table, want.column, field.name, quoteValue(wantValue), quoteValue(gotValue),
				field.consequence)
		}
	}

	for _, key := range sortedKeys(baseline.columns) {
		got := baseline.columns[key]
		if _, ok := reference.columns[key]; ok {
			continue
		}
		if _, tableExists := reference.tables[got.table]; !tableExists {
			continue // already reported as an extra table
		}
		if why, added := columnsAddedAfterBaseline[key]; added {
			t.Logf("note: public.%q.%q is newer than the reference (%s).", got.table, got.column, why)
			continue
		}
		t.Errorf(`public."%s"."%s": the baseline creates this column and the reference does not `+
			"have it (%s). An invented column is usually a mis-spelled one, and the correctly "+
			"spelled original is then missing above.", got.table, got.column, got.summary())
	}
}

func compareIndexes(t *testing.T, reference, baseline publicCatalog) {
	t.Helper()

	for _, key := range sortedKeys(reference.indexes) {
		want := reference.indexes[key]
		if droppedByDesign(want.table) {
			continue
		}
		got, ok := baseline.indexes[key]
		if !ok {
			t.Errorf(`public."%s": index "%s" is in the reference and not in the baseline.`+
				"\n  reference: %s\nA missing index is a slow query; a missing *unique* index is a "+
				"duplicate row the application was written to believe impossible.",
				want.table, want.name, want.definition)
			continue
		}
		if got.definition != want.definition {
			t.Errorf(`public."%s": index "%s" is defined differently.`+
				"\n  reference: %s\n  baseline:  %s\n"+
				"The columns, their order, the access method and the WHERE predicate all decide "+
				"which rows the index covers and which rows collide.",
				want.table, want.name, want.definition, got.definition)
		}
	}

	for _, key := range sortedKeys(baseline.indexes) {
		got := baseline.indexes[key]
		if _, ok := reference.indexes[key]; ok {
			continue
		}
		if _, tableExists := reference.tables[got.table]; !tableExists {
			continue
		}
		if why, added := indexesAddedAfterBaseline[key]; added {
			t.Logf(`note: public."%s" index "%s" is newer than the reference (%s).`,
				got.table, got.name, why)
			continue
		}
		t.Errorf(`public."%s": index "%s" is in the baseline and not in the reference.`+
			"\n  baseline: %s\nAn index the reference does not have is either a renamed one -- in "+
			"which case the original is reported missing above -- or an invented constraint."+
			"\nIf a migration after 00003 adds it on purpose, add it to indexesAddedAfterBaseline "+
			"with the reason.",
			got.table, got.name, got.definition)
	}

	// The allow-list must not outlive the migration it documents, for the reason compareTables
	// gives about addedAfterBaseline.
	for _, key := range sortedKeys(indexesAddedAfterBaseline) {
		if _, ok := baseline.indexes[key]; !ok {
			t.Errorf("index %q: indexesAddedAfterBaseline says a migration creates it (%s), and "+
				"none does. The allow-list is the documentation, so this is a contradiction "+
				"rather than a difference.", key, indexesAddedAfterBaseline[key])
		}
	}
}

func compareConstraints(t *testing.T, reference, baseline publicCatalog) {
	t.Helper()

	for _, key := range sortedKeys(reference.constraints) {
		want := reference.constraints[key]
		if droppedByDesign(want.table) {
			continue
		}
		got, ok := baseline.constraints[key]
		if !ok {
			// A foreign key into a dropped table cannot survive the table, and that is the only
			// place the allow-list reaches beyond its own rows.
			if referenced, dropped := intentionallyDropped[strings.TrimPrefix(want.references, "public.")]; dropped {
				t.Logf(`note: public."%s" %s "%s" is absent because it references "%s" (%s).`,
					want.table, want.kind(), want.name, want.references, referenced)
				continue
			}
			t.Errorf(`public."%s": %s "%s" is in the reference and not in the baseline.`+
				"\n  reference: %s\n%s",
				want.table, want.kind(), want.name, want.definition, constraintConsequence(want))
			continue
		}
		if got.definition != want.definition {
			t.Errorf(`public."%s": %s "%s" is defined differently.`+
				"\n  reference: %s\n  baseline:  %s\n"+
				"The referential actions are part of the constraint: ON DELETE CASCADE and "+
				"ON DELETE RESTRICT disagree about what deleting the parent row does.",
				want.table, want.kind(), want.name, want.definition, got.definition)
		}
	}

	for _, key := range sortedKeys(baseline.constraints) {
		got := baseline.constraints[key]
		if _, ok := reference.constraints[key]; ok {
			continue
		}
		if _, tableExists := reference.tables[got.table]; !tableExists {
			continue
		}
		if why, added := constraintsAddedAfterBaseline[key]; added {
			t.Logf("note: public.%q %s %q is newer than the reference (%s).", got.table, got.kind(), got.name, why)
			continue
		}
		t.Errorf(`public."%s": %s "%s" is in the baseline and not in the reference.`+
			"\n  baseline: %s\nA constraint the reference does not have refuses rows production "+
			"accepts, so a legitimate write fails only once it is deployed.",
			got.table, got.kind(), got.name, got.definition)
	}
}

// compareExtensions covers `pgcrypto`, which the reference installs into `public` and which is
// not visible in any of the three catalogs above. It is not decoration: a baseline without it
// leaves `gen_random_bytes`/`digest` unresolvable, and the failure surfaces as 42883 from
// whatever calls them rather than as a missing schema object.
func compareExtensions(t *testing.T, reference, baseline publicCatalog) {
	t.Helper()

	for _, name := range sortedKeys(reference.extensions) {
		if _, ok := baseline.extensions[name]; !ok {
			t.Errorf("extension %q is installed in public in the reference and not by the "+
				"baseline. Add `CREATE EXTENSION IF NOT EXISTS %s WITH SCHEMA public` to "+
				"migrations/00003_public_baseline.sql.", name, name)
		}
	}
	for _, name := range sortedKeys(baseline.extensions) {
		if _, ok := reference.extensions[name]; !ok {
			t.Errorf("the baseline installs extension %q in public and the reference does not "+
				"have it.", name)
		}
	}
}

// droppedByDesign reports whether an object belongs to a table the allow-list removes, in which
// case its own absence follows from the table's and is not a difference of its own.
func droppedByDesign(table string) bool {
	_, dropped := intentionallyDropped[table]
	return dropped
}

func constraintConsequence(c baselineConstraint) string {
	switch c.contype {
	case "p":
		return "Without the primary key the table accepts duplicate rows and ON CONFLICT " +
			"upserts have no arbiter to name."
	case "u":
		return "A duplicate insert succeeds here and raises 23505 in production -- or, with the " +
			"constraint missing everywhere, silently stores two rows the code assumes are one."
	case "f":
		return "Without the foreign key an orphan row is accepted, and the cascade the reference " +
			"declares no longer runs on delete."
	default:
		return "A check constraint the reference declares is a value the application never has to " +
			"defend against."
	}
}

// --- building the two databases -----------------------------------------------------------------

// prismaReferenceDatabase applies the frozen dump to an empty throwaway database.
func prismaReferenceDatabase(t *testing.T, name string) string {
	t.Helper()
	dsn := FreshDatabase(t, name)

	sqlText, err := os.ReadFile(prismaReferencePath)
	if err != nil {
		t.Fatalf("cannot read the frozen Prisma reference at %s: %v", prismaReferencePath, err)
	}
	// One Exec for the whole file: with no arguments pgx uses the simple protocol, which accepts
	// the multi-statement script pg_dump wrote. Same route execFixture takes.
	execFixture(t, dsn, string(sqlText), "apply "+prismaReferencePath)
	return dsn
}

// gooseBaselineDatabase brings an empty throwaway database to goose's migration head.
//
// It is migrateToHead (migrate.go) and nothing else -- deliberately the *same* code path the
// Create*Tables helpers take, so this comparison verifies the schema every DB-backed test in the
// module actually runs against rather than a second, similar-looking one built beside it.
func gooseBaselineDatabase(t *testing.T, name string) string {
	t.Helper()
	dsn := FreshDatabase(t, name)
	migrateToHead(t, dsn)
	return dsn
}

// --- reading the catalog ------------------------------------------------------------------------

// publicCatalog is everything this test compares, for one database.
type publicCatalog struct {
	tables      map[string]struct{}           // table name (relkind r and p)
	others      map[string]string             // non-table, non-index relations: name -> relkind
	types       map[string]string             // composite / domain / enum / range types: name -> typtype
	columns     map[string]baselineColumn     // "Table.column"
	indexes     map[string]baselineIndex      // "Table.indexname"
	constraints map[string]baselineConstraint // "Table.conname"
	extensions  map[string]struct{}           // extension name
}

// baselineColumn is one column as `information_schema.columns` describes it.
//
// The precision fields are carried in full because the type name alone is not the type: Prisma's
// `@db.Timestamp(3)` is `data_type = "timestamp without time zone"` with `datetime_precision = 3`,
// and a baseline that wrote a bare `timestamp` would differ only in that one integer while
// changing what every round-trip stores.
type baselineColumn struct {
	table     string
	column    string
	position  string
	dataType  string
	nullable  string
	dflt      string
	udt       string // "schema.udt_name": what `data_type = ARRAY / USER-DEFINED` conceals
	charMax   string
	numPrec   string
	numScale  string
	dtPrec    string
	generated string // "is_identity/is_generated"
}

func (c baselineColumn) summary() string {
	summary := c.dataType
	if c.dtPrec != "" && c.dtPrec != "0" {
		summary += "(" + c.dtPrec + ")"
	}
	if c.nullable == "NO" {
		summary += " NOT NULL"
	}
	if c.dflt != "" {
		summary += " DEFAULT " + c.dflt
	}
	return summary
}

// columnFields is the field-by-field comparison, so a failure names *which* property drifted
// rather than printing two structs and leaving the reader to diff them.
var columnFields = []struct {
	name        string
	read        func(baselineColumn) string
	consequence string
}{
	{"data type", func(c baselineColumn) string { return c.dataType },
		" A scan into the Go type written for the reference then fails or silently truncates."},
	{"underlying type (udt_schema.udt_name)", func(c baselineColumn) string { return c.udt },
		" This is what `data_type` hides: every array reads as ARRAY and every enum as " +
			"USER-DEFINED, so `text[]` and `integer[]` -- or two different enums -- are " +
			"indistinguishable without it."},
	{"nullability (is_nullable)", func(c baselineColumn) string { return c.nullable },
		" NOT NULL to nullable is a NULL the Go scan target was never written to see; the other " +
			"direction is an INSERT that raises 23502."},
	{"default", func(c baselineColumn) string { return c.dflt },
		" An INSERT that omits the column gets a different value, or none at all (23502)."},
	{"character_maximum_length", func(c baselineColumn) string { return c.charMax },
		" A shorter column truncates or raises 22001 on a value the reference accepted."},
	{"numeric_precision", func(c baselineColumn) string { return c.numPrec },
		" bigint and integer differ here and nowhere else in this catalog: a counter that " +
			"overflows at 2^31 was declared bigint for a reason."},
	{"numeric_scale", func(c baselineColumn) string { return c.numScale }, ""},
	{"datetime_precision", func(c baselineColumn) string { return c.dtPrec },
		" Prisma's @db.Timestamp(3) is millisecond precision and it is load-bearing: widening it " +
			"changes what a round-trip through the database returns."},
	{"ordinal_position", func(c baselineColumn) string { return c.position },
		" Harmless to a statement that names its columns, and not harmless to `SELECT *` or to a " +
			"COPY; it also usually means a column was transcribed into the wrong place."},
	{"identity/generated", func(c baselineColumn) string { return c.generated },
		" An identity or generated column has a NULL column_default like an ordinary one, so this " +
			"is the only field that separates `id integer` from `id integer GENERATED ALWAYS AS " +
			"IDENTITY` -- and the second refuses the INSERT the first accepts."},
}

type baselineIndex struct {
	table string
	name  string
	// definition is `pg_indexes.indexdef` in full -- the access method, the columns with their
	// operator classes, the uniqueness, and any WHERE predicate. Names are identical on both
	// sides by construction (the baseline transcribes them), so nothing is cut off here.
	definition string
}

type baselineConstraint struct {
	table      string
	name       string
	contype    string // p, u, f, c, x
	references string // the referenced table as "schema.name", for a foreign key; "" otherwise
	definition string // pg_get_constraintdef, which carries ON UPDATE / ON DELETE
}

func (c baselineConstraint) kind() string {
	switch c.contype {
	case "p":
		return "primary key"
	case "u":
		return "unique constraint"
	case "f":
		return "foreign key"
	case "c":
		return "check constraint"
	case "x":
		return "exclusion constraint"
	default:
		return "constraint (contype=" + c.contype + ")"
	}
}

// readPublicCatalog reads everything the comparison covers, from one database.
//
// **The reading connection's `search_path` is `pg_catalog`, deliberately.** `pg_get_constraintdef`
// and `pg_indexes.indexdef` deparse a referenced object *unqualified* when it is visible on the
// path, so a baseline whose foreign key wrongly pointed at `api."Workspace"` would render as
// `REFERENCES "Workspace"` -- identical to the reference's -- on any connection that had `api`
// ahead of `public`. Reading under `pg_catalog` makes every deparsed name schema-explicit on both
// sides, which is the one property this whole migration is about. Raised in review; it was latent
// rather than live, because the reading DSN happened to carry the default path.
func readPublicCatalog(t *testing.T, dsn string) publicCatalog {
	t.Helper()
	dsn = withSearchPath(t, dsn, "pg_catalog")
	catalog := publicCatalog{
		tables:      map[string]struct{}{},
		others:      map[string]string{},
		types:       map[string]string{},
		columns:     map[string]baselineColumn{},
		indexes:     map[string]baselineIndex{},
		constraints: map[string]baselineConstraint{},
		extensions:  map[string]struct{}{},
	}

	// Tables: ordinary ('r') and partitioned ('p'), because a partitioned table is a table this
	// comparison must not miss.
	queryFixture(t, dsn, `
		SELECT c.relname
		  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
		"read the table list",
		func(rows *sql.Rows) error {
			var name string
			if err := rows.Scan(&name); err != nil {
				return err
			}
			catalog.tables[name] = struct{}{}
			return nil
		})

	// Every other relation kind except indexes, which pg_indexes already covers: sequences ('S'),
	// views ('v'), materialized views ('m'), foreign tables ('f'), composite types ('c'). Neither
	// schema has one today -- Prisma's ids are `text` cuids, so not even a `SERIAL` sequence --
	// and that is exactly why the probe is here: a stray sequence or view invented by the rewrite
	// would otherwise be invisible to a comparison that only looked at tables. Added in review.
	queryFixture(t, dsn, `
		SELECT c.relname, c.relkind::text
		  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = 'public' AND c.relkind IN ('S', 'v', 'm', 'f', 'c')`,
		"read the non-table relations",
		func(rows *sql.Rows) error {
			var name, kind string
			if err := rows.Scan(&name, &kind); err != nil {
				return err
			}
			catalog.others[name] = kind
			return nil
		})

	// Composite types, domains, enums and ranges. Prisma emits none here (0 enums, per the
	// reference's README), and an enum is the one of these a schema rewrite could plausibly
	// introduce by "improving" a `text` status column.
	queryFixture(t, dsn, `
		SELECT t.typname, t.typtype::text
		  FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
		 WHERE n.nspname = 'public' AND t.typtype IN ('c', 'd', 'e', 'r')
		   AND (t.typrelid = 0 OR EXISTS (
		         SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))`,
		"read the type list",
		func(rows *sql.Rows) error {
			var name, kind string
			if err := rows.Scan(&name, &kind); err != nil {
				return err
			}
			catalog.types[name] = kind
			return nil
		})

	// `udt_schema`/`udt_name` are read alongside `data_type` because `data_type` is lossy in
	// exactly two ways that matter: every array reports as `ARRAY` (so `text[]` and `integer[]`
	// compare equal) and every enum or extension type reports as `USER-DEFINED`. The underlying
	// type name is what tells those apart. `is_identity`/`is_generated` are here for the same
	// reason: an identity column and a plain one both have a NULL `column_default`. Raised in
	// review; none of the four differs in this schema today, which is what makes them worth
	// checking rather than not.
	queryFixture(t, dsn, `
		SELECT table_name, column_name, ordinal_position::text, data_type, is_nullable,
		       COALESCE(column_default, ''),
		       COALESCE(udt_schema, '') || '.' || COALESCE(udt_name, ''),
		       COALESCE(character_maximum_length::text, ''),
		       COALESCE(numeric_precision::text, ''),
		       COALESCE(numeric_scale::text, ''),
		       COALESCE(datetime_precision::text, ''),
		       COALESCE(is_identity, '') || '/' || COALESCE(is_generated, '')
		  FROM information_schema.columns
		 WHERE table_schema = 'public'`,
		"read the column catalog",
		func(rows *sql.Rows) error {
			var c baselineColumn
			if err := rows.Scan(&c.table, &c.column, &c.position, &c.dataType, &c.nullable,
				&c.dflt, &c.udt, &c.charMax, &c.numPrec, &c.numScale, &c.dtPrec,
				&c.generated); err != nil {
				return err
			}
			catalog.columns[c.table+"."+c.column] = c
			return nil
		})

	// pg_indexes rather than pg_index, because indexdef is the readable form and it already
	// carries everything the comparison needs. It includes the indexes Postgres builds for
	// primary keys and unique constraints, which is wanted: those are the ones whose absence is
	// expensive.
	queryFixture(t, dsn, `
		SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
		"read the index catalog",
		func(rows *sql.Rows) error {
			var i baselineIndex
			if err := rows.Scan(&i.table, &i.name, &i.definition); err != nil {
				return err
			}
			catalog.indexes[i.table+"."+i.name] = i
			return nil
		})

	// Primary keys, uniques, foreign keys, checks and exclusions. `pg_get_constraintdef` is
	// compared in full because two foreign keys on the same column are not the same constraint
	// when one says ON DELETE SET NULL and the other ON DELETE RESTRICT -- and because it renders
	// `NOT VALID` and `DEFERRABLE`, which a column-and-action comparison would drop.
	//
	// The referenced table is recorded with its schema, not just its name: `public."Workspace"`
	// and `api."Workspace"` are different tables, and the allow-list exemption below keys off this
	// value.
	queryFixture(t, dsn, `
		SELECT rel.relname, con.conname, con.contype::text,
		       COALESCE(refn.nspname || '.' || ref.relname, ''), pg_get_constraintdef(con.oid)
		  FROM pg_constraint con
		  JOIN pg_class rel ON rel.oid = con.conrelid
		  JOIN pg_namespace n ON n.oid = rel.relnamespace
		  LEFT JOIN pg_class ref ON ref.oid = con.confrelid
		  LEFT JOIN pg_namespace refn ON refn.oid = ref.relnamespace
		 WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'f', 'c', 'x')`,
		"read the constraint catalog",
		func(rows *sql.Rows) error {
			var c baselineConstraint
			if err := rows.Scan(&c.table, &c.name, &c.contype, &c.references, &c.definition); err != nil {
				return err
			}
			catalog.constraints[c.table+"."+c.name] = c
			return nil
		})

	queryFixture(t, dsn, `
		SELECT e.extname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
		 WHERE n.nspname = 'public'`,
		"read the extension list",
		func(rows *sql.Rows) error {
			var name string
			if err := rows.Scan(&name); err != nil {
				return err
			}
			catalog.extensions[name] = struct{}{}
			return nil
		})

	return catalog
}

// quoteValue renders a catalog value for a failure message, so an empty string reads as
// "(none)" rather than as two quotes the eye slides over.
func quoteValue(value string) string {
	if value == "" {
		return "(none)"
	}
	return fmt.Sprintf("%q", value)
}

// --- small helpers ------------------------------------------------------------------------------
//
// queryFixture and sortedKeys were shared with equivalence_test.go, the fixture-versus-Prisma
// diff this file replaced. They moved here when that file was deleted rather than into a
// non-test file: nothing outside this comparison reads a catalog.

// queryFixture runs one catalogue query on its own connection, for the reason execFixture gives.
func queryFixture(t *testing.T, dsn, statement, what string, scan func(*sql.Rows) error) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	rows, err := conn.QueryContext(ctx, statement)
	if err != nil {
		t.Fatalf("cannot %s: %v", what, redact(err, dsn))
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		if err := scan(rows); err != nil {
			t.Fatalf("cannot %s: %v", what, redact(err, dsn))
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("cannot %s: %v", what, redact(err, dsn))
	}
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
