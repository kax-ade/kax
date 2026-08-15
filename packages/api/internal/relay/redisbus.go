package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// The Redis implementations of cluster.go's two seams: pub/sub for fan-out, and one Lua script for
// shared presence.
//
// # The dependency
//
// `github.com/redis/go-redis/v9` -- the maintained official client. Taken rather than hand-rolled
// for the same reason `coder/websocket` was (go.mod's comment): a resilient pub/sub subscriber is a
// protocol rather than a parser. It has to re-`SUBSCRIBE` after a reconnect without losing the
// channel set, keep the connection alive under a Redis that closes idle clients, and multiplex
// EVALSHA's `NOSCRIPT` reload against a live pool -- all of which this file would otherwise contain
// its own buggy version of. The alternative considered was writing a small RESP client, since the
// command set here is four commands wide; the reconnect logic is the part that is not four commands
// wide, and it is the part a Redis failover exercises.
//
// It is the **only** new dependency in this change, and it lands in a module `cadre-api` shares.
// internal/relay's package doc anticipated exactly this ("if the relay later grows dependencies
// cadre-api must not carry -- an S3 SDK for the archive plane, a Redis client for cross-node
// fan-out -- that is the point to revisit it"). Revisited, and not yet: Go links what is imported,
// `cmd/cadre-api` imports nothing from this package, and `go build ./cmd/cadre-api` produces a
// binary with no Redis code in it. What is shared is a `go.mod` line and a checksum, which is a
// supply-chain surface rather than a runtime one. Splitting the module still costs `internal/auth`
// a home, which is the same trade the package doc weighed and reached the same answer on.
//
// # Key space
//
// Every key this file writes begins with the configured prefix, `DefaultKeyPrefix` by default. The
// TypeScript relay's own presence keys are `presence:session:*` and `presence:online:*` with no
// prefix at all (`packages/relay/src/presence-redis.ts`), so the two cannot collide even when
// pointed at the same database -- and a deployment that wants belt and braces can put a database
// index in the URL (`redis://host:6379/3`), which ParseURL honours. Nothing here ever issues
// `KEYS`, `SCAN`, `FLUSHDB` or any other command that could reach a key this relay did not write.

// DefaultKeyPrefix is prepended to every key this relay writes.
//
// Namespaced twice on purpose: `cadre:` says whose it is and `go-relay:` says which implementation,
// because the TypeScript relay may be running against the same Redis during the migration and a
// half-migrated deployment must not have two services fighting over one hash. The TypeScript keys
// are unprefixed, so this cannot alias them however the prefix is configured.
const DefaultKeyPrefix = "cadre:go-relay:"

// fanoutChannel is the pub/sub channel, under the same prefix.
const fanoutChannel = "fanout"

// fieldSeparator splits a shared-hash field into `<node>` and `<member>`, and a stored value into
// `<expiresAt>` and the payload.
//
// ASCII unit separator: it cannot occur in a node id (sanitiseNodeID strips it), and a user id or
// session id that contained one would be a database primary key with a control character in it.
// Choosing `:` instead would make a field ambiguous the first time an id contained one, which ids
// in this system do.
const fieldSeparator = "\x1f"

// RedisConfig is what NewRedis needs.
type RedisConfig struct {
	// URL is a `redis://` or `rediss://` DSN. The database index in its path is honoured.
	URL string
	// Prefix defaults to DefaultKeyPrefix.
	Prefix string
	// TTL defaults to SharedTTL.
	TTL time.Duration
	// NodeID is this node's id, written into every field this node owns.
	NodeID string
}

// RedisCluster is both seams over one client and one connection pool.
//
// One pool for the shared-state commands; go-redis takes a dedicated connection for the subscriber
// itself, which is Redis's own requirement rather than a choice here (a connection in subscribe
// mode accepts almost no other command).
type RedisCluster struct {
	client *redis.Client
	prefix string
	ttl    time.Duration
	nodeID string
	apply  *redis.Script
}

