package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

/*
Every request body this service decodes, read the way JavaScript reads an object.

The rules under test are zod's, because the relay in front of these routes is Fastify plus zod
and a body it refuses must not be accepted here:

  - a member is found by its **exact** name, so `PASSWORD` is an unknown key and not another
    spelling of `password`;
  - an unknown key is **stripped, not rejected** -- a client one version ahead must still work;
  - an explicit `null` is **not** an absent member, and every member of these schemas is a string,
    a number or an array, so `null` fails the schema.

`encoding/json` breaks the first and the third: field names match case-insensitively with the
last match in document order winning, and a `null` decodes into a non-pointer without error and
leaves the zero value. Both were found in internal/relay by measurement, and the second one had a
delivery consequence there (`targetUserId:null` became a scope broadcast). See internal/jsonx.
*/

// decodedMember is one member of one request body, probed through decodeBody.
//
// The five bodies are the five questions worth asking of a decoder, and the middle three are the
// ones a struct decode gets wrong:
//
//	canonical    the member, spelled correctly              -> want, no error
//	shadowed     the correct spelling *and* a case variant   -> want, no error   (Go: the variant)
//	variantOnly  the case variant alone                      -> error            (Go: the variant)
//	nulled       the member as an explicit null              -> error            (Go: "")
//	extraKey     the correct spelling plus an unknown key     -> want, no error
type decodedMember struct {
	name        string
	canonical   string
	shadowed    string
	variantOnly string
	nulled      string
	extraKey    string
	want        string
	read        func(body string) (string, error)
}

func bodyRequest(body string) *http.Request {
	return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
}

// read decodes one body and returns the probed member, so the table can be uniform across types.
func read[T any](body string, decode func([]byte) (T, error), member func(T) string) (string, error) {
	decoded, err := decodeBody(bodyRequest(body), decode)
	return member(decoded), err
}

const (
	canonicalShare    = `{"guardianDeviceId":"g1","sealedShare":"s","nonce":"n","senderPublicKey":"spk"}`
	canonicalOrgShare = `{"adminDeviceId":"a1","sealedShare":"s","nonce":"n","senderPublicKey":"spk"}`
)

