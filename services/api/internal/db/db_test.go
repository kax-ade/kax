package db

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
)

// The password used in every DSN below. Distinctive so a test can assert its absence from an
// error message without matching something incidental.
const secretPassword = "sup3rs3cr3t-pgpassword"

// --- redaction (pure; runs with no Postgres) --------------------------------------------

// The defect this guards against shipped once already: spec 2a put a DSN in a startup log
// line and review caught it. A password in a log is a password in every log aggregator,
// backup and screenshot downstream of it.
func TestRedactErrorRemovesTheConnectionString(t *testing.T) {
	dsn := "postgresql://cadre:" + secretPassword + "@db.internal:5432/cadre?sslmode=require"
	for _, tc := range []struct {
		name string
		err  error
		dsn  string
	}{
		{"error quoting the whole dsn", errors.New(`cannot parse ` + dsn + `: invalid port`), dsn},
		{"error quoting a reconstructed url and no dsn passed", errors.New(
			`failed to connect to postgres://cadre:` + secretPassword + `@db.internal:5432/cadre`), ""},
		{"dsn appearing twice", errors.New(dsn + " and again " + dsn), dsn},
		{"userinfo without a password", errors.New(`dial postgres://cadre@db.internal:5432/cadre failed`), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			redacted := redactError(tc.err, tc.dsn)
			if redacted == nil {
				t.Fatal("redactError returned nil for a non-nil error")
			}
			if strings.Contains(redacted.Error(), secretPassword) {
				t.Errorf("the password survived redaction:\n%s", redacted.Error())
			}
		})
	}
}

// Redaction must not eat the diagnostic. An error that says only "[dsn redacted]" is as
// useless as no error, and the reason this function replaces the URL rather than the message.
func TestRedactErrorKeepsTheDiagnosis(t *testing.T) {
	dsn := "postgresql://cadre:" + secretPassword + "@db.internal:5432/cadre"
	redacted := redactError(errors.New("connection refused dialing "+dsn+" after 3 attempts"), dsn)
	message := redacted.Error()
	for _, keep := range []string{"connection refused", "after 3 attempts"} {
		if !strings.Contains(message, keep) {
			t.Errorf("redaction removed %q, leaving an undiagnosable error:\n%s", keep, message)
		}
	}
	if !strings.Contains(message, redactPlaceholder) {
		t.Errorf("no redaction marker, so a reader cannot tell something was removed:\n%s", message)
	}
}

// A host with no credentials in it is diagnostically useful and safe, so it is deliberately
// kept. This pins that distinction, which is the one judgement call in redactCredentials.
func TestRedactCredentialsKeepsACredentiallessURL(t *testing.T) {
	message := redactCredentials("cannot reach postgres://db.internal:5432/cadre right now")
	if !strings.Contains(message, "db.internal:5432") {
		t.Errorf("a URL with no userinfo should survive, so an operator can see which host failed:\n%s", message)
	}
}

// errors.Is/As must not reach the original error, or a caller printing the chain re-exposes
// what redaction removed.
func TestRedactErrorDoesNotKeepTheOriginalReachable(t *testing.T) {
	original := errors.New("postgres://cadre:" + secretPassword + "@db.internal/cadre is unreachable")
	redacted := redactError(original, "")
	if errors.Is(redacted, original) {
		t.Error("the unredacted error is still reachable through the error chain, so any " +
			"caller walking it prints the password")
	}
}

func TestRedactErrorPassesNilThrough(t *testing.T) {
	if err := redactError(nil, "irrelevant"); err != nil {
		t.Errorf("redactError(nil) = %v, want nil", err)
	}
}

// --- configuration guards (pure) --------------------------------------------------------

// A Config literal missing Schema would migrate into whatever the server's default
// search_path is, which is `public` -- the one schema this design must never touch.
func TestOpenRefusesAnEmptySchema(t *testing.T) {
	_, err := Open(context.Background(), Config{URL: "postgresql://u:p@h:5432/d"})
	if err == nil {
		t.Fatal("Open accepted an empty Schema; migrations would land in public")
	}
	if !strings.Contains(err.Error(), "search_path") {
		t.Errorf("error does not say what is wrong: %v", err)
	}
}

func TestOpenDoesNotLeakTheDSNOnAnUnparseableURL(t *testing.T) {
	// A port pgx will reject, so the failure happens in ParseConfig where pgx quotes the DSN.
	_, err := Open(context.Background(), Config{
		URL:    "postgresql://cadre:" + secretPassword + "@db.internal:notaport/cadre",
		Schema: "api",
	})
	if err == nil {
		t.Fatal("Open accepted an unparseable DSN")
	}
	if strings.Contains(err.Error(), secretPassword) {
		t.Errorf("the password leaked out of Open:\n%v", err)
	}
}

