package auth

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

// The three bounds a fetched key set needs, and the fourth the TypeScript resolver could not
// have. The numbers are that resolver's, kept rather than re-derived so a deployment running one
// relay behind the other does not change behaviour on the cutover:
//
//   - 3s, not the 5s a general-purpose client would default to, because this sits on the socket
//     handshake path and a handshake should not wait that long on a third party.
//   - 30s between fetches, so a peer presenting forged `kid`s cannot turn one socket into one
//     outbound request per token. That amplification is reachable pre-authentication, which is
//     what makes the cooldown a security bound rather than politeness.
//   - 300s of reuse, matching the `cache-control: public, max-age=300` cadre-api serves the
//     document with (internal/server.DefaultJWKSMaxAge). Client TTL and server header agree on
//     purpose; a disagreement here is a key rotation that takes an unpredictable time to land.
//   - 64 KiB, which the TypeScript resolver had no way to impose: it delegated the fetch to
//     jose, so "a hostile endpoint can still make this relay buffer a response nobody reads" was
//     an accepted residual. Owning the fetch makes it an `io.LimitReader` instead. 64 KiB is
//     ~200 Ed25519 keys; a key set anywhere near it is a document from somewhere unexpected.
//
// errJWKSRedirected marks a fetch abandoned because the endpoint redirected. A sentinel so the
// fetch can tell it apart from a transport failure after `client.Do` has wrapped both.
var errJWKSRedirected = errors.New("the key set endpoint redirected")

const (
	defaultJWKSTimeout  = 3 * time.Second
	defaultJWKSCooldown = 30 * time.Second
	defaultJWKSCacheTTL = 300 * time.Second
	maxJWKSBytes        = 64 << 10
)

// RemoteKeySetOptions configures a key set fetched from cadre-api's /.well-known/jwks.json.
//
// Every duration is a seam for tests as much as a knob for deployments; production sets none of
// them, so the constants above are the deployed numbers.
type RemoteKeySetOptions struct {
	// URL is the JWKS endpoint. Validated by the caller (internal/relay/config.go), which
	// refuses plaintext to anything but a loopback host and refuses credentials outright.
	URL string
	// Client is optional. Nil builds one whose Timeout matches Timeout below -- belt and
	// braces with the per-request context, since Client.Timeout covers the body read too,
	// which is precisely the case a response deadline alone misses.
	Client *http.Client
	// Timeout bounds one fetch end to end. Zero takes defaultJWKSTimeout.
	Timeout time.Duration
	// CacheTTL is how long a fetched set is reused before the next lookup revalidates it.
	// Zero takes defaultJWKSCacheTTL.
	CacheTTL time.Duration
	// Cooldown is the minimum gap between fetches. Zero takes defaultJWKSCooldown.
	Cooldown time.Duration
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
	// OnRefreshError is called when a *background* refresh fails, i.e. after the key set was
	// once good. Nil discards, which is what tests want and what no deployment should do.
	//
	// This exists because discarding was the original behaviour and it was wrong in a
	// specific way: the previous set keeps serving, `/health` stays green, and tokens signed
	// by a rotated key fail as ordinary unknown-`kid` 401s. Every symptom points at the
	// tokens; nothing points at the endpoint that stopped answering. The failure is
	// self-rate-limiting - at most one per cooldown - so there is no log-flood argument for
	// swallowing it.
	OnRefreshError func(error)
}