func decodedMembers() []decodedMember {
	return []decodedMember{
		{
			name:        "challengeRequest.publicKey",
			canonical:   `{"publicKey":"pk"}`,
			shadowed:    `{"publicKey":"pk","PUBLICKEY":"other"}`,
			variantOnly: `{"PublicKey":"pk"}`,
			nulled:      `{"publicKey":null}`,
			extraKey:    `{"publicKey":"pk","unknown":"ignored"}`,
			want:        "pk",
			read: func(body string) (string, error) {
				return read(body, decodeChallengeRequest, func(r challengeRequest) string { return r.PublicKey })
			},
		},
		{
			// `z.string()` with no `.min(1)`: "" is a *valid* challengeId and is refused by the
			// challenge lookup with 401, not by the parse. Absent is still a schema failure.
			name:        "verifyRequest.challengeId",
			canonical:   `{"challengeId":"c","signature":"s"}`,
			shadowed:    `{"challengeId":"c","signature":"s","CHALLENGEID":"other"}`,
			variantOnly: `{"ChallengeId":"c","signature":"s"}`,
			nulled:      `{"challengeId":null,"signature":"s"}`,
			extraKey:    `{"challengeId":"c","signature":"s","unknown":1}`,
			want:        "c",
			read: func(body string) (string, error) {
				return read(body, decodeVerifyRequest, func(r verifyRequest) string { return r.ChallengeID })
			},
		},
		{
			// The password policy is `z.string().min(8)`. A shadowing variant chooses which string
			// the policy is applied to.
			name:        "registerRequest.password",
			canonical:   `{"email":"a@example.com","password":"correct-horse","displayName":"A"}`,
			shadowed:    `{"email":"a@example.com","password":"correct-horse","displayName":"A","PASSWORD":"short"}`,
			variantOnly: `{"email":"a@example.com","Password":"correct-horse","displayName":"A"}`,
			nulled:      `{"email":"a@example.com","password":null,"displayName":"A"}`,
			extraKey:    `{"email":"a@example.com","password":"correct-horse","displayName":"A","unknown":[1]}`,
			want:        "correct-horse",
			read: func(body string) (string, error) {
				return read(body, decodeRegisterRequest, func(r registerRequest) string { return r.Password })
			},
		},
		{
			name:        "loginRequest.email",
			canonical:   `{"email":"a@example.com","password":"pw"}`,
			shadowed:    `{"email":"a@example.com","password":"pw","EMAIL":"b@example.com"}`,
			variantOnly: `{"Email":"a@example.com","password":"pw"}`,
			nulled:      `{"email":null,"password":"pw"}`,
			extraKey:    `{"email":"a@example.com","password":"pw","unknown":null}`,
			want:        "a@example.com",
			read: func(body string) (string, error) {
				return read(body, decodeLoginRequest, func(r loginRequest) string { return r.Email })
			},
		},
		{
			name:        "refreshTokenRequest.refreshToken",
			canonical:   `{"refreshToken":"rt"}`,
			shadowed:    `{"refreshToken":"rt","REFRESHTOKEN":"other"}`,
			variantOnly: `{"RefreshToken":"rt"}`,
			nulled:      `{"refreshToken":null}`,
			extraKey:    `{"refreshToken":"rt","unknown":{}}`,
			want:        "rt",
			read: func(body string) (string, error) {
				return read(body, decodeRefreshTokenRequest, func(r refreshTokenRequest) string { return r.RefreshToken })
			},
		},
		{
			name:        "devicePollRequest.deviceCode",
			canonical:   `{"deviceCode":"dc"}`,
			shadowed:    `{"deviceCode":"dc","DEVICECODE":"other"}`,
			variantOnly: `{"Devicecode":"dc"}`,
			nulled:      `{"deviceCode":null}`,
			extraKey:    `{"deviceCode":"dc","unknown":"ignored"}`,
			want:        "dc",
			read: func(body string) (string, error) {
				return read(body, decodeDevicePollRequest, func(r devicePollRequest) string { return r.DeviceCode })
			},
		},
		{
			// `kind` is the closed enum ["cli","desktop","web","mobile"] and the column is a bare `text`
			// with no CHECK, so the decode and the enum check are the whole guard.
			name:        "deviceRegisterRequest.kind",
			canonical:   `{"publicKey":"pk","kind":"cli","name":"laptop"}`,
			shadowed:    `{"publicKey":"pk","kind":"cli","name":"laptop","KIND":"invented"}`,
			variantOnly: `{"publicKey":"pk","Kind":"cli","name":"laptop"}`,
			nulled:      `{"publicKey":"pk","kind":null,"name":"laptop"}`,
			extraKey:    `{"publicKey":"pk","kind":"cli","name":"laptop","unknown":true}`,
			want:        "cli",
			read: func(body string) (string, error) {
				return read(body, decodeDeviceRegisterRequest, func(r deviceRegisterRequest) string { return r.Kind })
			},
		},
		{
			name:        "provisionRequest.recoveryPublicKey",
			canonical:   `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw"}`,
			shadowed:    `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","RECOVERYPUBLICKEY":"other"}`,
			variantOnly: `{"RecoveryPublicKey":"rpk","recoveryCodeWrap":"rcw"}`,
			nulled:      `{"recoveryPublicKey":null,"recoveryCodeWrap":"rcw"}`,
			extraKey:    `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","unknown":"ignored"}`,
			want:        "rpk",
			read: func(body string) (string, error) {
				return read(body, decodeProvisionRequest, func(r provisionRequest) string { return r.RecoveryPublicKey })
			},
		},
		{
			// `PUT /auth/recovery/code-wrap`'s only member, and it is the string that becomes the
			// user's sole way back into their account. A case variant choosing which one is stored
			// would leave them holding a code that opens nothing.
			name:        "codeWrapReplaceRequest.recoveryCodeWrap",
			canonical:   `{"recoveryCodeWrap":"rcw"}`,
			shadowed:    `{"recoveryCodeWrap":"rcw","RECOVERYCODEWRAP":"other"}`,
			variantOnly: `{"RecoveryCodeWrap":"rcw"}`,
			nulled:      `{"recoveryCodeWrap":null}`,
			extraKey:    `{"recoveryCodeWrap":"rcw","recoveryPublicKey":"ignored"}`,
			want:        "rcw",
			read: func(body string) (string, error) {
				return read(body, decodeReplaceCodeWrapRequest, func(r codeWrapReplaceRequest) string {
					return r.RecoveryCodeWrap
				})
			},
		},
		{
			name:        "wrapEntryRequest.deviceId",
			canonical:   `{"deviceId":"d1","boxed":"b","nonce":"n","senderPublicKey":"spk"}`,
			shadowed:    `{"deviceId":"d1","boxed":"b","nonce":"n","senderPublicKey":"spk","DEVICEID":"d2"}`,
			variantOnly: `{"DeviceId":"d1","boxed":"b","nonce":"n","senderPublicKey":"spk"}`,
			nulled:      `{"deviceId":null,"boxed":"b","nonce":"n","senderPublicKey":"spk"}`,
			extraKey:    `{"deviceId":"d1","boxed":"b","nonce":"n","senderPublicKey":"spk","unknown":0}`,
			want:        "d1",
			read: func(body string) (string, error) {
				return read(body, decodeWrapEntryRequest, func(r wrapEntryRequest) string { return r.DeviceID })
			},
		},
		{
			// `userId` is the whole authorization rule of POST /auth/recovery/shares: it must be
			// the caller's own, or 403.
			name:        "shareProvisionRequest.userId",
			canonical:   `{"userId":"u1","threshold":2,"totalShares":2,"shares":[` + canonicalShare + `,` + canonicalShare + `]}`,
			shadowed:    `{"userId":"u1","threshold":2,"totalShares":2,"shares":[` + canonicalShare + `,` + canonicalShare + `],"USERID":"u2"}`,
			variantOnly: `{"UserId":"u1","threshold":2,"totalShares":2,"shares":[` + canonicalShare + `,` + canonicalShare + `]}`,
			nulled:      `{"userId":null,"threshold":2,"totalShares":2,"shares":[` + canonicalShare + `,` + canonicalShare + `]}`,
			extraKey:    `{"userId":"u1","threshold":2,"totalShares":2,"shares":[` + canonicalShare + `,` + canonicalShare + `],"unknown":"ignored"}`,
			want:        "u1",
			read: func(body string) (string, error) {
				return read(body, decodeShareProvisionRequest, func(r shareProvisionRequest) string { return r.UserID })
			},
		},
		{
			name:        "orgProvisionRequest.orgRecoveryPublicKey",
			canonical:   `{"orgRecoveryPublicKey":"opk","threshold":2,"totalShares":2,"shares":[` + canonicalOrgShare + `,` + canonicalOrgShare + `]}`,
			shadowed:    `{"orgRecoveryPublicKey":"opk","threshold":2,"totalShares":2,"shares":[` + canonicalOrgShare + `,` + canonicalOrgShare + `],"ORGRECOVERYPUBLICKEY":"other"}`,
			variantOnly: `{"OrgRecoveryPublicKey":"opk","threshold":2,"totalShares":2,"shares":[` + canonicalOrgShare + `,` + canonicalOrgShare + `]}`,
			nulled:      `{"orgRecoveryPublicKey":null,"threshold":2,"totalShares":2,"shares":[` + canonicalOrgShare + `,` + canonicalOrgShare + `]}`,
			extraKey:    `{"orgRecoveryPublicKey":"opk","threshold":2,"totalShares":2,"shares":[` + canonicalOrgShare + `,` + canonicalOrgShare + `],"unknown":"ignored"}`,
			want:        "opk",
			read: func(body string) (string, error) {
				return read(body, decodeOrgProvisionRequest, func(r orgProvisionRequest) string { return r.OrgRecoveryPublicKey })
			},
		},
	}
}

