// Package secrets refuses placeholder and weak credentials at boot.
//
// # Why this exists (#748)
//
// `deploy/.env.example` ships a value for every secret, so that `cp .env.example .env` yields
// a file with nothing missing. Until this package, those values were accepted without a word:
// a stack brought up from an unedited copy ran with `POSTGRES_PASSWORD=change-me`, an
// object-store secret that says "please change" in its own text, and a TURN secret anyone reading this
// repository could use to mint credentials against it. Nothing failed, so nothing told the
// operator. The signing key already refused to start (internal/config's loadSigningKey), and
// this gives every other secret the same treatment.
//
// # What is refused
//
//   - Known placeholders: every literal example value `deploy/.env.example` has ever shipped,
//     plus the words people type when they mean "fill this in later" (`change-me`,
//     `changeme`, `replace-me`, `placeholder`, ...). Matched case-insensitively, as a
//     substring for the multi-word markers, because `CHANGE_ME_openssl_rand_hex_32` and
//     `cadre-dev-secret-please-change` are the shapes that actually get deployed.
//   - Short values, below a per-secret minimum the caller states.
//   - Values with almost no distinct characters (`aaaaaaaaaaaaaaaaaaaa`), which pass a length
//     check and are not secrets.
//
// It cannot measure entropy, and it does not pretend to: a 32-character English sentence
// passes. The generate commands in `.env.example` are what produce a real secret; this is the
// floor that stops the example file from being deployed as-is.
//
// # Messages never quote the value
//
// A problem string names the variable and what is wrong with it. It never contains the value
// or any part of it, not even the placeholder word it matched: these strings are printed to a
// log, and a log is the wrong place for a credential, including a weak one that is about to be
// replaced. The value's length is reported, since that is what the operator has to fix.
package secrets

import (
	"fmt"
	"net"
	"net/url"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
)

// Minimums, in characters (bytes of the value as written, not decoded).
//
// Password is the floor for anything a human might choose and a service compares directly:
// Postgres, Redis, the object store's secret key. Sixteen characters of `openssl rand -hex`
// output is 64 bits, which is weak for a key and adequate for a password that is only ever
// checked by a server that rate-limits nothing: the point of the floor is to refuse the
// dictionary words and short defaults, and the compose network is the other half of the
// defence. Garage itself refuses an imported secret under 16.
//
// HMAC is for shared secrets that sign things an attacker can observe: coturn's
// `static-auth-secret` signs every TURN credential `GET /ice-servers` hands out, so a short
// one can be recovered offline from the credentials alone. 32 matches the ALTCHA key's
// existing floor and `openssl rand -hex 32` (64 characters) clears it with room.
const (
	MinPassword = 16
	MinHMAC     = 32
)

// minDistinct is the fewest distinct characters a secret may have. Low enough that no
// generated value comes near it (32 hex characters carry ~15 distinct ones), high enough to
// refuse `aaaa...`, `1234512345...` and `abababab...`.
const minDistinct = 6

// knownPlaceholders are values that have shipped in `deploy/.env.example`, or in the
// documentation beside it, as stand-ins for a real secret. Exact matches, compared after
// lowercasing. The short ones are below every length floor anyway and are listed so the message
// says "placeholder" rather than "too short", which is the more useful thing to be told, and so
// CheckPlaceholder (which has no floor) refuses them. `TestEnvExampleSecretsAreRefused` parses the real file and fails if one of its
// secret values is accepted, so a placeholder added there without being added here is caught.
var knownPlaceholders = []string{
	"change-me",
	"cadre-dev-secret-please-change",
	"change_me_openssl_rand_hex_32",
	"base64-32-bytes-from-openssl-rand",
	"password",
	"secret",
	"minioadmin", // the most widely published default S3 credential: a weak value, not a store we run
	"redis",
	"postgres",
	"cadre",
}

// placeholderMarkers are substrings that mark a value as a stand-in wherever they appear.
// They are chosen to be words a random generator does not produce: `openssl rand -hex` never
// emits a `-` or an `_`, and `-base64` output containing "change-me" is not a risk worth
// designing around.
var placeholderMarkers = []string{
	"change-me", "change_me", "changeme", "change-this", "changethis",
	"please-change", "please_change", "replace-me", "replace_me", "replaceme",
	"placeholder", "your-secret", "your_secret", "yoursecret", "your-password",
	"example", "openssl", "fill-me", "fillme", "xxxxxx",
}

