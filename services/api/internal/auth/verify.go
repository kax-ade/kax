package auth

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// signingAlgorithm is the only algorithm this service signs and the only one it verifies.
//
// A constant compared to one string, not a key in a table. That is the structural answer to
// algorithm confusion: there is nothing to look up, nothing to widen, and no symmetric
// primitive linked into this package for a mislabelled token to reach.
const signingAlgorithm = "EdDSA"

// maxSafeEpoch is 2^53-1, the largest integer JavaScript reads exactly.
//
// The bound is here for the same reason tokens.MaxAze is: the *other* verifier of these tokens
// is JavaScript and treats anything outside the safe range as an absent claim. An epoch this
// side accepted and the relay dropped would be a token that is revoked at one service and live
// at the other, so both ends apply the same rule.
const maxSafeEpoch int64 = 1<<53 - 1

// VerifierConfig is the verification policy. Every field is checked by NewVerifier, so a
// Verifier that exists is one whose policy is usable.
type VerifierConfig struct {
	// Keys is the key set to resolve `kid` against -- in production, the JWKS this service
	// publishes, so what it serves and what it accepts cannot diverge.
	//
	// A KeySource rather than a *KeySet, so cadre-relay can pass a RemoteKeySet that refreshes
	// from cadre-api while cadre-api keeps passing the in-process set it built from its own
	// signer. Every rule below applies identically to both; the interface decides only *where*
	// a key comes from, never whether the token carrying it is acceptable.
	Keys KeySource
	// Issuer is the pinned `iss`.
	Issuer string
	// UserAudience and MachineAudience are §4.1's kind-keyed audiences and must differ; see
	// the audience check below for what equality would silently undo.
	UserAudience    string
	MachineAudience string
	// Floor is §4.3's revocation floor. Nil means "nothing revoked", which is the relay's
	// NO_EPOCH_FLOOR and the correct behaviour for a deployment with no lifecycle consumer.
	Floor EpochFloor
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
}

// Verifier checks bearer tokens. Safe for concurrent use: every field is read-only after
// construction.
type Verifier struct {
	keys            KeySource
	issuer          string
	userAudience    string
	machineAudience string
	floor           EpochFloor
	now             func() time.Time
}

func NewVerifier(config VerifierConfig) (*Verifier, error) {
	switch {
	case config.Keys == nil:
		return nil, errors.New("auth: a verifier needs a key set")
	case config.Issuer == "":
		// Without a pinned issuer, any service holding this key set could mint principals for
		// this one.
		return nil, errors.New("auth: a verifier needs a non-empty iss to pin")
	case config.UserAudience == "" || config.MachineAudience == "":
		return nil, errors.New("auth: a verifier needs both audiences")
	case config.UserAudience == config.MachineAudience:
		// Equal audiences collapse the kind-keyed rule into "any audience", so every machine
		// token would satisfy every user-audience check. internal/config and tokens.NewIssuer
		// refuse the same pair, and this refuses it again rather than assuming one .env
		// configured both halves.
		return nil, errors.New("auth: the user and machine audiences must differ")
	}
	floor := config.Floor
	if floor == nil {
		floor = noEpochFloor{}
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	return &Verifier{
		keys:            config.Keys,
		issuer:          config.Issuer,
		userAudience:    config.UserAudience,
		machineAudience: config.MachineAudience,
		floor:           floor,
		now:             now,
	}, nil
}

// jsonObject decodes a JWS segment into its members, keyed by their **exact** names.
//
// # Why not a struct
//
// This was a struct decode, and that was a real defect -- caught by an independent review and
// then measured. `encoding/json` falls back to a **case-insensitive** field-name match, and
// applies members in document order so a later match wins. JavaScript property lookup is exact.
// The two languages therefore read different claims out of the same signed bytes:
//
//	{"alg":"HS256","ALG":"EdDSA"}      Go: EdDSA (verified)  relay: HS256 (rejected)
//	{"kind":"machine","KIND":"user"}   Go: user              relay: machine
//	{"KIND":"user"}                    Go: user              relay: undefined (rejected)
//
// The second is §4.1's confused deputy arriving through the JSON decoder rather than through a
// missing check. Nothing could reach it today, because a token has to be signed by this
// service's key and tokens.IssueAccessToken marshals a fixed struct -- but that is a property
// of the current *issuer*, not of this verifier, and the entire premise of the cross-language
// contract is that both implementations read one token identically.
//
// A map decode has exact-name semantics and matches JavaScript's other behaviour too: for a
// genuinely duplicated key, both take the last occurrence.
//
// A JSON `null` decodes into a nil map without error, so it is rejected explicitly -- a JWS
// header and payload are objects.
func jsonObject(raw []byte) (map[string]json.RawMessage, error) {
	var members map[string]json.RawMessage
	if err := json.Unmarshal(raw, &members); err != nil {
		return nil, err
	}
	if members == nil {
		return nil, errors.New("null is not a JSON object")
	}
	return members, nil
}

// stringMember reads a member that must be present and must be a JSON string.
//
// Absent and wrong-typed are one answer on purpose: every caller treats "there is no usable
// `iss`" and "`iss` is a number" the same way, and splitting them would only produce two error
// messages for one rejection.
func stringMember(members map[string]json.RawMessage, name string) (string, bool) {
	raw, present := members[name]
	if !present {
		return "", false
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", false
	}
	return value, true
}

// numericMembers are the claims that stay raw because they need shape checking rather than
// type coercion. See jsonInteger for the quoted-number trap that made this necessary.

// reject builds a rejection whose text names the rule, for a log. Response bodies never carry
// it -- see the middleware.
func reject(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrRejected, fmt.Sprintf(format, args...))
}

