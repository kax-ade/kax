// Package ratelimit is the per-client request limiter both Go binaries put in front of
// everything they serve.
//
// # Why it exists
//
// The TypeScript relay registers `@fastify/rate-limit` globally -- 100 requests a minute, keyed
// on `request.ip`, on an `onRequest` hook so it runs *before* authentication, with `GET /health`
// the only exemption (`packages/relay/src/app.ts`). That relay is being deleted. Nothing in the
// Go services replaced it, so `cadre-api` and `cadre-relay` were serving `POST /auth/login`
// -- an argon2 verification, deliberately expensive -- with no bound on how often an anonymous
// caller could ask for one. This is that protection rebuilt, plus a second, tighter bucket in
// front of the credential routes, which is a deliberate addition rather than parity. See
// DefaultCredentialMax for the arithmetic.
//
// # Fixed window, not a token bucket
//
// A fixed window per key is what `@fastify/rate-limit`'s `LocalStore` implements, and matching it
// is worth more than the smoother refusal curve a sliding window or a leaky bucket would give:
// the client-visible contract -- 429, `retry-after` in whole seconds, the `x-ratelimit-*` triple
// -- falls out of it exactly, and a caller that already backs off correctly against the relay
// keeps working against these services. The known cost of a fixed window is that a caller can
// spend `2*max` across a window boundary. At 100/minute that is 200 requests in a moment, which
// is the same burst the relay has always allowed.
//
// # The memory bound
//
// A map keyed by client address is itself a memory-exhaustion vector: without a bound, an
// attacker with many source addresses makes this process allocate an entry per address. So the
// map is capped (DefaultMaxKeys), swept of expired entries at most once per window, and purged
// down to seven eighths of the cap when it is still full afterwards. Nothing is ever refused for
// want of a slot -- a limiter whose failure mode is "429 for everyone" hands an attacker a
// switch to turn the service off -- and nothing grows without limit. See Limiter.Take.
//
// # What is deliberately *not* here
//
// **No hard dependency on a shared store.** With Config.Shared set the counters live in Redis
// and the limit holds across replicas (redis.go, #747); without it they are per process, and two
// replicas admit `2*max` between them. Either way a Redis failure never refuses a request: it is
// counted per process instead, because a dependency on the request path of the one route that
// must work when everything else is broken is what this package refuses to add. Each binary's
// startup line says which store is in use, because "the limit is 100" and "the limit is 100 per
// replica" are different promises.
//
// **IPv6 clients are keyed on their /64.** An IPv6 subscriber is routinely delegated a /64 or
// more, so keying on the full address hands one host 2^64 buckets. See BucketKey.
//
// **No ban / no escalating penalty.** `@fastify/rate-limit`'s `ban` option answers 403 after N
// refusals. Not reproduced: the relay does not configure it, and a limiter that locks an address
// out for longer than its window turns a shared NAT into an outage for everyone behind it.
package ratelimit

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
)

// DefaultMax and DefaultWindow are `@fastify/rate-limit`'s registration in app.ts:
// `{ max: 100, timeWindow: "1 minute" }`. Copied rather than re-derived so that a deployment
// which crosses over from the TypeScript relay to these services sees one policy rather than
// two, and so that a client's existing backoff is tuned for the limit it still meets.
const (
	DefaultMax    = 100
	DefaultWindow = time.Minute
)