// Fail fast and diagnosably: an unreachable database must produce an error inside the budget,
// not a boot that hangs forever (a container that never finishes starting is never restarted
// by a healthcheck, because it never starts being checked).
func TestOpenFailsFastAndQuietlyOnAnUnreachableServer(t *testing.T) {
	// Port 1 on loopback: nothing listens, and the refusal is immediate.
	started := time.Now()
	_, err := Open(context.Background(), Config{
		URL:            "postgresql://cadre:" + secretPassword + "@127.0.0.1:1/cadre",
		Schema:         "api",
		ConnectTimeout: 3 * time.Second,
	})
	if err == nil {
		t.Fatal("Open succeeded against a port nothing listens on")
	}
	if elapsed := time.Since(started); elapsed > 20*time.Second {
		t.Errorf("Open took %s to fail; a boot-time check must be bounded", elapsed)
	}
	if strings.Contains(err.Error(), secretPassword) {
		t.Errorf("the password leaked out of the connectivity check:\n%v", err)
	}
	if !strings.Contains(err.Error(), "cannot reach Postgres") {
		t.Errorf("the error does not say what failed: %v", err)
	}
}

// --- live Postgres ----------------------------------------------------------------------

func TestEnsureSchemaIsIdempotent(t *testing.T) {
	database, _ := openTestDB(t, "ensure_schema")
	ctx := testContext(t)
	for attempt := 1; attempt <= 2; attempt++ {
		if err := database.EnsureSchema(ctx); err != nil {
			t.Fatalf("EnsureSchema attempt %d: %v", attempt, err)
		}
	}
	var exists bool
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)`,
		database.Schema()).Scan(&exists); err != nil {
		t.Fatalf("checking the schema exists: %v", err)
	}
	if !exists {
		t.Errorf("schema %q was not created", database.Schema())
	}
}

func TestPingSucceedsAgainstALiveDatabase(t *testing.T) {
	database, _ := openTestDB(t, "ping")
	if err := database.Ping(testContext(t)); err != nil {
		t.Errorf("Ping: %v", err)
	}
}

// The belt-and-braces half of the read-only guarantee (§10.1: cadre-api "deploys read-only").
// The identity repository has no write path in its code; this proves the *server* refuses one
// as well, so a future edit that adds an INSERT cannot quietly write to a table the relay
// still owns.
func TestReaderPoolIsReadOnlyAtTheServer(t *testing.T) {
	database, dsn := openTestDB(t, "reader_readonly")
	ctx := testContext(t)
	dbtest.CreateIdentityTables(t, dsn)

	// Confirm the session parameter is actually in force, so a failure below cannot be
	// mistaken for something unrelated.
	var readOnly string
	if err := database.Reader.QueryRowContext(ctx, `SHOW default_transaction_read_only`).Scan(&readOnly); err != nil {
		t.Fatalf("SHOW default_transaction_read_only: %v", err)
	}
	if readOnly != "on" {
		t.Fatalf("reader pool has default_transaction_read_only=%q, want \"on\"", readOnly)
	}

	for _, tc := range []struct{ name, statement string }{
		{"insert", `INSERT INTO public."User" ("id", "displayName") VALUES ('u1', 'Ada')`},
		{"update", `UPDATE public."User" SET "displayName" = 'Grace'`},
		{"delete", `DELETE FROM public."User"`},
		{"ddl", `CREATE TABLE public."Sneaky" (id TEXT PRIMARY KEY)`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := database.Reader.ExecContext(ctx, tc.statement); err == nil {
				t.Errorf("the reader pool executed a %s; it must be incapable of writing", tc.name)
			}
		})
	}

	// And reads still work, or the guarantee would be worthless.
	var count int
	if err := database.Reader.QueryRowContext(ctx, `SELECT count(*) FROM public."User"`).Scan(&count); err != nil {
		t.Errorf("the reader pool cannot read: %v", err)
	}
}

// The writer pool must remain able to write -- but only inside the owned schema. An
// unqualified CREATE lands in `api`, and `public` is off its search path entirely, which is
// what makes the migration files safe to write unqualified.
func TestWriterPoolWritesOnlyIntoTheOwnedSchema(t *testing.T) {
	database, _ := openTestDB(t, "writer_scope")
	ctx := testContext(t)
	if err := database.EnsureSchema(ctx); err != nil {
		t.Fatalf("EnsureSchema: %v", err)
	}

	if _, err := database.Writer.ExecContext(ctx, `CREATE TABLE scope_probe (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatalf("the writer pool cannot create a table in its own schema: %v", err)
	}
	var schema string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT table_schema FROM information_schema.tables WHERE table_name = 'scope_probe'`).Scan(&schema); err != nil {
		t.Fatalf("locating scope_probe: %v", err)
	}
	if schema != database.Schema() {
		t.Errorf("an unqualified CREATE landed in %q, want %q", schema, database.Schema())
	}
}

// A pgx DSN can carry its password as a *query parameter* with no userinfo at all. An earlier
// version of redactCredentials scanned only the authority and stopped at the first "/", so it
// removed nothing from these and the password survived. Found in review.
func TestRedactErrorRemovesQueryParameterPasswords(t *testing.T) {
	for _, tc := range []struct{ name, message string }{
		{"password query param, no userinfo",
			`failed to connect to postgresql://cadre@db.internal:5432/cadre?password=` + secretPassword},
		{"password query param among others",
			`dial postgresql://cadre@db/cadre?sslmode=require&password=` + secretPassword + `&application_name=api failed`},
		{"uppercase parameter name",
			`cannot connect: postgresql://cadre@db/cadre?PASSWORD=` + secretPassword},
		{"sslpassword",
			`bad key: postgresql://cadre@db/cadre?sslpassword=` + secretPassword},
		{"keyword/value dsn with no url at all",
			`connection failed: host=db.internal user=cadre password=` + secretPassword + ` dbname=cadre`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			redacted := redactError(errors.New(tc.message), "")
			if strings.Contains(redacted.Error(), secretPassword) {
				t.Errorf("the password survived redaction:\n%s", redacted.Error())
			}
		})
	}
}