// TestACorrectlySpelledBodyDecodes is the control: without it, a decoder that refused everything
// would pass every other test in this file.
func TestACorrectlySpelledBodyDecodes(t *testing.T) {
	for _, probe := range decodedMembers() {
		t.Run(probe.name, func(t *testing.T) {
			value, err := probe.read(probe.canonical)
			if err != nil {
				t.Fatalf("the canonical body was refused: %v", err)
			}
			if value != probe.want {
				t.Errorf("read %q, want %q", value, probe.want)
			}
		})
	}
}

// TestACaseVariantDoesNotShadowTheMemberItSpells is the first divergence: `encoding/json` applies
// members in document order and the last case-insensitive match wins, so the variant would
// overwrite the value the schema validated.
func TestACaseVariantDoesNotShadowTheMemberItSpells(t *testing.T) {
	for _, probe := range decodedMembers() {
		t.Run(probe.name, func(t *testing.T) {
			value, err := probe.read(probe.shadowed)
			if err != nil {
				t.Fatalf("an unknown key must be stripped, not rejected: %v", err)
			}
			if value != probe.want {
				t.Errorf("read %q, want %q -- a case variant shadowed the member", value, probe.want)
			}
		})
	}
}

// TestACaseVariantAloneIsNotTheMember is the same divergence without a correct spelling to
// compare against: `{"Kind":"cli"}` has no `kind`, so the schema's required member is missing.
func TestACaseVariantAloneIsNotTheMember(t *testing.T) {
	for _, probe := range decodedMembers() {
		t.Run(probe.name, func(t *testing.T) {
			value, err := probe.read(probe.variantOnly)
			if err == nil {
				t.Fatalf("a body with no %s was accepted, reading %q", probe.name, value)
			}
		})
	}
}

