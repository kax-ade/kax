package registry

// Manifest validation, against the protocol's own emitted JSON Schema.
//
// # One description of a manifest, not two
//
// The contract is authored once, in zod (`packages/protocol/src/plugins.ts`), and emitted as
// draft 2020-12 JSON Schema. The daemon and the client hold a package's manifest to that contract;
// so must the registry, or it becomes a place where packages that no CADRE can install are
// successfully published. Writing a Go struct with `json:` tags and a hand-rolled semver check here
// would be a second description of the same thing, and a second description drifts -- silently,
// because nothing compares the two.
//
// # Why there is an embedded copy at all
//
// The registry ships as a container. It has no checkout at runtime, so `//go:embed` is the only way
// the bytes get in, and `//go:embed` cannot reach above the package directory. Hence
// manifest.schema.json beside this file, and `TestEmbeddedSchemaIsTheEmittedArtifact` holding it
// byte-identical to `packages/protocol/schema/generated/protocol.schema.json`. Read that test's
// failure message before editing the copy; it is a repair instruction, not a diff.
//
// # Which of the two artifacts
//
// The **permissive** one (`protocol.schema.json`), not `protocol.codegen.schema.json`. They differ
// by one emitter option and the difference is exactly `additionalProperties`
// (`packages/protocol/schema/README.md`, "Why two artifacts"): zod *strips* unknown keys rather than
// refusing them, so the permissive artifact is the one that describes what a CADRE actually
// accepts. The closed one exists because `~emersion/go-jsonschema` only generates structs for
// closed objects, and its README says in as many words that validating real traffic against it
// rejects legitimate messages. A registry validating with it would refuse a manifest written
// against a newer protocol -- a package every deployed daemon could load, rejected at publish time
// by a server that is merely older. `TestValidateManifestAcceptsAnUnknownField` is that claim.
//
// The whole 472-`$def` artifact is embedded rather than a hand-carved PluginManifest subtree: the
// definition is a web of `$ref`s (PluginId, PluginVersion, PluginContribution and twenty more), so
// carving it out means writing a reachability pass and keeping *that* fresh. 226 KiB in the binary
// is the cheaper half of that trade, and it is the same document the freshness test can compare
// with a byte equality rather than a structural one.

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
)

// manifestSchemaJSON is the emitted artifact, verbatim. See the freshness test.
//
//go:embed manifest.schema.json
var manifestSchemaJSON []byte

const (
	// manifestSchemaURL is the name the artifact is registered under. The document carries no
	// `$id`, so every `#/$defs/...` reference inside it resolves against whatever it is called
	// here -- the same reasoning as packages/protocol/go's `artifactURL`.
	manifestSchemaURL = "protocol.json"

	// manifestDefinition is the one `$def` this service compiles.
	manifestDefinition = "PluginManifest"

	// maxReportedFailures bounds how much of a refusal is reported.
	//
	// The manifest is the publisher's bytes, so the *length of the error message* is the
	// publisher's to choose: a document with a thousand malformed contributions would otherwise
	// produce a thousand-clause message, which goes into a response body and into this service's
	// logs. Ten is enough to fix a real mistake in one round trip and far too few to be a lever.
	maxReportedFailures = 10

	// maxFailureLength bounds one clause, and it is a separate bound from the one above because it
	// closes a separate hole. The validator quotes the *offending value* back
	// (`kind.Pattern.LocalizedString` renders "'<got>' does not match pattern ..." through a
	// `quote` that does not truncate), so a single `"version": "<one megabyte>"` would otherwise
	// echo a megabyte into the response and the log with only one failure reported. Long enough
	// for the longest schema-side text -- the semver pattern clause runs to about 210 characters.
	maxFailureLength = 400
)

// ManifestError is ValidateManifest's refusal.
//
// It is a type rather than a sentinel because a publisher needs the *field*, and an HTTP handler
// needs to put that field in a 422 body without re-parsing a message. Path is the single best
// answer to "which field do I fix"; Paths is every location the validator complained about, for the
// handler that wants to show them all.
type ManifestError struct {
	// Path is the JSON pointer of the field to fix, e.g. "/contributions/1/runtime". Empty only
	// when the failure is not about a field at all -- unparseable JSON, or a manifest that is not
	// a JSON object.
	Path string
	// Paths is the distinct failing locations, in the order the validator reported them, capped at
	// maxReportedFailures.
	Paths []string
	// Detail is the validator's own account, one clause per failing location, capped the same way
	// with a trailing "and N more".
	Detail string
}

func (e *ManifestError) Error() string {
	if e.Path == "" {
		return "manifest is invalid: " + e.Detail
	}
	return fmt.Sprintf("manifest is invalid at %s: %s", e.Path, e.Detail)
}

