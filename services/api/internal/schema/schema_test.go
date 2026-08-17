package schema

import (
	"strings"
	"testing"
)

// The rule this package exists to state once. Its callers each test it again through their own
// vocabulary -- a rejected env var, a rejected Config, a panicking constructor -- because what
// they are asserting is that they *call* this; what is asserted here is what it decides.
func TestValidate(t *testing.T) {
	for _, name := range []string{"api", "cadre_api", "api2", "_api", strings.Repeat("a", MaxLength)} {
		t.Run("accepts "+name, func(t *testing.T) {
			if err := Validate(name); err != nil {
				t.Errorf("rejected %q: %v", name, err)
			}
		})
	}

	for _, tc := range []struct{ name, why string }{
		{"", "an empty name means every statement runs in the server's default search_path"},
		{"public", "Prisma manages it, so every goose-created table would be drift"},
		{"information_schema", "CREATE SCHEMA IF NOT EXISTS succeeds against it silently"},
		{"pg_catalog", "Postgres reserves the prefix"},
		{"pg_temp", "Postgres reserves the prefix"},
		{"API", "Postgres folds unquoted identifiers to lower case"},
		{"api-two", "a dash would need quoting"},
		{"2api", "an identifier may not start with a digit"},
		{"api schema", "a space would need quoting"},
		{`api"`, "a quote is the injection case this rule exists for"},
		{`api; DROP TABLE "User"`, "the injection case this rule exists for"},
		{strings.Repeat("a", MaxLength+1), "Postgres truncates identifiers, so two names would collide"},
	} {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			if err := Validate(tc.name); err == nil {
				t.Errorf("accepted %q, though %s", tc.name, tc.why)
			}
		})
	}
}

// The panic carries both the constructor and the reason, because a panic with neither is a
// stack trace an operator has to reverse-engineer.
func TestMustBeUsablePanicsWithTheReason(t *testing.T) {
	defer func() {
		recovered := recover()
		if recovered == nil {
			t.Fatal("MustBeUsable accepted an unusable schema")
		}
		message, ok := recovered.(string)
		if !ok {
			t.Fatalf("panicked with %T, want a string", recovered)
		}
		for _, want := range []string{"pkg.NewStore", "information_schema", "system catalogue"} {
			if !strings.Contains(message, want) {
				t.Errorf("the panic never mentions %q: %s", want, message)
			}
		}
	}()
	MustBeUsable("pkg.NewStore", "information_schema")
}