// A keyword/value DSN can name the same parameter twice -- pgx composes connection text
// internally and an error can quote a fragment carrying two of them. The first version of
// scrubKeywordPasswords searched from the *start* of the string on every iteration, so it
// re-found and re-replaced the first match forever: any error containing a doubled parameter
// hung the process instead of returning. A startup or health error is on that path.
//
// Run in a goroutine with a deadline so the defect fails this test rather than wedging the
// whole suite. The spinning goroutine outlives the failure, which is acceptable for the few
// seconds a RED run lasts and is why the timeout is short.
func TestRedactErrorTerminatesOnRepeatedKeywordParameters(t *testing.T) {
	for _, tc := range []struct{ name, message string }{
		{"two password parameters",
			`connection failed: password=` + secretPassword + ` password=` + secretPassword + `2`},
		{"password then sslpassword",
			`connection failed: password=` + secretPassword + ` sslpassword=` + secretPassword + `3`},
		{"two parameters inside a url token's tail",
			`dial postgres://db/cadre failed: password=` + secretPassword + ` password=` + secretPassword + `4`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			done := make(chan string, 1)
			go func() { done <- redactError(errors.New(tc.message), "").Error() }()
			select {
			case redacted := <-done:
				if strings.Contains(redacted, secretPassword) {
					t.Errorf("a password survived redaction:\n%s", redacted)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("redaction did not terminate: scrubKeywordPasswords loops forever on a " +
					"fragment carrying the same parameter twice, so any error containing one hangs " +
					"the caller instead of failing")
			}
		})
	}
}

// libpq's keyword/value syntax is more permissive than the one spelling pgx composes, and the
// scanner has to cover what it will actually be handed rather than what it expects.
//
// Both of these were found in review after the first fix: whitespace is legal around the `=`,
// so `password = secret` matched nothing at all; and a backslash escapes the next character in
// an unquoted value, so `password=one\ two` ended the scan at a space that was part of the
// password.
func TestRedactErrorRemovesAwkwardlySpelledKeywordPasswords(t *testing.T) {
	for _, tc := range []struct{ name, message string }{
		{"space before the equals", `connection failed: host=db password =` + secretPassword},
		{"space after the equals", `connection failed: host=db password= ` + secretPassword},
		{"spaces both sides", `connection failed: host=db password = ` + secretPassword + ` dbname=cadre`},
		{"tab", "connection failed: host=db password\t=\t" + secretPassword},
		// A backslash escapes the next character, so everything after it is still the password.
		{"escaped space in an unquoted value",
			`connection failed: host=db password=one\ ` + secretPassword + ` dbname=cadre`},
		{"escaped backslash then more password",
			`connection failed: host=db password=one\\` + secretPassword + ` dbname=cadre`},
		{"spaced and quoted", `connection failed: host=db password = '` + secretPassword + ` two'`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			done := make(chan string, 1)
			go func() { done <- redactError(errors.New(tc.message), "").Error() }()
			select {
			case redacted := <-done:
				if strings.Contains(redacted, secretPassword) {
					t.Errorf("a password survived redaction:\n%s", redacted)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("redaction did not terminate")
			}
		})
	}

	// The other direction: prose containing the word must not swallow the diagnostic, because
	// over-redaction that eats the message is its own failure.
	kept := redactCredentials("the password is wrong for host=db.internal")
	if !strings.Contains(kept, "db.internal") {
		t.Errorf("redaction ate an ordinary sentence:\n%s", kept)
	}
}

