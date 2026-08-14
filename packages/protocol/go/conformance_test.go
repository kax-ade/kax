// Package protocol holds the Go-side conformance runner for the emitted JSON Schema
// artifact.
//
// This is the portability claim under test: a standard draft 2020-12 validator, in a
// language that has never seen the zod source, reads only
// schema/generated/protocol.schema.json and reproduces the TypeScript verdicts — including
// the four cross-field constraints that exist in TypeScript only inside `.refine()`
// closures and that zod-to-json-schema drops. Those are spliced into the artifact as
// `if`/`then`/`else`, so no predicate is ported per language; the validator enforces them.
//
// Counterpart of schema/vectors.test.ts and schema/compile.test.ts over the same artifact
// and corpus.
//
// # Run this with -count=1
//
// Measured, not theoretical: `go test ./...` served a cached PASS after the corpus JSON was
// mutated to contradict the artifact. Go's test cache keys on the package's own files, and
// both inputs here — the artifact and the vectors — live outside this package directory
// (`../schema/...`), so editing them does not invalidate anything. They cannot be moved
// inside it without forking the corpus into a second source of truth, and //go:embed cannot
// reach above the package directory either.
//
// So `packages/protocol/package.json` runs `go test -count=1`, and a bare `go test` here is
// not a trustworthy check of an edit you just made to the schema or the vectors.
package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

const (
	artifactPath = "../schema/generated/protocol.schema.json"
	vectorsGlob  = "../schema/vectors/*.json"

	// The URL the artifact is registered under. The document carries no `$id`, so every
	// `#/$defs/...` reference inside it resolves against whatever we name it here.
	artifactURL = "protocol.json"
)

// transformDependent names the schemas whose corpus verdict depends on zod's
// `z.preprocess` transform (stateFromLegacyClass, src/events.ts:209), which no JSON Schema
// construct can express. There are two such sites: SessionSummary (src/events.ts:226) and
// RegistrySession (src/relay.ts:69). Only the first has vectors today; the second is listed
// so that adding vectors for it does not silently start asserting a verdict this runner
// cannot reach.
//
// Their vectors are skipped rather than validated, and the skip is counted and logged.
// Validating them would be worse than useless: the permissive artifact's
// `additionalProperties: true` waves a legacy `{"class": "human-started"}` key straight
// through, so most of those vectors would report ok=true and *appear* to pass while proving
// nothing about the migration. The transform is ported in a later spec, not here.
var transformDependent = map[string]string{
	"SessionSummary":  "expect.ok depends on the stateFromLegacyClass preprocess transform",
	"RegistrySession": "expect.ok depends on the stateFromLegacyClass preprocess transform",
}

// vector is one corpus entry.
//
// `Input` stays raw so it can be decoded a second time with number precision preserved.
// `Expect.OK` is a *bool, not a bool: DisallowUnknownFields catches a misspelled `okay`,
// but a missing `ok`, a missing `expect`, or `"ok": null` would all decode silently to the
// zero value `false` and the vector would go on reporting green while asserting a verdict
// nobody wrote. vectors.test.ts makes it a required boolean; nil here is a load error.
//
// `Output`/`Absent` are accepted but unused: they assert the result of the transform, which
// this runner does not model. Declaring them is what makes DisallowUnknownFields safe.
type vector struct {
	Schema string          `json:"schema"`
	Label  string          `json:"label"`
	Input  json.RawMessage `json:"input"`
	Expect struct {
		OK     *bool                      `json:"ok"`
		Output map[string]json.RawMessage `json:"output"`
		Absent []string                   `json:"absent"`
	} `json:"expect"`

	file string
}

type corpus struct {
	Note    string   `json:"note"`
	Vectors []vector `json:"vectors"`
}

