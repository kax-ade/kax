package dbtest

// The structural diff between the transcribed fixture DDL and the relay's own migrations.
//
// # What this is for
//
// §10.1 requires `cadre-api` to be verified against the relay's actual database before the
// writer generation is handed over. Real-schema mode (realschema.go) discharges that by running
// every database-backed suite against `prisma migrate deploy`'s output -- which is thorough and
// takes the whole suite. This file is the cheap half: two schemas, one query each, one
// comparison. It is what belongs in CI, because it catches the drift *before* a suite has to
// stumble over it, and it names the drift instead of reporting a failing assertion three
// packages away.
//
// # The rule, and how a deliberately narrow fixture survives it
//
// A fixture is allowed to be narrower than the real table -- a test that needs three columns of
// `User` should not have to carry twelve. So the comparison is **not** "the two schemas are
// equal". It is, for every table a fixture declares:
//
//   - every column the fixture declares must exist in the real schema, with the same type and
//     the same nullability. A type mismatch is a scan that fails or silently truncates; a
//     nullability mismatch is a NULL the Go code was never written to see.
//   - a column the fixture declares with a **default** must have one in the real schema. The
//     reverse is harmless (the fixture is stricter than production), but this direction means
//     an INSERT that omits the column passes here and raises 23502 there. `SessionArchive.id`
//     and `updatedAt` are the live example: Prisma *appears* to default them and the migration
//     does not.
//   - a column the real schema has and the fixture lacks is a failure **only when it is NOT
//     NULL with no default**, because that is the one that breaks an INSERT in production.
//     Anything else is reported and allowed: that is what "deliberately narrow" looks like.
//
// Type is `format_type(atttypid, atttypmod)` -- `timestamp(3) without time zone`, not
// `timestamp` -- because the precision is the part a transcription gets wrong.
//
// # What is compared and what is only reported
//
// Column **order** is reported, never failed. The fixtures follow `schema.prisma`'s field order
// and the migrations follow the order columns were added, so the two differ on five tables and
// have since the first `ALTER TABLE ... ADD COLUMN`. It matters only to a statement that does
// not name its columns, and there is none: every INSERT and SELECT in this module names them.
// Failing on it would be a permanent red with no defect behind it.

import (
	"context"
	"database/sql"
	"sort"
	"strings"
	"testing"
	"time"
)

// column is one column as Postgres describes it.
type column struct {
	name     string
	dataType string // format_type: "text", "timestamp(3) without time zone", "integer"
	notNull  bool
	hasDflt  bool
	dflt     string
	position int
}

// TestFixtureSchemaMatchesTheRelayMigrations is the check §10.1 asks for, reduced to the part
// that needs no test suite: does the DDL in `*_fixture.go` still describe the relay's tables?
//
// Failing this means a Go test is passing against a schema production does not have. Run it
// alone -- it is seconds, against two throwaway databases:
//
//	CADRE_API_REAL_SCHEMA=1 DATABASE_URL='postgresql://...' \
//	  go test -count=1 -run TestFixtureSchemaMatchesTheRelayMigrations ./internal/dbtest/
func TestFixtureSchemaMatchesTheRelayMigrations(t *testing.T) {
	RequireRealSchema(t)

	realTables := tablesOf(t, freshDatabaseFrom(t, "equiv_real", realSchemaTemplate(t)))
	fixtureTables := tablesOf(t, fixtureOnlyDatabase(t, "equiv_fixture"))

	if len(fixtureTables) == 0 {
		t.Fatal("the fixture database has no tables in public; the DDL constants did not apply")
	}

	for _, table := range sortedKeys(fixtureTables) {
		fixture := fixtureTables[table]
		real, ok := realTables[table]
		if !ok {
			t.Errorf("fixture declares table %q, which the relay's migrations do not create.\n"+
				"Either the relay dropped or renamed it and the fixture is stale, or the fixture "+
				"invented it -- both make every test touching it meaningless.", table)
			continue
		}
		compareTable(t, table, fixture, real)
	}
}

