package relay

import (
	"encoding/json"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/jsonx"
)

// Reading a JSON object the way JavaScript reads one, in this package's vocabulary.
//
// # Why every decode in this package goes through here
//
// `encoding/json` differs from JavaScript in two ways -- case-insensitive field names, and a
// `null` that decodes into a non-pointer without error -- and both turn into *accepting a message
// the TypeScript relay drops*. One of them changed delivery here: `{"targetUserId":null}` read as
// the zero value, so a targeted frame became a **scope broadcast**. internal/jsonx's header has
// the full argument and the measurements.
//
// # Why the rules live in internal/jsonx and the wrappers live here
//
// They were written in this file. `internal/server` then needed the same reading for `cadre-api`'s
// request bodies (issue #105), and a copy would have left two implementations of JavaScript's
// object semantics free to drift -- which is precisely what this file's own header argued against
// one level down. So the rules moved and these wrappers stayed: 89 call sites keep reading in the
// vocabulary of the payload schemas they transcribe, and "not an object" keeps mapping onto
// ErrMalformedPayload, which is this package's "drop the message in silence".

// objectMembers decodes one JSON object into its members, keyed by their exact names.
func objectMembers(raw json.RawMessage) (map[string]json.RawMessage, error) {
	members, err := jsonx.Object(raw)
	if err != nil {
		return nil, ErrMalformedPayload
	}
	return members, nil
}

// requiredString reads a member that must be present and a JSON string. `minLength` is the
// schema's `z.string().min(n)`; pass 0 where the schema allows "".
func requiredString(members map[string]json.RawMessage, name string, minLength int) (string, bool) {
	return jsonx.RequiredString(members, name, minLength)
}

// optionalString reads a `z.string().min(minLength).optional()` member.
//
// Three outcomes, and the middle one is the finding above: **absent** is (nil, true); **present
// and valid** is (&value, true); **present and anything else** -- `null`, a number, an object,
// or a string below the minimum -- is (nil, false), which fails the whole payload rather than
// being read as absent.
func optionalString(members map[string]json.RawMessage, name string, minLength int) (*string, bool) {
	return jsonx.OptionalString(members, name, minLength)
}

// optionalBool reads a `z.boolean().optional()` member, with the same three outcomes.
func optionalBool(members map[string]json.RawMessage, name string) (*bool, bool) {
	return jsonx.OptionalBool(members, name)
}

// optionalNonNegativeInt reads a `z.number().int().nonnegative().optional()` member.
//
// A fraction and an exponent are refused rather than truncated: `1.5` and `1e2` are not integers
// in the sense the schema means, and `json.Number.Int64` would reject the first and accept the
// second. Same reasoning as internal/auth's jsonInteger, and the same shapes.
//
// This one stays here rather than moving to jsonx: it is built on nonNegativeIntValue, whose
// quoted-number rule is an archive-payload decision rather than a language-semantics one, and
// internal/server's integers deliberately read `2.0` and `2e0` as 2 the way zod does.
func optionalNonNegativeInt(members map[string]json.RawMessage, name string) (*int, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	value, ok := nonNegativeIntValue(raw)
	if !ok {
		return nil, false
	}
	return &value, true
}

// maxSafeInt is 2^53-1: the largest integer the other implementation reads exactly. Beyond it
// the two languages disagree about what the number *is*, so it is refused rather than carried.
const maxSafeInt int64 = 1<<53 - 1
