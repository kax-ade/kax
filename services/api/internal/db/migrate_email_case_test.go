package db

import (
	"errors"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

// Migration 00019 (#880) lower-cases every address that collides with no other, leaves the ones
// that differ only in case exactly as they were (merging accounts is not its decision), reports
// them, and makes the database refuse a new case duplicate.
func TestMigrationNormalisesEmailsAndReportsCaseDuplicatesWithoutMerging(t *testing.T) {
	database, _ := openTestDB(t, "migrate_email_case")
	ctx := testContext(t)
	if err := database.migrate(ctx, 18); err != nil {
		t.Fatalf("migrate to 18: %v", err)
	}
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "email", "displayName") VALUES
		   ('u-alone', 'Alone@Example.com', 'A'),
		   ('u-dup-1', 'Twin@Example.com', 'T1'),
		   ('u-dup-2', 'twin@example.com', 'T2'),
		   ('u-lower', 'lower@example.com', 'L'),
		   ('u-none', NULL, 'N')`); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	for id, want := range map[string]string{
		"u-alone": "alone@example.com", "u-dup-1": "Twin@Example.com", "u-dup-2": "twin@example.com",
		"u-lower": "lower@example.com",
	} {
		var got string
		if err := database.Writer.QueryRowContext(ctx, `SELECT "email" FROM public."User" WHERE "id" = $1`, id).Scan(&got); err != nil {
			t.Fatalf("read %s: %v", id, err)
		}
		if got != want {
			t.Errorf("%s: email %q, want %q", id, got, want)
		}
	}

	groups, err := identity.NewRepository(database.Reader).EmailCaseCollisions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(groups) != 1 || strings.Join(groups[0], ",") != "u-dup-1,u-dup-2" && strings.Join(groups[0], ",") != "u-dup-2,u-dup-1" {
		t.Errorf("the collision report is %v, want the one twin pair", groups)
	}

	// The index holds the rule for everything it covers.
	_, err = database.Writer.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "email", "displayName") VALUES ('u-look-alike', 'ALONE@example.com', 'X')`)
	if err == nil || !strings.Contains(err.Error(), "User_email_lower_key") {
		t.Errorf("a case duplicate of a normalised address was inserted (%v); the index must refuse it", err)
	}

	// Lookups: any case finds a normalised address; of the twins, an exact spelling finds its own
	// account and any other spelling finds neither, rather than an arbitrary one.
	repo := identity.NewRepository(database.Reader)
	for email, want := range map[string]string{
		"ALONE@example.com": "u-alone", "Twin@Example.com": "u-dup-1", "twin@example.com": "u-dup-2", "TWIN@EXAMPLE.COM": "",
	} {
		user, err := repo.UserByEmail(ctx, email)
		switch {
		case want == "" && !errors.Is(err, identity.ErrNotFound):
			t.Errorf("UserByEmail(%q) = %v, %v; want not found for an ambiguous spelling", email, user.ID, err)
		case want != "" && (err != nil || user.ID != want):
			t.Errorf("UserByEmail(%q) = %v, %v; want %s", email, user.ID, err, want)
		}
		id, err := org.ResolveAccount(ctx, database.Reader, email)
		switch {
		case want == "" && !errors.Is(err, org.ErrAccountNotFound):
			t.Errorf("ResolveAccount(%q) = %v, %v; want refused as ambiguous", email, id, err)
		case want != "" && (err != nil || id != want):
			t.Errorf("ResolveAccount(%q) = %v, %v; want %s", email, id, err, want)
		}
	}
}

// The usual case: no collisions, so every address is normalised and the index covers the whole
// table, with no exclusion.
func TestMigrationWithoutCaseDuplicatesIndexesTheWholeTable(t *testing.T) {
	database, _ := openTestDB(t, "migrate_email_case_clean")
	ctx := testContext(t)
	if err := database.migrate(ctx, 18); err != nil {
		t.Fatalf("migrate to 18: %v", err)
	}
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "email", "displayName") VALUES ('u-1', 'Mixed@Example.com', 'M')`); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	var definition string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'User_email_lower_key'`).Scan(&definition); err != nil {
		t.Fatalf("reading the index: %v", err)
	}
	if !strings.Contains(definition, "UNIQUE") || strings.Contains(definition, "WHERE") {
		t.Errorf("the index is %q, want unique over the whole table", definition)
	}
	_, err := database.Writer.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "email", "displayName") VALUES ('u-2', 'MIXED@example.com', 'X')`)
	if err == nil || !strings.Contains(err.Error(), "User_email_lower_key") {
		t.Errorf("a case duplicate was inserted (%v)", err)
	}
}
