package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/jsonx"
)

/*
How every request body on this service is read.

The routes here sit behind the same origin as the TypeScript relay and are moved one at a time,
so a body the relay refuses must not be accepted here -- otherwise a request's outcome depends on
which side of a cutover it lands, and the migration stops being invisible to clients. The relay
is Fastify plus zod, so "what zod does" is the specification.

# Members, not struct tags

`encoding/json` matches field names **case-insensitively** with the last match in document order
winning, and reads an explicit `null` into a non-pointer **without error**, leaving the zero
value. Both admit bodies zod refuses:

	{"kind":"cli","KIND":"invented"}   Go: invented   zod: cli (KIND is an unknown key, stripped)
	{"Kind":"cli"}                     Go: cli        zod: kind is missing -> 400
	{"deviceCode":null}                Go: ""         zod: null is not a string -> 400

internal/jsonx reads a body the way JavaScript reads an object, and its header records where this
was found and what it cost: the same two divergences in internal/relay, one of which turned a
targeted frame into a scope broadcast. Issue #105 is the argument for `cadre-api` using it rather
than growing a second answer to a question this repository has answered once with an incident
behind it.

The direct exploit is not in Go alone -- a clamp written as `if role == "owner"` inspects the
*decoded* value and refuses it. It appears when validation and consumption read the same document
differently: a JSON Schema validator is case-sensitive by specification, so a validator in front
of a struct decode would pass `{"role":"member","ROLE":"owner"}` as a member and then execute it
as an owner. Anything else reading the raw bytes -- an audit log, an idempotency key, a signature
over the canonical body -- splits the same way.

# What is deliberately left loose

  - **Unknown members are stripped, not rejected**, which is zod's default. Refusing an extra key
    would refuse every request from a client one version ahead of this service. Reading by exact
    name gives the strip for free.
  - **An absent or empty body is not a parse error**, and the decoder is not run at all for one:
    `DELETE /auth/recovery/shares` sends none, and Fastify treats an empty body as `undefined`.
    The handlers that require members reject the resulting zero value through their own valid(),
    so an absent body is a 400 on both services. A body that is *present* and not an object is a
    different thing and is refused.

    The exception, found in review and left open deliberately: `POST /auth/verify`'s members are
    `z.string()` with **no** `.min(1)`, so `""` is a valid body there and nothing downstream
    rejects the zero value -- a bodyless POST reaches the challenge lookup and answers 401 where
    Fastify answers 400. Closing it means running the decoder on an empty body, which changes
    this contract for every route to fix the one place it shows. Pinned by
    TestAnAbsentBodyIsNotAnError.
  - **Content-Type is not checked.** Fastify parses only its registered types and answers 415
    otherwise; reproducing that means reproducing Fastify's error envelope, which is framework
    default rather than anything written in `packages/relay`. These routes are Bearer
    authenticated, so nothing about content-type sniffing has a CSRF consequence here.
*/

// maxWriteBody bounds a request body.
//
// The relay has no equivalent limit -- Fastify's default `bodyLimit` is 1 MiB and it is not
// configured here -- so this matches that default rather than inventing a stricter one. It exists
// because these payloads are opaque strings with no schema-level length: without a bound, a
// single request could ask this process to buffer an unbounded body and then hand it to Postgres
// inside a transaction holding the generation lock, which is a cutover-blocking DoS rather than
// merely a memory one.
//
// Fastify answers 413 for an oversized body and this answers 400, for the same "cannot read the
// envelope from the relay's source" reason the other recorded divergences give.
const maxWriteBody = 1 << 20

// errMalformedBody is "this body does not match the schema".
//
// One sentinel rather than a per-member message: every caller answers 400 with the relay's fixed
// body, and a decoder that reported *which* member failed would be a schema oracle on routes that
// are 501 to the caller until the cutover.
var errMalformedBody = errors.New("malformed request body")

// decodeBody reads and parses a request body, deferring the failure to the caller.
//
// The error is *returned rather than answered*, and the write handlers report it from inside the
// write callback. That is what keeps a malformed body from producing a 400 while this service is
// not the writer -- which would tell a caller that the route parses bodies here, and therefore
// that it is a real write route waiting on a cutover.
//
// `decode` is passed explicitly rather than selected from T, so a request type that grows a
// member and forgets its decoder is a compile error rather than a member that silently reads as
// absent.
func decodeBody[T any](r *http.Request, decode func([]byte) (T, error)) (T, error) {
	var body T
	if r.Body == nil {
		return body, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxWriteBody+1))
	if err != nil {
		return body, err
	}
	if len(raw) > maxWriteBody {
		return body, errors.New("request body is too large")
	}
	if len(raw) == 0 {
		return body, nil
	}
	return decode(raw)
}