// DefaultCredentialMax is the tighter bucket in front of the credential routes: ten attempts a
// minute from one address, against the global hundred.
//
// This has no counterpart in the relay and is the one place this package deliberately diverges.
// Two reasons, and they are different in kind:
//
//  1. **argon2 is the point of `POST /auth/login`.** internal/password hashes at the relay's
//     parameters -- m=19456 KiB, t=2 -- so every attempt is ~19 MiB of memory-hard work that the
//     caller does not pay for. At 100/minute an anonymous address can hold this process at that
//     cost continuously; internal/password's own MaxConcurrentHashes bounds the *concurrency*,
//     which stops the heap exploding but converts the flood into a queue that pushes real logins
//     past their deadline. Ten a minute makes the induced work a background cost rather than the
//     process's main activity.
//  2. **The device `userCode` is 8 symbols over a 32-character alphabet**, i.e. 40 bits, and the
//     only thing between a guess and an approved device is how many guesses an attacker gets.
//     Neither 100/minute nor 10/minute makes 2^40 reachable from one address -- the real defence
//     is the code's short TTL -- but the tighter bucket is free here and the looser one is a
//     number nobody chose.
//
// Ten rather than three or five, because the bucket must not break the honest cases: a person
// mistyping a password twice and succeeding on the third, a client that retries a failed refresh,
// and a handful of people behind one office NAT all signing in within the same minute. Those are
// one to five requests. A brute-forcer needs orders of magnitude more, so there is no value of
// this constant that inconveniences the attacker without a factor of ten of headroom for the
// user; ten is the smallest one that keeps it.
const DefaultCredentialMax = 10

// DefaultMaxKeys bounds the tracked addresses, and therefore the memory.
//
// One entry is an address string (15 bytes for IPv4, up to 45 for IPv6) plus a counter and a
// reset instant; in a Go map that is roughly 120 bytes all told, so 50,000 keys is about 6 MB
// per limiter and about 12 MB for the global and credential pair a service runs. That is the
// number to hold against the alternatives: a bound low enough to be evicting during normal
// operation makes the limiter approximate, and no bound at all is the vector this exists to
// close.
//
// 50,000 distinct client addresses inside one window is far above anything this deployment sees,
// which is the property that matters: eviction is what happens under attack, not under load.
const DefaultMaxKeys = 50_000

// purgeNumerator and purgeDenominator set how far a full map is purged: to seven eighths of the
// cap, so a purge costs O(cap) and then admits cap/8 more keys before the next one -- amortised
// O(1) per request. Purging exactly one entry per insertion would be O(cap) *per request* while
// the map stayed full, which is the quadratic sweep internal/challenge's package doc rejects.
const (
	purgeNumerator   = 7
	purgeDenominator = 8
)

// Trust is how many proxy hops in front of this process are believed.
//
// # This is a security decision, not plumbing
//
// The relay's `trustProxy` defaults to **false**, and app.ts says why: it is what makes
// `request.ip` the address in `X-Forwarded-For` rather than the socket's peer, so behind the
// compose stack's TLS terminator it is the difference between a per-client limit and one bucket
// shared by everyone -- and *in front of no proxy at all* it is a way for any caller to name its
// own rate-limit key, which makes the limiter decorative. This package reproduces that posture
// exactly: TrustNoProxy is the zero value, so a Config that never mentions Trust reads
// `r.RemoteAddr`.
//
// The safe direction is the same in both topologies, which is why the default is not a
// compromise: a service behind a proxy that does not trust it rate-limits everyone as one client,
// which is visible and annoying, while a directly reachable service that does trust it lets any
// caller walk around the limit silently. deploy/README.md carries the operational half of this --
// in particular that Caddy *replaces* `X-Forwarded-For` rather than appending to it, which is
// what makes TrustEveryProxy correct in that deployment rather than merely convenient.
type Trust int

const (
	// TrustNoProxy reads the socket peer and ignores `X-Forwarded-For` entirely. The default.
	TrustNoProxy Trust = 0
	// TrustEveryProxy walks the whole forwarded chain, i.e. the leftmost entry that parses.
	// Correct only where the nearest proxy overwrites the header.
	TrustEveryProxy Trust = -1
)

// MaxTrustProxyHops is the relay's `MAX_TRUST_PROXY_HOPS` (config.ts), and exists for the reason
// stated there: real deployments run one or two proxies, and the bound is what stops an absurd
// number becoming "trust every hop" by arithmetic rather than by intent.
const MaxTrustProxyHops = 10

// Policy is one bucket: how many requests, over how long.
type Policy struct {
	Max    int
	Window time.Duration
}

