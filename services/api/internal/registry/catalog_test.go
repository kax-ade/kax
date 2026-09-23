package registry

// The wire shapes, held to a golden file that the TypeScript side reads too.
//
// # Why a shared file rather than two hand-written descriptions
//
// §4.3's JSON is a contract between this service and `@cadre/client`, and plan 3's Task 7 authors
// the zod types for exactly these documents. Two descriptions of one contract drift, and the drift
// is invisible until a catalog row renders blank in the app -- a `displayName` the Go side spells
// `display_name`, a `sizeBytes` that became a string, an `iconUrl` that is absent rather than empty.
//
// So there is one document, `packages/protocol/fixtures/registry-catalog.json`, and two tests over
// it: this one, and the zod test Task 7 adds. Neither invents a shape; both check theirs against the
// same bytes.
//
// # The check is two-way on purpose
//
// `DisallowUnknownFields` catches a key in the golden that no Go field claims -- a field the client
// expects and this service never sends. Re-marshalling and comparing catches the reverse: a Go field
// that is absent from the golden, i.e. something this service sends that nothing agreed to. One
// direction alone would let half the drift through.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"sort"
	"testing"
)

// goldenPath locates the fixture relative to this package, the way manifest_schema_test.go locates
// the emitted schema artifact and for the same reason: the checkout has no fixed absolute path, and
// //go:embed cannot reach above a package directory.
const goldenPath = "../../../../packages/protocol/fixtures/registry-catalog.json"

// golden is the whole fixture: one example document per response shape §4.3 defines.
//
// The names are the keys of the JSON file, and they are what Task 7's zod test indexes by.
type golden struct {
	// Comment is the file's own header, read into a field rather than ignored: DisallowUnknownFields
	// is what makes a stray key an error, and it cannot be selective.
	Comment        json.RawMessage `json:"$comment"`
	Publisher      json.RawMessage `json:"publisher"`
	PublishersMine json.RawMessage `json:"publishersMine"`
	CatalogPage    json.RawMessage `json:"catalogPage"`
	CatalogDetail  json.RawMessage `json:"catalogDetail"`
	CatalogVersion json.RawMessage `json:"catalogVersion"`
	Published      json.RawMessage `json:"published"`
	Yanked         json.RawMessage `json:"yanked"`
	Unpublished    json.RawMessage `json:"unpublished"`
	Refusal        json.RawMessage `json:"refusal"`
	MinimalEntry   json.RawMessage `json:"minimalCatalogEntry"`
	MinimalVersion json.RawMessage `json:"minimalCatalogVersion"`
}

func readGolden(t *testing.T) golden {
	t.Helper()
	raw, err := os.ReadFile(goldenPath)
	if err != nil {
		t.Fatalf("read the golden catalog fixture at %s: %v\n\n"+
			"This test locates the fixture relative to the package, so it fails this way when the "+
			"package is run from outside a checkout of the repository.", goldenPath, err)
	}
	var fixture golden
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&fixture); err != nil {
		t.Fatalf("%s carries a top-level key this test does not know about: %v", goldenPath, err)
	}
	return fixture
}

// TestTheGoldenCatalogFixtureIsThisServicesWire is the two-way agreement described in the header.
func TestTheGoldenCatalogFixtureIsThisServicesWire(t *testing.T) {
	fixture := readGolden(t)

	for _, c := range []struct {
		name string
		raw  json.RawMessage
		into any
	}{
		{"publisher", fixture.Publisher, &PublisherResponse{}},
		{"publishersMine", fixture.PublishersMine, &[]PublisherResponse{}},
		{"catalogPage", fixture.CatalogPage, &CatalogPage{}},
		{"catalogDetail", fixture.CatalogDetail, &CatalogDetail{}},
		{"catalogVersion", fixture.CatalogVersion, &CatalogVersion{}},
		{"published", fixture.Published, &PublishedResponse{}},
		{"yanked", fixture.Yanked, &YankedResponse{}},
		{"unpublished", fixture.Unpublished, &UnpublishedResponse{}},
		{"refusal", fixture.Refusal, &errorResponse{}},
		{"minimalCatalogEntry", fixture.MinimalEntry, &CatalogEntry{}},
		{"minimalCatalogVersion", fixture.MinimalVersion, &CatalogVersion{}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if len(c.raw) == 0 {
				t.Fatalf("%s has no %q document", goldenPath, c.name)
			}
			decoder := json.NewDecoder(bytes.NewReader(c.raw))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(c.into); err != nil {
				t.Fatalf("the golden %s carries a key no Go field claims, so this service would "+
					"never send it: %v", c.name, err)
			}
			back, err := json.Marshal(c.into)
			if err != nil {
				t.Fatalf("re-marshalling %s: %v", c.name, err)
			}
			if !sameJSON(t, c.raw, back) {
				t.Fatalf("%s does not round-trip -- this service sends a field the golden does not "+
					"carry, or renders one differently.\n golden: %s\n   sent: %s",
					c.name, c.raw, back)
			}
		})
	}
}

