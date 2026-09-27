package ratelimit

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// # The shared store (#747)
//
// A per-process Limiter means N replicas admit N times the limit between them. When a deployment
// already runs Redis -- and every multi-node one does, because the relay's fan-out and the org bus
// need it -- the counters move there, so "100 a minute" is a promise about the deployment rather
// than about one process.
//
// The algorithm is unchanged: the same fixed window, one key per (bucket, client), counted with
// INCR and aged out by PEXPIRE, so the 429 contract a client sees is identical either way.
//
// # Redis is not allowed to become the limiter's failure mode
//
// The package doc rejected a shared store because it put a dependency on the request path of
// routes that must work when everything else is broken. That argument still stands, so:
//
//   - **A Redis error never refuses a request.** It is counted against this process's in-memory
//     Limiter instead, so during an outage the bound is per process -- what it was before this
//     file existed -- rather than "none" or "429 for everyone". Counts taken in Redis do not
//     carry over to the local Limiter, so the first window of an outage can admit up to one
//     extra `max` per process per client; a Redis that flaps can do so once per flap.
//   - **A round trip is bounded at redisTakeBudget**, and the bound is a socket deadline rather
//     than a context: go-redis ignores a context's deadline on reads and writes unless
//     ContextTimeoutEnabled is set, so a Redis that accepts connections and then stops answering
//     would otherwise hold every request for its 3s default ReadTimeout.
//   - **A failure opens a short breaker** (redisBreakerOpen), during which requests are counted
//     locally without trying Redis at all, so a dead Redis costs one slow request per interval
//     rather than one per request.
//
// # Memory
//
// Every key carries its window's TTL, so the counter set is bounded by the distinct clients seen
// in one window. That is unbounded in the attacker's address count, as the in-memory map would be
// without DefaultMaxKeys, so the deployment's Redis should run with a `volatile-*` or
// `allkeys-*` maxmemory-policy: these keys are always evictable, and losing one only resets a
// client's window.

// redisTakeBudget bounds one counter round trip. Redis sits on the deployment's private network,
// where a round trip is well under a millisecond; a request that has waited this long for its
// counter is better served by the local one than by waiting any longer.
const redisTakeBudget = 150 * time.Millisecond

// redisBreakerOpen is how long after a failure Redis is not tried at all.
const redisBreakerOpen = 2 * time.Second

// redisWarnEvery bounds how often a Redis failure is logged. A dead Redis fails every request,
// and one line per request would be a log flood that hides the first line, which is the useful one.
const redisWarnEvery = time.Minute

// takeScript increments the window counter and returns (count, milliseconds left in the window).
//
// One script rather than INCR followed by PEXPIRE from the client, because a process that died
// between the two would leave a counter with no expiry -- a permanent 429 for that address. The
// expiry is set whenever the key has none, which is both the first request of a window (INCR just
// created it) and any key that somehow lost its TTL (an older writer, a PERSIST by hand): one path
// for both, so the repair is not a branch that only runs in an incident.
var takeScript = redis.NewScript(`
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`)

// Shared names the Redis a middleware's buckets are kept in. The zero value -- a nil Client --
// is "no shared store", and the middleware then runs the in-memory Limiter alone.
type Shared struct {
	// Client is the Redis connection. A `*redis.Client` is cloned with redisTakeBudget as its
	// read and write timeout (sharing the pool); any other Scripter is used as given.
	Client redis.Scripter
	// Prefix namespaces every key, and is the deployment's shared Redis prefix
	// (CADRE_RELAY_REDIS_PREFIX), so two deployments on one Redis do not share counters.
	Prefix string
	// Service separates the two binaries' buckets. cadre-api and cadre-relay run different
	// policies over the same client addresses, and a shared key would make the stricter one
	// spend the other's budget.
	Service string
	// Logger receives the rate-limited "falling back to per-process counting" warning and the
	// matching recovery line. Nil discards them.
	Logger *slog.Logger
}

// counter is one bucket: either the in-memory Limiter alone, or Redis in front of it.
type counter interface {
	take(ctx context.Context, key string) Decision
}

type memoryCounter struct{ limiter *Limiter }

func (m memoryCounter) take(_ context.Context, key string) Decision { return m.limiter.Take(key) }