// ParsePolicy resolves one bucket from two raw environment values, returning the defaults for
// each that is empty and a problem for each that is set and unusable.
//
// # Why the grammar lives here rather than in each service's config package
//
// Both binaries read a policy, and internal/config's own doc gives the rule: a value the two
// services share must have one spelling, "or a key an operator pasted from one tool would be
// readable by one service and not the other". A second copy of this parse in
// internal/relay/config.go would be a second grammar to keep in step, and the failure it produces
// is silent -- one service starting with the limit an operator meant and the other starting with
// the default.
//
// # Why there is no way to spell "unlimited"
//
// A zero or negative max is a problem rather than a switch. The relay has no off switch either --
// the plugin is registered unconditionally -- and a limiter that can be disabled by a digit is one
// that gets disabled during an incident and stays that way. An operator who genuinely wants no
// bound can set a number large enough to say so out loud, which is the same posture
// `CADRE_RELAY_VISIBILITY_INTERVAL` takes.
//
// The window is a Go duration ("30s", "5m") rather than the seconds the token TTLs use. Those
// follow the rule "match the relay's spelling so one .env configures both"; here there is nothing
// to match, because `@fastify/rate-limit` is handed the literal string "1 minute" in app.ts and no
// environment variable ever reaches it. With no shared name to preserve, the spelling that cannot
// be misread wins.
func ParsePolicy(maxVar, maxRaw, windowVar, windowRaw string, defaults Policy) (Policy, []string) {
	policy := defaults
	var problems []string
	if maxRaw != "" {
		parsed, err := strconv.Atoi(maxRaw)
		if err != nil || parsed <= 0 {
			problems = append(problems, fmt.Sprintf(
				"%s=%q is not a positive number of requests. There is deliberately no way to "+
					"disable the limiter: it guards routes an unauthenticated caller can reach",
				maxVar, maxRaw))
		} else {
			policy.Max = parsed
		}
	}
	if windowRaw != "" {
		parsed, err := time.ParseDuration(windowRaw)
		switch {
		case err != nil:
			problems = append(problems, fmt.Sprintf(
				"%s=%q is not a duration (%v); use a Go duration such as 1m or 30s",
				windowVar, windowRaw, err))
		case parsed <= 0:
			problems = append(problems, fmt.Sprintf(
				"%s=%q must be positive; a zero window would admit every request", windowVar, windowRaw))
		default:
			policy.Window = parsed
		}
	}
	return policy, problems
}

// ParseTrust reads the relay's `TRUST_PROXY` grammar, minus one form.
//
// `"true"`, `"false"` and a hop count between 1 and MaxTrustProxyHops are the relay's own rules,
// transcribed from config.ts including the reason 0 is refused: it already has a spelling
// (`false`), and two spellings of the default means one of them looks configured.
//
// **The comma-separated address/CIDR list is refused rather than implemented.** The relay hands
// that form to `proxy-addr`, whose grammar includes named ranges (`loopback`, `linklocal`,
// `uniquelocal`) as well as addresses and CIDRs; reimplementing it here would be a second grammar
// to keep in step, and getting it subtly wrong means a service that trusts a header it should not.
// Refusing is the loud failure: a deployment that had narrowed the relay to an address list learns
// at startup, by name, rather than by discovering months later that its Go services were keying
// every request on one address.
//
// An unusable value resolves to TrustNoProxy as well as producing a problem. That is not a
// fallback -- the caller refuses to start -- it is so that a partially-built configuration in a
// test or a future caller is never accidentally the *widest* setting.
func ParseTrust(name, raw string) (Trust, []string) {
	if raw == "" {
		return TrustNoProxy, nil
	}
	switch strings.ToLower(raw) {
	case "false":
		return TrustNoProxy, nil
	case "true":
		return TrustEveryProxy, nil
	}
	hops, err := strconv.Atoi(raw)
	if err != nil {
		return TrustNoProxy, []string{fmt.Sprintf(
			`%s=%q is not usable. Use "true" (every hop, correct only where the nearest proxy `+
				`overwrites X-Forwarded-For), "false", or a hop count between 1 and %d. The relay's `+
				`comma-separated address/CIDR list is not implemented by the Go services`,
			name, raw, MaxTrustProxyHops)}
	}
	if hops < 1 || hops > MaxTrustProxyHops {
		return TrustNoProxy, []string{fmt.Sprintf(
			`%s=%q must be a hop count between 1 and %d; use "false" to trust no proxy`,
			name, raw, MaxTrustProxyHops)}
	}
	return Trust(hops), nil
}