// sameJSON compares two documents structurally, so key order and whitespace in the golden file are
// a human's business rather than this test's.
func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var left, right any
	if err := json.Unmarshal(a, &left); err != nil {
		t.Fatalf("the golden document is not JSON: %v", err)
	}
	if err := json.Unmarshal(b, &right); err != nil {
		t.Fatalf("the re-marshalled document is not JSON: %v", err)
	}
	return reflect.DeepEqual(left, right)
}

// The golden documents describe the shapes; this asserts a **live** response has the same keys, so
// a handler that stops sending a field is caught by the same file rather than only by a client.
func TestALiveResponseCarriesTheGoldensKeys(t *testing.T) {
	f := openRoutes(t, "registry_routes_golden")
	fixture := readGolden(t)
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box of widgets", "any", "user_acme", true)
	// A second plugin and `?limit=1`, so the live page carries a `nextCursor` -- the golden shows a
	// page with one, and a shape comparison that skipped it would not notice the field disappearing.
	f.seed(t, "acme.zebras", "1.0.0", "Zebras", "Striped widgets", "any", "user_acme", true)

	for _, c := range []struct {
		name   string
		golden json.RawMessage
		got    []byte
	}{
		{"catalogPage", fixture.CatalogPage, f.get(t, RoutePrefix+"/plugins?limit=1").body},
		{"catalogDetail", fixture.CatalogDetail,
			f.get(t, RoutePrefix+"/plugins/acme.widgets").body},
		{"catalogVersion", fixture.CatalogVersion,
			f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0").body},
		{"publishersMine", fixture.PublishersMine,
			f.do(t, http.MethodGet, RoutePrefix+"/publishers/mine", "user:user_acme", nil, "").body},
	} {
		t.Run(c.name, func(t *testing.T) {
			wantKeys := jsonKeys(t, c.golden)
			gotKeys := jsonKeys(t, c.got)
			if !reflect.DeepEqual(wantKeys, gotKeys) {
				t.Errorf("the live %s has keys %v, the golden has %v\n live: %s\n gold: %s",
					c.name, gotKeys, wantKeys, c.got, c.golden)
			}
		})
	}
}

// jsonKeys is every key path in a document, sorted -- so two documents with different values but the
// same shape compare equal. Arrays are walked into their first element, because the golden and the
// live response carry different counts and the shape of a row is what is being compared.
func jsonKeys(t *testing.T, raw []byte) []string {
	t.Helper()
	var document any
	if err := json.Unmarshal(raw, &document); err != nil {
		t.Fatalf("not JSON: %v (%s)", err, raw)
	}
	seen := map[string]struct{}{}
	var walk func(prefix string, node any)
	walk = func(prefix string, node any) {
		switch value := node.(type) {
		case map[string]any:
			for key, child := range value {
				path := prefix + "." + key
				seen[path] = struct{}{}
				walk(path, child)
			}
		case []any:
			if len(value) > 0 {
				walk(prefix+"[]", value[0])
			}
		}
	}
	walk("", document)
	keys := make([]string, 0, len(seen))
	for key := range seen {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// A field that is absent rather than empty is a decision the golden has to record, because zod
// spells the two differently (`.optional()` versus a required empty string) and a client that reads
// `""` as a URL fetches the page it is on.
func TestOptionalFieldsAreOmittedRatherThanEmptied(t *testing.T) {
	f := openRoutes(t, "registry_routes_optional")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.plain", "1.0.0", "Plain", "", "any", "user_acme", false)

	body := f.get(t, RoutePrefix+"/plugins").body
	var raw struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatalf("decoding the page: %v", err)
	}
	if len(raw.Entries) != 1 {
		t.Fatalf("want one entry, got %d: %s", len(raw.Entries), body)
	}
	for _, absent := range []string{"description", "iconUrl"} {
		if _, present := raw.Entries[0][absent]; present {
			t.Errorf("%q is present for a package that has none: %s", absent, body)
		}
	}
	if _, present := mustObject(t, body)["nextCursor"]; present {
		t.Errorf("nextCursor is present on the last page: %s", body)
	}
}

func mustObject(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var object map[string]any
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatalf("not a JSON object: %v", err)
	}
	return object
}

// Every timestamp this service renders is UTC, so the golden is one spelling rather than whatever
// offset the database session happened to carry.
func TestTimestampsAreRenderedInUTC(t *testing.T) {
	f := openRoutes(t, "registry_routes_timestamps")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)

	body := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0").body
	published, ok := mustObject(t, body)["publishedAt"].(string)
	if !ok {
		t.Fatalf("publishedAt is not a string: %s", body)
	}
	if published[len(published)-1] != 'Z' {
		t.Errorf("publishedAt = %q, want a UTC instant ending in Z", published)
	}
	if _, err := fmt.Sscanf(published[:4], "%d", new(int)); err != nil {
		t.Errorf("publishedAt does not start with a year: %q", published)
	}
}
