package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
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
// fan-out -- that is the point to revisit it"). Revisited, and not yet.
//
// **`cadre-api` now links this file**, which the first version of this comment said it did not.
// orgbus.go gave it a reason to: the org plane's wire format lives in this package because it must
// be one definition rather than two, so the api imports the types, the publisher and NewRedis. See
// doc.go for why that makes splitting the module worse rather than better -- it would put a
// protocol's definition and one of its two speakers in different modules. What `cadre-api` still
// does not link is the connection plane: no hub, no conn, no archive, no S3 SDK.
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

// orgChannel carries `cadre-api`'s org decisions to every relay node, under the same prefix.
//
// A second channel rather than a second message shape on `fanout`, for two reasons that are not
// tidiness. **Ordering**: one channel is delivered to one subscriber in publish order, and mixing a
// per-frame stream into it would make an org sequence's position depend on how much unrelated
// traffic was in flight. **Capability**: a `fanout` message names *rooms*, which is safe between
// relay nodes because each already addresses its own sockets, and is a wider capability than
// `cadre-api` -- which holds no sockets -- should be handed. An OrgMessage names subjects and the
// relay derives the rooms. See orgbus.go.
//
// **The capability argument is about the API, not about Redis**, and an independent review was
// right to press on the difference. Both binaries hold the same DSN, so nothing here stops a
// *compromised* `cadre-api` from opening a client and publishing a forged FanoutMessage onto
// `fanout` with any rooms it likes. What the split buys is that no such capability is handed to it
// by design, so the ordinary code path cannot address a room by accident or by a bug in a handler,
// and a reviewer reading DeliverOrg sees the whole of what the api is *meant* to be able to cause.
// Making it enforceable would need Redis ACLs -- separate credentials per binary with per-channel
// grants -- which is a deployment change this does not make, and which is the thing to do if the
// api's trust level ever drops below the relay's.
const orgChannel = "org"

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
	// Bound socket operations by the caller's deadline as well as the Redis I/O timeouts.
	options.ContextTimeoutEnabled = true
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

// PublishOrg sends one org decision to every relay node.
func (r *RedisCluster) PublishOrg(ctx context.Context, message OrgMessage) error {
	encoded, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return r.client.Publish(ctx, r.key(orgChannel), encoded).Err()
}

// SubscribeOrg delivers org decisions until ctx is done.
//
// **No echo filter**, which is the one place this differs from Subscribe and it is deliberate. On
// `fanout` a node drops its own messages because it already emitted them locally. Here the
// publisher is `cadre-api`, which has no sockets and no local emit, and a relay never publishes --
// so filtering on the node id would only be able to drop a message this process did not send. The
// filter is left out rather than written as a no-op, because a no-op filter is one refactor away
// from silently swallowing the api's traffic if the two ever shared an id by accident.
func (r *RedisCluster) SubscribeOrg(ctx context.Context, deliver func(OrgMessage), ready func()) error {
	sub := r.client.Subscribe(ctx, r.key(orgChannel))
	defer func() { _ = sub.Close() }()
	// Receive is what turns "SUBSCRIBE was written" into "the server confirmed it". `ready` is
	// called only after it, so a health route cannot report this node as reachable during the
	// window in which nothing would have been delivered.
	if _, err := sub.Receive(ctx); err != nil {
		return err
	}
	if ready != nil {
		ready()
	}
	channel := sub.Channel()
	for {
		select {
		case <-ctx.Done():
			return nil
		case message, ok := <-channel:
			if !ok {
				return errors.New("relay: the Redis org subscription channel closed")
			}
			var decoded OrgMessage
			if err := json.Unmarshal([]byte(message.Payload), &decoded); err != nil {
				// Dropped, not fatal, for Subscribe's reason: a subscriber that died on an unknown
				// shape would make adding one a coordinated deploy.
				continue
			}
			deliver(decoded)
		}
	}
}

// OnlineUsers reports which of these users hold a socket on **any** node.
//
// # Shared state, deliberately, where the org events are messages
//
// "Who is online" is a *set*, not a transition, and a set rebuilt from transitions is one lost
// message away from a ghost that never leaves -- there is no later fact that corrects a missed
// `offline`, because the correcting fact is the absence of one. So the answer is read from the state
// the relay already maintains: `online:<userId>` exists for as long as some node holds a socket for
// that user, is deleted on the last one's departure, and carries a TTL that reclaims a crashed
// node's entry (sharedkeys.go).
//
// # A read that writes nothing
//
// EXISTS, pipelined -- not Apply. Apply would be a legitimate read of one key, but it also evicts
// lapsed fields and renews *this handle's* fields, and `cadre-api` is not a node: it holds no
// sockets, so it must never appear in, renew, or reclaim the presence set. One round trip for the
// whole directory rather than one per user, and no SCAN or KEYS -- the key space this package writes
// is never enumerated, which is the rule redisbus.go's header states.
//
// # What it is allowed to be wrong about, and in which direction
//
// Up to SharedTTL after a node crashes, that node's users still read as online. That is the same
// bound every other reader of these keys has, it is the recoverable direction (a stale `online` is
// corrected by the next read; a stale `offline` on a connected person is what a client would show
// as unreachable), and nothing is authorized by the answer -- `GET /users` puts it in a member
// picker.
func (r *RedisCluster) OnlineUsers(ctx context.Context, userIDs []string) (map[string]bool, error) {
	online := make(map[string]bool, len(userIDs))
	if len(userIDs) == 0 {
		return online, nil
	}
	// Deduplicated, so a directory that named somebody twice issues one EXISTS rather than two.
	//
	// A separate `seen` set rather than the answer map, which an independent review found: the
	// answer map's inserted value is `false` until the pipeline overwrites it, so testing it as the
	// membership marker deduplicates nothing and every repeat adds another command.
	seen := make(map[string]struct{}, len(userIDs))
	wanted := make([]string, 0, len(userIDs))
	for _, userID := range userIDs {
		if userID == "" {
			continue
		}
		if _, already := seen[userID]; already {
			continue
		}
		seen[userID] = struct{}{}
		// Present in the request, answer not yet known. The pipeline below overwrites it, and a
		// user whose EXISTS never ran must still appear as offline rather than be absent.
		online[userID] = false
		wanted = append(wanted, userID)
	}
	pipeline := r.client.Pipeline()
	results := make([]*redis.IntCmd, len(wanted))
	for i, userID := range wanted {
		results[i] = pipeline.Exists(ctx, r.key(onlineKey(userID)))
	}
	if _, err := pipeline.Exec(ctx); err != nil {
		// The whole answer fails rather than being served partly. A partial presence map is
		// indistinguishable from "those people are offline", which is the lie the caller's own
		// error handling exists to avoid telling.
		return nil, err
	}
	for i, userID := range wanted {
		online[userID] = results[i].Val() > 0
	}
	return online, nil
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

// RateLimitStore is this connection offered to internal/ratelimit, so a node's request counters
// live in the same Redis, under the same prefix, as its fan-out and presence -- one Redis per
// deployment, as EnvRedisURL argues, rather than a second DSN to keep in step.
func (r *RedisCluster) RateLimitStore(service string, logger *slog.Logger) ratelimit.Shared {
	return ratelimit.Shared{Client: r.client, Prefix: r.prefix, Service: service, Logger: logger}
}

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