// NewRedis connects and verifies the connection before returning.
//
// A PING at construction rather than lazily on first use, because the alternative is a relay that
// starts, reports itself multi-node, and discovers at the first frame that it has been single-node
// all along. cmd/cadre-relay treats a failure here as fatal for the same reason it does for the
// revocation watcher's priming: a deployment that asked for two nodes and got one silently is worse
// than one that failed to start.
func NewRedis(ctx context.Context, config RedisConfig) (*RedisCluster, error) {
	options, err := redis.ParseURL(config.URL)
	if err != nil {
		// The DSN may carry a password, so it is never quoted into an error. Same rule the
		// Postgres side follows.
		return nil, fmt.Errorf("relay: %s is not a usable Redis URL (the value is not shown): %w",
			EnvRedisURL, redactRedisError(err, config.URL))
	}
	prefix := config.Prefix
	if prefix == "" {
		prefix = DefaultKeyPrefix
	}
	ttl := config.TTL
	if ttl <= 0 {
		ttl = SharedTTL
	}
	if ttl < MinSharedTTL {
		// Clamped rather than accepted, because the script works in **milliseconds**: a TTL under a
		// millisecond truncates to `PEXPIRE key 0`, which deletes the key the call had just written
		// and then returns the fields it wrote as though they were live. A caller would be making
		// online/offline decisions from state that no longer exists. Reachable only
		// programmatically -- no environment variable sets this -- and clamping is still cheaper
		// than a footgun with a one-line trigger.
		ttl = MinSharedTTL
	}
	client := redis.NewClient(options)
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("relay: cannot reach the Redis named by %s (the value is not shown): %w",
			EnvRedisURL, redactRedisError(err, config.URL))
	}
	return &RedisCluster{
		client: client, prefix: prefix, ttl: ttl,
		// Sanitised here as well as in LoadConfig, because a field name that contained the
		// separator would parse back into the wrong halves -- an id could then be read as another
		// node's, or as a viewer of a user it does not hold. The invariant belongs to the thing
		// that writes the field, not to the thing that happens to have read the environment.
		//
		// This must be the same id the Cluster was built with; NewCluster sanitises identically, so
		// passing one value to both (as cmd/cadre-relay does) cannot produce two. A mismatch would
		// stop the subscriber filtering this node's own echo and stop the script recognising this
		// node's fields as its own to renew.
		nodeID: sanitiseNodeID(config.NodeID),
		apply:  redis.NewScript(applyScript),
	}, nil
}

func (r *RedisCluster) key(name string) string { return r.prefix + name }

// Publish sends one fan-out message.
func (r *RedisCluster) Publish(ctx context.Context, message FanoutMessage) error {
	encoded, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return r.client.Publish(ctx, r.key(fanoutChannel), encoded).Err()
}

// Subscribe delivers every *other* node's messages until ctx is done.
//
// The publisher's own messages are dropped here rather than not sent: Redis pub/sub has no
// exclude-self, and a node that filtered on the receiving side is the only shape that works. The
// filter is on the node id in the message, so two processes that somehow shared an id would
// swallow each other's events -- which is one more reason NewNodeID is random rather than the
// hostname alone.
func (r *RedisCluster) Subscribe(ctx context.Context, deliver func(FanoutMessage)) error {
	sub := r.client.Subscribe(ctx, r.key(fanoutChannel))
	defer func() { _ = sub.Close() }()
	// Wait for the subscription to be confirmed before returning to the caller's loop, so a caller
	// that connects a client immediately afterwards is not racing the SUBSCRIBE.
	if _, err := sub.Receive(ctx); err != nil {
		return err
	}
	channel := sub.Channel()
	for {
		select {
		case <-ctx.Done():
			return nil
		case message, ok := <-channel:
			if !ok {
				return errors.New("relay: the Redis subscription channel closed")
			}
			var decoded FanoutMessage
			if err := json.Unmarshal([]byte(message.Payload), &decoded); err != nil {
				// A message this relay cannot parse is dropped, not fatal: the channel is shared
				// with whatever else a future version publishes, and a subscriber that died on an
				// unknown shape would make adding one a coordinated deploy.
				continue
			}
			if decoded.Node == r.nodeID {
				continue
			}
			deliver(decoded)
		}
	}
}

