// Package db is `cadre-api`'s Postgres access: two bounded pools, a startup connectivity
// check, and the redaction that keeps the connection string out of every error this package
// can produce.
//
// # Why database/sql over pgxpool
//
// pgx is the driver either way; the choice is between its native `pgxpool.Pool` and
// `database/sql` driven through `pgx/v5/stdlib`. This package uses `database/sql`, for one
// concrete reason: goose applies migrations through a `*sql.DB` and has no pgxpool entry
// point. Using pgxpool for queries would therefore mean *two* pools against one database --
// two sets of bounded settings to keep in step, two places for the read-only session setting
// to be applied or forgotten, and twice the connection budget. pgxpool's advantages (a
// native protocol-level API, `CopyFrom`, per-connection state hooks) buy nothing here: this
// slice reads three tables and asserts one row. One pool type, driven by the standard
// interface every dependency already speaks.
//
// # The DSN is a credential
//
// Every error this package returns that could be carrying the connection string passes through
// redactError: a parse, a dial, a migration, a query. Two do not, because they cannot carry it
// -- Open's own schema-validation refusal, and the pool-close errors Close joins. pgx's own
// errors quote the connection string they failed to dial -- password included -- and the
// natural place to print a startup error is a log line, which is how a database password gets
// published.
// Spec 2a shipped exactly that defect and review caught it. So the rule here is not "remember
// not to log the DSN"; it is that no error carrying it can escape this package.
package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"

	"github.com/AlayaGear/gear-cadre/services/api/internal/schema"
)

// Pool sizing. Deliberately small and explicit, because `database/sql`'s defaults are the
// wrong shape for a service behind a connection-limited Postgres: MaxOpenConns defaults to
// *unlimited*, so a request spike opens connections until the server refuses them, which
// turns a latency blip into `too many clients already` for every other client of the
// database -- including the relay, which shares this instance (§4.6: shared instance is fine,
// shared tables are not).
const (
	// Enough for the read path this service has plus headroom; far below Postgres's default
	// max_connections of 100, which the relay is also drawing from.
	DefaultMaxOpenConns = 10
	// Idle conns are kept below open conns so a quiet period returns capacity to the server
	// rather than holding it.
	DefaultMaxIdleConns = 5
	// Postgres does not time out an idle client, so without this a connection killed by a
	// NAT or a failover sits in the pool as a usable-looking corpse until it is next used.
	DefaultConnMaxIdleTime = 5 * time.Minute
	// Recycling on age is what makes a failover recover without a restart: a pool of
	// long-lived connections pinned to the demoted primary otherwise stays pinned.
	DefaultConnMaxLifetime = 30 * time.Minute
	// A startup check that hangs is worse than one that fails: a container that never
	// finishes booting is not restarted by a healthcheck, because it never starts being
	// checked.
	DefaultConnectTimeout = 5 * time.Second
)

// The schema rule lives in internal/schema. It was a near-copy of internal/config's here, on
// the argument that internal/db must not depend on the configuration package for a check it
// performs on every Config it is handed however that Config was built -- which is right about
// the dependency and wrong about the duplication: a leaf package with the rule in it satisfies
// both. The two copies had already drifted in their error wording, and a third and fourth copy
// (the store constructors) had drifted in substance.

// Config is what Open needs. Zero values for the pool fields take the defaults above.
type Config struct {
	// URL is the Postgres DSN. Carries a password; never logged, never returned in an error.
	URL string
	// Schema is the schema `cadre-api` owns, already validated as a bare lower-case
	// identifier by internal/config. Interpolated into DDL and into `search_path`, which is
	// safe precisely because of that validation.
	Schema string

	MaxOpenConns    int
	MaxIdleConns    int
	ConnMaxIdleTime time.Duration
	ConnMaxLifetime time.Duration
	ConnectTimeout  time.Duration
}