// RemoteKeySet is a KeySet that refreshes itself from cadre-api.
//
// # Why this exists
//
// The alternative -- and what this replaces -- was a one-shot container that fetched the
// document into a volume both services mounted, which made rotating CADRE_API_SIGNING_KEY a
// `docker compose up -d --force-recreate jwks-init cadre-relay` rather than a key change. The
// deployment glue was carrying a capability that belongs to the binary: a service that verifies
// tokens against another service's keys should be able to notice that those keys changed.
//
// # What it does not do
//
// It does not retry a failed fetch on a timer, and a fetch that fails leaves the previous set
// serving. Both are deliberate: a relay that discarded working keys because the endpoint blipped
// would convert a partial outage into a total one, and a background retry loop would rediscover
// the failure on a schedule nobody is watching. What a failed refresh does instead is call
// OnRefreshError - it does *not* surface at request time on its own, because the symptom there
// is an ordinary unknown-`kid` 401 that says nothing about the endpoint.
//
// Safe for concurrent use.
type RemoteKeySet struct {
	url      string
	client   *http.Client
	timeout  time.Duration
	ttl      time.Duration
	cooldown time.Duration
	now      func() time.Time
	onError  func(error)

	// stateMu guards the material every request reads; fetchMu serialises the refreshes that
	// replace it. Two locks rather than one because a single mutex held across the fetch would
	// block verifications whose `kid` is already known -- the fetch is bounded at 3s, but 3s of
	// stalled handshakes is exactly the failure this type is supposed to bound.
	stateMu   sync.RWMutex
	current   *KeySet
	fetchedAt time.Time

	fetchMu     sync.Mutex
	lastAttempt time.Time
}

// NewRemoteKeySet fetches the key set once and returns a set that refreshes on demand.
//
// The first fetch is synchronous and its failure is fatal, matching internal/db's position on a
// database it cannot reach: a supervisor restarting a container that cannot reach its dependency
// is the right backoff, and it shows up in the restart count. A relay that started anyway would
// answer 401 to every token in the deployment and look healthy doing it.
func NewRemoteKeySet(ctx context.Context, options RemoteKeySetOptions) (*RemoteKeySet, error) {
	if options.URL == "" {
		return nil, errors.New("auth: a remote key set needs a URL")
	}
	timeout := options.Timeout
	if timeout <= 0 {
		timeout = defaultJWKSTimeout
	}
	client := options.Client
	if client == nil {
		client = &http.Client{Timeout: timeout}
	}
	// Redirects are refused outright, and this is a security bound rather than strictness.
	//
	// internal/relay/config.go validates the *configured* URL - https, or plaintext only where
	// an operator has said so - and Go's default client would then follow a 302 anywhere. An
	// endpoint reached over https could redirect to `http://somewhere-routable/`, and from there
	// an on-path attacker substitutes the key set that decides which signatures this relay
	// believes. Re-validating each hop is the other option; refusing is simpler and costs
	// nothing real, because this URL names one service publishing one static document.
	//
	// Set on a copy, so a caller-supplied Client is not mutated and cannot silently opt out.
	guarded := *client
	guarded.CheckRedirect = func(request *http.Request, _ []*http.Request) error {
		return fmt.Errorf("%w to %s://%s", errJWKSRedirected, request.URL.Scheme, request.URL.Hostname())
	}
	client = &guarded
	now := options.Now
	if now == nil {
		now = time.Now
	}
	remote := &RemoteKeySet{
		url:      options.URL,
		client:   client,
		timeout:  timeout,
		ttl:      orDefault(options.CacheTTL, defaultJWKSCacheTTL),
		cooldown: orDefault(options.Cooldown, defaultJWKSCooldown),
		now:      now,
		onError:  options.OnRefreshError,
	}
	keys, err := remote.fetch(ctx)
	if err != nil {
		return nil, err
	}
	remote.current = keys
	remote.fetchedAt = now()
	remote.lastAttempt = now()
	return remote, nil
}

func orDefault(value, fallback time.Duration) time.Duration {
	if value <= 0 {
		return fallback
	}
	return value
}

// lookup resolves a `kid`, refreshing when the answer would otherwise be "no".
//
// Two paths reach the network, and neither is per-token: a `kid` this set does not carry (which
// is what a rotation looks like from here) and a set older than the TTL. Both are gated by the
// cooldown, so the worst a peer can drive is one fetch per cooldown window.
func (r *RemoteKeySet) lookup(kid string) (ed25519.PublicKey, bool) {
	if key, ok := r.cached(kid); ok && !r.stale() {
		return key, true
	}
	r.refresh()
	return r.cached(kid)
}