// compareTable applies the rules in this file's preamble to one table.
func compareTable(t *testing.T, table string, fixture, real map[string]column) {
	t.Helper()

	for _, name := range sortedKeys(fixture) {
		declared := fixture[name]
		actual, ok := real[name]
		if !ok {
			t.Errorf("%s.%q: the fixture declares this column and the relay's schema has no such "+
				"column. Every query naming it passes here and raises 42703 in production.",
				table, name)
			continue
		}
		if declared.dataType != actual.dataType {
			t.Errorf("%s.%q: type mismatch -- fixture %s, relay %s. The precision is part of the "+
				"type: Prisma maps DateTime to `timestamp(3) without time zone`, not to "+
				"timestamptz and not to an unqualified timestamp.",
				table, name, declared.dataType, actual.dataType)
		}
		if declared.notNull != actual.notNull {
			t.Errorf("%s.%q: nullability mismatch -- fixture %s, relay %s. %s",
				table, name, nullability(declared.notNull), nullability(actual.notNull),
				nullabilityConsequence(declared.notNull))
		}
		if declared.hasDflt && !actual.hasDflt {
			t.Errorf("%s.%q: the fixture gives this column a default (%s) and the relay's schema "+
				"does not. An INSERT that omits it passes here and raises 23502 in production -- "+
				"which is exactly the `@default(cuid())`/`@updatedAt` trap, where Prisma fills the "+
				"value client-side and the migration emits a bare NOT NULL.",
				table, name, declared.dflt)
		}
		if declared.hasDflt && actual.hasDflt && declared.dflt != actual.dflt {
			t.Logf("note: %s.%q default differs -- fixture %s, relay %s. Not a failure: both fill "+
				"the column, so no INSERT changes behaviour.", table, name, declared.dflt, actual.dflt)
		}
		if declared.position != actual.position {
			// Reported, never failed. See the preamble.
			t.Logf("note: %s.%q is column %d in the fixture and %d in the relay's schema. Harmless "+
				"while every statement names its columns, which they all do.",
				table, name, declared.position, actual.position)
		}
	}

	for _, name := range sortedKeys(real) {
		if _, ok := fixture[name]; ok {
			continue
		}
		actual := real[name]
		if actual.notNull && !actual.hasDflt {
			t.Errorf("%s.%q: the relay's schema has this column NOT NULL with no default and the "+
				"fixture omits it. That is not a narrow fixture -- every INSERT into %s passes "+
				"here and raises 23502 in production. Add it to the fixture DDL.",
				table, name, table)
			continue
		}
		t.Logf("note: %s.%q exists in the relay's schema and not in the fixture (%s, %s). Allowed: "+
			"a fixture may be narrower than the table, and this column cannot break an INSERT.",
			table, name, actual.dataType, nullabilityOrDefault(actual))
	}
}