// TestAnExplicitNullIsNotAnAbsentMember is the second divergence, and the one with an incident
// behind it: a `null` decodes into a non-pointer without error and leaves the zero value, which
// in internal/relay turned a targeted frame into a scope broadcast.
func TestAnExplicitNullIsNotAnAbsentMember(t *testing.T) {
	for _, probe := range decodedMembers() {
		t.Run(probe.name, func(t *testing.T) {
			value, err := probe.read(probe.nulled)
			if err == nil {
				t.Fatalf("an explicit null was accepted, reading %q", value)
			}
		})
	}
}

// TestAnUnknownKeyIsStrippedRatherThanRejected fences the deliberate looseness: zod's default is
// to strip unknown keys, so refusing an extra field would refuse every request from a client one
// version ahead of this service.
func TestAnUnknownKeyIsStrippedRatherThanRejected(t *testing.T) {
	for _, probe := range decodedMembers() {
		t.Run(probe.name, func(t *testing.T) {
			value, err := probe.read(probe.extraKey)
			if err != nil {
				t.Fatalf("an unknown key was rejected: %v", err)
			}
			if value != probe.want {
				t.Errorf("read %q, want %q", value, probe.want)
			}
		})
	}
}

// TestADuplicatedMemberTakesTheLastOccurrence is JavaScript's rule for a genuinely repeated key,
// which a map decode already matches -- including when the last one is a `null`, where a struct
// decode keeps the *earlier* value because a null is a no-op on a Go string.
func TestADuplicatedMemberTakesTheLastOccurrence(t *testing.T) {
	body, err := decodeBody(bodyRequest(`{"deviceCode":"first","deviceCode":"second"}`), decodeDevicePollRequest)
	if err != nil {
		t.Fatalf("a duplicated member was refused: %v", err)
	}
	if body.DeviceCode != "second" {
		t.Errorf("read %q, want %q", body.DeviceCode, "second")
	}

	if _, err := decodeBody(bodyRequest(`{"deviceCode":"first","deviceCode":null}`), decodeDevicePollRequest); err == nil {
		t.Error("a duplicated member whose last value is null was accepted")
	}
}