// redisCounter counts in Redis and falls back to the local Limiter when Redis cannot answer.
type redisCounter struct {
	client   redis.Scripter
	keyspace string // prefix + "ratelimit:" + service + ":" + bucket + ":"
	policy   Policy
	fallback *Limiter
	log      *slog.Logger
	now      func() time.Time

	mu         sync.Mutex
	openUntil  time.Time // breaker: Redis is not tried before this instant
	failing    bool      // at least one failure since Redis last answered
	lastWarned time.Time
	suppressed uint64 // failures not logged since lastWarned
}

func newRedisCounter(shared Shared, bucket string, fallback *Limiter, now func() time.Time) *redisCounter {
	logger := shared.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	if now == nil {
		now = time.Now
	}
	client := shared.Client
	if concrete, ok := client.(*redis.Client); ok {
		client = concrete.WithTimeout(redisTakeBudget)
	}
	return &redisCounter{
		client:   client,
		keyspace: shared.Prefix + "ratelimit:" + shared.Service + ":" + bucket + ":",
		policy:   fallback.policy,
		fallback: fallback,
		log:      logger,
		now:      now,
	}
}

func (c *redisCounter) take(parent context.Context, key string) Decision {
	c.mu.Lock()
	open := c.now().Before(c.openUntil)
	c.mu.Unlock()
	if open {
		return c.fallback.Take(key)
	}

	ctx, cancel := context.WithTimeout(parent, redisTakeBudget)
	defer cancel()
	window := c.policy.Window.Milliseconds()
	if window < 1 {
		window = 1
	}
	result, err := takeScript.Run(ctx, c.client, []string{c.keyspace + key}, window).Int64Slice()
	if err == nil && len(result) != 2 {
		err = errors.New("ratelimit: the counter script returned an unexpected shape")
	}
	if err != nil {
		// Two failures that say nothing about Redis's health: a client that hung up mid-request
		// cancels the round trip too, and a request still in flight at shutdown finds the client
		// already closed. Both are counted locally, without opening the breaker or a warning.
		if parent.Err() == nil && !errors.Is(err, redis.ErrClosed) {
			c.failed(err)
		}
		return c.fallback.Take(key)
	}
	c.answered()
	count, remainingMs := int(result[0]), result[1]
	if count > c.policy.Max {
		return Decision{
			Allowed:    false,
			Limit:      c.policy.Max,
			Remaining:  0,
			RetryAfter: time.Duration(remainingMs) * time.Millisecond,
		}
	}
	return Decision{Allowed: true, Limit: c.policy.Max, Remaining: c.policy.Max - count}
}

// failed opens the breaker and logs, at most once per redisWarnEvery. The go-redis error names the
// operation and, for a network failure, the Redis host:port; it never carries the DSN's password.
func (c *redisCounter) failed(err error) {
	c.mu.Lock()
	now := c.now()
	c.openUntil = now.Add(redisBreakerOpen)
	c.failing = true
	if !c.lastWarned.IsZero() && now.Sub(c.lastWarned) < redisWarnEvery {
		c.suppressed++
		c.mu.Unlock()
		return
	}
	suppressed := c.suppressed
	c.suppressed = 0
	c.lastWarned = now
	c.mu.Unlock()
	c.log.Warn("rate limiter: Redis did not answer; counting per process until it does",
		"keyspace", c.keyspace, "error", err, "suppressed_since_last_warning", suppressed)
}

// answered closes an incident: the first success after a failure says so, once, so an operator can
// see when counting went back to being deployment-wide.
func (c *redisCounter) answered() {
	c.mu.Lock()
	if !c.failing {
		c.mu.Unlock()
		return
	}
	suppressed := c.suppressed
	c.failing, c.suppressed, c.lastWarned = false, 0, time.Time{}
	c.mu.Unlock()
	c.log.Info("rate limiter: Redis is answering again; counting is shared across replicas",
		"keyspace", c.keyspace, "unlogged_failures", suppressed)
}

// Describe is the startup log's account of where counters live, so an operator can tell a
// deployment-wide limit from a per-process one without reading the configuration.
func (s Shared) Describe() string {
	if s.Client == nil {
		return "memory (per process: N replicas admit N times the limit)"
	}
	return "redis (shared across replicas; per-process fallback if Redis fails)"
}
