package registry

// The two halves of Task 4: the embedded copy is the artifact, and the artifact is the contract.
//
// # These need no database
//
// Unlike store_test.go, nothing here talks to Postgres, so these run with DATABASE_URL unset.
// That is deliberate and worth keeping: a manifest refusal is a pure function of bytes, and a
// publisher-facing contract that could only be checked on a machine with a database would be
// checked less often than it should be.
//
// # Run the freshness test with -count=1
//
// Measured in this repo before, by packages/protocol/go's package comment: Go's test cache keys on
// the package's own files, and `TestEmbeddedSchemaIsTheEmittedArtifact` reads one input from
// outside this directory (`../../../../packages/protocol/schema/generated/protocol.schema.json`).
// Regenerating the protocol therefore does not invalidate a cached PASS here, while editing the
// embedded copy does -- so exactly the drift this test exists to catch is the drift a bare
// `go test` can miss. `//go:embed` cannot reach above the package directory, so the copy cannot
// be replaced by a reference to the original, and this hazard is the price of the copy.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
)

// artifactPath locates the emitted artifact relative to this package, the way
// packages/protocol/go's `artifactPath` const does. Relative and not absolute: the checkout has no
// fixed location, and a `go:generate`-style absolute path would fail on every machine but one.
//
// packages/protocol/go has no exported helper to reuse -- it is a separate Go module holding a
// single `_test.go` file, so there is nothing importable in it. What is reused is its discipline:
// a const relative path, `os.ReadFile`, and the `-count=1` warning above.
const artifactPath = "../../../../packages/protocol/schema/generated/protocol.schema.json"

// pluginsGlob finds the manifests that ship in this repo, from the same root.
const pluginsGlob = "../../../../plugins/*/manifest.json"

// TestEmbeddedSchemaIsTheEmittedArtifact is the fence around the copy.
//
// The registry is a deployed container: it has no checkout to read at runtime, so it embeds its own
// copy of the schema. A copy rots silently -- the person who regenerates the protocol has no reason
// to know this file exists -- so the failure message has to be a repair instruction rather than a
// diff.
func TestEmbeddedSchemaIsTheEmittedArtifact(t *testing.T) {
	emitted, err := os.ReadFile(artifactPath)
	if err != nil {
		t.Fatalf("read the emitted artifact at %s: %v\n\n"+
			"This test locates the artifact relative to the package, so it fails this way when the "+
			"package is run from outside a checkout of the repository.", artifactPath, err)
	}

	if bytes.Equal(emitted, manifestSchemaJSON) {
		return
	}

	// The line-ending case first, because it is the one whose diff renders identical on screen.
	// .gitattributes pins both files to LF; a copy that is not covered by that pin comes back CRLF
	// on a fresh Windows clone and fails here with nothing visible to see.
	if bytes.Equal(bytes.ReplaceAll(emitted, []byte("\r\n"), []byte("\n")),
		bytes.ReplaceAll(manifestSchemaJSON, []byte("\r\n"), []byte("\n"))) {
		t.Fatalf("the embedded schema differs from %s only in line endings.\n\n"+
			"Both files must be LF. Check that .gitattributes pins\n"+
			"  services/api/internal/registry/manifest.schema.json text eol=lf\n"+
			"and re-copy the artifact (see the message below for the command).\n"+
			"%s", artifactPath, embeddedSchemaRepairHint)
	}

	t.Fatalf("the embedded copy of the protocol schema has drifted from the emitted artifact "+
		"(%d bytes embedded, %d bytes emitted; first difference at byte %d).\n%s",
		len(manifestSchemaJSON), len(emitted), firstDifference(manifestSchemaJSON, emitted),
		embeddedSchemaRepairHint)
}

// embeddedSchemaRepairHint is what someone who has never heard of this file needs to read.
const embeddedSchemaRepairHint = `
The registry validates published manifests against the protocol's emitted JSON Schema. It runs as a
deployed container with no checkout to read, so it carries its own copy and this test is the only
thing holding the two equal.

To fix, copy the artifact over the copy -- do not hand-edit either one:

    cp packages/protocol/schema/generated/protocol.schema.json \
       services/api/internal/registry/manifest.schema.json

If the artifact itself is what changed, regenerate it first (pnpm --filter @cadre/protocol generate)
and commit both files together. Re-run this test with -count=1: it reads the artifact from outside
this package directory, which Go's test cache does not track.`

// firstDifference reports the index of the first differing byte, or the length of the shorter input
// when one is a prefix of the other. Only ever used to make the failure message concrete.
func firstDifference(a, b []byte) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		if a[i] != b[i] {
			return i
		}
	}
	return n
}