// Config is a middleware's whole policy. The zero value of every field has a defined meaning, so
// a caller states only what it is changing.
type Config struct {
	// Global applies to every path that is not exempt. Zero takes DefaultMax/DefaultWindow.
	Global Policy
	// Credential is the tighter bucket, checked *before* Global on CredentialPaths. A zero Max
	// with no CredentialPaths is "no second bucket", which is the right shape for a service that
	// serves no credential route.
	Credential Policy
	// CredentialPaths are the exact paths the Credential bucket guards.
	CredentialPaths []string
	// Exempt are the exact paths no bucket applies to.
	Exempt []string
	// Trust is the proxy posture. Zero is TrustNoProxy. See Trust.
	Trust Trust
	// MaxKeys bounds each limiter's map. Zero takes DefaultMaxKeys.
	MaxKeys int
	// Shared moves the counters to Redis so the limit holds across replicas. The zero value
	// counts per process. See redis.go.
	Shared Shared
	// Now is a seam for tests. Nil reads the wall clock. The whole Go suite runs in seconds and
	// a limiter test that slept for a window would be the slowest thing in it as well as the
	// flakiest, so every window assertion moves this instead.
	Now func() time.Time
}

// Decision is one bucket's answer.
type Decision struct {
	Allowed   bool
	Limit     int
	Remaining int
	// RetryAfter is how long is left of the window. Meaningful only when Allowed is false.
	RetryAfter time.Duration
}

// entry is one key's window: how many requests have landed in it, and when it ends.
type entry struct {
	count   int
	resetAt time.Time
}

// Limiter is a fixed-window counter over a bounded set of keys. Safe for concurrent use.
type Limiter struct {
	policy      Policy
	maxKeys     int
	now         func() time.Time
	mu          sync.Mutex
	keys        map[string]entry
	lastSweptAt time.Time
}

// NewLimiter builds one bucket. A non-positive Max, Window or maxKeys takes the default, so a
// zero Policy is the relay's policy rather than a limiter that refuses everything.
func NewLimiter(policy Policy, maxKeys int, now func() time.Time) *Limiter {
	if policy.Max <= 0 {
		policy.Max = DefaultMax
	}
	if policy.Window <= 0 {
		policy.Window = DefaultWindow
	}
	if maxKeys <= 0 {
		maxKeys = DefaultMaxKeys
	}
	if now == nil {
		now = time.Now
	}
	return &Limiter{policy: policy, maxKeys: maxKeys, now: now, keys: map[string]entry{}}
}

// Take counts one request against a key and says whether it may proceed.
//
// A refused request still increments the counter and does **not** extend the window, matching
// `@fastify/rate-limit` with its default `continueExceeding: false`: a client that keeps hammering
// is told the same `retry-after` it was told the first time, which is what makes a backoff
// terminate. Extending it on every refusal is the "ban by accident" behaviour that turns a busy
// NAT into an indefinite outage.
func (l *Limiter) Take(key string) Decision {
	now := l.now()

	l.mu.Lock()
	defer l.mu.Unlock()

	// Amortised, not per-call: at most one pass per window, plus one when the map is full. The
	// second condition is what keeps the cap from purging a map that is merely full of expired
	// entries.
	if now.Sub(l.lastSweptAt) >= l.policy.Window || len(l.keys) >= l.maxKeys {
		l.sweepLocked(now)
	}

	current, found := l.keys[key]
	if !found || !current.resetAt.After(now) {
		// A fresh window. This is the only path that grows the map, so it is the only one that
		// has to make room.
		if len(l.keys) >= l.maxKeys {
			l.purgeLocked()
		}
		l.keys[key] = entry{count: 1, resetAt: now.Add(l.policy.Window)}
		return Decision{Allowed: true, Limit: l.policy.Max, Remaining: l.policy.Max - 1}
	}

	current.count++
	l.keys[key] = current
	if current.count > l.policy.Max {
		return Decision{
			Allowed:    false,
			Limit:      l.policy.Max,
			Remaining:  0,
			RetryAfter: current.resetAt.Sub(now),
		}
	}
	return Decision{Allowed: true, Limit: l.policy.Max, Remaining: l.policy.Max - current.count}
}