// collectVectors reads every *.json under the vectors directory, tagging each vector with
// its file.
//
// Decoding is strict and mirrors vectors.test.ts's `strictObject` for the same reason: every
// assertion here is opt-in through a key name, so a corpus read loosely degrades silently. A
// typo that removes a constraint has to be a load error, not a quiet pass.
//
// An empty corpus is an error, not a vacuous pass.
func collectVectors() ([]vector, error) {
	files, err := filepath.Glob(vectorsGlob)
	if err != nil {
		return nil, err
	}
	sort.Strings(files)

	var out []vector
	for _, path := range files {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		name := filepath.Base(path)
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		var c corpus
		if err := dec.Decode(&c); err != nil {
			return nil, fmt.Errorf("%s is not a valid corpus: %w", name, err)
		}
		// A corpus file holds exactly one JSON document. Without this, a second value
		// appended after the object is ignored here but is a parse error on the
		// TypeScript side, so the two runners would read different corpora.
		if err := dec.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("%s: trailing content after the corpus object", name)
		}
		if len(c.Vectors) == 0 {
			return nil, fmt.Errorf("%s holds no vectors", name)
		}
		for _, v := range c.Vectors {
			switch {
			case v.Schema == "":
				return nil, fmt.Errorf("%s: vector missing schema", name)
			case v.Label == "":
				return nil, fmt.Errorf("%s: vector %q missing label", name, v.Schema)
			case len(v.Input) == 0:
				return nil, fmt.Errorf("%s: vector %s/%s missing input", name, v.Schema, v.Label)
			case v.Expect.OK == nil:
				return nil, fmt.Errorf("%s: vector %s/%s has no expect.ok", name, v.Schema, v.Label)
			}
			v.file = name
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no vectors found under %s", vectorsGlob)
	}
	return out, nil
}

// loadArtifact registers the artifact once and returns the compiler alongside every `$defs`
// name, sorted. Every `$def` is compiled as a JSON pointer into this single resource, so the
// document is read and parsed one time rather than per vector.
//
// `format` assertion is deliberately left off — it is annotation-only by default in draft
// 2020-12, and the TypeScript runner does not assert formats either. Turning it on here
// would make the two runners disagree by construction.
func loadArtifact(t *testing.T) (*jsonschema.Compiler, []string) {
	t.Helper()
	f, err := os.Open(artifactPath)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	defer f.Close()
	// jsonschema.UnmarshalJSON, not encoding/json: it decodes numbers as json.Number and
	// so keeps the integer precision the schema's `integer`/`minimum` keywords depend on.
	doc, err := jsonschema.UnmarshalJSON(f)
	if err != nil {
		t.Fatalf("parse artifact: %v", err)
	}

	root, ok := doc.(map[string]any)
	if !ok {
		t.Fatalf("artifact is not a JSON object, got %T", doc)
	}
	defs, ok := root["$defs"].(map[string]any)
	if !ok {
		t.Fatalf("artifact has no $defs object")
	}
	names := make([]string, 0, len(defs))
	for name := range defs {
		names = append(names, name)
	}
	sort.Strings(names)

	c := jsonschema.NewCompiler()
	if err := c.AddResource(artifactURL, doc); err != nil {
		t.Fatalf("register artifact: %v", err)
	}
	return c, names
}

// schemaFor compiles one `$defs` entry, memoised by name.
func schemaFor(t *testing.T, c *jsonschema.Compiler, cache map[string]*jsonschema.Schema, name string) *jsonschema.Schema {
	t.Helper()
	if sch, ok := cache[name]; ok {
		return sch
	}
	sch, err := c.Compile(artifactURL + "#/$defs/" + name)
	if err != nil {
		t.Errorf("$def does not compile: %s (%v)", name, err)
		cache[name] = nil
		return nil
	}
	cache[name] = sch
	return sch
}

// TestEveryDefCompiles is the Go counterpart of schema/compile.test.ts.
//
// The vector corpus reaches five of the 279 `$defs`, so on its own it would say nothing
// about whether the other 274 are consumable at all. Compiling each one individually is what
// proves the intra-artifact `$ref` graph resolves for a second-language consumer — the
// property a Go struct generator depends on, and the one an unresolvable `$ref` in an
// unreferenced `$def` would break while every vector still passed.
func TestEveryDefCompiles(t *testing.T) {
	c, names := loadArtifact(t)
	if len(names) == 0 {
		t.Fatal("artifact declares no $defs")
	}
	cache := map[string]*jsonschema.Schema{}
	for _, name := range names {
		schemaFor(t, c, cache, name)
	}
	t.Logf("compiled %d $defs", len(names))
}

