// Package protocol holds the Go-side conformance runner for the emitted JSON Schema
// artifact.
//
// This is the portability claim under test: a standard draft 2020-12 validator, in a
// language that has never seen the zod source, reads only
// schema/generated/protocol.schema.json and reproduces the TypeScript verdicts — including
// the four cross-field constraints that exist in TypeScript only inside `.refine()`
// closures and that no JSON Schema emitter can see. Those are spliced into the artifact as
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
	"reflect"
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
// `z.preprocess` transform (stateFromLegacyClass, src/events.ts:219), which no JSON Schema
// construct can express. There are two such sites: SessionSummary (src/events.ts:278) and
// RegistrySession (src/relay.ts:127). Only the first has vectors today; the second is listed
// so that adding vectors for it runs them through its migration rather than straight into the
// validator.
//
// Each value names the `$def` of the status enum that site's preprocess reads `status` through
// (`SessionStatus.safeParse(row.status).data`, `RegistrySessionStatus.safeParse(...)`): two
// enums behind two closures in the source, kept apart here so the day they stop agreeing is not
// hidden.
//
// These vectors are migrated first and validated second — see migrateLegacyClass for why the
// order is the whole point — and then their `output`/`absent` assertions are checked, because
// the verdict alone proves nothing here: the permissive artifact accepts a legacy row whether
// or not anything derived a state from it.
var transformDependent = map[string]string{
	"SessionSummary":  "SessionStatus",
	"RegistrySession": "RegistrySessionStatus",
}

// stateFromLegacyClass is the port of src/events.ts's function of the same name (design §8).
//
// A legacy peer publishes no liveness of its own, so `status` — the only liveness it reports —
// stands in for "its process runs". The test is status === "running", not status !== "ended": a
// human-started session in `error` is dead, not occupied. Anything other than "human-started",
// unrecognised classes included, takes the app-managed branch.
func stateFromLegacyClass(sessionClass any, running bool) string {
	if sessionClass == "human-started" {
		if running {
			return "occupied"
		}
		return "dead"
	}
	if running {
		return "alive"
	}
	return "dead"
}

// migrateLegacyClass is the port of the preprocess both sites run (`withDerivedState` in
// src/events.ts, the inline closure in src/relay.ts): fill `state` from a legacy `class` when a
// peer sent only the latter, and drop `class`.
//
// It must run BEFORE validation, and the permissive artifact will not tell you so. That
// artifact's `additionalProperties: true` accepts `{..., "class": "human-started"}` untouched,
// so a consumer that validates first sees green, concludes no migration is needed, and later
// defaults `state` to `dead` for a live human-started session.
//
// The bail-out is `if (row.state !== undefined || row.class === undefined) return value`, read
// as key presence: an explicit `"state": null` is not `undefined`, so the row is returned as is,
// and an explicit `"class": null` is not `undefined` either, so the migration runs and takes the
// app-managed branch. Testing for a non-nil value instead would change both outcomes.
//
// `isStatus` stands in for zod's `safeParse(row.status).data`: a status outside the enum reads
// as undefined, so it is not "running". Observationally that equals `status == "running"` today;
// it is checked against the artifact's enum anyway so the statuses read here stay tied to it.
//
// Returns a new map; the input is never mutated.
func migrateLegacyClass(value any, isStatus func(any) bool) any {
	row, ok := value.(map[string]any)
	if !ok {
		return value
	}
	_, hasState := row["state"]
	legacy, hasClass := row["class"]
	if hasState || !hasClass {
		return value
	}
	out := make(map[string]any, len(row))
	for k, v := range row {
		if k != "class" {
			out[k] = v
		}
	}
	status, present := row["status"]
	running := present && isStatus(status) && status == "running"
	out["state"] = stateFromLegacyClass(legacy, running)
	return out
}