// TestValidateManifestAcceptsTheBundledManifests drives the real files rather than a pasted copy.
//
// A manifest literal in this file would be a third description of the contract -- beside the zod
// source and the emitted artifact -- and it would rot in exactly the way that makes a green suite
// worthless: the bundled plugins would move on, and this test would keep asserting the old shape.
// Every manifest in plugins/ is driven, not one, because the marginal cost is a loop and the
// marginal coverage is every contribution kind the repo actually ships.
func TestValidateManifestAcceptsTheBundledManifests(t *testing.T) {
	paths := bundledManifests(t)
	for _, path := range paths {
		t.Run(filepath.Base(filepath.Dir(path)), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("read %s: %v", path, err)
			}
			if err := ValidateManifest(raw); err != nil {
				t.Fatalf("a manifest this repo ships is refused by the registry, which means the "+
					"registry would reject packages every CADRE can already load:\n%s\n%v", path, err)
			}
		})
	}
	t.Logf("validated %d bundled manifests", len(paths))
}

// bundledManifests returns every plugins/*/manifest.json, and fails when there are none -- a glob
// that silently matches nothing is a test that silently proves nothing.
func bundledManifests(t *testing.T) []string {
	t.Helper()
	paths, err := filepath.Glob(pluginsGlob)
	if err != nil {
		t.Fatalf("glob %s: %v", pluginsGlob, err)
	}
	if len(paths) == 0 {
		t.Fatalf("no manifests matched %s -- this test asserts against the repository's own "+
			"plugins and must never pass vacuously", pluginsGlob)
	}
	sort.Strings(paths)
	return paths
}

// TestValidateManifestRefuses is the other half: what a publisher may not upload.
//
// Each case mutates a real bundled manifest rather than building one from a literal, for the reason
// the acceptance test gives. Each asserts the *path* the refusal names, because "invalid manifest"
// is a message that costs a publisher an afternoon of guessing which field it meant.
func TestValidateManifestRefuses(t *testing.T) {
	cases := []struct {
		name string
		// mutate edits a decoded copy of the base manifest in place and answers the JSON pointer
		// ValidateManifest must name. It returns the pointer rather than the case declaring one, so
		// that a contribution moving inside the base manifest cannot make an assertion silently
		// name the wrong element.
		mutate func(t *testing.T, m map[string]any) string
	}{
		{
			name: "a missing id",
			mutate: func(t *testing.T, m map[string]any) string {
				delete(m, "id")
				// The pointer names the absent property, not the object that should have held it:
				// `/` alone would tell a publisher nothing.
				return "/id"
			},
		},
		{
			name: "a version that is not semver",
			mutate: func(t *testing.T, m map[string]any) string {
				m["version"] = "0.3"
				return "/version"
			},
		},
		{
			name: "an id that is not a plugin id",
			mutate: func(t *testing.T, m map[string]any) string {
				m["id"] = "Asset Studio"
				return "/id"
			},
		},
		{
			name: "an unknown runtime on a service contribution",
			mutate: func(t *testing.T, m map[string]any) string {
				i := contributionIndex(t, m, "service")
				contributions(t, m)[i].(map[string]any)["runtime"] = "wasm"
				return fmt.Sprintf("/contributions/%d/runtime", i)
			},
		},
		{
			name: "an entry that is not frame/<name>.html",
			mutate: func(t *testing.T, m map[string]any) string {
				i := contributionIndex(t, m, "editor")
				contributions(t, m)[i].(map[string]any)["entry"] = "index.html"
				return fmt.Sprintf("/contributions/%d/entry", i)
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := decodeBaseManifest(t)
			wantPath := tc.mutate(t, m)
			raw, err := json.Marshal(m)
			if err != nil {
				t.Fatalf("re-encode the mutated manifest: %v", err)
			}

			err = ValidateManifest(raw)
			if err == nil {
				t.Fatalf("the registry accepted a manifest it must refuse (%s)", tc.name)
			}

			var refusal *ManifestError
			if !errors.As(err, &refusal) {
				t.Fatalf("refusal is not a *ManifestError, so a handler cannot read the path off "+
					"it: %T %v", err, err)
			}
			if refusal.Path != wantPath {
				t.Errorf("refusal names %q, want %q\nfull message:\n%v",
					refusal.Path, wantPath, err)
			}
			if !strings.Contains(err.Error(), wantPath) {
				t.Errorf("the message a publisher reads does not name %q:\n%v", wantPath, err)
			}
			// Logged so that `go test -v` shows what a publisher would actually be told; a path
			// assertion alone cannot catch a message that names the right field unreadably.
			t.Logf("publisher sees: %v", err)
		})
	}
}