// TestFixtureConstraintsMatchTheRelayMigrations covers the constraints a *column* comparison
// cannot see, and which decide whether a write is accepted.
//
// Two of them, and the difference in how they are treated is the whole design:
//
//   - **A unique index the real schema has and the fixture lacks is a failure.** A duplicate
//     insert then succeeds here and raises 23505 there -- and on `Device.publicKey` that is the
//     difference between `POST /auth/devices` answering 409 and answering 500.
//   - **A foreign key the real schema has and the fixture lacks is a failure only when the
//     fixture also declares the referenced table.** This is the line between drifted and
//     deliberately narrow, and it draws itself: a fixture that does not create
//     `ProjectCheckout` *cannot* carry `Session_checkoutId_fkey`, and requiring it would force
//     every fixture to pull in the table group's whole transitive closure. When both tables are
//     present there is no such excuse, and a missing FK lets a test insert an orphan production
//     refuses with 23503.
//
// # Three things review had to add, because two constraints with the same columns are not the
// same constraint
//
//  1. **The definitions are compared, not just the columns.** An FK keyed only by
//     `(table, columns)` matches whether it says `ON DELETE SET NULL` or `ON DELETE RESTRICT`,
//     and those decide what a delete *does* to the referencing row. `pg_get_constraintdef` is
//     compared in full.
//  2. **A unique index's definition too**, from `USING` onwards -- which carries the method, the
//     operator classes, and the `WHERE` predicate. A partial unique index is the case that
//     matters here rather than a hypothetical: `accounts.ErrPublicKeyInUse`'s whole argument
//     rests on `Device_publicKey_key` having *no* predicate, so that re-enrolling a revoked
//     device's key collides. A fixture that gained `WHERE "revokedAt" IS NULL` would make the
//     route's 409 branch unreachable in tests and reachable in production.
//  3. **The comparison runs both ways.** A constraint the *fixture* has and the real schema
//     does not is not narrowness -- narrowness is leaving things out, and this is making them
//     up. It refuses rows production accepts, so a legitimate case cannot be tested at all.
func TestFixtureConstraintsMatchTheRelayMigrations(t *testing.T) {
	RequireRealSchema(t)

	realDSN := freshDatabaseFrom(t, "equiv_con_real", realSchemaTemplate(t))
	fixtureDSN := fixtureOnlyDatabase(t, "equiv_con_fixture")

	declared := tablesOf(t, fixtureDSN)
	if len(declared) == 0 {
		t.Fatal("the fixture database has no tables in public; the DDL constants did not apply")
	}

	realUnique := uniqueIndexesOf(t, realDSN)
	fixtureUnique := uniqueIndexesOf(t, fixtureDSN)
	for _, key := range sortedKeys(realUnique) {
		table, _, _ := strings.Cut(key, ".")
		if _, ours := declared[table]; !ours {
			continue
		}
		ours, ok := fixtureUnique[key]
		if !ok {
			t.Errorf("the relay's schema has unique index %s (%s) and the fixture does not. A "+
				"duplicate insert succeeds here and raises 23505 in production.",
				key, realUnique[key].definition)
			continue
		}
		if ours.definition != realUnique[key].definition {
			t.Errorf("unique index %s is defined differently:\n  fixture: %s\n  relay:   %s\n"+
				"The predicate and the operator classes decide *which* rows collide, so two "+
				"indexes on the same columns are not the same constraint.",
				key, ours.definition, realUnique[key].definition)
		}
	}
	for _, key := range sortedKeys(fixtureUnique) {
		if _, ok := realUnique[key]; !ok {
			t.Errorf("the fixture has unique index %s (%s) and the relay's schema does not. That "+
				"is not a narrow fixture, it is an invented constraint: it refuses duplicates "+
				"production accepts, so the case cannot be tested at all.",
				key, fixtureUnique[key].definition)
		}
	}

	realFK := foreignKeysOf(t, realDSN)
	fixtureFK := foreignKeysOf(t, fixtureDSN)
	for _, key := range sortedKeys(realFK) {
		fk := realFK[key]
		if _, ours := declared[fk.table]; !ours {
			continue
		}
		if ours, ok := fixtureFK[key]; ok {
			if ours.definition != fk.definition {
				t.Errorf("foreign key %s is defined differently:\n  fixture: %s\n  relay:   %s\n"+
					"The referential action is part of the constraint: `ON DELETE SET NULL` and "+
					"`ON DELETE RESTRICT` disagree about what deleting the parent does.",
					key, ours.definition, fk.definition)
			}
			continue
		}
		if _, referencedIsDeclared := declared[fk.references]; !referencedIsDeclared {
			t.Logf("note: the relay's schema has foreign key %s -> %q, which the fixture cannot "+
				"carry because it does not declare %q. Allowed, and it means a test may insert a "+
				"%s row whose reference production would refuse with 23503.",
				key, fk.references, fk.references, fk.table)
			continue
		}
		t.Errorf("the relay's schema has foreign key %s (%s) and the fixture does not, although "+
			"the fixture declares both %q and %q. A test can insert a row referencing nothing, "+
			"which production refuses with 23503.", key, fk.definition, fk.table, fk.references)
	}
	for _, key := range sortedKeys(fixtureFK) {
		if _, ok := realFK[key]; !ok {
			t.Errorf("the fixture has foreign key %s (%s) and the relay's schema does not. An "+
				"invented reference: production accepts rows this refuses, so the unenforced "+
				"cross-row references the recovery tables really have cannot be tested.",
				key, fixtureFK[key].definition)
		}
	}
}