func TestConformanceVectors(t *testing.T) {
	vectors, err := collectVectors()
	if err != nil {
		t.Fatal(err)
	}

	// Duplicate label under the same schema means a distinct case was replaced by a copy of
	// another, which narrows the contract without changing any count.
	seen := map[string]string{}
	for _, v := range vectors {
		key := v.Schema + "/" + v.Label
		if where, dup := seen[key]; dup {
			t.Errorf("duplicate vector %s in %s and %s", key, where, v.file)
		}
		seen[key] = v.file
	}

	c, _ := loadArtifact(t)
	cache := map[string]*jsonschema.Schema{}
	ran, skipped := 0, 0
	skipReasons := map[string]int{}

	for _, v := range vectors {
		at := fmt.Sprintf("%s :: %s/%s", v.file, v.Schema, v.Label)

		// Compiled even when the vector is skipped: otherwise a transform-dependent schema
		// could be renamed out of the artifact and nothing here would notice.
		sch := schemaFor(t, c, cache, v.Schema)
		if sch == nil {
			continue
		}

		if reason, ok := transformDependent[v.Schema]; ok {
			skipped++
			skipReasons[fmt.Sprintf("%s: %s", v.Schema, reason)]++
			continue
		}

		input, err := jsonschema.UnmarshalJSON(bytes.NewReader(v.Input))
		if err != nil {
			t.Errorf("%s: input is not valid JSON: %v", at, err)
			continue
		}

		err = sch.Validate(input)
		got := err == nil
		if got != *v.Expect.OK {
			why := ""
			if err != nil {
				why = fmt.Sprintf(": %v", err)
			}
			t.Errorf("%s: want ok=%t got ok=%t%s", at, *v.Expect.OK, got, why)
		}
		ran++
	}

	// A runner that quietly skips everything reports green forever. Make the split visible.
	reasons := make([]string, 0, len(skipReasons))
	for reason, n := range skipReasons {
		reasons = append(reasons, fmt.Sprintf("%d x %s", n, reason))
	}
	sort.Strings(reasons)
	t.Logf("vectors: %d total, %d ran, %d skipped", len(vectors), ran, skipped)
	for _, reason := range reasons {
		t.Logf("skipped: %s", reason)
	}

	if ran == 0 {
		t.Fatalf("no vectors ran: %d of %d were skipped", skipped, len(vectors))
	}
	// The mirror of the check above, and the less obvious one. The skip list is matched by
	// schema *name*, so renaming SessionSummary on both sides would send its 15 vectors
	// down the validating path instead — where the permissive artifact accepts the legacy
	// rows it cannot interpret, and the corpus would report green while the transform cases
	// stopped being tracked as unreachable. Zero skips means the skip list has gone stale.
	if skipped == 0 {
		t.Errorf("no vectors were skipped, but %v are transform-dependent: the skip list is stale",
			keys(transformDependent))
	}

	// `ran > 0` and `skipped > 0` together still admit 1 ran / 34 skipped, which would be a
	// green run that validates almost nothing. The TypeScript runner pins its own per-file
	// counts, but it cannot observe how many vectors reach *this* validator: a schema-name
	// typo in the skip map, or a genuine port of the transform, changes the split here and
	// nowhere else. So the split is pinned on this side too — deliberately as friction, so
	// that moving a vector across the boundary is an edit someone has to justify.
	const (
		wantRan     = 20
		wantSkipped = 15
	)
	if ran != wantRan || skipped != wantSkipped {
		t.Errorf("vector split changed: ran %d want %d, skipped %d want %d. "+
			"If this is intended — a vector was added, or the transform was ported so its "+
			"vectors now execute — update these constants in the same commit.",
			ran, wantRan, skipped, wantSkipped)
	}
}

func keys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
