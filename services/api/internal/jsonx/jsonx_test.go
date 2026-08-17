package jsonx

import (
	"encoding/json"
	"testing"
)

// The contract two packages now depend on, asserted here rather than only through them.
//
// internal/relay's payload tests and internal/server's decodebody tests both exercise these
// functions, and a change that broke either would be caught -- but by a test whose name is about
// a relay frame or an HTTP status. These say what the rule *is*.

func TestObjectAcceptsOnlyAnObject(t *testing.T) {
	members, err := Object([]byte(`{"a":1,"b":"two"}`))
	if err != nil {
		t.Fatalf("an object was refused: %v", err)
	}
	if len(members) != 2 {
		t.Errorf("read %d members, want 2", len(members))
	}

	// `typeof null === "object"` is what makes the null case worth stating: it unmarshals into a
	// nil map without error.
	for _, raw := range []string{`null`, `[]`, `[{"a":1}]`, `"a"`, `12`, `true`, ``, `{`} {
		if _, err := Object([]byte(raw)); err != ErrNotObject {
			t.Errorf("Object(%q) returned %v, want ErrNotObject", raw, err)
		}
	}
}

func TestMembersAreFoundByTheirExactNames(t *testing.T) {
	// The case a struct decode gets wrong: `ROLE` is applied after `role` and wins, because
	// `encoding/json` falls back to a case-insensitive field match in document order.
	members, err := Object([]byte(`{"role":"member","ROLE":"owner","Role":"admin"}`))
	if err != nil {
		t.Fatalf("Object: %v", err)
	}
	role, ok := RequiredString(members, "role", 1)
	if !ok || role != "member" {
		t.Errorf("read (%q, %v), want (\"member\", true)", role, ok)
	}
	if _, ok := RequiredString(members, "roLE", 1); ok {
		t.Error("a member was found under a spelling the document does not contain")
	}
}

func TestADuplicatedMemberTakesTheLastOccurrence(t *testing.T) {
	members, err := Object([]byte(`{"role":"member","role":"owner"}`))
	if err != nil {
		t.Fatalf("Object: %v", err)
	}
	// JavaScript's rule for a genuinely repeated key, which a map decode already matches.
	if role, ok := RequiredString(members, "role", 1); !ok || role != "owner" {
		t.Errorf("read (%q, %v), want (\"owner\", true)", role, ok)
	}
}

func TestRequiredStringRefusesAbsentNullAndTheWrongType(t *testing.T) {
	members, err := Object([]byte(`{"null":null,"number":1,"object":{},"array":[],"empty":"","ok":"v"}`))
	if err != nil {
		t.Fatalf("Object: %v", err)
	}
	for _, name := range []string{"absent", "null", "number", "object", "array"} {
		if _, ok := RequiredString(members, name, 0); ok {
			t.Errorf("%s was read as a string", name)
		}
	}
	if _, ok := RequiredString(members, "empty", 0); !ok {
		t.Error(`"" was refused at minLength 0`)
	}
	if _, ok := RequiredString(members, "empty", 1); ok {
		t.Error(`"" was accepted at minLength 1`)
	}
	if value, ok := RequiredString(members, "ok", 1); !ok || value != "v" {
		t.Errorf("read (%q, %v), want (\"v\", true)", value, ok)
	}
}

// TestOptionalReadersTellAbsentFromNull is the divergence with an incident behind it: zod's
// `.optional()` accepts `undefined` and rejects `null`, so a null must fail the payload rather
// than read as absent.
func TestOptionalReadersTellAbsentFromNull(t *testing.T) {
	members, err := Object([]byte(`{"text":null,"flag":null,"list":null}`))
	if err != nil {
		t.Fatalf("Object: %v", err)
	}

	if value, ok := OptionalString(members, "absent", 1); !ok || value != nil {
		t.Errorf("an absent string read as (%v, %v), want (nil, true)", value, ok)
	}
	if _, ok := OptionalString(members, "text", 1); ok {
		t.Error("a null string was read as absent")
	}
	if value, ok := OptionalBool(members, "absent"); !ok || value != nil {
		t.Errorf("an absent bool read as (%v, %v), want (nil, true)", value, ok)
	}
	if _, ok := OptionalBool(members, "flag"); ok {
		t.Error("a null bool was read as absent")
	}
	if value, ok := OptionalArray(members, "absent"); !ok || value != nil {
		t.Errorf("an absent array read as (%v, %v), want (nil, true)", value, ok)
	}
	if _, ok := OptionalArray(members, "list"); ok {
		t.Error("a null array was read as absent -- `.default([])` applies to undefined only")
	}
}

func TestArraysKeepTheirElementsEncoded(t *testing.T) {
	members, err := Object([]byte(`{"shares":[{"id":"a"},{"id":"b"}],"empty":[],"text":"x"}`))
	if err != nil {
		t.Fatalf("Object: %v", err)
	}

	elements, ok := RequiredArray(members, "shares")
	if !ok || len(elements) != 2 {
		t.Fatalf("read %d elements, ok=%v, want 2", len(elements), ok)
	}
	// Still encoded, because an array of objects has to be read member by member too.
	element, err := Object(elements[0])
	if err != nil {
		t.Fatalf("the first element is not an object: %v", err)
	}
	if id, ok := RequiredString(element, "id", 1); !ok || id != "a" {
		t.Errorf("read (%q, %v), want (\"a\", true)", id, ok)
	}

	if elements, ok := RequiredArray(members, "empty"); !ok || len(elements) != 0 {
		t.Errorf("an empty array read as (%v, %v), want (empty, true)", elements, ok)
	}
	for _, name := range []string{"absent", "text"} {
		if _, ok := RequiredArray(members, name); ok {
			t.Errorf("%s was read as an array", name)
		}
	}
}

func TestStringValueDistinguishesNullFromAString(t *testing.T) {
	for _, testCase := range []struct {
		raw  string
		want string
		ok   bool
	}{
		{`"v"`, "v", true},
		{`""`, "", true},
		{`null`, "", false},
		{`0`, "", false},
		{``, "", false},
	} {
		value, ok := StringValue(json.RawMessage(testCase.raw))
		if value != testCase.want || ok != testCase.ok {
			t.Errorf("StringValue(%q) = (%q, %v), want (%q, %v)",
				testCase.raw, value, ok, testCase.want, testCase.ok)
		}
	}
}