// libpq permits a single-quoted value, which is how a password containing a space is spelled.
// The scan stopped at the quote -- a URL terminator -- so `password='secret value'` had the
// placeholder inserted *before* the quote and left the secret in the message.
func TestRedactErrorRemovesQuotedKeywordPasswords(t *testing.T) {
	for _, tc := range []struct{ name, message string }{
		{"quoted value with a space",
			`connection failed: host=db password='` + secretPassword + ` two' dbname=cadre`},
		{"quoted value containing an escaped quote",
			`connection failed: host=db password='` + secretPassword + `\'x' dbname=cadre`},
		{"quoted value at the end of the message",
			`connection failed: host=db password='` + secretPassword + `'`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			done := make(chan string, 1)
			go func() { done <- redactError(errors.New(tc.message), "").Error() }()
			select {
			case redacted := <-done:
				if strings.Contains(redacted, secretPassword) {
					t.Errorf("a quoted password survived redaction:\n%s", redacted)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("redaction did not terminate on a quoted value")
			}
		})
	}
}

// A password containing characters that used to terminate the scan must not truncate it into
// leaking the rest.
func TestRedactErrorHandlesAwkwardPasswords(t *testing.T) {
	for _, password := range []string{
		"p%2Fss", // percent-encoded slash
		"a?b",
		"a/b",
		"a%3A%2F%2Fb", // encoded "://"
	} {
		dsn := "postgresql://cadre:" + password + "@db.internal:5432/cadre"
		redacted := redactError(errors.New("failed to connect to "+dsn), "")
		if strings.Contains(redacted.Error(), password) {
			t.Errorf("password %q survived in:\n%s", password, redacted.Error())
		}
	}
}

// internal/config rejects "public", but Config is a plain struct any caller can build -- and
// every test in this package does. Before this check existed, Config{Schema: "public"} was
// accepted and EnsureSchema plus goose would then operate inside Prisma's schema, creating
// exactly the drift the design exists to prevent. Found in review.
func TestOpenRefusesThePublicSchema(t *testing.T) {
	_, err := Open(context.Background(), Config{URL: "postgresql://u:p@h:5432/d", Schema: "public"})
	if err == nil {
		t.Fatal("Open accepted Schema=\"public\"; goose would create Prisma drift")
	}
	if !strings.Contains(err.Error(), "Prisma") {
		t.Errorf("the error does not explain why: %v", err)
	}
}

// The schema is interpolated into DDL, so Open re-validates it rather than trusting that the
// value came through internal/config.
func TestOpenRefusesAnUnsafeSchemaIdentifier(t *testing.T) {
	for _, schema := range []string{
		`api; DROP TABLE "User"`, `api"`, "API", "api-two", "pg_temp", "information_schema",
	} {
		t.Run(schema, func(t *testing.T) {
			_, err := Open(context.Background(), Config{URL: "postgresql://u:p@h:5432/d", Schema: schema})
			if err == nil {
				t.Errorf("Open accepted schema %q", schema)
			}
		})
	}
}

// The scanner runs over arbitrary error text, so it is fuzzed rather than only exampled.
//
// `go test` runs the seed corpus on every run, which is what makes this a regression test as
// well as a fuzz target; `go test -fuzz=Fuzz ./internal/db/` explores beyond it.
//
// The seed with the stray `\xd4` is not decoration. It is the input that found a **panic**: the
// scanner lower-cased with `strings.ToLower`, which turns each invalid UTF-8 byte into a
// three-byte U+FFFD, so the lowered copy was longer than the original and every index taken from
// it sliced out of range. A crash on the path that exists to keep a password out of a log.
func FuzzRedactCredentials(f *testing.F) {
	for _, seed := range []string{
		"",
		"password=x",
		"password = 'a b'",
		`password=a\`,
		"password='",
		"sslpassword=&",
		"passfile= \t",
		"password==",
		"PASSWORD = X password=y",
		"postgres://u:p@h/d?password=q",
		"\xd4pAssfile=",
		"host=\xff password=\xfe secret",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, message string) {
		redacted := redactCredentials(message)
		// The one invariant that holds for every input: a message with no parameter and no URL
		// in it is returned unchanged, so redaction cannot corrupt an ordinary error.
		if !strings.Contains(message, "://") && !strings.ContainsAny(message, "=") &&
			redacted != message {
			t.Errorf("an ordinary message was rewritten:\n%q ->\n%q", message, redacted)
		}
	})
}