// DB holds the two pools this service needs and the schema it owns.
//
// Two pools, not one, because they differ in a way no amount of care in the calling code can
// enforce: Reader's sessions run with `default_transaction_read_only=on`, so Postgres itself
// refuses a write on them. See OpenReadOnly.
type DB struct {
	// Writer serves the objects `cadre-api` owns: its migrations and the writer-generation
	// row. Read-write, and scoped by `search_path` to the owned schema only.
	Writer *sql.DB
	// Reader serves the identity tables in `public`, which the relay still owns (§10.1:
	// "deploys read-only against it").
	//
	// Its sessions run with `default_transaction_read_only=on`, so Postgres refuses an
	// ordinary INSERT/UPDATE/DELETE/DDL on them. That is *defence in depth, not a capability
	// boundary*, and the distinction was corrected in review: a session-level GUC is session
	// state, so code holding this pool could re-enable writes with `SET
	// default_transaction_read_only = off` or `SET TRANSACTION READ WRITE`, and the setting
	// says nothing about temporary objects or a VOLATILE function's side effects.
	//
	// The capability boundary is a **database role granted only SELECT** on the relay's tables.
	// That is a deployment action (a GRANT), not a code change, and it is not part of this
	// slice; until it exists, "read-only" here means "the code has no write path and the
	// server rejects the obvious ones", which is what the tests assert.
	Reader *sql.DB

	schema string
}

// Schema returns the schema `cadre-api` owns.
func (d *DB) Schema() string { return d.schema }

// Open builds both pools and proves the connection works before returning.
//
// Fails fast and diagnosably: the error names what step failed and what Postgres said, with
// the DSN removed. It does *not* retry. A supervisor restarting a container that cannot reach
// its database is the right backoff, and it is visible in the restart count; an in-process
// retry loop makes the same failure look like a slow boot.
func Open(ctx context.Context, cfg Config) (*DB, error) {
	// Both checks are re-done here rather than trusted to internal/config, because a Config is
	// a plain struct that any caller -- including every test in this repo -- can build by hand,
	// and internal/config is only on the path when the value came from the environment. An
	// earlier version checked only for the empty string, which left `Config{Schema: "public"}`
	// accepted: EnsureSchema and goose would then deliberately operate in Prisma's schema,
	// creating exactly the drift the whole design exists to avoid. Caught in review.
	if err := schema.Validate(cfg.Schema); err != nil {
		// The schema name is interpolated into DDL below, because an identifier cannot be a
		// bind parameter. This is the injection defence, so it is enforced at the point of use
		// and not only at the point of configuration.
		return nil, fmt.Errorf("db.Open: Config.Schema %q is unusable: it %w", cfg.Schema, err)
	}

	writer, err := open(cfg, false)
	if err != nil {
		return nil, err
	}
	reader, err := open(cfg, true)
	if err != nil {
		_ = writer.Close()
		return nil, err
	}

	database := &DB{Writer: writer, Reader: reader, schema: cfg.Schema}

	// Connectivity check, bounded. Both pools, because a working writer says nothing about
	// the reader: they carry different session parameters, and a `search_path` or a
	// read-only setting the server rejects would otherwise surface on the first real query.
	timeout := cfg.ConnectTimeout
	if timeout <= 0 {
		timeout = DefaultConnectTimeout
	}
	checkCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for _, probe := range []struct {
		name string
		pool *sql.DB
	}{{"writer", writer}, {"reader", reader}} {
		if err := probe.pool.PingContext(checkCtx); err != nil {
			_ = database.Close()
			return nil, fmt.Errorf("cannot reach Postgres on the %s pool (checked for %s): %w",
				probe.name, timeout, redactError(err, cfg.URL))
		}
	}
	return database, nil
}