// Size is the number of tracked keys, for a test and for a future metric. Not a route.
func (l *Limiter) Size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.keys)
}

// sweepLocked drops keys whose window has ended. The caller holds the mutex.
func (l *Limiter) sweepLocked(now time.Time) {
	for key, tracked := range l.keys {
		if !tracked.resetAt.After(now) {
			delete(l.keys, key)
		}
	}
	l.lastSweptAt = now
}

// purgeLocked makes room in a map that is full of *live* entries, by dropping keys until it is
// at seven eighths of the cap. The caller holds the mutex.
//
// # Why arbitrary keys rather than the oldest, and why not a refusal
//
// Reaching here means more distinct addresses inside one window than DefaultMaxKeys, which is a
// flood rather than a workload -- and the two obvious alternatives are both worse:
//
//   - **Refuse the request** (429 once the map is full). That hands an attacker a switch: fill the
//     map, and every address that is not already tracked is refused. The limiter's failure mode
//     must not be "the service is off".
//   - **Evict the least recently used.** Correct, and it needs a second data structure kept in step
//     with the map on every request -- on the hot path, under the same mutex, for a case that only
//     occurs under attack.
//
// Go randomises map iteration order, so the keys dropped are effectively a random sample: a
// caller that is actually being limited has a one in eight chance of losing its counter per purge,
// and each purge costs the attacker another cap/8 fresh addresses. What is bounded absolutely is
// the memory, which is what this is for.
func (l *Limiter) purgeLocked() {
	target := l.maxKeys * purgeNumerator / purgeDenominator
	for key := range l.keys {
		if len(l.keys) <= target {
			return
		}
		delete(l.keys, key)
	}
}

// Middleware applies the buckets to an http.Handler.
type Middleware struct {
	global          counter
	credential      counter
	credentialPaths map[string]struct{}
	exempt          map[string]struct{}
	trust           Trust
}

// New builds the middleware described by a Config.
func New(config Config) *Middleware {
	bucket := func(name string, policy Policy) counter {
		local := NewLimiter(policy, config.MaxKeys, config.Now)
		if config.Shared.Client == nil {
			return memoryCounter{local}
		}
		return newRedisCounter(config.Shared, name, local, config.Now)
	}
	middleware := &Middleware{
		global:          bucket("global", config.Global),
		exempt:          pathSet(config.Exempt),
		credentialPaths: pathSet(config.CredentialPaths),
		trust:           config.Trust,
	}
	if len(middleware.credentialPaths) > 0 {
		policy := config.Credential
		if policy.Max <= 0 {
			policy.Max = DefaultCredentialMax
		}
		if policy.Window <= 0 {
			policy.Window = DefaultWindow
		}
		middleware.credential = bucket("credential", policy)
	}
	return middleware
}

// pathSet cleans and indexes a path list, so matching cannot be walked around with `..` or a
// doubled slash. `path.Clean` is what the request path is compared *after*, so the two spellings
// have to be normalised the same way.
func pathSet(paths []string) map[string]struct{} {
	if len(paths) == 0 {
		return nil
	}
	set := make(map[string]struct{}, len(paths))
	for _, raw := range paths {
		set[path.Clean(raw)] = struct{}{}
	}
	return set
}