// ManifestSchemaInfo describes the plugin manifest contract this registry validates against.
//
// Derived once from the embedded manifest.schema.json -- never from a second hand-maintained list
// -- so `GET /registry/v1/schema` cannot drift from ValidateManifest (#1103). A publisher (or CI)
// can check this before authenticating or uploading an archive and learn immediately when the
// deployed registry predates a new contribution kind or permission.
type ManifestSchemaInfo struct {
	SHA256            string   `json:"sha256"`
	ContributionKinds []string `json:"contributionKinds"`
	Permissions       []string `json:"permissions"`
}

// ManifestSchemaCapabilities returns the digest and accepted manifest vocabularies of the embedded
// schema. The slices are fresh copies so callers cannot mutate the cached snapshot.
func ManifestSchemaCapabilities() (ManifestSchemaInfo, error) {
	info, err := manifestSchemaInfo()
	if err != nil {
		return ManifestSchemaInfo{}, err
	}
	return ManifestSchemaInfo{
		SHA256:            info.SHA256,
		ContributionKinds: append([]string(nil), info.ContributionKinds...),
		Permissions:       append([]string(nil), info.Permissions...),
	}, nil
}

var manifestSchemaInfo = sync.OnceValues(func() (ManifestSchemaInfo, error) {
	return extractManifestSchemaInfo(manifestSchemaJSON)
})