// open builds one pool. readOnly decides whether Postgres will accept a write on it.
func open(cfg Config, readOnly bool) (*sql.DB, error) {
	connConfig, err := pgx.ParseConfig(cfg.URL)
	if err != nil {
		// pgx quotes the DSN it could not parse. internal/config has already checked the
		// coarse shape, so this is a spelling pgx dislikes; the reason is kept, the value is
		// not.
		return nil, fmt.Errorf("the Postgres connection string is unusable: %w", redactError(err, cfg.URL))
	}

	if connConfig.RuntimeParams == nil {
		connConfig.RuntimeParams = map[string]string{}
	}

	// `search_path` is set to the owned schema *alone* -- `public` is deliberately absent.
	//
	// What this buys, precisely: an *unqualified* CREATE in a migration lands in the owned
	// schema and cannot silently land in the schema Prisma diffs. It also gives effect to the
	// standing rule from the constraint inventory (§7) that api-schema DDL must not depend on
	// `public`, since pgcrypto lives there and its functions become unreachable unqualified.
	//
	// What it does **not** buy, corrected in review: this is not authorization. `search_path`
	// is session state that a later statement can change, and a migration can always write
	// `CREATE TABLE public.x` explicitly. Nothing but role privileges can *prevent* that. The
	// enforcement that matters is therefore the test -- TestMigrateCreatesNothingInPublic
	// enumerates every relation in `public` after migrating -- and that test is the fence,
	// with this setting merely making the default safe.
	connConfig.RuntimeParams["search_path"] = cfg.Schema
	// Keep Postgres now() aligned with UTC instants bound by Go for timestamp-without-time-zone
	// columns such as archive upload slots and expiry fields.
	connConfig.RuntimeParams["TimeZone"] = "UTC"

	if readOnly {
		// `default_transaction_read_only=on` applies to every transaction on the session,
		// including the implicit one around a bare statement, so an ordinary write on this
		// pool fails with SQLSTATE 25006. See the DB.Reader doc for what this does and does
		// not guarantee: it is defence in depth behind a repository that has no write path,
		// not a capability boundary. A GRANT-limited role is the capability boundary.
		connConfig.RuntimeParams["default_transaction_read_only"] = "on"
	}

	// stdlib.OpenDB rather than sql.Open with a registered DSN: RegisterConnConfig stores the
	// config in a process-global map keyed by a generated name and never releases it, which
	// leaks an entry per call. OpenDB takes the config directly.
	pool := stdlib.OpenDB(*connConfig)

	maxOpen := cfg.MaxOpenConns
	if maxOpen <= 0 {
		maxOpen = DefaultMaxOpenConns
	}
	maxIdle := cfg.MaxIdleConns
	if maxIdle <= 0 {
		maxIdle = DefaultMaxIdleConns
	}
	if maxIdle > maxOpen {
		// database/sql silently reduces idle to open, which would make a misconfiguration
		// invisible; clamping here keeps the two settings coherent and intentional.
		maxIdle = maxOpen
	}
	idleTime := cfg.ConnMaxIdleTime
	if idleTime <= 0 {
		idleTime = DefaultConnMaxIdleTime
	}
	lifetime := cfg.ConnMaxLifetime
	if lifetime <= 0 {
		lifetime = DefaultConnMaxLifetime
	}
	pool.SetMaxOpenConns(maxOpen)
	pool.SetMaxIdleConns(maxIdle)
	pool.SetConnMaxIdleTime(idleTime)
	pool.SetConnMaxLifetime(lifetime)
	return pool, nil
}

// EnsureSchema creates the owned schema if it is absent.
//
// Runs before goose, because goose's version table lives in this schema and goose creates
// that table before applying any migration -- so "the first migration creates the schema"
// cannot work. Idempotent, so every boot may call it.
//
// The name is interpolated, which is safe only because internal/config restricted it to
// `[a-z_][a-z0-9_]*`: an identifier cannot be a bind parameter, so validation is the whole
// defence.
func (d *DB) EnsureSchema(ctx context.Context) error {
	if _, err := d.Writer.ExecContext(ctx, `CREATE SCHEMA IF NOT EXISTS `+d.schema); err != nil {
		return fmt.Errorf("cannot create schema %q: %w", d.schema, redactError(err, ""))
	}
	return nil
}

