package relay

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"strconv"
	"strings"
	"time"
)

// `GET /ice-servers`: what a client needs to open a WebRTC data channel, and the TURN credential it
// needs to relay one.
//
// # This route hands out a credential, which is why it is authenticated and why the identity matters
//
// The response is not a lookup. When TURN is configured the relay mints a coturn `use-auth-secret`
// credential -- `username = "<expiry>:<principalId>"`, `credential = base64(HMAC-SHA1(secret,
// username))` -- so the principal's id is *inside* the credential rather than merely admitting them
// to the route. The consequence an operator should know: revoking a token does not revoke a TURN
// credential already issued from it. `ttlSeconds` is the whole of that bound, which is why it is
// configurable and why the default is an hour rather than a day.
//
// SHA-1 is not a choice this file gets to make. coturn's REST-API mechanism specifies HMAC-SHA1
// (draft-uberti-behave-turn-rest-00) and the TURN server computes the same MAC to check it; a
// stronger hash here would simply not authenticate. It is a MAC over a public string with a shared
// secret, which is the one use of SHA-1 that is not broken by collision attacks.
//
// # Nothing configured is not an error
//
// With no STUN and no TURN the answer is `{"iceServers":[],"ttlSeconds":3600}` -- a 200 with an
// empty list, exactly as `app.ts:1873` answers it. A client reads that as "host candidates only",
// which is a working peer-to-peer path on a LAN; answering 503 would turn an unconfigured optional
// feature into an outage.

// DefaultTurnTTL is the lifetime of a minted TURN credential when no deployment says otherwise --
// `cfg.turnTtlSeconds ?? 3600`.
const DefaultTurnTTL = 3600 * time.Second

// IceConfig is the relay's ICE configuration. The zero value is a legal deployment: STUN-less,
// TURN-less, and answering an empty server list.
type IceConfig struct {
	// StunURL is a `stun:` or `stuns:` URL, published to every caller with no credential.
	StunURL string
	// TurnURL and TurnSecret travel together: neither is usable alone, and LoadConfig refuses a
	// deployment that sets one without the other rather than silently serving STUN-only.
	TurnURL    string
	TurnSecret string
	// TurnTLSURL is an optional `turns:` URL published *beside* TurnURL in the same entry, so a
	// client that cannot reach UDP falls back within one ICE server rather than needing a second.
	TurnTLSURL string
	// TurnTTL is already defaulted to DefaultTurnTTL by LoadConfig. Always positive.
	TurnTTL time.Duration
}

// iceServer is one entry of the response (`packages/protocol/src/signaling.ts:29`).
//
// `username` and `credential` are `omitempty` because the schema makes them `.optional()`: a STUN
// entry has neither, and emitting `""` for both would make a client with a strict parser reject the
// only entry a deployment without TURN publishes.
type iceServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// iceServersResponse is `IceServersResponse`. `iceServers` is never nil -- `[]` is what the schema
// requires and `null` is what a nil slice would marshal to.
type iceServersResponse struct {
	IceServers []iceServer `json:"iceServers"`
	TTLSeconds int         `json:"ttlSeconds"`
}

// iceServersFor builds the response for one principal at one instant.
//
// Split out from the handler with no HTTP in it, because the interesting thing to assert is the
// credential -- that it is bound to *this* principal and expires -- and a test should be able to ask
// for it without a server and a clock it cannot fix.
func iceServersFor(config IceConfig, principalID string, now time.Time) iceServersResponse {
	ttl := config.TurnTTL
	if ttl <= 0 {
		ttl = DefaultTurnTTL
	}
	response := iceServersResponse{IceServers: []iceServer{}, TTLSeconds: int(ttl / time.Second)}
	if config.StunURL != "" {
		response.IceServers = append(response.IceServers, iceServer{URLs: []string{config.StunURL}})
	}
	// Both halves, matching `cfg.turnSecret && cfg.turnUrl`: a TURN URL with no secret would
	// publish a server nothing can authenticate against, and a secret with no URL has nowhere to go.
	if config.TurnSecret != "" && config.TurnURL != "" {
		username, credential := turnCredential(config.TurnSecret, principalID, ttl, now)
		metricTurnCredentials.Inc()
		urls := []string{config.TurnURL}
		if config.TurnTLSURL != "" {
			urls = append(urls, config.TurnTLSURL)
		}
		response.IceServers = append(response.IceServers,
			iceServer{URLs: urls, Username: username, Credential: credential})
	}
	return response
}

