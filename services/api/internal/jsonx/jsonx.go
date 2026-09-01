// Package jsonx reads a JSON object the way JavaScript reads one.
//
// # Why anything that parses an untrusted body goes through here
//
// `encoding/json` differs from JavaScript in two ways that both turn into *accepting a message
// the TypeScript service drops*, and both were found by measurement rather than by reading:
//
//  1. **Field names match case-insensitively.** `{"Token":"…"}` fills a field tagged
//     `json:"token"`, and `{"TYPE":"machine.join","MACHINEID":"m-1"}` fills a whole request
//     struct. Members are applied in document order, so for `{"role":"member","ROLE":"owner"}`
//     the last case-insensitive match wins and the decoded role is `owner`. JavaScript property
//     lookup is exact and zod sees `ROLE` as an unknown member -- stripped, leaving `member`.
//     A struct decode therefore admits credentials, room joins and privilege levels in spellings
//     the other implementation refuses.
//  2. **A JSON `null` decodes into a non-pointer without error**, leaving the destination
//     untouched -- so `{"token":null}` reads as `""` -- and into a pointer as nil, which is
//     indistinguishable from the member being absent. zod's `.optional()` accepts `undefined`
//     and **rejects `null`**, so `{"targetUserId":null}` drops the whole payload there and
//     produced a *scope broadcast* in internal/relay: the frame was accepted with no target and
//     delivered to the room instead of to one user.
//
// The relay's envelope decoder avoided both traps and its payload decoders reintroduced them,
// which is the argument for having one place rather than a rule to remember. Both were caught by
// an independent review; the second is the one with a delivery consequence.
//
// # Why this is a package and not a file in each caller
//
// It started as `internal/relay/jsonmembers.go` and moved here when `internal/server` needed the
// same reading for `cadre-api`'s request bodies (issue #105). Copying it would have left two
// implementations of JavaScript's object semantics free to drift -- which is the exact failure
// its own header argued against, one level up. `internal/relay` keeps thin wrappers over these
// functions so its 89 call sites still read in its own vocabulary and still map a refusal onto
// ErrMalformedPayload; `internal/server` calls them through a reader that accumulates one
// verdict per body. Neither package re-implements a rule.
//
// The cost is a map allocation per message where a struct decode had none. That is the right
// trade on a path whose inputs are an attacker's: the alternative is a second implementation of
// JavaScript's object semantics per payload type.
//
// # What is deliberately *not* here
//
// Rejecting unknown members. zod strips them, so a decoder that refused an extra key would
// refuse every request from a client one version ahead of the service reading it. Reading by
// exact name gives the strip for free: an unknown member is simply never looked up.
package jsonx

import (
	"encoding/json"
	"errors"
)

// Members is one JSON object's members, keyed by their exact names and still encoded.
//
// A missing member and a member holding an invalid value are both "this body does not match the
// schema" to every caller here, so the readers below answer both with ok=false rather than
// distinguishing them. A nil Members -- what a failed Object leaves behind -- therefore reads as
// "every member is absent" instead of panicking.
type Members map[string]json.RawMessage

// ErrNotObject is "this is not a JSON object". Callers map it onto their own refusal: the relay
// drops the message, the API answers 400.
var ErrNotObject = errors.New("jsonx: not a JSON object")

// Object decodes one JSON object into its members.
//
// `null`, an array, a string, a number and a boolean are all "not an object" -- the document only
// rules out arrays explicitly, and `typeof null === "object"` is what makes the null case worth
// stating.
func Object(raw []byte) (Members, error) {
	if len(raw) == 0 {
		return nil, ErrNotObject
	}
	var members Members
	if err := json.Unmarshal(raw, &members); err != nil || members == nil {
		return nil, ErrNotObject
	}
	return members, nil
}

// StringValue reads one value that must be a JSON string, distinguishing `null` from a string.
//
// Decoding straight into a `string` cannot: `encoding/json` treats a JSON `null` as a no-op on a
// non-pointer destination and returns no error, so `{"id":null}` would arrive as `""` -- a
// message this side processes and the TypeScript one drops, since `typeof null !== "string"`.
// A `*string` distinguishes them: nil means the value was null.
func StringValue(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 {
		return "", false
	}
	var value *string
	if err := json.Unmarshal(raw, &value); err != nil || value == nil {
		return "", false
	}
	return *value, true
}

// RequiredString reads a member that must be present and a JSON string. `minLength` is the
// schema's `z.string().min(n)`; pass 0 where the schema allows "".
func RequiredString(members Members, name string, minLength int) (string, bool) {
	value, ok := StringValue(members[name])
	if !ok || len(value) < minLength {
		return "", false
	}
	return value, true
}

// OptionalString reads a `z.string().min(minLength).optional()` member.
//
// Three outcomes, and the middle one is the finding above: **absent** is (nil, true); **present
// and valid** is (&value, true); **present and anything else** -- `null`, a number, an object, or
// a string below the minimum -- is (nil, false), which fails the whole payload rather than being
// read as absent.
func OptionalString(members Members, name string, minLength int) (*string, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	value, ok := StringValue(raw)
	if !ok || len(value) < minLength {
		return nil, false
	}
	return &value, true
}

// OptionalBool reads a `z.boolean().optional()` member, with the same three outcomes.
func OptionalBool(members Members, name string) (*bool, bool) {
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

// RequiredBool reads a `z.boolean()` member that has no default: absent, `null` and anything that
// is not a boolean are all schema failures.
//
// The distinction from OptionalBool is the whole reason this exists rather than a call site testing
// its pointer. A `z.boolean()` body member whose absence read as `false` would turn a malformed
// request into a *revocation* on the one route where `false` takes access away, and a call site that
// has to remember to test both the pointer and the ok is a call site that will one day test one.
func RequiredBool(members Members, name string) (bool, bool) {
	value, ok := OptionalBool(members, name)
	if !ok || value == nil {
		return false, false
	}
	return *value, true
}

// RequiredArray reads a `z.array(...)` member that has no default: absent, `null` and anything
// that is not an array are all schema failures. The elements stay encoded, because an array of
// objects has to be read member by member too.
//
// The length rules (`.min(n)`) are the caller's: they are usually cross-checked against another
// member, and where a service evaluates that check decides which status code a bad body gets.
func RequiredArray(members Members, name string) ([]json.RawMessage, bool) {
	raw, present := members[name]
	if !present {
		return nil, false
	}
	return arrayValue(raw)
}

// OptionalArray reads a `z.array(...).optional()` or `.default([])` member.
//
// Absent is (nil, true), which is both "undefined" and the default `[]` -- they are the same
// thing to every caller, since a default of `[]` is applied precisely when the member is absent.
// An explicit `null` is (nil, false): zod applies a default to an absent member and **not** to a
// null, so a null fails the schema there and must fail it here.
func OptionalArray(members Members, name string) ([]json.RawMessage, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	return arrayValue(raw)
}

// arrayValue decodes through a pointer for the same reason StringValue does: unmarshalling
// `null` into a `[]json.RawMessage` succeeds and leaves it nil, which is indistinguishable from
// the empty array `[]`.
func arrayValue(raw json.RawMessage) ([]json.RawMessage, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	var elements *[]json.RawMessage
	if err := json.Unmarshal(raw, &elements); err != nil || elements == nil {
		return nil, false
	}
	return *elements, true
}