// TestRealSchemaModeReplacesTheFixtureTables is the fence on the switch itself.
//
// Real-schema mode is one environment variable that changes what eighteen tables mean in eight
// packages. If FreshDatabase ever stopped copying the template -- or Create*Tables stopped
// standing aside -- every suite would go on passing against the fixtures while reporting that it
// had verified equivalence, which is worse than not having the mode at all.
func TestRealSchemaModeReplacesTheFixtureTables(t *testing.T) {
	RequireRealSchema(t)

	dsn := FreshDatabase(t, "realschema_switch")
	// The calls a database-backed suite makes. All four must stand aside rather than collide
	// with the tables the migrations already created.
	CreateIdentityTables(t, dsn)
	CreateRecoveryTables(t, dsn)
	CreateRelayTables(t, dsn)
	CreateArchiveTables(t, dsn)

	tables := tablesOf(t, dsn)
	// `DeviceAuthRequest` is in the relay's schema and in no fixture, so its presence is proof
	// the migrations built this database rather than the DDL constants.
	if _, ok := tables["DeviceAuthRequest"]; !ok {
		t.Errorf(`FreshDatabase returned a database without public."DeviceAuthRequest", so `+
			`%s did not take effect and this run verified nothing against the relay's schema.`,
			EnvRealSchema)
	}
	if _, ok := tables["_prisma_migrations"]; !ok {
		t.Errorf("no _prisma_migrations table: the database was not built by `prisma migrate deploy`")
	}
}

// --- reading the two catalogues -----------------------------------------------------------------

// fixtureOnlyDatabase builds a database from the fixture DDL **whatever mode the run is in**.
//
// FreshDatabase and Create*Tables both consult RealSchemaEnabled, which is right for every other
// caller and useless here: this file needs both schemas at once, in the same process, to compare
// them.
func fixtureOnlyDatabase(t *testing.T, name string) string {
	t.Helper()
	dsn := freshDatabaseFrom(t, name, "")
	// The dependency order the fixtures document: identity before recovery (User), recovery
	// before relay (Workspace), relay before archive (Machine).
	for _, fixture := range []struct{ ddl, what string }{
		{IdentityDDL, "create the identity fixture tables"},
		{RecoveryDDL, "create the recovery fixture tables"},
		{RelayDDL, "create the relay fixture tables"},
		{ArchiveDDL, "create the archive fixture tables"},
	} {
		execFixture(t, dsn, fixture.ddl, fixture.what)
	}
	return dsn
}

func tablesOf(t *testing.T, dsn string) map[string]map[string]column {
	t.Helper()
	tables := map[string]map[string]column{}
	queryFixture(t, dsn, `
		SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
		       a.atthasdef, COALESCE(pg_get_expr(d.adbin, d.adrelid), ''), a.attnum
		  FROM pg_attribute a
		  JOIN pg_class c ON c.oid = a.attrelid
		  JOIN pg_namespace n ON n.oid = c.relnamespace
		  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
		 WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`,
		"read the column catalogue",
		func(rows *sql.Rows) error {
			var table string
			var col column
			if err := rows.Scan(&table, &col.name, &col.dataType, &col.notNull,
				&col.hasDflt, &col.dflt, &col.position); err != nil {
				return err
			}
			if tables[table] == nil {
				tables[table] = map[string]column{}
			}
			tables[table][col.name] = col
			return nil
		})
	return tables
}

type uniqueIndex struct {
	// definition is `pg_get_indexdef` from `USING` onwards: the access method, the columns with
	// their operator classes, and any `WHERE` predicate. The `CREATE UNIQUE INDEX "name" ON
	// "table"` prefix is cut off deliberately -- see uniqueIndexesOf on why the name is not part
	// of the constraint.
	definition string
}