// Ping is the /health probe's round trip: the cheapest statement that proves the connection
// works. Errors are redacted like everything else here, though the health route discards the
// reason entirely -- see internal/server.
func (d *DB) Ping(ctx context.Context) error {
	var one int
	if err := d.Reader.QueryRowContext(ctx, "SELECT 1").Scan(&one); err != nil {
		return redactError(err, "")
	}
	return nil
}

// Close releases both pools. Safe on a partially constructed DB.
func (d *DB) Close() error {
	var errs []error
	if d.Writer != nil {
		errs = append(errs, d.Writer.Close())
	}
	if d.Reader != nil {
		errs = append(errs, d.Reader.Close())
	}
	return errors.Join(errs...)
}

// redactPlaceholder is what replaces a connection string inside an error message.
const redactPlaceholder = "[dsn redacted]"

// redactError strips the connection string from an error's message.
//
// Two layers, because pgx reveals the DSN two ways. If `dsn` is non-empty its literal text is
// replaced -- that catches `pgx.ParseConfig`, which quotes the whole string. Then anything
// shaped like `scheme://user:password@` is replaced regardless of whether the caller passed
// a DSN, which catches the errors that quote a *reconstructed* URL, and any future error that
// embeds a DSN this function was never told about.
//
// Returns a plain error rather than wrapping: wrapping would keep the original message
// reachable through Unwrap and errors.Error, so a caller printing `%+v` or a logger walking
// the chain would print exactly what this function exists to remove.
//
// **That flattening discards the typed error, SQLSTATE included** -- `errors.As(err,
// **pgconn.PgError)` will not match downstream of this function. That is a real cost, accepted
// deliberately for the paths that use it (Open, EnsureSchema, Migrate, MigrationVersion,
// Ping), none of which branches on a SQLSTATE: they either fail startup or feed a
// three-valued health status. A future caller that needs to distinguish 40001 from 42501 must
// extract the code before redacting rather than after.
func redactError(err error, dsn string) error {
	if err == nil {
		return nil
	}
	message := err.Error()
	if dsn != "" {
		message = strings.ReplaceAll(message, dsn, redactPlaceholder)
	}
	return errors.New(redactCredentials(message))
}

// passwordParams are the query-parameter names that carry a secret in a Postgres URL.
//
// `?password=` is a real pgx spelling, not a hypothetical: pgx accepts connection settings as
// URL query parameters, so `postgresql://cadre@host/db?password=secret` is a valid DSN with no
// userinfo at all. An earlier version of this function scanned only the authority and stopped
// at the first `/`, which kept that query string verbatim -- the password survived redaction.
// Caught in review; the fix is to treat the whole URL token as one unit (below) and to test
// this shape explicitly.
var passwordParams = []string{"password=", "sslpassword=", "passfile="}

// passwordKeywords are the same names as they appear in a libpq keyword/value string, where the
// `=` may be surrounded by whitespace. Kept separate from passwordParams because the URL form
// above has no such latitude: matching a bare name inside a URL would redact a host called
// `passwordless.internal`.
var passwordKeywords = []string{"password", "sslpassword", "passfile"}

// redactCredentials replaces every URL in a string that carries a credential.
//
// The unit of replacement is the whole URL token -- scheme through query string -- not just the
// authority. Splitting more finely is what let `?password=` through, and a host is not worth
// the risk of getting the split wrong again. A URL with no credential anywhere in it is kept,
// because `postgres://db.internal:5432/cadre` tells an operator which host failed and reveals
// nothing.
//
// Hand-rolled rather than regexp: this runs on an error path that may already be a failure
// under load, and a scanner is clearer than a pattern with this many escapes.
func redactCredentials(message string) string {
	const marker = "://"
	var out strings.Builder
	rest := message
	for {
		at := strings.Index(rest, marker)
		if at < 0 {
			out.WriteString(scrubKeywordPasswords(rest))
			return out.String()
		}
		// Walk back over the scheme so `dial error: postgres://u:p@host` keeps the prefix and
		// loses only the URL.
		start := at
		for start > 0 && isSchemeByte(rest[start-1]) {
			start--
		}
		// Consume to the end of the whole URL token. Only whitespace and quoting/bracketing
		// characters terminate it - deliberately *not* `/` or `?`, which are part of the URL
		// and which a password may legitimately contain once percent-encoded.
		end := at + len(marker)
		for end < len(rest) && !isURLTerminator(rest[end]) {
			end++
		}
		token := rest[at+len(marker) : end]
		out.WriteString(scrubKeywordPasswords(rest[:start]))
		if carriesCredential(token) {
			out.WriteString(redactPlaceholder)
		} else {
			out.WriteString(rest[start:end])
		}
		rest = rest[end:]
	}
}

