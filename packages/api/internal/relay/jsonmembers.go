package relay

import "encoding/json"

// Reading a JSON object the way JavaScript reads one.
//
// # Why every decode in this package goes through here
//
// `encoding/json` differs from JavaScript in two ways that both turn into *accepting a message
// the TypeScript relay drops*, and both were found by measurement rather than by reading:
//
//  1. **Field names match case-insensitively.** `{"Token":"…"}` fills a field tagged
//     `json:"token"`, and `{"TYPE":"machine.join","MACHINEID":"m-1"}` fills a whole RoomRequest.
//     JavaScript property lookup is exact and zod sees those as unknown members with the
//     required ones absent, so it refuses them. A struct decode therefore admits credentials and
//     room joins in spellings the other relay refuses.
//  2. **A JSON `null` decodes into a non-pointer without error**, leaving the destination
//     untouched -- so `{"token":null}` reads as `""` -- and into a pointer as nil, which is
//     indistinguishable from the member being absent. zod's `.optional()` accepts `undefined`
//     and **rejects `null`**, so `{"targetUserId":null}` drops the whole payload there and
//     produced a *scope broadcast* here: the frame was accepted with no target and delivered to
//     the room instead of to one user.
//
// The envelope decoder avoided both traps and the payload decoders reintroduced them, which is
// the argument for having one place rather than a rule to remember. Both were caught by an
// independent review; the second is the one with a delivery consequence.
//
// The cost is a map allocation per message where a struct decode had none. That is the right
// trade on a path whose inputs are an attacker's: the alternative is a second implementation of
// JavaScript's object semantics per payload type.

// objectMembers decodes one JSON object into its members, keyed by their exact names.
//
// `null`, an array, a string, a number and a boolean are all "not an object" -- the document
// only rules out arrays explicitly, and `typeof null === "object"` is what makes the null case
// worth stating.
func objectMembers(raw json.RawMessage) (map[string]json.RawMessage, error) {
	if len(raw) == 0 {
		return nil, ErrMalformedPayload
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(raw, &members); err != nil || members == nil {
		return nil, ErrMalformedPayload
	}
	return members, nil
}

// requiredString reads a member that must be present and a JSON string. `minLength` is the
// schema's `z.string().min(n)`; pass 0 where the schema allows "".
func requiredString(members map[string]json.RawMessage, name string, minLength int) (string, bool) {
	value, ok := stringMember(members[name])
	if !ok || len(value) < minLength {
		return "", false
	}
	return value, true
}

// optionalString reads a `z.string().min(minLength).optional()` member.
//
// Three outcomes, and the middle one is the finding above: **absent** is (nil, true); **present
// and valid** is (&value, true); **present and anything else** -- `null`, a number, an object,
// or a string below the minimum -- is (nil, false), which fails the whole payload rather than
// being read as absent.
func optionalString(members map[string]json.RawMessage, name string, minLength int) (*string, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	value, ok := stringMember(raw)
	if !ok || len(value) < minLength {
		return nil, false
	}
	return &value, true
}

// optionalBool reads a `z.boolean().optional()` member, with the same three outcomes.
func optionalBool(members map[string]json.RawMessage, name string) (*bool, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	var value *bool
	if err := json.Unmarshal(raw, &value); err != nil || value == nil {
		return nil, false
	}
	return value, true
}

// optionalNonNegativeInt reads a `z.number().int().nonnegative().optional()` member.
//
// A fraction and an exponent are refused rather than truncated: `1.5` and `1e2` are not integers
// in the sense the schema means, and `json.Number.Int64` would reject the first and accept the
// second. Same reasoning as internal/auth's jsonInteger, and the same shapes.
func optionalNonNegativeInt(members map[string]json.RawMessage, name string) (*int, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	var number *json.Number
	if err := json.Unmarshal(raw, &number); err != nil || number == nil {
		return nil, false
	}
	value, err := number.Int64()
	if err != nil || value < 0 || value > maxSafeInt {
		return nil, false
	}
	converted := int(value)
	return &converted, true
}

// maxSafeInt is 2^53-1: the largest integer the other implementation reads exactly. Beyond it
// the two languages disagree about what the number *is*, so it is refused rather than carried.
const maxSafeInt int64 = 1<<53 - 1