// uniqueIndexesOf keys by `table.column,column` rather than by index name, because Prisma names
// its indexes and a fixture that spelled the same constraint under another name is still the
// same constraint. What is *not* discarded is the rest of the definition, which is compared: two
// unique indexes on one column disagree about which rows collide if one of them is partial.
func uniqueIndexesOf(t *testing.T, dsn string) map[string]uniqueIndex {
	t.Helper()
	indexes := map[string]uniqueIndex{}
	queryFixture(t, dsn, `
		SELECT c.relname,
		       (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
		          FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
		          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum),
		       pg_get_indexdef(i.indexrelid)
		  FROM pg_index i
		  JOIN pg_class c ON c.oid = i.indrelid
		  JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = 'public' AND c.relkind = 'r' AND i.indisunique`,
		"read the unique indexes",
		func(rows *sql.Rows) error {
			var table, columns, definition string
			if err := rows.Scan(&table, &columns, &definition); err != nil {
				return err
			}
			indexes[table+"."+columns] = uniqueIndex{definition: indexShape(definition)}
			return nil
		})
	return indexes
}

// indexShape drops the `CREATE UNIQUE INDEX "name" ON "schema"."table"` prefix, keeping
// everything from `USING` on. Names differ between a fixture and Prisma legitimately; predicates
// and operator classes do not.
func indexShape(definition string) string {
	if _, shape, found := strings.Cut(definition, " USING "); found {
		return "USING " + shape
	}
	return definition
}

type foreignKey struct {
	table      string
	references string
	definition string
}

// foreignKeysOf keys by the referencing table and its columns, for the reason uniqueIndexesOf
// does: the constraint, not the name somebody gave it.
func foreignKeysOf(t *testing.T, dsn string) map[string]foreignKey {
	t.Helper()
	keys := map[string]foreignKey{}
	queryFixture(t, dsn, `
		SELECT c.conrelid::regclass::text,
		       (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
		          FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
		          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum),
		       c.confrelid::regclass::text,
		       pg_get_constraintdef(c.oid)
		  FROM pg_constraint c
		  JOIN pg_class t ON t.oid = c.conrelid
		  JOIN pg_namespace n ON n.oid = t.relnamespace
		 WHERE n.nspname = 'public' AND c.contype = 'f'`,
		"read the foreign keys",
		func(rows *sql.Rows) error {
			var table, columns, references, definition string
			if err := rows.Scan(&table, &columns, &references, &definition); err != nil {
				return err
			}
			table = unquoteIdent(table)
			references = unquoteIdent(references)
			keys[table+"."+columns] = foreignKey{
				table: table, references: references, definition: definition,
			}
			return nil
		})
	return keys
}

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

// --- small helpers ------------------------------------------------------------------------------

// unquoteIdent strips the double quotes `regclass`'s text output adds to a mixed-case name, so
// `"Session"` and `Session` are one key.
func unquoteIdent(name string) string {
	if len(name) >= 2 && strings.HasPrefix(name, `"`) && strings.HasSuffix(name, `"`) {
		return strings.ReplaceAll(name[1:len(name)-1], `""`, `"`)
	}
	return name
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func nullability(notNull bool) string {
	if notNull {
		return "NOT NULL"
	}
	return "nullable"
}

// nullabilityConsequence says which way the mismatch breaks, because the two directions fail in
// completely different places.
func nullabilityConsequence(fixtureNotNull bool) string {
	if fixtureNotNull {
		return "The relay's column is nullable, so production can hold a NULL this fixture " +
			"cannot -- and the Go scan target was written for a value that is always present."
	}
	return "The relay's column is NOT NULL, so an INSERT omitting it passes here and raises " +
		"23502 in production."
}

func nullabilityOrDefault(c column) string {
	switch {
	case !c.notNull:
		return "nullable"
	case c.hasDflt:
		return "NOT NULL DEFAULT " + c.dflt
	default:
		return "NOT NULL"
	}
}