// Verify checks a compact JWS and returns the principal it names.
//
// The order is deliberate and is the cheap-and-certain-first order: envelope, then header,
// then signature, then claims, then the epoch floor. The floor is last because it is the only
// step that can touch the database, so a malformed or forged token costs no query -- an
// anonymous caller cannot turn this into a database amplifier by spraying junk at a guarded
// route.
func (v *Verifier) Verify(ctx context.Context, token string) (Principal, error) {
	// Exactly three segments. Two is a truncated token; four is a JWE shape or a splice, and
	// a verifier that ignored the extra would be checking a signature over a prefix of what it
	// then parsed.
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return Principal{}, reject("a compact JWS has three segments, this has %d", len(parts))
	}

	rawHeader, err := decodeSegment(parts[0])
	if err != nil {
		return Principal{}, reject("the header segment is not canonical base64url: %v", err)
	}
	header, err := jsonObject(rawHeader)
	if err != nil {
		return Principal{}, reject("the header is not a JSON object: %v", err)
	}
	if alg, _ := stringMember(header, "alg"); alg != signingAlgorithm {
		// The header's `alg` never selects a verifier here; it is compared to the one this
		// service signs with. That is what makes `alg: none` and an HS256 label uninteresting
		// rather than dangerous -- and it is why the relay's own HS256 tokens get a clean
		// rejection at this line, which is correct: this service holds no symmetric secret and
		// must never be given one.
		return Principal{}, reject("alg %q is not %s", alg, signingAlgorithm)
	}
	if _, present := header["crit"]; present {
		// Presence, not shape. RFC 7515 §4.1.11 says a `crit` a verifier does not understand
		// must cause rejection, and this verifier understands none -- so `crit: null`, `crit:
		// []` and `crit: ["exp"]` are one answer. The null case is why this is a map lookup:
		// decoding into a pointer field set it to nil, making a present-but-null `crit` read as
		// absent while jose refused it.
		return Principal{}, reject("the header carries a crit extension this verifier does not implement")
	}
	kid, _ := stringMember(header, "kid")
	if kid == "" {
		// Required even with a single-key set: an unlabelled token pins no rotation
		// generation, so a retired key would keep verifying for as long as it stayed
		// published.
		//
		// [REDUNDANT] today, and measured rather than assumed -- deleting this line changes no
		// test, because NewKeySet refuses a key with an empty `kid`, so the lookup below
		// cannot match "" either. It stays for the same reason the relay keeps its two
		// redundant audience checks (auth.ts): it is the copy that still holds if the key set
		// ever gains an unlabelled entry, and it names the rule at the point a reader looks
		// for it. The rejection is pinned by the fixture's `missing-kid` case regardless of
		// which line produces it.
		return Principal{}, reject("the header carries no kid")
	}
	publicKey, ok := v.keys.lookup(kid)
	if !ok {
		return Principal{}, reject("kid %q names no published key", kid)
	}

	signature, err := decodeSegment(parts[2])
	if err != nil {
		return Principal{}, reject("the signature segment is not canonical base64url: %v", err)
	}
	// Signed over the *encoded* segments exactly as they arrived, not over a re-encoding of
	// the decoded bytes -- which is the other half of why decodeSegment insists on canonical
	// input: without it, "the bytes that were signed" and "the bytes that were parsed" could
	// legitimately differ.
	if !ed25519.Verify(publicKey, []byte(parts[0]+"."+parts[1]), signature) {
		return Principal{}, reject("the signature does not verify under kid %q", kid)
	}

	rawClaims, err := decodeSegment(parts[1])
	if err != nil {
		return Principal{}, reject("the payload segment is not canonical base64url: %v", err)
	}
	claims, err := jsonObject(rawClaims)
	if err != nil {
		return Principal{}, reject("the payload is not a JSON object: %v", err)
	}

	if issuer, _ := stringMember(claims, "iss"); issuer != v.issuer {
		return Principal{}, reject("iss %q is not %q", issuer, v.issuer)
	}
	subject, _ := stringMember(claims, "sub")
	if subject == "" {
		// Stricter than the relay, which admits `""`. A token that verifies as nobody is worse
		// than one that does not verify: it reaches a handler, and every ownership check it
		// then performs compares against an empty id.
		return Principal{}, reject("sub is absent or empty, so the token names no principal")
	}
	rawKind, _ := stringMember(claims, "kind")
	kind := tokens.Kind(rawKind)
	if kind != tokens.KindUser && kind != tokens.KindMachine {
		// Exact, not case-insensitive: "User" is not a kind. A principal type no authorization
		// rule was written for must not reach one.
		return Principal{}, reject("kind %q is neither user nor machine", rawKind)
	}
	if err := v.checkAudience(kind, claims["aud"]); err != nil {
		return Principal{}, err
	}
	if err := v.checkTimes(claims); err != nil {
		return Principal{}, err
	}
	confirmation, err := checkConfirmation(kind, claims["cnf"])
	if err != nil {
		return Principal{}, err
	}

	aze := parseEpoch(claims["aze"])
	floor, err := v.floor.FloorFor(ctx, kind, subject)
	if err != nil {
		// Fails closed -- a floor that cannot be read cannot prove this token was not revoked
		// -- but as its own class, so the middleware answers 503 rather than logging out the
		// fleet over a database blip.
		return Principal{}, fmt.Errorf("%w: %w: %w", ErrRejected, ErrFloorUnavailable, err)
	}
	if floor > 0 {
		// A floor exists only once something has been revoked for this principal (0 is "never
		// bumped"). From then on a missing `aze` has to fail, or omitting the claim would be
		// the way around revocation. Inclusive: an epoch equal to the floor is still current.
		if aze == nil {
			return Principal{}, reject("a floor of %d exists for this principal and the token carries no usable aze", floor)
		}
		if *aze < floor {
			return Principal{}, reject("aze %d is below the floor of %d", *aze, floor)
		}
	}

	deviceID, err := checkDevice(kind, claims["did"])
	if err != nil {
		return Principal{}, err
	}
	var deviceAze *int64
	if deviceID != "" {
		// #869: revoking a device has to reach the access tokens already minted for it, or a
		// stolen laptop keeps the account for the rest of the TTL. The same rule as `aze`, against
		// the device's own floor, and read after the user floor for the reason that one is last:
		// only a token that passed every other rule costs a query.
		deviceAze = parseEpoch(claims["dze"])
		if deviceAze == nil {
			// Unlike `aze`, required outright: every mint that writes `did` writes `dze` with it,
			// so a `did` without one is not an old token, it is a malformed one.
			return Principal{}, reject("a token naming device %q carries no usable dze", deviceID)
		}
		deviceFloor, err := v.floor.DeviceFloor(ctx, deviceID)
		if err != nil {
			return Principal{}, fmt.Errorf("%w: %w: %w", ErrRejected, ErrFloorUnavailable, err)
		}
		if *deviceAze < deviceFloor {
			return Principal{}, reject("dze %d is below device %q's floor of %d", *deviceAze, deviceID, deviceFloor)
		}
	} else if _, present := claims["dze"]; present {
		return Principal{}, reject("dze without did names no device")
	}

	return Principal{
		Kind: kind, ID: subject, Aze: aze, KeyThumbprint: confirmation,
		DeviceID: deviceID, DeviceAze: deviceAze,
	}, nil
}