// TestValidateManifestBoundsItsOwnRefusal: the manifest is the publisher's bytes, so the length of
// the message is the publisher's to choose unless something bounds it. A thousand malformed
// contributions must not become a thousand-clause response body and a thousand-clause log line.
func TestValidateManifestBoundsItsOwnRefusal(t *testing.T) {
	const bad = 200
	m := decodeBaseManifest(t)
	broken := make([]any, 0, bad)
	for i := 0; i < bad; i++ {
		// A widget missing everything but its kind: one failure per element, all distinct paths.
		broken = append(broken, map[string]any{"kind": "widget"})
	}
	m["contributions"] = broken
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("re-encode: %v", err)
	}

	err = ValidateManifest(raw)
	if err == nil {
		t.Fatal("200 malformed contributions were accepted")
	}
	var refusal *ManifestError
	if !errors.As(err, &refusal) {
		t.Fatalf("not a *ManifestError: %T %v", err, err)
	}
	// A literal ceiling as well as the constant, for the reason
	// TestValidateManifestDoesNotEchoAnUnboundedValue spells out: an assertion written only in
	// terms of maxReportedFailures still passes when maxReportedFailures is raised to 10,000.
	const ceiling = 20
	if len(refusal.Paths) > maxReportedFailures || len(refusal.Paths) > ceiling {
		t.Errorf("Paths carries %d entries, want at most %d", len(refusal.Paths), maxReportedFailures)
	}
	if got := strings.Count(refusal.Detail, ";"); got > maxReportedFailures || got > ceiling {
		t.Errorf("Detail carries %d clauses, want at most %d", got+1, maxReportedFailures+1)
	}
	if !strings.Contains(refusal.Detail, "more") {
		t.Errorf("a truncated refusal must say it was truncated: %q", refusal.Detail)
	}
}

// TestValidateManifestRefusesTheSameFieldEveryTime.
//
// jsonschema/v6 validates an object with `for pname := range obj` (validator.go:241), so when two
// sibling properties are both wrong the order it reports them in is Go's randomised map iteration.
// Without a total order imposed afterwards, `Path` -- "the first failure" -- is a coin flip: the
// same archive re-uploaded tells the publisher to fix a different field, and no assertion anywhere
// can pin either message. Repeated because one call cannot observe a randomised order.
func TestValidateManifestRefusesTheSameFieldEveryTime(t *testing.T) {
	m := decodeBaseManifest(t)
	m["id"] = "Not An Id"
	m["version"] = "0.3"
	m["name"] = ""
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("re-encode: %v", err)
	}

	var first *ManifestError
	for i := 0; i < 50; i++ {
		err := ValidateManifest(raw)
		var refusal *ManifestError
		if !errors.As(err, &refusal) {
			t.Fatalf("call %d: not a *ManifestError: %T %v", i, err, err)
		}
		if first == nil {
			first = refusal
			continue
		}
		if refusal.Path != first.Path {
			t.Fatalf("call %d names %q, call 0 named %q -- the field a publisher is told to fix "+
				"is not stable across identical input", i, refusal.Path, first.Path)
		}
		if strings.Join(refusal.Paths, ",") != strings.Join(first.Paths, ",") {
			t.Fatalf("call %d reports %v, call 0 reported %v", i, refusal.Paths, first.Paths)
		}
	}
	if len(first.Paths) != 3 {
		t.Fatalf("three fields are wrong, %d reported: %v", len(first.Paths), first.Paths)
	}
	// Sorted, which is the only property that makes the above stable at all.
	if want := []string{"/id", "/name", "/version"}; strings.Join(first.Paths, ",") !=
		strings.Join(want, ",") {
		t.Errorf("Paths = %v, want %v", first.Paths, want)
	}
	t.Logf("publisher sees: %v", first)
}