// postParse is what zod's object parse does to an accepted row after the preprocess, rebuilt
// from the artifact: strip every key the `$def` does not declare (gap 4), then fill every absent
// declared key that carries a `default` (gap 2). Neither is a validator's job, which is exactly
// why a Go consumer has to do both itself. Top-level properties only, which is all the two
// transform-dependent `$defs` need: both are flat objects whose defaults sit at the top level.
//
// The strip is what removes `class` from the three vectors that carry an explicit `state` beside
// it — the preprocess bails out on those and drops nothing (schema/README.md, gap 1).
func postParse(t *testing.T, def map[string]any, value any) (map[string]any, bool) {
	t.Helper()
	row, ok := value.(map[string]any)
	if !ok {
		return nil, false
	}
	props, ok := def["properties"].(map[string]any)
	if !ok {
		t.Fatalf("a transform-dependent $def has no properties object")
	}
	out := make(map[string]any, len(props))
	for k, v := range row {
		if _, declared := props[k]; declared {
			out[k] = v
		}
	}
	for k, p := range props {
		prop, _ := p.(map[string]any)
		if d, has := prop["default"]; has {
			if _, present := out[k]; !present {
				out[k] = d
			}
		}
	}
	return out, true
}

// checkOutput asserts a migrated vector's `output` and `absent` against the post-parse value.
//
// These are what distinguish "the artifact accepted the legacy row" from "the migration derived
// the right state from it". Without them every accepted SessionSummary vector passes with the
// migration deleted, or with its mapping inverted.
func checkOutput(t *testing.T, at string, v vector, input any, parsed map[string]any) {
	t.Helper()
	for key, raw := range v.Expect.Output {
		want, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
		if err != nil {
			t.Errorf("%s: expect.output.%s is not JSON: %v", at, key, err)
			continue
		}
		got, present := parsed[key]
		switch {
		case !present:
			t.Errorf("%s: output.%s want %v got <absent>", at, key, want)
		case !reflect.DeepEqual(got, want):
			t.Errorf("%s: output.%s want %v got %v", at, key, want, got)
		}
	}
	inputRow, _ := input.(map[string]any)
	declaredAbsent := map[string]bool{}
	for _, key := range v.Expect.Absent {
		declaredAbsent[key] = true
		// An absent key the input never carried asserts nothing: renaming it in the input would
		// leave this green while the strip it measures stopped happening.
		if _, carried := inputRow[key]; !carried {
			t.Errorf("%s: expect.absent names %s, which the input never carried, so the assertion would pass vacuously", at, key)
		}
		if got, present := parsed[key]; present {
			t.Errorf("%s: %s should be absent, got %v", at, key, got)
		}
	}
	// The converse, so the strip cannot quietly widen: a key the input carried that disappears
	// without being declared absent is a failure, not a pass.
	for key := range inputRow {
		if _, present := parsed[key]; !present && !declaredAbsent[key] {
			t.Errorf("%s: %s was dropped, and the vector does not declare it absent", at, key)
		}
	}
}

// catchDependent names the vectors whose verdict depends on zod's `.catch()` fallback
// (PathStyleField, src/paths.ts). Draft 2020-12 has no fallback keyword, so the artifact
// describes the strict two-value enum and rejects a style it does not know, while zod degrades
// the field to "the peer did not say" and keeps the rest of the message. That divergence is
// #108, and it is the artifact's, not this runner's: validating these here would report
// ok=false against a corpus that says ok=true and would be asserting the bug.
//
// Keyed by "schema/label", not by schema name the way transformDependent is, and the difference
// is deliberate. Every SessionSummary vector needs the preprocess, so the schema is the right
// unit there. Only the *degrading* pathStyle vectors need the fallback: a known `windows` style
// and an unknown `startedBy` are both decided by the artifact alone, and skipping them because
// of their schema would have thrown away three vectors of genuinely portable coverage and made
// the split look worse than it is.
//
// Skipping the rest is honest but it is not coverage, and the gap is worth naming. Rust closes
// it by running the same vectors through generated types that port the fallback
// (crates/cadre-protocol/src/serde_support.rs, `optional_degrading`). Go has no generated types
// here at all — this package is a validator, `~emersion/go-jsonschema` structs are not built in
// CI, and validation alone can never express a fallback. Covering the degrade path in Go
// therefore needs the same three things Rust needed: a struct generator wired into the build, a
// per-field degrading unmarshaller, and a hand-maintained list of which enums a peer may
// extend — because, as `codegen.rs`'s OPEN_ENUMS records, that list cannot be read off the
// artifact.
const catchReason = "expect.ok depends on the PathStyleField .catch() fallback"

