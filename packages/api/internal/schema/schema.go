// Package schema holds one rule: what a schema name `cadre-api` will interpolate into SQL may
// look like.
//
// # Why a package for eleven lines of validation
//
// The name is *interpolated* into every statement this service runs -- `api.writer_generation`,
// `api.lifecycle_event`, `CREATE SCHEMA api` -- because an identifier cannot be a bind
// parameter. That makes this check the whole injection defence rather than a tidiness rule.
//
// It was previously written out three times (internal/config, internal/db, and by convention in
// the two store constructors, which checked only for the empty string). Three copies of a
// security boundary is three chances for one of them to drift, and the two constructors had
// already drifted: `lifecycle.NewStore("information_schema")` or
// `writergen.NewStore("public")` were accepted, and every statement those stores build would
// then name a schema Postgres or Prisma owns. The main path validated first, so this was
// defence in depth -- but a defence that rests on the caller having come through the right door
// is the one that fails when somebody adds a second door. Found in review.
//
// So: one implementation, called by internal/config (which reports it as a configuration
// problem), by internal/db (which re-checks whatever Config it is handed, however built), and
// by the store constructors (which panic, because a store built on an unusable schema is a
// programming error and there is no useful degraded behaviour).
package schema

import (
	"errors"
	"fmt"
	"strings"
)

// Reserved is Prisma's schema, and the one name this service must never own.
//
// The whole reason `cadre-api` owns a *separate* schema is that Prisma's drift detection
// inspects only the schema named in its datasource. Point `cadre-api` at `public` and every
// goose-created table becomes drift, which is what makes `prisma migrate dev` offer to reset the
// database.
const Reserved = "public"

// MaxLength is Postgres's identifier limit (NAMEDATALEN - 1).
const MaxLength = 63

// systemSchemas are the names Postgres itself owns.
//
// `pg_*` is covered by the prefix rule below -- CREATE SCHEMA refuses those outright, so a
// mistake there fails loudly. `information_schema` is the dangerous one and was accepted until
// review caught it: it is lower case, needs no quoting, and passes every character rule, but
// `CREATE SCHEMA IF NOT EXISTS information_schema` *succeeds silently* against the schema that
// already exists, after which goose would create this service's tables inside the SQL-standard
// catalogue and every query would run alongside the system views.
var systemSchemas = map[string]struct{}{
	"information_schema": {},
}

// Validate reports whether a name may be interpolated into this service's SQL.
//
// The rule is `[a-z_][a-z0-9_]*`, which is an identifier needing no quoting, so there is no
// quoting or escaping question to get wrong. Lower case only because Postgres folds unquoted
// identifiers to lower case, so accepting "API" would produce a configuration that says one
// thing and a database that contains another.
//
// The returned error is a fragment ("is 64 characters; ...", `starts with "pg_", ...`) rather
// than a sentence, so each caller can prefix it with whatever names the offending value in its
// own vocabulary -- an environment variable, a struct field, a constructor argument.
//
// # What it deliberately does not check
//
// SQL **reserved words**. A schema named `select` passes every rule here and then fails at
// `CREATE SCHEMA select` with a syntax error. Raised in review as a gap; left open on purpose,
// because the failure it produces is a loud one at startup that quotes the statement, not drift
// and not an injection -- while the fix would be a copy of PostgreSQL's keyword list, which is
// version-dependent and would itself drift, silently and in the direction of rejecting names
// that are actually fine. A list that must track the server it is not compiled against is worse
// than the syntax error it prevents.
func Validate(name string) error {
	if name == "" {
		return errors.New("is empty; without a schema name every statement would run in whatever " +
			"the server's default search_path is, which is `" + Reserved + "`")
	}
	if name == Reserved {
		return fmt.Errorf("is %q, the schema Prisma manages; cadre-api must own a separate one "+
			"or every goose-created table becomes Prisma drift", Reserved)
	}
	if _, system := systemSchemas[name]; system {
		return fmt.Errorf("is %q, which Postgres owns; CREATE SCHEMA IF NOT EXISTS would succeed "+
			"against the existing one and this service's tables would land in the system catalogue",
			name)
	}
	if len(name) > MaxLength {
		return fmt.Errorf("is %d characters; Postgres truncates identifiers at %d", len(name), MaxLength)
	}
	if strings.HasPrefix(name, "pg_") {
		return errors.New(`starts with "pg_", which Postgres reserves`)
	}
	for i, r := range name {
		isLower := r >= 'a' && r <= 'z'
		isDigit := r >= '0' && r <= '9'
		switch {
		case isLower || r == '_':
		case isDigit && i > 0:
		default:
			return fmt.Errorf("contains %q; use lower-case letters, digits and underscores, "+
				"starting with a letter or underscore, so the name never needs quoting", r)
		}
	}
	return nil
}

// MustBeUsable is Validate for a constructor: it panics rather than returning.
//
// A store is built once, at startup, from a value internal/config has already validated. A name
// that fails here is therefore a programming error -- a literal in a test, or a caller that
// bypassed configuration -- and there is no degraded mode to fall back to: every statement the
// store would build names the schema. `owner` names the constructor so the panic says which one.
func MustBeUsable(owner, name string) {
	if err := Validate(name); err != nil {
		panic(fmt.Sprintf("%s: schema %q %s", owner, name, err))
	}
}