// TestValidateManifestDoesNotEchoAnUnboundedValue.
//
// The validator quotes the offending value back into its message (`kind.Pattern` renders
// "'<got>' does not match pattern ..." through a `quote` that does not truncate), and the value is
// the publisher's. Without a per-clause bound, one field carries a megabyte into the response body
// and into this service's log while the ten-failure cap sees only a single failure and does
// nothing.
func TestValidateManifestDoesNotEchoAnUnboundedValue(t *testing.T) {
	const huge = 1 << 20
	m := decodeBaseManifest(t)
	m["id"] = strings.Repeat("A", huge)
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("re-encode: %v", err)
	}

	err = ValidateManifest(raw)
	if err == nil {
		t.Fatal("a megabyte-long id was accepted")
	}
	// A literal ceiling, deliberately not `maxFailureLength * something`: an assertion written in
	// terms of the constant it is guarding passes when the constant is raised, which is exactly the
	// change it exists to catch. (Measured: it did.)
	const ceiling = 8 << 10
	if len(err.Error()) > ceiling {
		t.Errorf("the refusal is %d bytes for a %d-byte field, over the %d-byte ceiling; the "+
			"publisher chooses the length of this service's log lines", len(err.Error()), huge, ceiling)
	}
}

// TestValidateManifestRefusesUnparseableJSON keeps the parse failure inside the same refusal type,
// so a route has one error to branch on rather than two.
func TestValidateManifestRefusesUnparseableJSON(t *testing.T) {
	err := ValidateManifest([]byte("{not json"))
	if err == nil {
		t.Fatal("unparseable JSON was accepted as a manifest")
	}
	var refusal *ManifestError
	if !errors.As(err, &refusal) {
		t.Fatalf("a parse failure is not a *ManifestError: %T %v", err, err)
	}
}

// TestValidateManifestAcceptsAnUnknownField is the forward-compatibility claim, and it is the
// reason the permissive artifact is the one embedded.
//
// zod *strips* unknown keys; it does not refuse them (packages/protocol/schema/README.md, "Why two
// artifacts"). The codegen artifact inverts that with `additionalProperties: false` and exists only
// so a struct generator has closed objects to work from. Embedding that one would make this
// registry refuse a manifest written against a newer protocol -- a package every current CADRE can
// load, rejected at publish time by a server that is merely older.
func TestValidateManifestAcceptsAnUnknownField(t *testing.T) {
	m := decodeBaseManifest(t)
	m["somethingAProtocolAddedLater"] = "and this registry has never heard of"
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("re-encode: %v", err)
	}
	if err := ValidateManifest(raw); err != nil {
		t.Fatalf("an unknown top-level field was refused, which breaks additive forward "+
			"compatibility: %v", err)
	}
}

func TestManifestSchemaCapabilitiesMatchesEmbeddedArtifact(t *testing.T) {
	info, err := ManifestSchemaCapabilities()
	if err != nil {
		t.Fatalf("ManifestSchemaCapabilities: %v", err)
	}
	wantSum := sha256.Sum256(manifestSchemaJSON)
	if want := hex.EncodeToString(wantSum[:]); info.SHA256 != want {
		t.Fatalf("SHA256 = %q, want %q", info.SHA256, want)
	}
	if !slices.IsSorted(info.ContributionKinds) || !slices.IsSorted(info.Permissions) {
		t.Fatalf("capabilities must be sorted: kinds=%v permissions=%v", info.ContributionKinds, info.Permissions)
	}
	for _, kind := range []string{"editor", "widget", "theme", "service", "panelSection", "panelView"} {
		if !slices.Contains(info.ContributionKinds, kind) {
			t.Errorf("ContributionKinds missing %q: %v", kind, info.ContributionKinds)
		}
	}
	for _, perm := range []string{"network", "storage", "downloads", "panel", "data:sessions", "data:git", "data:files"} {
		if !slices.Contains(info.Permissions, perm) {
			t.Errorf("Permissions missing %q: %v", perm, info.Permissions)
		}
	}
	// Every kind and permission used by any bundled manifest must be advertised.
	for _, path := range bundledManifests(t) {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		var m struct {
			Permissions   []string `json:"permissions"`
			Contributions []struct {
				Kind string `json:"kind"`
			} `json:"contributions"`
		}
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}
		for _, p := range m.Permissions {
			if !slices.Contains(info.Permissions, p) {
				t.Errorf("%s uses permission %q not advertised in %v", path, p, info.Permissions)
			}
		}
		for _, c := range m.Contributions {
			if !slices.Contains(info.ContributionKinds, c.Kind) {
				t.Errorf("%s uses contribution kind %q not advertised in %v", path, c.Kind, info.ContributionKinds)
			}
		}
	}
	// Mutating the returned slices must not corrupt the cached copy.
	info.ContributionKinds[0] = "mutated"
	info.Permissions[0] = "mutated"
	again, err := ManifestSchemaCapabilities()
	if err != nil {
		t.Fatalf("second ManifestSchemaCapabilities: %v", err)
	}
	if slices.Contains(again.ContributionKinds, "mutated") || slices.Contains(again.Permissions, "mutated") {
		t.Fatalf("cached capabilities were mutated by caller")
	}
}