// carriesCredential reports whether a URL token past its `://` holds a secret.
func carriesCredential(token string) bool {
	// Userinfo detection: an `@` **anywhere** in the token means credentials, full stop.
	//
	// Two narrower rules were tried and both leaked. Truncating at the first `/` failed on a
	// password containing `/`; truncating at the first `?` failed on one containing `?`. pgx
	// accepts both unencoded even though RFC 3986 says they should be percent-encoded, and
	// every such truncation point pushes the `@` out of view and reports a credentialed DSN as
	// clean. Each was caught by TestRedactErrorHandlesAwkwardPasswords rather than reasoned
	// about, which is why the rule is now the crude one.
	//
	// The trade is deliberate and one-directional: a URL whose *path or query* contains `@` and
	// no credentials is now redacted unnecessarily. Over-redacting a host costs a diagnostic;
	// under-redacting costs a password.
	if strings.Contains(token, "@") {
		return true
	}
	lowered := strings.ToLower(token)
	for _, param := range passwordParams {
		if strings.Contains(lowered, param) {
			return true
		}
	}
	return false
}

// scrubKeywordPasswords removes `password=...` from libpq keyword/value DSNs.
//
// internal/config only accepts `postgres://` URLs, so a keyword/value DSN cannot arrive through
// configuration -- but pgx composes and quotes connection text internally, and this costs one
// scan of an error string. Belt and braces on the path whose whole job is not leaking a secret.
//
// # One forward pass, with an explicit offset
//
// The first version rewrote the string in place and searched the *rewritten* string from index
// zero on every iteration, so a fragment carrying the same parameter twice
// (`password=one password=two`) re-found and re-replaced the first match forever. The `next`
// guard computed the right thing and the loop body ignored it, so it never fired. Any error
// text containing a doubled parameter therefore hung its caller -- and the callers here are
// startup and /health. Found in review; TestRedactErrorTerminatesOnRepeatedKeywordParameters
// is the regression.
//
// Hence the shape below: the input is never mutated, the scan resumes from an offset that
// **strictly increases** every iteration (the value may be empty, but the parameter name that
// precedes it is not), and the output is built once. Termination is a property of the loop
// rather than of the data.
//
// The parameter name must be spelled `name=` with no spaces around the `=`, which is what pgx
// composes; libpq's tolerance of `password = x` is deliberately not matched, because widening
// the match to a bare name would redact any prose containing the word.
func scrubKeywordPasswords(fragment string) string {
	lowered := asciiLower(fragment)
	var out strings.Builder
	offset := 0
	for offset < len(fragment) {
		valueStart := -1
		for _, keyword := range passwordKeywords {
			found := indexAssignment(lowered, offset, keyword)
			if found < 0 {
				continue
			}
			if valueStart < 0 || found < valueStart {
				valueStart = found
			}
		}
		if valueStart < 0 {
			break
		}
		out.WriteString(fragment[offset:valueStart])
		out.WriteString(redactPlaceholder)
		offset = endOfKeywordValue(fragment, valueStart)
	}
	if offset == 0 {
		// Nothing matched; return the input rather than a copy of it.
		return fragment
	}
	out.WriteString(fragment[offset:])
	return out.String()
}

