package secrets

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A value produced by the command every refusal message recommends (`openssl rand -hex 32`).
const generated = "3f9c2a7be41d0856c3b9e27f10a4d6c85b2e9f7a1c3d0e4b6a8f2c5d7e9b1a30"

func TestCheckAcceptsGeneratedSecrets(t *testing.T) {
	for _, value := range []string{
		generated,
		generated[:MinPassword],
		"k7Qp2Zr9Vx4Lm8Nw3Bt6Yc1Hf5Dj0Gs=", // openssl rand -base64 24
		"cadre-drill-secret-value",         // deploy-drill.yml's own values must keep booting
		"cadre-drill-password",
	} {
		if problem := Check("S", value, MinPassword); problem != "" {
			t.Errorf("Check(%q) = %q, want accepted", value, problem)
		}
	}
}

func TestCheckRefusesPlaceholdersWeakAndDegenerateValues(t *testing.T) {
	cases := []struct {
		value string
		min   int
		want  string
	}{
		{"change-me", MinPassword, "placeholder"},
		{"CHANGE-ME", MinPassword, "placeholder"},
		{"CHANGE_ME_openssl_rand_hex_32", MinHMAC, "placeholder"},
		{"cadre-dev-secret-please-change", MinPassword, "placeholder"},
		{"base64-32-bytes-from-openssl-rand", MinPassword, "placeholder"},
		{"my-changeme-password-1234567890", MinPassword, "placeholder"},
		{"replace-me-with-something-long-enough", MinPassword, "placeholder"},
		{"password", MinPassword, "placeholder"},
		{"replaceme", MinPassword, "placeholder"}, // the value *is* a marker: naming it would leak it
		{"minioadmin", MinPassword, "placeholder"},
		{"hunter2", MinPassword, "need at least 16"},
		{generated[:31], MinHMAC, "need at least 32"},
		{"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", MinHMAC, "distinct"},
		{"ababababababababababab", MinPassword, "distinct"},
	}
	for _, tc := range cases {
		problem := Check("SOME_SECRET", tc.value, tc.min)
		if !strings.Contains(problem, tc.want) {
			t.Errorf("Check(%q) = %q, want it to mention %q", tc.value, problem, tc.want)
		}
		if !strings.Contains(problem, "SOME_SECRET") {
			t.Errorf("Check(%q) = %q, want it to name the variable", tc.value, problem)
		}
		if strings.Contains(strings.ToLower(problem), strings.ToLower(tc.value)) {
			t.Errorf("Check(%q) quoted the value into its message: %q", tc.value, problem)
		}
	}
}

func TestCheckLeavesUnsetToTheCaller(t *testing.T) {
	if problem := Check("S", "", MinHMAC); problem != "" {
		t.Fatalf("an unset secret is the caller's rule, got %q", problem)
	}
}

func TestCheckPlaceholderHasNoLengthFloor(t *testing.T) {
	if problem := CheckPlaceholder("SMTP_URL", "pw1"); problem != "" {
		t.Errorf("a short provider-issued password was refused: %q", problem)
	}
	if problem := CheckPlaceholder("SMTP_URL", "password"); !strings.Contains(problem, "placeholder") {
		t.Errorf("the example file's `password` was accepted: %q", problem)
	}
}