// Check returns a problem describing why value is unacceptable as the secret named name, or ""
// when it is acceptable. An empty value is *not* checked here: whether a secret is required is
// the caller's rule, and each caller already has one.
func Check(name, value string, min int) string {
	if value == "" {
		return ""
	}
	if reason := placeholder(value); reason != "" {
		return fmt.Sprintf("%s is %s; generate a real one (see deploy/.env.example for the "+
			"command) (value not shown)", name, reason)
	}
	if len(value) < min {
		return fmt.Sprintf("%s is %d characters, need at least %d; generate one with "+
			"`openssl rand -hex 32` (value not shown)", name, len(value), min)
	}
	if distinct(value) < minDistinct {
		return fmt.Sprintf("%s uses fewer than %d distinct characters, which no generated secret "+
			"does; generate one with `openssl rand -hex 32` (value not shown)", name, minDistinct)
	}
	return ""
}

// CheckPlaceholder refuses only placeholders, with no length floor: for credentials a third
// party issues (an SMTP provider's password), where this deployment does not choose the length
// but the example file's `password` is still a value somebody forgot to replace.
func CheckPlaceholder(name, value string) string {
	if value == "" {
		return ""
	}
	if reason := placeholder(value); reason != "" {
		return fmt.Sprintf("%s is %s; set the real credential (value not shown)", name, reason)
	}
	return ""
}

func placeholder(value string) string {
	lower := strings.ToLower(value)
	for _, known := range knownPlaceholders {
		if lower == known {
			return "a placeholder value from the example configuration"
		}
	}
	for _, marker := range placeholderMarkers {
		if strings.Contains(lower, marker) {
			// The marker is not named: a value may *be* the marker, and then naming it would
			// print the value.
			return "a placeholder (it contains a word that marks a stand-in value)"
		}
	}
	return ""
}

func distinct(value string) int {
	seen := map[rune]struct{}{}
	for _, r := range value {
		seen[r] = struct{}{}
	}
	return len(seen)
}

// CheckPostgresPassword applies Check to the password a Postgres connection string carries.
//
// It is parsed with pgconn, the parser that will actually connect, rather than as a URL: libpq
// accepts a keyword/value DSN (`host=db password=... dbname=cadre`), a `?host=` parameter that
// overrides the URL's authority, a `password=` parameter, and a comma-separated host list it
// fails over across. Every one of those was a way past a `net/url` reading of the string, and
// the relay passes DATABASE_URL to pgx without a shape check of its own.
//
// # Loopback is exempt, deliberately
//
// When *every* host the DSN can connect to is loopback or a unix socket, nothing is checked.
// Such a password never crosses a network: the database is reachable only from the machine it
// runs on, where anyone who can reach it can already read the process environment holding the
// password. That is also the shape of the test harnesses and CI jobs in this repository
// (`postgresql://cadre:cadre@127.0.0.1:...`), and a check that failed them would be switched
// off by the first person it annoyed. Every deployed shape - compose's `postgres:5432`, a
// managed database's hostname - is checked.
//
// A DSN that does not parse returns "": the caller's own validation, or the connection attempt
// at boot, reports it with a better message than this could give.
func CheckPostgresPassword(name, dsn string, min int) string {
	if dsn == "" {
		return ""
	}
	config, err := pgconn.ParseConfig(dsn)
	if err != nil {
		return ""
	}
	local := isLocalHost(config.Host)
	for _, fallback := range config.Fallbacks {
		local = local && isLocalHost(fallback.Host)
	}
	if local || config.Password == "" {
		return ""
	}
	return Check("the password in "+name, config.Password, min)
}

// CheckURLPassword applies Check to the password in a redis:// or rediss:// URL's userinfo,
// which is the only place go-redis reads one from (it takes no `password=` parameter). The
// loopback exemption is CheckPostgresPassword's, for the same reason. A URL that does not parse
// returns "", for the caller's own validation to report.
func CheckURLPassword(name, raw string, min int) string {
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil || isLocalHost(parsed.Hostname()) {
		return ""
	}
	password, _ := parsed.User.Password()
	if password == "" {
		return ""
	}
	return Check("the password in "+name, password, min)
}

// isLocalHost is loopback, or a unix socket: an empty host, or an absolute path, which is how
// pgconn reports a socket directory.
func isLocalHost(host string) bool {
	if host == "" || strings.HasPrefix(host, "/") || strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