var catchDependent = map[string]string{
	"DaemonInfoResult/an unknown style degrades and the rest of the result survives":                 catchReason,
	"DaemonInfoResult/a null style degrades too: .catch() wraps the whole schema, not just the enum": catchReason,
	"DaemonInfoResult/a non-string style degrades rather than being a type error":                    catchReason,
	"DaemonInfoResult/a structured style degrades too, so the claim covers every JSON type":          catchReason,
	"UplinkHello/an unknown style does not cost the machine its session list":                        catchReason,
	"MachineInfo/the relay's copy degrades the same way the uplink's does":                           catchReason,
}

// vector is one corpus entry.
//
// `Input` stays raw so it can be decoded a second time with number precision preserved.
// `Expect.OK` is a *bool, not a bool: DisallowUnknownFields catches a misspelled `okay`,
// but a missing `ok`, a missing `expect`, or `"ok": null` would all decode silently to the
// zero value `false` and the vector would go on reporting green while asserting a verdict
// nobody wrote. vectors.test.ts makes it a required boolean; nil here is a load error.
//
// `Output`/`Absent` are asserted for the transform-dependent schemas only, after the migration
// and the post-parse step (checkOutput). Elsewhere they, and `Degraded` everywhere, are accepted
// but unused: they assert the result of a fallback or a default this runner does not model.
// Declaring them is what makes DisallowUnknownFields safe.
type vector struct {
	Schema string          `json:"schema"`
	Label  string          `json:"label"`
	Input  json.RawMessage `json:"input"`
	// InputPairs is the input as an ordered key/value list, for the one input class `Input`
	// cannot carry: an object with the same key twice. Every JSON parser in the corpus — this
	// one included — collapses a duplicate on the way in, so the duplication has to be
	// described rather than written, and each runner serialises the pairs into text itself.
	//
	// `[]json.RawMessage` rather than `[2]json.RawMessage`: a Go array silently *discards*
	// elements past its length, so a malformed three-element pair would load as a valid
	// two-element one. The length is checked in collectVectors instead.
	//
	// One asymmetry remains and is left deliberately: an explicit `"inputPairs": null` reads as
	// absent here and in Rust, and is a load error in TypeScript, where the zod shape is
	// `.optional()` rather than `.nullish()`. Closing it would take a custom unmarshaller in two
	// languages to reject a spelling that is nonsense either way — and the strictest of the three
	// runners rejecting it is enough, because CI runs all three.
	InputPairs [][]json.RawMessage `json:"inputPairs"`
	Expect     struct {
		OK       *bool                      `json:"ok"`
		Output   map[string]json.RawMessage `json:"output"`
		Absent   []string                   `json:"absent"`
		Degraded []string                   `json:"degraded"`
		// RejectedBy names consumers that must refuse an input this runner accepts, mapped to a
		// substring their refusal has to contain. No member of the vocabulary is a consumer this
		// package speaks for — `rust-serde` is a deserialiser, and validation cannot express one —
		// so nothing here is *enforced* by this runner. What it does is refuse to load a vector
		// naming a consumer the format does not know, which is what stops a future entry meant for
		// Go from being accepted here as somebody else's obligation.
		RejectedBy map[string]string `json:"rejectedBy"`
	} `json:"expect"`

	file string
}