// extractManifestSchemaInfo parses the embedded protocol schema for its digest, contribution kinds
// and permissions. Kept separate from the sync.OnceValues wrapper so tests can exercise malformed
// inputs directly.
func extractManifestSchemaInfo(raw []byte) (ManifestSchemaInfo, error) {
	var doc struct {
		Defs map[string]json.RawMessage `json:"$defs"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ManifestSchemaInfo{}, fmt.Errorf("parse embedded manifest schema: %w", err)
	}

	permissions, err := schemaStringValues(doc.Defs["PluginPermission"])
	if err != nil || len(permissions) == 0 {
		return ManifestSchemaInfo{}, fmt.Errorf("extract PluginPermission enum from embedded schema: %v", err)
	}

	kinds, err := extractContributionKinds(doc.Defs)
	if err != nil || len(kinds) == 0 {
		return ManifestSchemaInfo{}, fmt.Errorf("extract PluginContribution kinds from embedded schema: %v", err)
	}

	sum := sha256.Sum256(raw)
	return ManifestSchemaInfo{
		SHA256:            hex.EncodeToString(sum[:]),
		ContributionKinds: kinds,
		Permissions:       permissions,
	}, nil
}

func schemaStringValues(raw json.RawMessage) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("missing definition")
	}
	var def struct {
		Const string   `json:"const"`
		Enum  []string `json:"enum"`
	}
	if err := json.Unmarshal(raw, &def); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var out []string
	if def.Const != "" {
		seen[def.Const] = true
		out = append(out, def.Const)
	}
	for _, value := range def.Enum {
		if value != "" && !seen[value] {
			seen[value] = true
			out = append(out, value)
		}
	}
	sort.Strings(out)
	return out, nil
}

func extractContributionKinds(defs map[string]json.RawMessage) ([]string, error) {
	raw, ok := defs["PluginContribution"]
	if !ok {
		return nil, errors.New("missing PluginContribution definition")
	}
	var union struct {
		AnyOf []json.RawMessage `json:"anyOf"`
		OneOf []json.RawMessage `json:"oneOf"`
	}
	if err := json.Unmarshal(raw, &union); err != nil {
		return nil, err
	}
	arms := append(union.AnyOf, union.OneOf...)
	if len(arms) == 0 {
		arms = []json.RawMessage{raw}
	}
	seen := map[string]bool{}
	var kinds []string
	for index, armRaw := range arms {
		var arm struct {
			Ref        string                     `json:"$ref"`
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(armRaw, &arm); err != nil {
			return nil, err
		}
		targetProps := arm.Properties
		if arm.Ref != "" {
			const prefix = "#/$defs/"
			if !strings.HasPrefix(arm.Ref, prefix) {
				return nil, fmt.Errorf("PluginContribution arm %d has unsupported $ref %q", index, arm.Ref)
			}
			targetRaw, exists := defs[strings.TrimPrefix(arm.Ref, prefix)]
			if !exists {
				return nil, fmt.Errorf("PluginContribution arm %d references missing definition %q", index, arm.Ref)
			}
			var target struct {
				Properties map[string]json.RawMessage `json:"properties"`
			}
			if err := json.Unmarshal(targetRaw, &target); err != nil {
				return nil, err
			}
			targetProps = target.Properties
		}
		kindValues, err := schemaStringValues(targetProps["kind"])
		if err != nil || len(kindValues) == 0 {
			return nil, fmt.Errorf("PluginContribution arm %d has no extractable kind discriminator", index)
		}
		for _, kindValue := range kindValues {
			if !seen[kindValue] {
				seen[kindValue] = true
				kinds = append(kinds, kindValue)
			}
		}
	}
	sort.Strings(kinds)
	return kinds, nil
}

// ValidateManifest holds a published manifest to the protocol's contract.
//
// It answers a *ManifestError naming the field to fix, or nil. It says nothing about the archive
// around the manifest -- that the files a contribution names are present, that the id matches the
// route -- which is publish.go's job (Task 5); this function's whole subject is the document.
//
// `raw` is not length-checked here, on purpose: parsing and validating are proportional to it, so
// the bound has to be applied before the bytes exist rather than after. That is the publish path's
// `http.MaxBytesReader` and its unpack byte cap (Task 5, spec §4.3). What *is* bounded here is the
// part a caller cannot bound -- the refusal, whose text is drawn from the publisher's own values;
// see maxReportedFailures and maxFailureLength.
func ValidateManifest(raw []byte) error {
	schema, err := manifestSchema()
	if err != nil {
		// Not a *ManifestError: the manifest is not what is wrong. This is unreachable unless the
		// embedded copy is corrupt, which the freshness test and the bundled-manifest test (which
		// cannot pass without a compiled schema) between them make hard to ship.
		return fmt.Errorf("registry manifest schema: %w", err)
	}

	instance, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return &ManifestError{Detail: "not valid JSON: " + err.Error()}
	}

	if err := schema.Validate(instance); err != nil {
		var invalid *jsonschema.ValidationError
		if errors.As(err, &invalid) {
			return refusalFrom(invalid)
		}
		return &ManifestError{Detail: err.Error()}
	}
	return nil
}

// manifestSchema compiles the PluginManifest definition once.
//
// Once, not per call: parsing 226 KiB of JSON and compiling a 472-`$def` `$ref` graph on every
// publish would put the artifact's size on the request path for no gain, and the result is
// immutable and safe to share -- jsonschema's *Schema is read-only after compilation.
var manifestSchema = sync.OnceValues(func() (*jsonschema.Schema, error) {
	// jsonschema.UnmarshalJSON rather than encoding/json: it decodes numbers as json.Number and so
	// preserves the integer precision the `integer`/`minimum` keywords depend on.
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(manifestSchemaJSON))
	if err != nil {
		return nil, fmt.Errorf("parse the embedded artifact: %w", err)
	}
	c := jsonschema.NewCompiler()
	if err := c.AddResource(manifestSchemaURL, doc); err != nil {
		return nil, fmt.Errorf("register the embedded artifact: %w", err)
	}
	// `format` assertion is left off, as packages/protocol/go leaves it off: it is annotation-only
	// by default in draft 2020-12 and the TypeScript runner does not assert formats either, so
	// turning it on here would make this service disagree with the client by construction.
	schema, err := c.Compile(manifestSchemaURL + "#/$defs/" + manifestDefinition)
	if err != nil {
		return nil, fmt.Errorf("compile #/$defs/%s: %w", manifestDefinition, err)
	}
	return schema, nil
})

// refusalFrom turns a validation error tree into one message naming fields.
//
// The default `(*ValidationError).Error()` renders the whole tree, and against this artifact that
// is unreadable for one reason: `PluginContribution` is an `anyOf` over four object schemas, so a
// service contribution with a bad `runtime` also fails the editor, widget and theme branches -- and
// three of the four complaints are about `kind` being the wrong constant, which is not the
// publisher's mistake. See bestLeaves for how the branch is picked.
func refusalFrom(invalid *jsonschema.ValidationError) *ManifestError {
	leaves := bestLeaves(invalid)

	// Sorted, because the validator's order is not an order. It walks the *instance* with
	// `for pname := range obj` (jsonschema/v6 validator.go:241), so when two sibling properties
	// are both wrong, which one is reported first is Go's randomised map iteration -- and Path,
	// being "the first", would then differ between two calls on identical bytes. A publisher
	// re-uploading the same archive would be told to fix a different field, and no test could pin
	// either message. Sorting by pointer is arbitrary but total, and `/contributions/10` sorting
	// before `/contributions/2` is a smaller price than a message that changes under you.
	sort.SliceStable(leaves, func(i, j int) bool {
		a, b := leafPaths(leaves[i]), leafPaths(leaves[j])
		if a[0] != b[0] {
			return a[0] < b[0]
		}
		return leafLine(leaves[i]) < leafLine(leaves[j])
	})

	refusal := &ManifestError{}
	seen := map[string]bool{}
	lines := make([]string, 0, len(leaves))
	for _, leaf := range leaves {
		for _, path := range leafPaths(leaf) {
			if !seen[path] && len(refusal.Paths) < maxReportedFailures {
				seen[path] = true
				refusal.Paths = append(refusal.Paths, path)
			}
		}
		if len(lines) < maxReportedFailures {
			lines = append(lines, leafLine(leaf))
		}
	}
	if len(leaves) > maxReportedFailures {
		lines = append(lines, fmt.Sprintf("and %d more", len(leaves)-maxReportedFailures))
	}
	if len(refusal.Paths) > 0 {
		refusal.Path = refusal.Paths[0]
	}
	// One failure is the common case, and there the validator's own `at '<pointer>': ` prefix only
	// repeats what Error() has already printed -- "invalid at /id: at '': missing property 'id'".
	// It is kept when there are several, where it is the only thing telling the reasons apart.
	if len(lines) == 1 {
		lines[0] = stripLocationPrefix(lines[0], jsonPointer(leaves[0].InstanceLocation))
	}
	refusal.Detail = strings.Join(lines, "; ")
	if refusal.Detail == "" {
		refusal.Detail = invalid.Error()
	}
	return refusal
}

// bestLeaves walks to the failures worth reporting.
//
// At an `anyOf`/`oneOf` node it descends into **one** branch -- the one with the fewest failures,
// which for a discriminated union is the branch whose discriminator matched. That is a heuristic
// and it is worth naming as one: it is right when the branches are a tagged union (every
// PluginContribution shape carries a `kind` const, so a wrong-kind branch always fails by at least
// that plus whatever else it requires), and it degrades to "the shortest complaint" otherwise,
// which is no worse than reporting all four. Ties keep the first branch, which is the order the
// zod union declares.
func bestLeaves(e *jsonschema.ValidationError) []*jsonschema.ValidationError {
	if len(e.Causes) == 0 {
		return []*jsonschema.ValidationError{e}
	}
	switch e.ErrorKind.(type) {
	case *kind.AnyOf, *kind.OneOf:
		var best []*jsonschema.ValidationError
		for _, cause := range e.Causes {
			leaves := bestLeaves(cause)
			if best == nil || len(leaves) < len(best) {
				best = leaves
			}
		}
		return best
	}
	var out []*jsonschema.ValidationError
	for _, cause := range e.Causes {
		out = append(out, bestLeaves(cause)...)
	}
	return out
}

// leafPaths is the JSON pointer(s) one failure is about.
//
// A `required` failure is located at the *object*, so its pointer alone would be "/" or
// "/contributions/1" -- true, and useless to a publisher who has to guess which of nine properties
// is missing. The missing names are appended instead, which is why the missing-id case asserts
// "/id" rather than "".
func leafPaths(e *jsonschema.ValidationError) []string {
	base := jsonPointer(e.InstanceLocation)
	if missing, ok := e.ErrorKind.(*kind.Required); ok && len(missing.Missing) > 0 {
		paths := make([]string, 0, len(missing.Missing))
		for _, name := range missing.Missing {
			paths = append(paths, base+"/"+escapePointerToken(name))
		}
		return paths
	}
	return []string{base}
}

// leafLine renders one failure. `(*ValidationError).Error()` on a leaf is already a single line of
// the form `at '<pointer>': <reason>`, so there is nothing to reformat -- only whitespace to
// flatten, in case a future kind renders a newline, and length to bound (see maxFailureLength).
func leafLine(e *jsonschema.ValidationError) string {
	return truncate(strings.Join(strings.Fields(e.Error()), " "), maxFailureLength)
}

// truncate cuts on rune boundaries, so a multi-byte character at the cut point does not become
// replacement bytes in a response body.
func truncate(s string, limit int) string {
	runes := []rune(s)
	if len(runes) <= limit {
		return s
	}
	return string(runes[:limit]) + "..."
}

// stripLocationPrefix removes the library's leading `at '<pointer>': ` when the pointer is exactly
// the one expected, and returns the line untouched otherwise (a `kind.Schema` node renders no
// location at all). Matching the whole expected prefix rather than cutting at the first `': `:
// a JSON pointer is a property name, and a property name may contain that sequence.
func stripLocationPrefix(line, pointer string) string {
	prefix := "at '" + strings.ReplaceAll(pointer, `'`, `\'`) + "': "
	return strings.TrimPrefix(line, prefix)
}

// jsonPointer renders an instance location per RFC 6901. The library has an unexported one; this is
// the same three lines.
func jsonPointer(tokens []string) string {
	var b strings.Builder
	for _, token := range tokens {
		b.WriteByte('/')
		b.WriteString(escapePointerToken(token))
	}
	return b.String()
}

func escapePointerToken(token string) string {
	return strings.ReplaceAll(strings.ReplaceAll(token, "~", "~0"), "/", "~1")
}