// TestNestedObjectsAreReadByExactNameToo: the arrays carry objects, and an element read with
// struct semantics would reintroduce both divergences one level down.
func TestNestedObjectsAreReadByExactNameToo(t *testing.T) {
	for _, testCase := range []struct {
		name string
		body string
	}{
		{"an element member spelled only as a case variant", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","deviceWraps":[{"BOXED":"b","nonce":"n","senderPublicKey":"spk","deviceId":"d1"}]}`},
		{"an element member as an explicit null", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","deviceWraps":[{"deviceId":"d1","boxed":null,"nonce":"n","senderPublicKey":"spk"}]}`},
		{"an element that is not an object", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","deviceWraps":["d1"]}`},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			if _, err := decodeBody(bodyRequest(testCase.body), decodeProvisionRequest); err == nil {
				t.Error("the body was accepted")
			}
		})
	}

	// Shadowing proper, in both arrays: the correct spelling is present *and* a case variant
	// follows it, so a struct decode would keep the variant's value.
	shadowedWrap := `{"deviceId":"d1","boxed":"b","nonce":"n","senderPublicKey":"spk","DEVICEID":"d2"}`
	provision, err := decodeBody(bodyRequest(
		`{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","deviceWraps":[`+shadowedWrap+`]}`,
	), decodeProvisionRequest)
	if err != nil {
		t.Fatalf("an unknown key inside an element must be stripped, not rejected: %v", err)
	}
	if provision.DeviceWraps[0].DeviceID != "d1" {
		t.Errorf("read %q, want %q -- a case variant shadowed an element member",
			provision.DeviceWraps[0].DeviceID, "d1")
	}

	shadowedShare := `{"guardianDeviceId":"g1","sealedShare":"s","nonce":"n","senderPublicKey":"spk","GUARDIANDEVICEID":"g2"}`
	body, err := decodeBody(bodyRequest(
		`{"userId":"u1","threshold":2,"totalShares":2,"shares":[`+shadowedShare+`,`+canonicalShare+`]}`,
	), decodeShareProvisionRequest)
	if err != nil {
		t.Fatalf("an unknown key inside an element must be stripped, not rejected: %v", err)
	}
	if body.Shares[0].GuardianDeviceID != "g1" {
		t.Errorf("read %q, want %q -- a case variant shadowed an element member",
			body.Shares[0].GuardianDeviceID, "g1")
	}
}

// TestAnOptionalArrayTellsAbsentFromNull: `deviceWraps` is `z.array(...).default([])`, and zod
// applies a default to an *absent* member only -- an explicit null fails the schema. This was
// recorded as an accepted divergence while the body was struct-decoded, because a Go slice cannot
// tell the two apart; reading members makes it tellable.
func TestAnOptionalArrayTellsAbsentFromNull(t *testing.T) {
	absent, err := decodeBody(bodyRequest(`{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw"}`), decodeProvisionRequest)
	if err != nil {
		t.Fatalf("an absent deviceWraps was refused: %v", err)
	}
	if len(absent.DeviceWraps) != 0 {
		t.Errorf("an absent deviceWraps decoded to %d entries", len(absent.DeviceWraps))
	}

	empty, err := decodeBody(bodyRequest(`{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","deviceWraps":[]}`), decodeProvisionRequest)
	if err != nil {
		t.Fatalf("an empty deviceWraps was refused: %v", err)
	}
	if len(empty.DeviceWraps) != 0 {
		t.Errorf("an empty deviceWraps decoded to %d entries", len(empty.DeviceWraps))
	}

	if _, err := decodeBody(bodyRequest(
		`{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","deviceWraps":null}`,
	), decodeProvisionRequest); err == nil {
		t.Error("an explicit null deviceWraps was accepted")
	}
}