// applyScript is the whole of the shared-state protocol: evict, mutate, renew, expire, read -- in
// one atomic step.
//
// # Why a script and not a MULTI
//
// The renewal has to read what is there before it can decide which fields are this node's, and a
// transaction cannot branch on a value it has not read. WATCH plus a retry loop would work and
// would be the read-modify-write `presence-redis.ts` gets wrong, one level down. A script runs on
// the server with the data in hand, so there is no window and no retry.
//
// # Argument order
//
//	KEYS[1]   the hash
//	ARGV[1]   now, unix milliseconds -- the caller's clock, so a test can fix it
//	ARGV[2]   ttl, milliseconds
//	ARGV[3]   this node's id
//	ARGV[4]   how many (field, value) pairs follow
//	ARGV[5..] that many field/value pairs, then every field to delete
//
// Returns a flat [field, payload, field, payload, ...] of what survived.
const applyScript = `
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local node = ARGV[3]
local setCount = tonumber(ARGV[4])
local sep = "\31"

-- Deletes first, so a field this node is dropping in the same call is not renewed by the pass
-- below. Ordering matters: a departure that got renewed would be a viewer who never leaves.
local i = 5 + setCount * 2
while i <= #ARGV do
  redis.call('HDEL', KEYS[1], ARGV[i])
  i = i + 1
end

local written = {}
for n = 0, setCount - 1 do
  local field = ARGV[5 + n * 2]
  redis.call('HSET', KEYS[1], field, tostring(now + ttl) .. sep .. ARGV[6 + n * 2])
  written[field] = true
end

local entries = redis.call('HGETALL', KEYS[1])
local out = {}
for n = 1, #entries, 2 do
  local field = entries[n]
  local raw = entries[n + 1]
  local cut = string.find(raw, sep, 1, true)
  local expiresAt = nil
  local payload = ""
  if cut ~= nil then
    expiresAt = tonumber(string.sub(raw, 1, cut - 1))
    payload = string.sub(raw, cut + 1)
  end
  if expiresAt == nil or expiresAt < now then
    -- Lapsed, or written by something that did not speak this encoding. Either way it is not a
    -- live holder, and leaving it would report a dead node's uplink as online forever.
    --
    -- Deleting the unparseable case is the only safe answer *today*, because a value with no
    -- deadline could never be reclaimed by anything else. It is also the reason this encoding
    -- cannot be changed by a rolling deploy: two versions writing one hash would delete each
    -- other's live fields on sight. A future format change needs a version tag in the value and a
    -- window in which both are read, or a new key prefix and a cutover.
    redis.call('HDEL', KEYS[1], field)
  else
    local nodeCut = string.find(field, sep, 1, true)
    local owner = field
    if nodeCut ~= nil then owner = string.sub(field, 1, nodeCut - 1) end
    if owner == node and written[field] == nil then
      redis.call('HSET', KEYS[1], field, tostring(now + ttl) .. sep .. payload)
    end
    table.insert(out, field)
    table.insert(out, payload)
  end
end

-- The key's own TTL is the second guard: it is renewed by every live holder's heartbeat, so it
-- only lapses once every holder has stopped. Without it a key whose last holder crashed would be
-- emptied by nobody, because the eviction above only runs when somebody touches the key.
if #out > 0 then
  redis.call('PEXPIRE', KEYS[1], ttl)
else
  redis.call('DEL', KEYS[1])
end
return out
`

// NodeID is the id this handle writes into every field it owns. Exposed so a caller can check it
// against the Cluster's, which must be the same value.
func (r *RedisCluster) NodeID() string { return r.nodeID }

// Apply runs the script and decodes what survived.
func (r *RedisCluster) Apply(ctx context.Context, key string, sets map[string]string, deletes []string) ([]SharedField, error) {
	args := make([]any, 0, 4+len(sets)*2+len(deletes))
	args = append(args,
		strconv.FormatInt(time.Now().UnixMilli(), 10),
		strconv.FormatInt(r.ttl.Milliseconds(), 10),
		r.nodeID,
		strconv.Itoa(len(sets)),
	)
	for field, value := range sets {
		args = append(args, field, value)
	}
	for _, field := range deletes {
		args = append(args, field)
	}
	raw, err := r.apply.Run(ctx, r.client, []string{r.key(key)}, args...).Result()
	if err != nil {
		return nil, err
	}
	entries, ok := raw.([]any)
	if !ok {
		return nil, fmt.Errorf("relay: the shared presence script returned %T, not a list", raw)
	}
	fields := make([]SharedField, 0, len(entries)/2)
	for i := 0; i+1 < len(entries); i += 2 {
		name, _ := entries[i].(string)
		value, _ := entries[i+1].(string)
		node, member, _ := strings.Cut(name, fieldSeparator)
		fields = append(fields, SharedField{Node: node, Member: member, Value: value})
	}
	return fields, nil
}

// Ping is the health route's probe: the cheapest round trip that proves the connection works.
func (r *RedisCluster) Ping(ctx context.Context) error { return r.client.Ping(ctx).Err() }

// Close releases the pool. Idempotent enough for the two callers that reach it -- Cluster.Close and
// a failed construction -- because go-redis returns an error rather than panicking on a second
// close.
func (r *RedisCluster) Close() error { return r.client.Close() }

// redactRedisError removes the DSN from a client error.
//
// go-redis quotes the URL it was given into a parse failure, and that URL carries a password. The
// same rule internal/db follows, for the same reason: an error message ends up in a log, a ticket
// and a screenshot.
func redactRedisError(err error, url string) error {
	if err == nil || url == "" {
		return err
	}
	message := strings.ReplaceAll(err.Error(), url, "<redis url>")
	return errors.New(message)
}
