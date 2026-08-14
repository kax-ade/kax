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
	// Collected as labels, not merely counted, so the pinned sets below can name a vector
	// that moved across the executed/skipped boundary.
	var ranLabels, skippedLabels []string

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
			skippedLabels = append(skippedLabels, v.Schema+"/"+v.Label)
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
		ranLabels = append(ranLabels, v.Schema+"/"+v.Label)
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

	// `ran > 0` and `skipped > 0` together still admit 1 ran of 35, which would be a green
	// run validating almost nothing. The TypeScript runner pins its own per-file counts but
	// cannot observe how many vectors reach *this* validator: a typo in the skip map, or a
	// genuine port of the transform, changes the split here and nowhere else.
	//
	// Pinned by LABEL, not by count, because counts admit a compensating swap: one
	// intended-executed vector becoming skipped while a skipped one starts executing leaves
	// 20/15 unchanged and the misclassification invisible. Verified by simulating exactly
	// that swap — the counts held and these assertions named all four movements.
	assertSameSet(t, "executed", ranLabels, wantRan)
	assertSameSet(t, "skipped", skippedLabels, wantSkipped)
}

// wantRan is every vector this validator is expected to execute. They are the four
// cross-field constraints, which are the whole point of the artifact: they exist in
// TypeScript only inside `.refine()` closures, and are enforced here from the emitted JSON
// alone, by a validator that has never seen CADRE.
var wantRan = []string{
	"BinaryFrameHeader/pty frame may carry sessionId",
	"BinaryFrameHeader/shell frame may not carry sessionId",
	"BinaryFrameHeader/shell frame without sessionId is fine",
	"BinaryFrameHeader/the delimiter is part of the prefix: 'shellish.x' is not a shell frame",
	"BinaryFrameHeader/the prefix is anchored: 'x.shell.y' is not a shell frame",
	"BinaryFrameHeader/the prefix is case-sensitive: 'Shell.output' is not a shell frame",
	"RelayFrame/machine scope does not require sessionId",
	"RelayFrame/machine scope may still carry sessionId: the rule is one-way",
	"RelayFrame/session scope requires sessionId",
	"RelayFrame/session scope with sessionId",
	"SessionOccupant/process requires pid",
	"SessionOccupant/process with pid",
	"SessionOccupant/unnamed forbids pid",
	"SessionOccupant/unnamed without pid",
	"WorkspaceArchiveSettingsRequest/guardians accepts a non-blank key too: the rule is scoped to org-key, not to the key",
	"WorkspaceArchiveSettingsRequest/guardians ignores a blank key",
	"WorkspaceArchiveSettingsRequest/no recoveryMode at all",
	"WorkspaceArchiveSettingsRequest/org-key requires a non-blank key",
	"WorkspaceArchiveSettingsRequest/org-key with a key",
	"WorkspaceArchiveSettingsRequest/org-key with an absent key",
}

// wantSkipped is every vector whose verdict depends on the stateFromLegacyClass preprocess
// transform, which no JSON Schema construct can express. Porting that transform is what
// moves these across, and doing so should fail this test until both lists are updated.
var wantSkipped = []string{
	"SessionSummary/a missing required field is still rejected after the transform",
	"SessionSummary/an explicit name is preserved, not overwritten by the default",
	"SessionSummary/explicit dead wins even though the legacy pair computes occupied",
	"SessionSummary/explicit occupied wins even though the legacy pair computes dead",
	"SessionSummary/explicit state wins over any default",
	"SessionSummary/legacy app-managed + ended",
	"SessionSummary/legacy app-managed + error is dead",
	"SessionSummary/legacy app-managed + running is alive, not occupied",
	"SessionSummary/legacy human-started + ended is dead, not occupied",
	"SessionSummary/legacy human-started + error is dead: the test is status===running, not status!==ended",
	"SessionSummary/legacy human-started + running",
	"SessionSummary/name defaults to the empty string",
	"SessionSummary/no class and no state defaults to dead",
	"SessionSummary/unrecognised legacy class + ended is dead, not alive",
	"SessionSummary/unrecognised legacy class falls to the app-managed branch",
}

// assertSameSet reports the two directions separately, so a vector that moved across the
// boundary is named rather than reduced to two numbers that no longer match.
func assertSameSet(t *testing.T, what string, got, want []string) {
	t.Helper()
	inWant := make(map[string]bool, len(want))
	for _, w := range want {
		inWant[w] = true
	}
	inGot := make(map[string]bool, len(got))
	for _, g := range got {
		inGot[g] = true
	}
	var unexpected, missing []string
	for _, g := range got {
		if !inWant[g] {
			unexpected = append(unexpected, g)
		}
	}
	for _, w := range want {
		if !inGot[w] {
			missing = append(missing, w)
		}
	}
	sort.Strings(unexpected)
	sort.Strings(missing)
	for _, u := range unexpected {
		t.Errorf("%s set: unexpected vector %q — add it to the pinned list in the same commit if intended", what, u)
	}
	for _, m := range missing {
		t.Errorf("%s set: vector %q is no longer %s — remove it from the pinned list in the same commit if intended", what, m, what)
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