func TestExtractManifestSchemaInfoFailsOnUnrecognizedContributionArm(t *testing.T) {
	// A future arm composed via `allOf` or a dangling `$ref` must fail extraction rather than
	// returning an incomplete kind list that would cause the CLI to reject a valid publish (#1103 review).
	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "allOf arm without direct properties.kind",
			raw: `{
				"$defs": {
					"PluginPermission": {"type": "string", "enum": ["panel"]},
					"PluginContribution": {"anyOf": [
						{"properties": {"kind": {"const": "editor"}}},
						{"allOf": [{"properties": {"kind": {"const": "future"}}}]}
					]}
				}
			}`,
		},
		{
			name: "dangling ref",
			raw: `{
				"$defs": {
					"PluginPermission": {"type": "string", "enum": ["panel"]},
					"PluginContribution": {"anyOf": [
						{"properties": {"kind": {"const": "editor"}}},
						{"$ref": "#/$defs/MissingArm"}
					]}
				}
			}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := extractManifestSchemaInfo([]byte(tc.raw)); err == nil {
				t.Fatalf("extractManifestSchemaInfo unexpectedly succeeded for %s", tc.name)
			}
		})
	}
}

type noopVerifier struct{}

func (noopVerifier) Verify(context.Context, string) (auth.Principal, error) {
	return auth.Principal{}, errors.New("unauthorized")
}

func TestSchemaRouteServesEmbeddedCapabilitiesWithoutAuth(t *testing.T) {
	handler := Routes(RoutesConfig{
		Store:        &Store{},
		Publications: &Publications{},
		Verifier:     noopVerifier{},
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, RoutePrefix+"/schema", nil)
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s/schema = %d, want 200: %s", RoutePrefix, rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != searchCacheControl {
		t.Errorf("Cache-Control = %q, want %q", got, searchCacheControl)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
	var got ManifestSchemaInfo
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	want, err := ManifestSchemaCapabilities()
	if err != nil {
		t.Fatalf("ManifestSchemaCapabilities: %v", err)
	}
	if got.SHA256 != want.SHA256 || !slices.Equal(got.ContributionKinds, want.ContributionKinds) || !slices.Equal(got.Permissions, want.Permissions) {
		t.Fatalf("route body = %+v, want %+v", got, want)
	}

	// Non-GET methods must not succeed.
	postRec := httptest.NewRecorder()
	handler.ServeHTTP(postRec, httptest.NewRequest(http.MethodPost, RoutePrefix+"/schema", nil))
	if postRec.Code != http.StatusMethodNotAllowed && postRec.Code != http.StatusNotFound {
		t.Errorf("POST %s/schema = %d, want 405 or 404", RoutePrefix, postRec.Code)
	}
}

// baseManifestPath is the manifest the refusal cases mutate. It is named rather than discovered
// because the cases assert contribution *indices*, and it is the one bundled plugin carrying both
// an editor contribution (index 0, with a `frame/*.html` entry) and a service contribution
// (index 1, with a `runtime`) -- the two shapes the refusals need.
const baseManifestPath = "../../../../plugins/asset-studio/manifest.json"

func decodeBaseManifest(t *testing.T) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(baseManifestPath)
	if err != nil {
		t.Fatalf("read %s: %v", baseManifestPath, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("decode %s: %v", baseManifestPath, err)
	}
	// The mutations below are only meaningful against a manifest that starts out valid.
	if err := ValidateManifest(raw); err != nil {
		t.Fatalf("the base manifest %s is already invalid, so every refusal case below would pass "+
			"for the wrong reason: %v", baseManifestPath, err)
	}
	return m
}

func contributions(t *testing.T, m map[string]any) []any {
	t.Helper()
	list, ok := m["contributions"].([]any)
	if !ok {
		t.Fatalf("%s has no contributions array", baseManifestPath)
	}
	return list
}

// contributionIndex finds the contribution of a kind, and fails when there is none: a bundled
// manifest that stopped shipping a service contribution would otherwise turn the runtime case into
// a test of nothing.
func contributionIndex(t *testing.T, m map[string]any, kind string) int {
	t.Helper()
	for i, entry := range contributions(t, m) {
		obj, ok := entry.(map[string]any)
		if ok && obj["kind"] == kind {
			return i
		}
	}
	t.Fatalf("%s has no %q contribution to mutate", baseManifestPath, kind)
	return -1
}