// checkDevice reads `did` (#869). Absent is a token with no device binding -- a password login's.
// Present, it must be a non-empty string on a user token: a `did` of the wrong shape, or on a
// machine token, is refused rather than read as absent, because reading it as absent would turn a
// malformed binding into an unbound token that no device revocation reaches.
func checkDevice(kind tokens.Kind, raw json.RawMessage) (string, error) {
	if len(raw) == 0 {
		return "", nil
	}
	if kind != tokens.KindUser {
		return "", reject("a machine token carries no did")
	}
	var deviceID string
	if err := json.Unmarshal(raw, &deviceID); err != nil || deviceID == "" {
		return "", reject("did is not a non-empty string")
	}
	return deviceID, nil
}

// checkConfirmation is §4.1's proof-of-possession binding, read as a *pair* like the audience
// rule above: a machine token must carry `cnf.jkt` and a user token must not.
//
// # Both halves are refusals, and the second one is the interesting one
//
// A machine token with no `cnf` is the pre-#153 bearer credential -- replayable from any host for
// the whole TTL -- and refusing it here is the whole of the backward-compatibility decision (see
// internal/relay/pop.go, which states it and its cost). A *user* token carrying `cnf` is refused
// for the opposite reason: nothing in this system challenges a user connection for a signature, so
// admitting the claim would put a binding on the token that reads as enforced and is not. Neither
// can be minted -- tokens.confirmationFor refuses both -- and this refuses them again, because a
// verifier that trusts the issuer to have got it right is a verifier with one rule missing.
//
// The thumbprint is **not** compared to anything here. It cannot be: possession is proven by a
// signature over a fresh nonce, which needs a live peer to challenge. What this returns is the
// thumbprint the challenge must be checked against, and internal/relay is the only caller that
// does so today.
func checkConfirmation(kind tokens.Kind, raw json.RawMessage) (string, error) {
	members := map[string]json.RawMessage(nil)
	if len(raw) > 0 {
		decoded, err := jsonObject(raw)
		if err != nil {
			return "", reject("cnf is not a JSON object: %v", err)
		}
		members = decoded
	}
	// Exact-name and string-typed, through the same helper every other claim goes through: a
	// `cnf` whose `jkt` is a number is a token with no usable binding, not a token bound to
	// something numeric.
	jkt, _ := stringMember(members, "jkt")

	if kind != tokens.KindMachine {
		if len(raw) > 0 {
			return "", reject("a %q token carries cnf, which nothing here verifies", kind)
		}
		return "", nil
	}
	if jkt == "" {
		return "", reject("a machine token must carry cnf.jkt binding it to the machine's key")
	}
	return jkt, nil
}