func TestCheckPostgresPassword(t *testing.T) {
	// pgconn fills an absent password from PGPASSWORD and ~/.pgpass, and an absent host from
	// PGHOST; pin them so a developer's environment cannot change the answers below.
	t.Setenv("PGPASSWORD", "")
	t.Setenv("PGHOST", "")
	t.Setenv("PGPASSFILE", filepath.Join(t.TempDir(), "none"))
	cases := []struct {
		name   string
		dsn    string
		refuse bool
	}{
		{"compose, example password", "postgresql://cadre:change-me@postgres:5432/cadre", true},
		{"compose, short password", "postgresql://cadre:hunter2@postgres:5432/cadre", true},
		{"compose, generated password", "postgresql://cadre:" + generated + "@postgres:5432/cadre", false},
		{"query-string password", "postgresql://cadre@db.internal/cadre?password=change-me", true},
		{"query-string host", "postgresql://cadre:hunter2@/cadre?host=db.internal", true},
		{"query-string host overrides a loopback authority", "postgresql://cadre:hunter2@localhost/cadre?host=db.remote", true},
		{"multi-host list failing over to a remote", "postgresql://cadre:hunter2@/cadre?host=/tmp,db.remote", true},
		{"keyword/value DSN", "host=db.remote password=change-me dbname=cadre user=cadre", true},
		{"keyword/value DSN on loopback", "host=127.0.0.1 password=cadre dbname=cadre user=cadre", false},
		{"unix socket directory", "postgresql://cadre:cadre@/cadre?host=/var/run/postgresql", false},
		{"loopback CI harness", "postgresql://cadre:cadre@127.0.0.1:5432/cadre_api_test_ci", false},
		{"localhost", "postgresql://cadre:cadre@localhost:15433/cadre", false},
		{"IPv6 loopback", "postgresql://cadre:cadre@[::1]:5432/cadre", false},
		{"no password at all", "postgresql://cadre@db.internal/cadre", false},
		{"unparseable is the caller's to report", "postgresql://cadre:%zz@db/cadre", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			problem := CheckPostgresPassword("DATABASE_URL", tc.dsn, MinPassword)
			if (problem != "") != tc.refuse {
				t.Fatalf("CheckPostgresPassword(%q) = %q, want refused=%v", tc.dsn, problem, tc.refuse)
			}
			if problem != "" && !strings.Contains(problem, "DATABASE_URL") {
				t.Errorf("the problem does not name the variable: %q", problem)
			}
		})
	}
}

func TestCheckURLPassword(t *testing.T) {
	cases := []struct {
		name   string
		url    string
		refuse bool
	}{
		{"example password", "redis://:change-me@redis:6379", true},
		{"ACL user, short password", "redis://cadre:hunter2@redis:6379", true},
		{"generated password", "redis://:" + generated + "@redis:6379", false},
		{"TLS, generated password", "rediss://:" + generated + "@cache.example.net:6380", false},
		{"no password", "redis://redis:6379", false},
		{"loopback", "redis://:redis@127.0.0.1:6379", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			problem := CheckURLPassword("CADRE_RELAY_REDIS_URL", tc.url, MinPassword)
			if (problem != "") != tc.refuse {
				t.Fatalf("CheckURLPassword(%q) = %q, want refused=%v", tc.url, problem, tc.refuse)
			}
		})
	}
}

// The drift guard. Every secret `deploy/.env.example` ships a value for must be refused by the
// rule the binaries apply to it, so the example file cannot be deployed unedited. Parsed from
// the real file rather than restated here, so a placeholder added there and not here fails.
func TestEnvExampleSecretsAreRefused(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "deploy", ".env.example")
	file, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer file.Close()

	// The secrets the binaries check, and the minimum each is checked against. A secret the
	// example file leaves empty (ALTCHA_HMAC_KEY) is skipped: empty is "off", not a placeholder.
	// POSTGRES_PASSWORD and REDIS_PASSWORD reach the binaries inside DATABASE_URL and
	// CADRE_RELAY_REDIS_URL, which compose builds from them.
	rules := map[string]int{
		"POSTGRES_PASSWORD":     MinPassword,
		"REDIS_PASSWORD":        MinPassword,
		"S3_SECRET_ACCESS_KEY":  MinPassword,
		"TURN_SECRET":           MinHMAC,
		"ALTCHA_HMAC_KEY":       MinHMAC,
		"CADRE_API_SIGNING_KEY": MinHMAC,
	}
	seen := map[string]bool{}
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		min, isSecret := rules[key]
		if !isSecret {
			continue
		}
		seen[key] = true
		if value == "" {
			continue
		}
		if Check(key, value, min) == "" {
			t.Errorf("deploy/.env.example ships %s=%q and the boot check accepts it; a stack "+
				"brought up from the unedited example would run on it", key, value)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"POSTGRES_PASSWORD", "REDIS_PASSWORD", "S3_SECRET_ACCESS_KEY", "TURN_SECRET"} {
		if !seen[key] {
			t.Errorf("deploy/.env.example no longer sets %s; update this guard with it", key)
		}
	}
}