// TestARequiredArrayIsAnArray: `shares` has no default, so absent, null and a non-array are all
// schema failures. The `.min(2)` is checked by valid(), where the relay checks it.
func TestARequiredArrayIsAnArray(t *testing.T) {
	for _, body := range []string{
		`{"userId":"u1","threshold":2,"totalShares":2}`,
		`{"userId":"u1","threshold":2,"totalShares":2,"shares":null}`,
		`{"userId":"u1","threshold":2,"totalShares":2,"shares":"two"}`,
		`{"userId":"u1","threshold":2,"totalShares":2,"SHARES":[` + canonicalShare + `,` + canonicalShare + `]}`,
	} {
		if _, err := decodeBody(bodyRequest(body), decodeShareProvisionRequest); err == nil {
			t.Errorf("accepted %s", body)
		}
	}
}

// TestTheIntegerMembersKeepTheirZodReading: `threshold` and `totalShares` are `z.number().int()`,
// which zod evaluates *after* JSON.parse -- so `2.0` and `2e0` are the number 2 and are accepted.
// Reading members must not quietly tighten that, because a parse failure is a 400 where the relay
// answers 200. Null, a quoted number and a fraction remain refusals.
func TestTheIntegerMembersKeepTheirZodReading(t *testing.T) {
	shares := `"shares":[` + canonicalShare + `,` + canonicalShare + `]`

	for _, literal := range []string{"2", "2.0", "2e0"} {
		body, err := decodeBody(bodyRequest(
			`{"userId":"u1","threshold":`+literal+`,"totalShares":2,`+shares+`}`,
		), decodeShareProvisionRequest)
		if err != nil {
			t.Errorf("threshold %s was refused: %v", literal, err)
			continue
		}
		if body.Threshold != 2 {
			t.Errorf("threshold %s read as %d, want 2", literal, body.Threshold)
		}
	}

	for _, literal := range []string{"null", `"2"`, "2.5", "true"} {
		if _, err := decodeBody(bodyRequest(
			`{"userId":"u1","threshold":`+literal+`,"totalShares":2,`+shares+`}`,
		), decodeShareProvisionRequest); err == nil {
			t.Errorf("threshold %s was accepted", literal)
		}
	}

	if _, err := decodeBody(bodyRequest(
		`{"userId":"u1","threshold":2,"totalShares":2,`+shares+`,"THRESHOLD":9}`,
	), decodeShareProvisionRequest); err != nil {
		t.Errorf("a case variant of threshold must be stripped, not rejected: %v", err)
	}
	if _, err := decodeBody(bodyRequest(
		`{"userId":"u1","THRESHOLD":2,"totalShares":2,`+shares+`}`,
	), decodeShareProvisionRequest); err == nil {
		t.Error("a body with no threshold was accepted")
	}
}

// TestABodyThatIsNotAnObjectIsRefused. `typeof null === "object"` is what makes the null case
// worth stating; the rest would each fill a struct with zero values under a struct decode, or
// fail with a message that is not the point.
func TestABodyThatIsNotAnObjectIsRefused(t *testing.T) {
	for _, body := range []string{`null`, `[]`, `["publicKey"]`, `"pk"`, `12`, `true`, `{`} {
		if _, err := decodeBody(bodyRequest(body), decodeChallengeRequest); err == nil {
			t.Errorf("accepted a body that is not an object: %s", body)
		}
	}
}