// decodeObject reads one JSON object into T through a reader.
//
// A failed read returns the **zero** T, not a partially filled one: a handler that ignored the
// error would otherwise act on a body where some members were read and some were not.
func decodeObject[T any](raw []byte, read func(reader) T) (T, error) {
	var zero T
	members, err := jsonx.Object(raw)
	if err != nil {
		return zero, err
	}
	r := newReader(members)
	body := read(r)
	if !*r.ok {
		return zero, errMalformedBody
	}
	return body, nil
}

// reader reads one object's members, accumulating a single verdict.
//
// Accumulating rather than returning an error per member is what lets a body be transcribed as a
// struct literal that reads like the zod schema it comes from. The verdict is a pointer so a
// nested object's reader shares it: an element of `shares` that fails fails the whole body, which
// is what `z.array(z.object({...}))` means.
type reader struct {
	members jsonx.Members
	ok      *bool
}

func newReader(members jsonx.Members) reader {
	ok := true
	return reader{members: members, ok: &ok}
}

func (r reader) fail() { *r.ok = false }

// str reads a required `z.string()` member.
//
// The `.min(n)` bounds are **not** checked here: they live in each body's valid(), because a
// route's check order decides whether a too-short string is a 400 or is never reached at all --
// POST /workspaces/:id/org-recovery answers 403 to a non-admin before it looks at the body. What
// this rejects is a member that is absent, null, or not a string, which is a schema failure in
// every order.
func (r reader) str(name string) string {
	value, ok := jsonx.RequiredString(r.members, name, 0)
	if !ok {
		r.fail()
	}
	return value
}

// integer reads a required `z.number().int()` member. See jsonInt for what counts as one.
func (r reader) integer(name string) jsonInt {
	raw, present := r.members[name]
	if !present {
		r.fail()
		return 0
	}
	var value jsonInt
	// A JSON `null` reaches jsonInt.UnmarshalJSON as the literal `null` and fails to parse, so
	// `{"threshold":null}` is refused rather than read as 0.
	if err := json.Unmarshal(raw, &value); err != nil {
		r.fail()
		return 0
	}
	return value
}

// optionalStr reads a `z.string().min(minLength).optional()` member.
//
// Absent is nil; present-and-valid is a pointer; present-and-anything-else fails the body. The
// middle case is the one that matters: `{"daemonProjectId":null}` is a schema failure to zod and
// must not read as "absent", which is what a `*string` struct field would have made it.
func (r reader) optionalStr(name string, minLength int) *string {
	value, ok := jsonx.OptionalString(r.members, name, minLength)
	if !ok {
		r.fail()
	}
	return value
}

// optionalBool reads a `z.boolean().optional()` member.
func (r reader) optionalBool(name string) *bool {
	value, ok := jsonx.OptionalBool(r.members, name)
	if !ok {
		r.fail()
	}
	return value
}

// optionalInteger reads a `z.number().int().optional()` member. See jsonInt for what counts as one.
func (r reader) optionalInteger(name string) *jsonInt {
	raw, present := r.members[name]
	if !present {
		return nil
	}
	var value jsonInt
	if err := json.Unmarshal(raw, &value); err != nil {
		// Covers an explicit `null` as well: it reaches jsonInt.UnmarshalJSON as the literal
		// `null` and fails to parse, so `{"maxUses":null}` is refused rather than defaulted.
		r.fail()
		return nil
	}
	return &value
}

// nullableStr reads a `z.string().min(1).nullable().optional()` member: the tri-state.
//
// Three outcomes, and all three are reachable on `orgRecoveryPublicKey`, which is the only member
// in this service that has them: **absent** (nil, false) means leave the value alone; **`null`**
// (nil, true) means clear it; **a string** (&value, false) means set it. Collapsing null onto
// absent would make the route that turns org recovery off do nothing.
func (r reader) nullableStr(name string, minLength int) (*string, bool) {
	raw, present := r.members[name]
	if !present {
		return nil, false
	}
	if string(raw) == "null" {
		return nil, true
	}
	value, ok := jsonx.StringValue(raw)
	if !ok || len(value) < minLength {
		r.fail()
		return nil, false
	}
	return &value, false
}

// array reads a required `z.array(...)` member; elements stay encoded for object.
func (r reader) array(name string) []json.RawMessage {
	elements, ok := jsonx.RequiredArray(r.members, name)
	if !ok {
		r.fail()
	}
	return elements
}

// optionalArray reads a `z.array(...).default([])` member: absent is none, an explicit null is a
// schema failure.
func (r reader) optionalArray(name string) []json.RawMessage {
	elements, ok := jsonx.OptionalArray(r.members, name)
	if !ok {
		r.fail()
	}
	return elements
}

// object derives a reader over one nested object, sharing this one's verdict.
//
// A non-object element fails the body and yields a reader over no members, so the caller's reads
// return zero values instead of panicking -- the verdict is already false by then.
func (r reader) object(raw json.RawMessage) reader {
	members, err := jsonx.Object(raw)
	if err != nil {
		r.fail()
		return reader{members: nil, ok: r.ok}
	}
	return reader{members: members, ok: r.ok}
}