// rejectors is the closed vocabulary `expect.rejectedBy` may key on, and it must match the
// `REJECTORS` list in vectors.test.ts and `REJECTORS` in the Rust runner.
var rejectors = map[string]bool{"rust-serde": true}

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
			if err := checkVector(name, v); err != nil {
				return nil, err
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

// checkVector enforces the load-time rules the struct tags cannot state.
//
// All three are ways to write a vector that looks like a constraint and is not: an `inputPairs`
// that repeats no key is `input` in a costlier spelling, a `rejectedBy` beside `ok: false` asserts
// a refusal every reader already agrees on, and a consumer name outside the vocabulary is an
// expectation nobody enforces. The other two runners apply the same three; a corpus that loads
// here and not there would mean the three are testing different things.
func checkVector(file string, v vector) error {
	at := fmt.Sprintf("%s: vector %s/%s", file, v.Schema, v.Label)
	if v.InputPairs != nil {
		if len(v.InputPairs) == 0 {
			return fmt.Errorf("%s has an empty inputPairs", at)
		}
		// Keyed by name, collecting the *values* seen for it: a repeated key alone is not enough.
		// `[["seq", 7], ["seq", 7]]` repeats and still cannot tell first-wins from last-wins, so the
		// corpus would claim to pin a divergence it no longer observes. (Raised by an independent
		// review.)
		seen := map[string][]any{}
		for _, pair := range v.InputPairs {
			if len(pair) != 2 {
				return fmt.Errorf("%s: an inputPairs entry has %d elements, want 2", at, len(pair))
			}
			// Decoded as `any` and type-asserted, not straight into a string: `json.Unmarshal` of a
			// JSON `null` into a string succeeds and leaves it empty, so a null key would have
			// loaded here as "" while the other two loaders rejected it.
			var token any
			if err := json.Unmarshal(pair[0], &token); err != nil {
				return fmt.Errorf("%s: an inputPairs key is not JSON: %w", at, err)
			}
			key, ok := token.(string)
			if !ok || key == "" {
				return fmt.Errorf("%s: an inputPairs key must be a non-empty string, got %s", at, pair[0])
			}
			var value any
			if err := json.Unmarshal(pair[1], &value); err != nil {
				return fmt.Errorf("%s: an inputPairs value is not JSON: %w", at, err)
			}
			seen[key] = append(seen[key], value)
		}
		shadowing := false
		for _, values := range seen {
			for _, value := range values[1:] {
				if !reflect.DeepEqual(value, values[0]) {
					shadowing = true
				}
			}
		}
		if !shadowing {
			return fmt.Errorf("%s uses inputPairs and no key occurs twice with different values, so nothing here tells first-wins from last-wins", at)
		}
	}
	if v.Expect.RejectedBy != nil {
		if len(v.Expect.RejectedBy) == 0 {
			return fmt.Errorf("%s has an empty rejectedBy", at)
		}
		if !*v.Expect.OK {
			return fmt.Errorf("%s is rejectedBy something and `ok` is false — a rejection every reader agrees on is an ordinary vector, not a divergence", at)
		}
		for who, because := range v.Expect.RejectedBy {
			if !rejectors[who] {
				return fmt.Errorf("%s: rejectedBy names %q, which the corpus format does not know", at, who)
			}
			if because == "" {
				return fmt.Errorf("%s: rejectedBy[%q] must say what the refusal looks like", at, who)
			}
		}
	}
	return nil
}

// textFromPairs is the JSON text an `inputPairs` vector describes: the pairs, in order, with no
// reordering and no de-duplication.
//
// Built here rather than read out of the corpus as a string, so a corpus claiming one thing and
// shipping another has nowhere to hide it. The three runners' serialisations differ in whitespace
// and are never compared; what is compared is the value each one parses back.
func textFromPairs(pairs [][]json.RawMessage) string {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, pair := range pairs {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(pair[0])
		b.WriteByte(':')
		b.Write(pair[1])
	}
	b.WriteByte('}')
	return b.String()
}

// loadArtifact registers the artifact once and returns the compiler alongside every `$defs`
// name, sorted. Every `$def` is compiled as a JSON pointer into this single resource, so the
// document is read and parsed one time rather than per vector.
//
// `format` assertion is deliberately left off — it is annotation-only by default in draft
// 2020-12, and the TypeScript runner does not assert formats either. Turning it on here
// would make the two runners disagree by construction.
func loadArtifact(t *testing.T) (*jsonschema.Compiler, []string, map[string]any) {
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
	return c, names, defs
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
// The vector corpus reaches 20 of the 547 `$defs`, so on its own it would say nothing
// about whether the other 280 are consumable at all. Compiling each one individually is what
// proves the intra-artifact `$ref` graph resolves for a second-language consumer — the
// property a Go struct generator depends on, and the one an unresolvable `$ref` in an
// unreferenced `$def` would break while every vector still passed.
func TestEveryDefCompiles(t *testing.T) {
	c, names, _ := loadArtifact(t)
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

	c, _, defs := loadArtifact(t)
	cache := map[string]*jsonschema.Schema{}
	ran, skipped, migrated := 0, 0, 0
	skipReasons := map[string]int{}
	// Collected as labels, not merely counted, so the pinned sets below can name a vector
	// that moved across the executed/skipped boundary.
	var ranLabels, skippedLabels []string

	for _, v := range vectors {
		at := fmt.Sprintf("%s :: %s/%s", v.file, v.Schema, v.Label)

		// Compiled even when the vector is skipped: otherwise a skipped schema could be renamed
		// out of the artifact and nothing here would notice.
		sch := schemaFor(t, c, cache, v.Schema)
		if sch == nil {
			continue
		}

		reason, skip := catchDependent[v.Schema+"/"+v.Label]
		if skip {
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

		// For an `inputPairs` vector the value validated is what *this* parser makes of the text,
		// not the corpus's `input` — otherwise the duplicate key would never reach a JSON parser
		// here and the last-wins claim would be asserted against itself. That the two agree is
		// Go's half of the duplicate-key expectation: `encoding/json` takes the last occurrence,
		// and this is where that is written down rather than assumed.
		if v.InputPairs != nil {
			text := textFromPairs(v.InputPairs)
			reparsed, perr := jsonschema.UnmarshalJSON(bytes.NewReader([]byte(text)))
			if perr != nil {
				t.Errorf("%s: inputPairs does not serialise to JSON (%s): %v", at, text, perr)
				continue
			}
			// DeepEqual over the decoded values, which carry numbers as json.Number, so the
			// comparison is exact rather than through float64.
			if !reflect.DeepEqual(reparsed, input) {
				t.Errorf("%s: the inputPairs text parses to %v, and `input` says %v", at, reparsed, input)
				continue
			}
			input = reparsed
		}

		// The migration runs before validation, never after: see migrateLegacyClass.
		instance := input
		statusDef, transform := transformDependent[v.Schema]
		if transform {
			statusSchema := schemaFor(t, c, cache, statusDef)
			if statusSchema == nil {
				continue
			}
			instance = migrateLegacyClass(input, func(status any) bool {
				return statusSchema.Validate(status) == nil
			})
			migrated++
		}

		err = sch.Validate(instance)
		got := err == nil
		if got != *v.Expect.OK {
			why := ""
			if err != nil {
				why = fmt.Sprintf(": %v", err)
			}
			t.Errorf("%s: want ok=%t got ok=%t%s", at, *v.Expect.OK, got, why)
		}
		if transform && got && *v.Expect.OK {
			def, _ := defs[v.Schema].(map[string]any)
			parsed, isObject := postParse(t, def, instance)
			if !isObject {
				t.Errorf("%s: an accepted transform-dependent row is not an object", at)
			} else {
				checkOutput(t, at, v, input, parsed)
			}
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
	t.Logf("vectors: %d total, %d ran (%d of them migrated first), %d skipped", len(vectors), ran, migrated, skipped)
	for _, reason := range reasons {
		t.Logf("skipped: %s", reason)
	}

	if ran == 0 {
		t.Fatalf("no vectors ran: %d of %d were skipped", skipped, len(vectors))
	}
	// The mirror of the check above, and the less obvious one. The migration is matched by
	// schema *name*, so renaming SessionSummary on both sides would send its 15 vectors down
	// the plain validating path instead — where the permissive artifact accepts the legacy rows
	// it cannot interpret, and the corpus would report green while nothing derived a state.
	// Zero migrations means the map has gone stale. The skip list gets the same check.
	if migrated == 0 {
		t.Errorf("no vectors were migrated, but %v are transform-dependent: the map is stale", keys(transformDependent))
	}
	if skipped == 0 {
		t.Errorf("no vectors were skipped, but %v are .catch()-dependent: the skip list is stale", keys(catchDependent))
	}

	// `ran > 0` and `skipped > 0` together still admit 1 ran of 90, which would be a green
	// run validating almost nothing. The TypeScript runner pins its own per-file counts but
	// cannot observe how many vectors reach *this* validator: a typo in the skip map, or a
	// genuine port of a fallback, changes the split here and nowhere else.
	//
	// Pinned by LABEL, not by count, because counts admit a compensating swap: one
	// intended-executed vector becoming skipped while a skipped one starts executing leaves
	// 83/6 unchanged and the misclassification invisible. Verified by simulating exactly
	// that swap — the counts held and these assertions named all four movements.
	assertSameSet(t, "executed", ranLabels, wantRan)
	assertSameSet(t, "skipped", skippedLabels, wantSkipped)
}

// wantRan is every vector this validator is expected to execute. Twenty of them are the four
// cross-field constraints, which are the whole point of the artifact: they exist in
// TypeScript only inside `.refine()` closures, and are enforced here from the emitted JSON
// alone, by a validator that has never seen CADRE.
//
// The other three come from path-style.json and are here to keep the skip honest: a known
// `pathStyle` and an unrecognised `startedBy` are decided by the artifact on its own, so they
// belong on this side of the boundary even though the file they live in exists to document a
// divergence. Skipping a whole file because part of it diverges is how a split starts
// overstating what a runner cannot do.
//
// open-enum.json contributes ten, and **all ten of them run** — which is the claim that file
// exists to make. `.catch()` is a zod construct with no schema equivalent, so path-style.json
// mostly lands on the other list; `openEnum` is a plain open `{"type": "string"}` plus the
// annotation-only `x-open-enum` marker, so a validator that has never heard of the marker
// reaches zod's verdict unaided. A vector from that file appearing under wantSkipped would mean
// the marker had become a constraint somewhere, which is the one regression it must not have.
//
// The fifteen SessionSummary vectors at the end are session-state.json, and they run through
// migrateLegacyClass before the validator sees them, then have their `output`/`absent` checked
// after postParse. They were skipped until #1000 ported the transform: validated raw, every one
// of them reports the corpus verdict and proves nothing about the migration.
var wantRan = []string{
	"ClientCommand/Codex daemon restart dispatch preserves the addressed machine and request",
	"ClientCommand/Codex daemon restart requires a request for its correlated completion",
	"DaemonEvent/Codex daemon completion dispatch preserves the machine and request",
	"DaemonEvent/Codex daemon completion cannot omit the machine it restarted",
	"BinaryFrameHeader/pty frame may carry sessionId",
	"BinaryFrameHeader/shell frame may not carry sessionId",
	"BinaryFrameHeader/shell frame without sessionId is fine",
	"BinaryFrameHeader/the delimiter is part of the prefix: 'shellish.x' is not a shell frame",
	"BinaryFrameHeader/the prefix is anchored: 'x.shell.y' is not a shell frame",
	"BinaryFrameHeader/the prefix is case-sensitive: 'Shell.output' is not a shell frame",
	"DaemonInfoResult/a style this build knows is kept, not degraded",
	"DaemonInfoResult/degrading is scoped to pathStyle: a closed enum elsewhere still rejects",
	"PluginScope/app may reach up to session",
	"PluginScope/machine may not stop at app",
	"PluginScope/min may equal max",
	"PluginScope/session may not stop at project",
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
	"UplinkHello/a known style crosses the uplink unchanged",
	"FsError/a denial reason from a newer daemon is preserved, not dropped and not refused",
	"FsError/a denial reason this build knows survives unchanged",
	"FsError/an underscore-namespaced extension value is nothing special to the parser",
	"FsError/and so is the empty string, which would make 'unset' and 'unknown' the same value",
	"FsError/openness is about the member set, not the type: a number is still wrong",
	"PlanEntry/an ACP taxonomy accepts a status ACP has not standardised yet",
	"SessionErrorData/a mode refusal reason this build knows survives unchanged",
	"SessionErrorData/a refusal reason invented after this build shipped is preserved verbatim",
	"SessionErrorData/an absent reason stays absent: 'did not classify' is not a reason of its own",
	"ToolCallData/an unknown tool kind does not cost the caller the rest of the tool call",
	"PtyInput/padded base64 crosses unchanged",
	"PtyInput/two padding characters are as valid as one",
	"PtyInput/the empty string is an empty payload, not a missing one",
	"PtyInput/prose is refused rather than decoded to whatever prefix is legal",
	"PtyInput/a trailing newline is not ignored: the pattern is anchored at both ends",
	"PtyInput/unpadded base64 is refused: the grammar is RFC 4648 with padding",
	"PtyInput/one character cannot be a base64 quantum",
	"PtyOutput/zero is inside the bound: `minimum` is inclusive",
	"PtyOutput/and minus one is outside it",
	"PtyOutput/an `integer` is not a `number`: a fractional sequence number is refused by all three",
	"PtyOutput/JavaScript's largest exact integer crosses all three parsers unchanged",
	"PtyOutput/and one past it is refused by all three: an `int` is a safe integer, and `maximum` says so",
	"PtyOutput/2^63 is refused before the i64 the Rust type renders has to",
	"PtyOutput/a repeated key is last-wins to zod and to a validator, and a refusal to serde",
	"PtyTarget/inside a union the same duplication is accepted, because dispatch buffers first",
	"PtyTarget/the agent arm carries a sessionId",
	"PtyTarget/an arm is closed: the other arm's key is not an extra, it is wrong",
	"PtyTarget/a payload shaped like one arm does not make another arm's discriminant fit",
	"PtyTarget/a discriminant no build knows is refused: a union is not an open enum",
	"DeviceAuthPollResponse/an arm may be nothing but its discriminant",
	"DeviceAuthPollResponse/and a status invented by the server is still refused, so a poller cannot guess",
	"FsListDirResult/a required nullable field may be null: no parent is an answer",
	"FsListDirResult/and it may carry its type: null is a value, not a spelling of absent",
	"FsListDirResult/but it may not be absent, which is the cell a bare Option gets wrong",
	"FsListDirResult/an optional field's absence is not an explicit null: a present null is a type error",
	"FsListDirResult/an optional field present with a value is kept, false included",
	"FsListDirResult/a bound broken inside an array element costs the whole message",
	"FsListDirResult/and so does a wrong type inside one, however well-formed the envelope is",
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

// wantSkipped is every vector whose verdict depends on a zod construct no JSON Schema keyword
// can express and this runner does not port: the PathStyleField `.catch()` fallback (#161).
// Porting it is what moves these across, and doing so should fail this test until both lists
// are updated.
var wantSkipped = []string{
	"DaemonInfoResult/a non-string style degrades rather than being a type error",
	"DaemonInfoResult/a null style degrades too: .catch() wraps the whole schema, not just the enum",
	"DaemonInfoResult/a structured style degrades too, so the claim covers every JSON type",
	"DaemonInfoResult/an unknown style degrades and the rest of the result survives",
	"MachineInfo/the relay's copy degrades the same way the uplink's does",
	"UplinkHello/an unknown style does not cost the machine its session list",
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