// Wrap puts the buckets in front of a handler.
//
// The order is exempt, then credential, then global, and it is the order that makes the tighter
// bucket worth having: checking the global one first would mean a caller refused for its eleventh
// login had already spent eleven of its hundred, and checking the credential one *after* would
// mean the first hundred argon2 verifications were performed before the tighter limit was ever
// consulted. A credential refusal therefore leaves the global budget untouched -- being wrong
// about a password does not cost a client the rest of the API.
func (m *Middleware) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested := path.Clean(r.URL.Path)
		if _, exempt := m.exempt[requested]; exempt {
			next.ServeHTTP(w, r)
			return
		}
		key := BucketKey(ClientIP(r, m.trust))
		if m.credential != nil {
			if _, credential := m.credentialPaths[requested]; credential {
				if decision := m.credential.take(r.Context(), key); !decision.Allowed {
					observe.RateLimitRejections.Inc("credential")
					refuse(w, decision)
					return
				}
			}
		}
		if decision := m.global.take(r.Context(), key); !decision.Allowed {
			observe.RateLimitRejections.Inc("global")
			refuse(w, decision)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// forwardedFor is the header a proxy records the original client in.
const forwardedFor = "X-Forwarded-For"

// ClientIP resolves the address a request is attributed to.
//
// With TrustNoProxy -- the default, and the posture that matters -- this is the socket peer and
// the header is not read at all. See Trust for why that is the safe direction in both topologies.
//
// With a hop count it walks that many entries back from the socket, nearest first, which is what
// `proxy-addr` does for Fastify's numeric `trustProxy`. An entry that is not an IP address stops
// the walk: the last address that parsed is the most specific one this process is entitled to
// believe, and continuing past junk would mean trusting a string an intermediary did not write.
func ClientIP(r *http.Request, trust Trust) string {
	socket := socketAddress(r.RemoteAddr)
	if trust == TrustNoProxy {
		return socket
	}

	// Nearest-first: the socket, then the forwarded chain reversed. `X-Forwarded-For` is appended
	// to left-to-right, so its rightmost entry is the hop closest to this process. Multiple header
	// lines are concatenated in order, which is what Values gives.
	var chain []string
	for _, value := range r.Header.Values(forwardedFor) {
		for _, part := range strings.Split(value, ",") {
			chain = append(chain, strings.TrimSpace(part))
		}
	}
	addresses := make([]string, 0, len(chain)+1)
	addresses = append(addresses, socket)
	for i := len(chain) - 1; i >= 0; i-- {
		addresses = append(addresses, chain[i])
	}

	hops := int(trust)
	if trust == TrustEveryProxy {
		hops = len(addresses) - 1
	}
	resolved := addresses[0]
	for hop := 1; hop <= hops && hop < len(addresses); hop++ {
		parsed := normalizeIP(addresses[hop])
		if parsed == "" {
			break
		}
		resolved = parsed
	}
	return resolved
}

// IPv6PrefixBits is how much of an IPv6 address identifies one client for limiting purposes.
const IPv6PrefixBits = 64

// BucketKey turns a resolved client address into the key its requests are counted under.
//
// An IPv4 address is its own key. An IPv6 address is keyed on its /64: RFC 6177 and every
// residential ISP delegate at least a /64 to one subscriber, and SLAAC privacy addresses rotate
// inside it, so one host can present a fresh address per request. Keying on the full address
// would make the per-client limit a per-request one for anybody on IPv6. The cost is that
// hosts sharing one /64 -- one LAN -- share a bucket, which is the same trade an IPv4 NAT
// already makes. A key that is not an address (see socketAddress) is returned unchanged.
func BucketKey(address string) string {
	parsed, err := netip.ParseAddr(address)
	if err != nil || !parsed.Is6() || parsed.Is4In6() {
		return address
	}
	prefix, err := parsed.Prefix(IPv6PrefixBits)
	if err != nil {
		return address
	}
	return prefix.String()
}

// socketAddress is `RemoteAddr` without its port, normalised.
//
// The raw value is returned when it is neither host:port nor an address -- `httptest` and a unix
// socket both produce such a thing -- because the caller wants a stable bucket key, and a key that
// collapsed every unparseable peer into one bucket would be worse than a key that is odd.
func socketAddress(remote string) string {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	if normalized := normalizeIP(host); normalized != "" {
		return normalized
	}
	return host
}

// normalizeIP canonicalises an address, or returns "" when it is not one.
//
// Canonicalising matters for the key rather than for looks: `2001:0db8::1` and `2001:db8::1` are
// one client, and two spellings would be two buckets -- i.e. twice the limit for anyone who
// alternated them. `Unmap` folds `::ffff:1.2.3.4` onto `1.2.3.4` for the same reason. The zone is
// dropped because a scope identifier is local to the sender and is not part of the identity.
func normalizeIP(raw string) string {
	parsed, err := netip.ParseAddr(raw)
	if err != nil {
		return ""
	}
	return parsed.Unmap().WithZone("").String()
}

// refuse writes the 429.
//
// # The client-visible contract is transcribed, not invented
//
// `@fastify/rate-limit` is what answers this today, and clients key off what it sends:
// packages/client/src/relay/errors.ts reads the `error` member of the body to build the sentence a
// person is shown ("Too many requests; wait a moment and retry"), and its recovery tests pin the
// 429 path. So the body is Fastify's serialized error -- `statusCode`, `error`, `message` -- and
// the headers are the plugin's default set: `retry-after` in whole seconds, plus the
// `x-ratelimit-*` triple it adds on a refusal. A client that already backs off against the relay
// needs no change to back off against these services.
func refuse(w http.ResponseWriter, decision Decision) {
	// Whole seconds, rounded up, and never zero: `Retry-After: 0` invites an immediate retry that
	// is certain to be refused again. `@fastify/rate-limit` computes `Math.ceil(ttl / 1000)`.
	seconds := int((decision.RetryAfter + time.Second - 1) / time.Second)
	if seconds < 1 {
		seconds = 1
	}
	text := strconv.Itoa(seconds)
	header := w.Header()
	header.Set("Retry-After", text)
	header.Set("X-RateLimit-Limit", strconv.Itoa(decision.Limit))
	header.Set("X-RateLimit-Remaining", "0")
	header.Set("X-RateLimit-Reset", text)
	header.Set("Content-Type", "application/json; charset=utf-8")
	// Set before WriteHeader or it is ignored. Same rule the rest of this service follows.
	header.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusTooManyRequests)

	body, err := json.Marshal(map[string]any{
		"statusCode": http.StatusTooManyRequests,
		"error":      http.StatusText(http.StatusTooManyRequests),
		"message":    "Rate limit exceeded, retry in " + humanizeSeconds(seconds),
	})
	if err != nil {
		// Unreachable: three constants and an int. Handled rather than ignored so a future
		// unmarshalable member is an empty body rather than a panic on the limiter's own path.
		return
	}
	_, _ = w.Write(body)
}

// Refuse writes the 429 this package's middleware writes, for a route that keeps a bucket of its
// own (a per-account one, say) and must refuse in exactly the shape a client already backs off on.
func Refuse(w http.ResponseWriter, decision Decision) { refuse(w, decision) }

// humanizeSeconds reproduces `format(ms, true)` from `@lukeed/ms`, which is the phrasing
// `@fastify/rate-limit` embeds in its message. Transcribed rather than approximated because the
// message is part of what a client may have pinned; the rounding is that library's
// round-half-up on the divided value.
func humanizeSeconds(seconds int) string {
	unit := func(value int, name string) string {
		if value == 1 {
			return fmt.Sprintf("1 %s", name)
		}
		return fmt.Sprintf("%d %ss", value, name)
	}
	switch {
	case seconds < 60:
		return unit(seconds, "second")
	case seconds < 3600:
		return unit((seconds+30)/60, "minute")
	case seconds < 86400:
		return unit((seconds+1800)/3600, "hour")
	default:
		return unit((seconds+43200)/86400, "day")
	}
}