// turnCredential is `packages/relay/src/turn.ts`, byte for byte.
//
// The username is `"<unix expiry seconds>:<principal id>"` and the credential is the base64 of
// HMAC-SHA1 over exactly that string. Every part of the spelling is wire contract with coturn: the
// separator, the order of the two halves, the seconds (not milliseconds), and standard base64 with
// padding. `time.Unix()` truncates toward zero for the instants that occur here, which is
// `Math.floor(nowMs / 1000)`.
func turnCredential(secret, principalID string, ttl time.Duration, now time.Time) (username, credential string) {
	expiresAt := now.Unix() + int64(ttl/time.Second)
	username = strconv.FormatInt(expiresAt, 10) + ":" + principalID
	mac := hmac.New(sha1.New, []byte(secret))
	_, _ = mac.Write([]byte(username))
	return username, base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// The environment this reads. Names match the TypeScript relay's exactly, because a deployment runs
// both during the cutover and one `.env` has to configure them identically.
const (
	EnvStunURL    = "STUN_URL"
	EnvTurnURL    = "TURN_URL"
	EnvTurnTLSURL = "TURN_TLS_URL"
	EnvTurnSecret = "TURN_SECRET"
	EnvTurnTTL    = "TURN_TTL_SECONDS"
)

// loadIceConfig reads and validates the ICE half of the environment.
//
// The three pairing rules are `config.ts:659-666`'s and they are refusals rather than warnings for
// the reason that file gives: each of them describes a deployment that *looks* configured and
// serves candidates no client can use, and the symptom is WebRTC quietly falling back to the relay
// with nothing to say why.
//
// Scheme validation is deliberately shallower than the TypeScript's `url()` helper: this checks the
// prefix, which is what distinguishes `turn:` from a pasted `https://` console URL, and does not
// re-implement opaque-URL parsing. A malformed host is refused by the TURN server rather than here,
// and would be refused there whatever this file believed.
func loadIceConfig(read func(string) string, fail func(string, ...any)) IceConfig {
	config := IceConfig{
		StunURL:    read(EnvStunURL),
		TurnURL:    read(EnvTurnURL),
		TurnTLSURL: read(EnvTurnTLSURL),
		TurnSecret: read(EnvTurnSecret),
		TurnTTL:    DefaultTurnTTL,
	}
	if config.StunURL != "" && !hasScheme(config.StunURL, "stun:", "stuns:") {
		fail("%s=%q is not a STUN URL: use stun:host:port", EnvStunURL, config.StunURL)
	}
	if config.TurnURL != "" && !hasScheme(config.TurnURL, "turn:", "turns:") {
		fail("%s=%q is not a TURN URL: use turn:host:port", EnvTurnURL, config.TurnURL)
	}
	if config.TurnTLSURL != "" && !hasScheme(config.TurnTLSURL, "turns:") {
		fail("%s=%q is not a TURNS URL: use turns:host:port", EnvTurnTLSURL, config.TurnTLSURL)
	}
	if config.TurnURL != "" && config.TurnSecret == "" {
		fail("%s is set but %s is not: a TURN server this relay cannot mint credentials for is "+
			"published to clients and rejects every one of them", EnvTurnURL, EnvTurnSecret)
	}
	if config.TurnSecret != "" && config.TurnURL == "" {
		fail("%s is set but %s is not: there is nowhere to send the credentials it signs",
			EnvTurnSecret, EnvTurnURL)
	}
	if config.TurnTLSURL != "" && config.TurnURL == "" {
		fail("%s is set but %s is not: the TLS URL is published beside the plain one, not instead "+
			"of it", EnvTurnTLSURL, EnvTurnURL)
	}
	if raw := read(EnvTurnTTL); raw != "" {
		seconds, err := strconv.Atoi(raw)
		if err != nil || seconds <= 0 || int64(seconds) > int64(^uint64(0)>>1)/int64(time.Second) {
			fail("%s=%q is not a positive number of seconds", EnvTurnTTL, raw)
		} else {
			config.TurnTTL = time.Duration(seconds) * time.Second
		}
	}
	return config
}

func hasScheme(value string, schemes ...string) bool {
	for _, scheme := range schemes {
		if strings.HasPrefix(value, scheme) {
			return true
		}
	}
	return false
}