// TestAnAbsentBodyIsNotAnError preserves decodeBody's documented behaviour: the decoder is not
// run at all, so the handlers report a missing member through their own valid(), and `DELETE
// /auth/recovery/shares` may send no body. What must not happen is a *parse* error, which is
// answered before the writer gate and would tell a caller that this route parses bodies here.
//
// It leaves one divergence open, and it is named rather than closed because closing it means
// changing that contract for every route: `POST /auth/verify`'s two members are `z.string()`
// with no `.min(1)`, so `""` is valid and the zero value reaches the challenge lookup's 401,
// where Fastify answers 400 for a body that is not an object at all. Every other body has a
// member the handler requires, so an absent body is already a 400 on both services. A *present*
// body that is not an object is refused here -- see TestABodyThatIsNotAnObjectIsRefused.
func TestAnAbsentBodyIsNotAnError(t *testing.T) {
	for _, testCase := range []struct {
		name    string
		request *http.Request
	}{
		{"no body at all", httptest.NewRequest(http.MethodPost, "/", nil)},
		{"an empty body", bodyRequest("")},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			body, err := decodeBody(testCase.request, decodeChallengeRequest)
			if err != nil {
				t.Fatalf("an absent body was an error: %v", err)
			}
			if body.PublicKey != "" {
				t.Errorf("read %q from an absent body", body.PublicKey)
			}

			verified, err := decodeBody(testCase.request, decodeVerifyRequest)
			if err != nil {
				t.Fatalf("an absent body was an error: %v", err)
			}
			if verified.ChallengeID != "" || verified.Signature != "" {
				t.Errorf("read %+v from an absent body", verified)
			}
		})
	}
}

// TestAnOversizedBodyIsRefusedBeforeItIsParsed keeps the cap that stops a single request asking
// this process to buffer an unbounded body and hand it to Postgres inside the transaction that
// holds the generation lock.
//
// *Before* it is parsed matters as much as the refusal: the decoder must not be handed a body
// the limit already rejected, so the spy below asserts it was never called. Without that, a size
// check moved after the decode would pass this test.
func TestAnOversizedBodyIsRefusedBeforeItIsParsed(t *testing.T) {
	decoded := false
	spy := func(raw []byte) (challengeRequest, error) {
		decoded = true
		return decodeChallengeRequest(raw)
	}

	filler := strings.Repeat("a", maxWriteBody)
	oversized := `{"publicKey":"` + filler + `"}`
	if _, err := decodeBody(bodyRequest(oversized), spy); err == nil {
		t.Fatalf("a %d byte body was accepted", len(oversized))
	}
	if decoded {
		t.Error("an oversized body reached the decoder")
	}

	// The boundary itself is not refused: a body of exactly maxWriteBody bytes is legal.
	padding := maxWriteBody - len(`{"publicKey":""}`)
	atLimit := `{"publicKey":"` + strings.Repeat("a", padding) + `"}`
	if len(atLimit) != maxWriteBody {
		t.Fatalf("the boundary body is %d bytes, want %d", len(atLimit), maxWriteBody)
	}
	if _, err := decodeBody(bodyRequest(atLimit), spy); err != nil {
		t.Errorf("a body of exactly the limit was refused: %v", err)
	}
	if !decoded {
		t.Error("a body of exactly the limit did not reach the decoder")
	}
}

// TestTheDecodedShapeIsStillTheProtocolShape guards the transcription: the members these
// decoders read are the ones packages/protocol/src/relay.ts names, so a renamed field cannot
// silently start reading nothing. It marshals a decoded body back and compares it to the input.
func TestTheDecodedShapeIsStillTheProtocolShape(t *testing.T) {
	const body = `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw",` +
		`"deviceWraps":[{"deviceId":"d1","boxed":"b","nonce":"n","senderPublicKey":"spk"}]}`

	decoded, err := decodeBody(bodyRequest(body), decodeProvisionRequest)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	remarshalled, err := json.Marshal(decoded)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if string(remarshalled) != body {
		t.Errorf("re-marshalled as\n\t%s\nwant\n\t%s", remarshalled, body)
	}
}