// checkAudience is §4.1's kind-keyed rule, stated as a pair.
//
// Membership alone is not enough: `aud: ["cadre-relay-uplink", "cadre-relay"]` would be a
// machine token that also satisfies every user-audience check, which is the user/machine
// separation undone in a single claim. So the audience for this token's kind must be present
// **and** the other kind's must be absent.
func (v *Verifier) checkAudience(kind tokens.Kind, raw json.RawMessage) error {
	mine, theirs := v.userAudience, v.machineAudience
	if kind == tokens.KindMachine {
		mine, theirs = v.machineAudience, v.userAudience
	}
	audiences, err := decodeAudience(raw)
	if err != nil {
		return reject("aud is malformed: %v", err)
	}
	var hasMine, hasTheirs bool
	for _, audience := range audiences {
		switch audience {
		case mine:
			hasMine = true
		case theirs:
			hasTheirs = true
		}
	}
	if !hasMine {
		return reject("aud does not carry %q, the audience for kind %q", mine, kind)
	}
	if hasTheirs {
		return reject("aud carries %q as well, which would satisfy the other kind's routes too", theirs)
	}
	return nil
}

// decodeAudience accepts the two shapes RFC 7519 allows: a string, or an array of strings.
// Anything else -- a number, an object, a nested array -- is malformed rather than empty, so
// it is reported rather than silently treated as no audience.
func decodeAudience(raw json.RawMessage) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("absent")
	}
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		return []string{single}, nil
	}
	var many []string
	if err := json.Unmarshal(raw, &many); err != nil {
		return nil, errors.New("neither a string nor a list of strings")
	}
	return many, nil
}