func (r *RemoteKeySet) cached(kid string) (ed25519.PublicKey, bool) {
	r.stateMu.RLock()
	defer r.stateMu.RUnlock()
	if r.current == nil {
		return nil, false
	}
	return r.current.lookup(kid)
}

func (r *RemoteKeySet) stale() bool {
	r.stateMu.RLock()
	defer r.stateMu.RUnlock()
	return r.now().Sub(r.fetchedAt) >= r.ttl
}

// refresh fetches at most once per cooldown, and keeps the current set when the fetch fails.
//
// The cooldown check inside the lock is also what makes this single-flight: callers that queue
// behind an in-progress fetch find `lastAttempt` already moved and return without fetching
// again, so twenty concurrent unknown kids cost one request rather than twenty.
func (r *RemoteKeySet) refresh() {
	r.fetchMu.Lock()
	defer r.fetchMu.Unlock()

	now := r.now()
	if !r.lastAttempt.IsZero() && now.Sub(r.lastAttempt) < r.cooldown {
		return
	}
	r.lastAttempt = now

	keys, err := r.fetch(context.Background())
	if err != nil {
		// The previous set stays installed - dropping working keys because the endpoint
		// blipped would turn a partial outage into a total one - but the failure is
		// reported, because nothing else in the system will say it. See OnRefreshError.
		if r.onError != nil {
			r.onError(err)
		}
		return
	}
	r.stateMu.Lock()
	r.current = keys
	r.fetchedAt = r.now()
	r.stateMu.Unlock()
}

// fetch performs one bounded GET and validates the document through NewKeySet, so a fetched set
// is held to exactly the rules an in-process one is.
func (r *RemoteKeySet) fetch(ctx context.Context) (*KeySet, error) {
	ctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, r.url, nil)
	if err != nil {
		return nil, fmt.Errorf("auth: the key set endpoint is not a usable URL: %w", err)
	}
	request.Header.Set("accept", "application/json")

	response, err := r.client.Do(request)
	if err != nil {
		// A refused redirect is reported as itself. `client.Do` wraps every failure -- transport
		// and CheckRedirect alike -- in one `*url.Error`, so without this the operator whose
		// endpoint 302s somewhere gets "could not be fetched" and goes looking at the network.
		// The unwrapped message names only the scheme and host of the *redirect target*, never
		// the configured URL.
		if errors.Is(err, errJWKSRedirected) {
			return nil, fmt.Errorf("auth: %w: the key set is a trust anchor, so it is read only "+
				"from the scheme and host the configuration approved", errors.Unwrap(err))
		}
		// Otherwise replaced rather than wrapped: `url.Error` embeds the request URL, and this
		// error is logged. The same rule DatabaseURL follows everywhere else in this service.
		return nil, errors.New("auth: the key set could not be fetched from cadre-api")
	}
	defer func() { _ = response.Body.Close() }()

	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("auth: the key set endpoint answered %d", response.StatusCode)
	}
	// One byte past the ceiling, so a document *at* the limit is accepted and one over it is
	// detectable rather than silently truncated into a parse error that names the wrong cause.
	body, err := io.ReadAll(io.LimitReader(response.Body, maxJWKSBytes+1))
	if err != nil {
		return nil, errors.New("auth: the key set body could not be read")
	}
	if len(body) > maxJWKSBytes {
		return nil, fmt.Errorf("auth: the key set is larger than %d bytes", maxJWKSBytes)
	}

	var jwks tokens.JWKS
	if err := json.Unmarshal(body, &jwks); err != nil {
		return nil, fmt.Errorf("auth: the key set endpoint did not answer a JWKS document: %w", err)
	}
	return NewKeySet(jwks)
}