// indexAssignment finds `keyword`, optional whitespace, `=`, optional whitespace at or after
// `from`, and returns where the value begins. -1 if there is no such assignment.
//
// The whitespace is why this is not a `strings.Index` of `keyword+"="`. libpq accepts
// `password = secret`, and the first version of this scanner matched only the spelling pgx
// composes, so a spaced one passed through untouched with the password in it. Found in review.
//
// Requiring the `=` is what keeps prose intact: "the password is wrong" does not match, so an
// error message that merely mentions the word is still readable.
func indexAssignment(lowered string, from int, keyword string) int {
	for search := from; search < len(lowered); {
		found := strings.Index(lowered[search:], keyword)
		if found < 0 {
			return -1
		}
		at := search + found
		i := skipSpaces(lowered, at+len(keyword))
		if i < len(lowered) && lowered[i] == '=' {
			return skipSpaces(lowered, i+1)
		}
		// Not an assignment: resume after the name, which is what makes this terminate.
		search = at + len(keyword)
	}
	return -1
}

// asciiLower folds A-Z byte by byte, so the result is **the same length** as its input and an
// index into one is an index into the other.
//
// `strings.ToLower` is not usable here and the difference is a crash, not a nicety: it decodes
// UTF-8, and every invalid byte becomes U+FFFD, which is three bytes. An error message carrying
// one stray byte -- a driver quoting bytes from a network, a filename in the wrong encoding --
// therefore produced a lowered copy *longer* than the original, and every index taken from it
// then sliced the original out of range. That is a panic on the path whose entire job is to keep
// a startup or health error from leaking a password, so it turned a redaction into a crash.
// Found by fuzzing this function; the seed corpus in db_test.go keeps the case.
//
// Folding only ASCII is correct for what is matched: the parameter names are ASCII, and a
// non-ASCII byte cannot be part of one.
func asciiLower(s string) string {
	folded := []byte(s)
	for i, b := range folded {
		if b >= 'A' && b <= 'Z' {
			folded[i] = b + ('a' - 'A')
		}
	}
	return string(folded)
}

func skipSpaces(s string, i int) int {
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	return i
}

// endOfKeywordValue returns the index just past the value starting at `start`.
//
// Two libpq spellings the first version got wrong, both found in review:
//
//   - A **single-quoted** value is how a password containing a space is written. The unquoted
//     scan below stops at `'` because a quote terminates a URL token, so `password='secret
//     value'` had the placeholder inserted before the opening quote and kept the secret. A
//     quoted value is therefore consumed whole.
//   - A **backslash** escapes the next character in either form, so `password=one\ two` is one
//     value containing a space. Stopping at that space left `two` -- part of the password -- in
//     the message.
func endOfKeywordValue(fragment string, start int) int {
	const quote, escape = '\'', '\\'
	i := start
	if i < len(fragment) && fragment[i] == quote {
		for i++; i < len(fragment); i++ {
			if fragment[i] == escape {
				i++ // skip the escaped byte, whatever it is
				continue
			}
			if fragment[i] == quote {
				return i + 1
			}
		}
		// Unterminated quote: everything after it is part of the value, so redact to the end
		// rather than leaving a tail that may be the secret.
		return len(fragment)
	}
	for i < len(fragment) {
		if fragment[i] == escape {
			i += 2 // the escaped byte is part of the value even if it is a space
			continue
		}
		if isURLTerminator(fragment[i]) || fragment[i] == '&' {
			break
		}
		i++
	}
	if i > len(fragment) {
		// A trailing backslash escaping nothing.
		return len(fragment)
	}
	return i
}

func isSchemeByte(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '+' || b == '-' || b == '.'
}

// isURLTerminator reports whether b ends a URL token inside a prose error message.
func isURLTerminator(b byte) bool {
	switch b {
	case ' ', '\t', '\n', '\r', '"', '\'', ',', ')', ';', '>', '`':
		return true
	}
	return false
}