// checkTimes enforces `exp` and, when present, `nbf`, with no clock skew allowance -- matching
// jose's default `clockTolerance` of 0, which is what the relay runs.
func (v *Verifier) checkTimes(claims map[string]json.RawMessage) error {
	if len(claims["exp"]) == 0 {
		// Required here, optional at the relay. Every token this service mints carries one, so
		// a token without it is not one of ours -- and for a *user* token the TTL is still the
		// only bound on a stolen credential there is. A machine token gained a second bound with
		// issue #153; see checkConfirmation.
		//
		// [REDUNDANT] as a *rule*: jsonInteger below already fails on an absent claim, so
		// deleting this branch changes no test. It stays as the *message* -- "exp is absent"
		// and "exp is not an integer number of seconds: absent" are the same rejection, and
		// only one of them is a sentence an operator can act on. The behaviour it names is
		// pinned by the exp-missing case either way.
		return reject("exp is absent")
	}
	now := v.now().Unix()
	exp, err := jsonInteger(claims["exp"])
	if err != nil {
		return reject("exp is not an integer number of seconds: %v", err)
	}
	if exp <= now {
		// `<=`, matching jose: a token is dead at its expiry instant, not one second after.
		return reject("the token expired at %d", exp)
	}
	if len(claims["nbf"]) > 0 {
		nbf, err := jsonInteger(claims["nbf"])
		if err != nil {
			return reject("nbf is not an integer number of seconds: %v", err)
		}
		if nbf > now {
			return reject("the token is not valid before %d", nbf)
		}
	}
	return nil
}

// jsonInteger reads a claim that must be a bare JSON integer literal.
//
// The three refusals are all shapes `json.Number` alone would accept: a quoted number (a
// string as far as every other JWT implementation is concerned), a fraction, and an exponent.
// Seconds-since-epoch and a generation counter are both integers; nothing that is written
// another way is one of them.
func jsonInteger(raw json.RawMessage) (int64, error) {
	text := strings.TrimSpace(string(raw))
	if text == "" {
		return 0, errors.New("absent")
	}
	if text[0] == '"' {
		return 0, errors.New("quoted, so a JSON string rather than a number")
	}
	if strings.ContainsAny(text, ".eE") {
		return 0, errors.New("not an integer literal")
	}
	var number json.Number
	if err := json.Unmarshal(raw, &number); err != nil {
		return 0, errors.New("not a number")
	}
	return number.Int64()
}

// parseEpoch reads `aze`, returning nil for absent **or unusable**.
//
// Treating a malformed epoch as absent rather than as an error is the relay's rule
// (`Number.isSafeInteger(payload.aze) ? ... : undefined`) and it is the safe direction: a
// fractional or out-of-range epoch then fails any floor that exists, instead of being compared
// -- and a comparison against NaN is false, which would turn a malformed claim into a way past
// the floor.
func parseEpoch(raw json.RawMessage) *int64 {
	parsed, err := jsonInteger(raw)
	if err != nil {
		// Absent, quoted, fractional, an object, a boolean: none of them is a generation
		// counter, and all of them are treated the same way.
		return nil
	}
	if parsed > maxSafeEpoch || parsed < -maxSafeEpoch {
		// Outside the safe range the other language reads this as absent; so does this one, or
		// the two verifiers would disagree about whether a token is revoked.
		return nil
	}
	return &parsed
}

// decodeSegment decodes one base64url segment and insists the encoding was canonical.
//
// Go's decoder accepts a final character whose unused low bits are set, so `eyJ` and `eyL`
// can decode to the same bytes. That would give one token several spellings -- which matters
// for anything that logs, rate-limits or deduplicates by token string, and costs one
// re-encode to remove.
func decodeSegment(segment string) ([]byte, error) {
	raw, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		return nil, err
	}
	if base64.RawURLEncoding.EncodeToString(raw) != segment {
		return nil, errors.New("the encoding is not canonical")
	}
	return raw, nil
}
