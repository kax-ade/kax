package relay

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// The multi-node harness, and the cases that need no Redis at all.
//
// # Skipping, and the safety rule
//
// The Redis-backed cases skip -- loudly, naming the variable -- when there is nothing to talk to,
// the same posture internal/dbtest takes for Postgres. And the same safety rule: **no test writes
// to a key any other process could be using.** Every case gets a fresh random prefix under
// `cadre_relay_test_`, so two runs in parallel cannot collide, the TypeScript relay's unprefixed
// `presence:*` keys are unreachable, and the production default prefix (`cadre:go-relay:`) is
// unreachable too. Cleanup deletes exactly that prefix's keys and nothing else -- no FLUSHDB, ever,
// which would be the moral equivalent of a test writing to the live `cadre` database.

// EnvTestRedisURL is the variable the two-node cases read. Deliberately the same one the service
// reads, so a developer configures one thing -- dbtest's argument for reusing DATABASE_URL, and
// safe for the same reason: what is named is only a *server*, and everything written lives under a
// throwaway prefix.
const EnvTestRedisURL = EnvRedisURL

// redisSkipMessage is written out in full, because a skipped test whose reason is "no Redis" teaches
// nobody how to run it.
const redisSkipMessage = EnvTestRedisURL + " is not set, so the multi-node tests are skipped. " +
	"Set it to a Redis these tests may write to; they only ever touch keys under a fresh random " +
	"cadre_relay_test_* prefix and never issue FLUSHDB, so the TypeScript relay's presence keys " +
	"and the Go relay's own default prefix are untouched. e.g. " +
	`CADRE_RELAY_REDIS_URL='redis://127.0.0.1:16379/1' go test ./internal/relay/`

// requireRedis returns a DSN and a prefix no other test is using, or skips.
func requireRedis(t *testing.T) (url, prefix string) {
	t.Helper()
	url = strings.TrimSpace(os.Getenv(EnvTestRedisURL))
	if url == "" {
		t.Skip(redisSkipMessage)
	}
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatalf("cannot mint a test key prefix: %v", err)
	}
	prefix = "cadre_relay_test_" + hex.EncodeToString(suffix[:]) + ":"

	options, err := redis.ParseURL(url)
	if err != nil {
		t.Skipf("%s is not a usable Redis URL, so the multi-node tests are skipped: %v", EnvTestRedisURL, err)
	}
	client := redis.NewClient(options)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		t.Skipf("cannot reach the Redis named by %s, so the multi-node tests are skipped: %v", EnvTestRedisURL, err)
	}
	t.Cleanup(func() {
		defer func() { _ = client.Close() }()
		cleanupCtx, cancelCleanup := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancelCleanup()
		// SCAN reads key *names* and the DEL is scoped to this test's own prefix. Nothing else in
		// the keyspace is touched, and in particular nothing is flushed.
		iter := client.Scan(cleanupCtx, 0, prefix+"*", 200).Iterator()
		var doomed []string
		for iter.Next(cleanupCtx) {
			doomed = append(doomed, iter.Val())
		}
		if len(doomed) > 0 {
			_ = client.Del(cleanupCtx, doomed...).Err()
		}
	})
	return url, prefix
}

// clusterHarness is N relay nodes over one fixture store, one key set and one Redis.
//
// The single store is the point rather than a shortcut: two nodes of a real deployment read one
// Postgres, and a harness that gave each node its own copy of the lattice would let a fan-out bug
// pass by making each node's answer locally consistent.
type clusterHarness struct {
	nodes  []*harness
	prefix string
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// newClusterHarness starts `count` nodes wired to each other through Redis, with their publishers,
// subscribers and heartbeats running.
func newClusterHarness(t *testing.T, fixture Fixture, count int) *clusterHarness {
	t.Helper()
	url, prefix := requireRedis(t)

	// One store, shared. See the type comment.
	store := NewFixtureStore(fixture)
	ctx, cancel := context.WithCancel(context.Background())
	cluster := &clusterHarness{prefix: prefix, cancel: cancel}

	for i := range count {
		nodeID := "test-node-" + string(rune('a'+i))
		shared, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: nodeID})
		if err != nil {
			cancel()
			t.Fatalf("cannot open Redis for %s: %v", nodeID, err)
		}
		node := NewCluster(ClusterConfig{
			NodeID: nodeID, Bus: shared, Shared: shared,
			// Far shorter than the production default, so a test that wants to see a heartbeat does
			// not wait thirty seconds for one.
			Heartbeat: 200 * time.Millisecond,
		})
		relayNode := newHarness(t, fixture, func(config *Config) {
			config.Store = store
			config.Registry = store.Registry()
			config.Cluster = node
		})
		cluster.nodes = append(cluster.nodes, relayNode)

		cluster.wg.Add(1)
		go func() {
			defer cluster.wg.Done()
			relayNode.relay.RunCluster(ctx)
		}()
		t.Cleanup(func() { _ = node.Close() })
	}

	t.Cleanup(func() {
		cancel()
		cluster.wg.Wait()
	})
	// The subscriber's SUBSCRIBE is confirmed inside Subscribe before it starts delivering, but the
	// goroutine that calls it has only just been started. Waiting for every node to report a
	// round trip through its own bus is what makes the tests below deterministic rather than
	// dependent on how fast a goroutine is scheduled.
	cluster.waitForSubscribers(t)
	return cluster
}

// waitForSubscribers blocks until a message published by node 0 has been seen by every other node.
//
// A probe rather than a sleep. It uses a room no connection ever joins, so the delivery is observed
// through the received counter and reaches nobody's socket.
func (c *clusterHarness) waitForSubscribers(t *testing.T) {
	t.Helper()
	if len(c.nodes) < 2 {
		return
	}
	deadline := time.Now().Add(10 * time.Second)
	baseline := make([]uint64, len(c.nodes))
	for i, node := range c.nodes[1:] {
		status, _ := node.relay.cluster.Status()
		baseline[i+1] = status.Received
	}
	for time.Now().Before(deadline) {
		c.nodes[0].relay.fanout([]byte(`{"type":"cluster-probe"}`), "room-nobody-is-in")
		time.Sleep(25 * time.Millisecond)
		ready := true
		for i, node := range c.nodes[1:] {
			status, _ := node.relay.cluster.Status()
			if status.Received <= baseline[i+1] {
				ready = false
			}
		}
		if ready {
			return
		}
	}
	t.Fatal("the cluster's subscribers never came up")
}

// node is one relay of the cluster, indexed from zero.
func (c *clusterHarness) node(i int) *harness { return c.nodes[i] }

// --- the seam, with no Redis in sight -----------------------------------------------------

// memoryBus is a Bus that delivers to a set of in-process subscribers, so the fan-out contract can
// be tested without a Redis and, more usefully, so a *test* can prove that what crosses is the room
// address rather than a recipient.
type memoryBus struct {
	mu          sync.Mutex
	subscribers []func(FanoutMessage)
	published   []FanoutMessage
}

func (b *memoryBus) Publish(_ context.Context, message FanoutMessage) error {
	b.mu.Lock()
	b.published = append(b.published, message)
	subscribers := append([]func(FanoutMessage){}, b.subscribers...)
	b.mu.Unlock()
	for _, deliver := range subscribers {
		deliver(message)
	}
	return nil
}

func (b *memoryBus) Subscribe(ctx context.Context, deliver func(FanoutMessage)) error {
	b.mu.Lock()
	b.subscribers = append(b.subscribers, deliver)
	b.mu.Unlock()
	<-ctx.Done()
	return nil
}

func (b *memoryBus) Close() error { return nil }

func (b *memoryBus) sent() []FanoutMessage {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]FanoutMessage{}, b.published...)
}

// A fan-out message names rooms and never names a connection, a user or a node's membership.
//
// This is the property the whole cross-node design rests on: node B delivers to whoever is in the
// room *on node B*, so node A cannot cause a delivery node B's own lattice read does not already
// justify. Asserted on the wire shape rather than argued in a comment, because a future change that
// added a `recipients` field would be a silent widening of the lattice and nothing else would fail.
func TestAFanoutMessageCarriesRoomsAndNothingAboutWhoIsInThem(t *testing.T) {
	bus := &memoryBus{}
	server := newHarness(t, testFixture(), func(config *Config) {
		config.Cluster = NewCluster(ClusterConfig{NodeID: "node-a", Bus: bus})
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go server.relay.RunCluster(ctx)

	machine := server.dial(t)
	machine.hello(server.token(t, "machine", testMachine), "hm")
	client := server.dial(t)
	client.hello(server.token(t, "user", testOwner), "hu")
	client.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")

	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "ct",
	})
	client.next(2 * time.Second)

	deadline := time.Now().Add(2 * time.Second)
	var frames []FanoutMessage
	for time.Now().Before(deadline) {
		frames = nil
		for _, message := range bus.sent() {
			var envelope Envelope
			if err := json.Unmarshal(message.Payload, &envelope); err == nil && envelope.Type == "frame" {
				frames = append(frames, message)
			}
		}
		if len(frames) > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if len(frames) != 1 {
		t.Fatalf("expected exactly one frame on the bus, got %d", len(frames))
	}
	if got := frames[0].Rooms; len(got) != 1 || got[0] != "session:"+testSession {
		t.Fatalf("the frame was addressed to %v, want [session:%s]", got, testSession)
	}
	if frames[0].Node != "node-a" {
		t.Fatalf("the message names node %q, want node-a", frames[0].Node)
	}

	// The whole message, as JSON, must mention no principal. A field naming a user or a connection
	// would be an audience decided by the *sending* node.
	encoded, err := json.Marshal(frames[0])
	if err != nil {
		t.Fatalf("cannot re-encode the message: %v", err)
	}
	for _, forbidden := range []string{`"recipients"`, `"connections"`, `"userIds"`, `"members"`} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatalf("a fan-out message carries %s, which decides an audience on the sending node: %s",
				forbidden, encoded)
		}
	}
}

// A relay with no cluster publishes nothing and behaves exactly as it did before clustering
// existed. The single-node deployment is supported, not merely tolerated.
func TestASingleNodeRelayNeverTouchesTheCrossNodeSeam(t *testing.T) {
	server := newHarness(t, testFixture(), nil)
	if server.relay.cluster != nil {
		t.Fatal("a relay built with no Cluster has one")
	}
	if _, running := server.relay.cluster.Status(); running {
		t.Fatal("a nil cluster reports itself running")
	}
	// The nil-safety that makes every call site branch-free. A panic here is the regression.
	server.relay.fanout([]byte(`{"type":"x"}`), "user:nobody")
	server.relay.deliverFanout(FanoutMessage{Node: "elsewhere", Rooms: []string{"user:nobody"}, Payload: []byte(`{}`)})
	server.relay.RunCluster(context.Background())
	if err := server.relay.cluster.Close(); err != nil {
		t.Fatalf("closing a nil cluster: %v", err)
	}
}

// The publisher never blocks the goroutine that is forwarding, however wedged Redis is.
//
// A read loop parked on a publish is a machine's uplink parked on a dependency, which is the shape
// Conn.send exists to avoid one level down.
func TestAWedgedBusDropsInsteadOfBlockingTheForwardingGoroutine(t *testing.T) {
	cluster := NewCluster(ClusterConfig{NodeID: "node-a", Bus: &memoryBus{}, PublishQueueDepth: 2})
	// Nothing drains `outbound`: Run is never started, so the queue fills and stays full.
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 50 {
			cluster.publish([]byte(`{"type":"frame"}`), []string{"session:s-1"})
		}
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("publish blocked on a queue nothing is draining")
	}
	status, _ := cluster.Status()
	if status.Dropped == 0 {
		t.Fatal("a full queue dropped nothing, so something blocked or the bound is not enforced")
	}
}

// The merge is the cross-node half of the presence contract, and each clause below is a way two
// nodes can disagree that one node never could.
func TestTheSharedPresenceMergeReconcilesTwoNodes(t *testing.T) {
	snapshot, err := json.Marshal([]PresenceViewer{{UserID: "u-local", Name: "Local"}, {UserID: "u-a", Name: "Also A"}})
	if err != nil {
		t.Fatalf("cannot encode a snapshot: %v", err)
	}
	fields := []SharedField{
		{Node: "node-a", Member: "r" + fieldSeparator + "u-a", Value: "A"},
		// The same person, watching from both nodes. One entry, not two.
		{Node: "node-b", Member: "r" + fieldSeparator + "u-a", Value: "A"},
		{Node: "node-b", Member: "r" + fieldSeparator + "u-b", Value: "B"},
		{Node: "node-a", Member: "l", Value: string(snapshot)},
		// A field kind this version does not know. Skipped, not guessed at.
		{Node: "node-a", Member: "z" + fieldSeparator + "u-c", Value: "C"},
	}

	viewers := mergeSharedViewers(fields)
	if len(viewers) != 3 {
		t.Fatalf("merged to %d viewers, want 3: %+v", len(viewers), viewers)
	}
	byUser := map[string]PresenceViewer{}
	for _, viewer := range viewers {
		if _, already := byUser[viewer.UserID]; already {
			t.Fatalf("%s appears twice in %+v", viewer.UserID, viewers)
		}
		byUser[viewer.UserID] = viewer
	}
	// A relay-verified entry shadows the daemon's local report of the same person, across nodes.
	if entry := byUser["u-a"]; entry.Verified == nil || !*entry.Verified {
		t.Fatalf("u-a is held by two nodes' relay sockets and is not verified: %+v", entry)
	}
	if entry := byUser["u-local"]; entry.Verified == nil || *entry.Verified {
		t.Fatalf("u-local came only from a daemon snapshot and is verified: %+v", entry)
	}
	if _, leaked := byUser["u-c"]; leaked {
		t.Fatalf("an unrecognised field kind became a viewer: %+v", viewers)
	}

	if !sharedStillWatching(fields, "u-a") {
		t.Fatal("u-a is still watching from two nodes and was reported gone")
	}
	if sharedStillWatching(fields, "u-local") {
		t.Fatal("a daemon-reported viewer was counted as a relay-authenticated one")
	}
}

// A node id may not forge another node's field. sanitiseNodeID is the only thing standing between a
// hostile hostname and a membership set whose fields parse into the wrong halves.
func TestANodeIDCannotContainTheFieldSeparator(t *testing.T) {
	forged := sanitiseNodeID("node-a" + fieldSeparator + "r" + fieldSeparator + "u-victim")
	if strings.Contains(forged, fieldSeparator) {
		t.Fatalf("sanitiseNodeID kept the field separator: %q", forged)
	}
	node, member, _ := strings.Cut(relayViewerField(forged, "u-attacker"), fieldSeparator)
	if node != forged {
		t.Fatalf("the field parses back to node %q, want %q", node, forged)
	}
	if userID, ok := relayViewerMember(member); !ok || userID != "u-attacker" {
		t.Fatalf("the field parses back to viewer %q (ok=%v), want u-attacker", userID, ok)
	}
}

// --- expiry, which is the crash guard the in-process tracker could not have ------------------

// A node that stops renewing is evicted, so a machine whose relay process died goes offline instead
// of being reported online forever.
//
// The third of the three costs presence.go used to list, and the one with no in-process answer at
// all: a surviving node has no record of a dead node's map to clean up. Only a deadline in the
// shared state can reclaim it.
func TestALapsedNodesMembershipIsEvictedByTheNextNodeToLook(t *testing.T) {
	url, prefix := requireRedis(t)
	ctx := t.Context()

	// The shortest TTL the shared hash accepts, so the case takes a moment rather than ninety
	// seconds. The production value is SharedTTL; what is being tested is the mechanism, which does
	// not depend on the number -- MinSharedTTL is named rather than spelled so a clamp that moved
	// would move this with it instead of quietly making the sleeps below too short.
	dying, err := NewRedis(ctx, RedisConfig{URL: url, Prefix: prefix, TTL: MinSharedTTL, NodeID: "node-dying"})
	if err != nil {
		t.Fatalf("cannot open Redis: %v", err)
	}
	defer func() { _ = dying.Close() }()
	survivor, err := NewRedis(ctx, RedisConfig{URL: url, Prefix: prefix, TTL: 10 * time.Second, NodeID: "node-survivor"})
	if err != nil {
		t.Fatalf("cannot open Redis: %v", err)
	}
	defer func() { _ = survivor.Close() }()

	key := machineKey("m-1")
	if _, err := dying.Apply(ctx, key, map[string]string{nodeField("node-dying"): ""}, nil); err != nil {
		t.Fatalf("the dying node could not register: %v", err)
	}
	fields, err := survivor.Apply(ctx, key, map[string]string{nodeField("node-survivor"): ""}, nil)
	if err != nil {
		t.Fatalf("the survivor could not register: %v", err)
	}
	if len(fields) != 2 {
		t.Fatalf("two nodes registered and the key holds %+v", fields)
	}

	// The dying node stops renewing. The survivor keeps going, and its next call reclaims the
	// other's field -- so the *survivor's* count of who holds this machine becomes right again.
	time.Sleep(MinSharedTTL + 400*time.Millisecond)
	fields, err = survivor.Apply(ctx, key, nil, nil)
	if err != nil {
		t.Fatalf("the survivor could not read: %v", err)
	}
	if len(fields) != 1 || fields[0].Node != "node-survivor" {
		t.Fatalf("after the TTL lapsed the key holds %+v, want only the survivor", fields)
	}

	// And when the survivor withdraws, the key goes entirely rather than lingering as an empty
	// hash keyed by an id a peer chose -- the same leak Hub.leaveLocked deletes an empty room for.
	fields, err = survivor.Apply(ctx, key, nil, []string{nodeField("node-survivor")})
	if err != nil {
		t.Fatalf("the survivor could not withdraw: %v", err)
	}
	if len(fields) != 0 {
		t.Fatalf("the last holder withdrew and the key still holds %+v", fields)
	}
}

// A live node's fields survive as long as it keeps calling, without anything having to remember to
// refresh them separately. Every Apply renews this node's own fields, so an active session cannot
// age out between heartbeats.
func TestANodesOwnFieldsAreRenewedByEveryCallItMakes(t *testing.T) {
	url, prefix := requireRedis(t)
	ctx := t.Context()

	node, err := NewRedis(ctx, RedisConfig{URL: url, Prefix: prefix, TTL: MinSharedTTL, NodeID: "node-busy"})
	if err != nil {
		t.Fatalf("cannot open Redis: %v", err)
	}
	defer func() { _ = node.Close() }()

	key := sessionKey("s-1")
	if _, err := node.Apply(ctx, key, map[string]string{relayViewerField("node-busy", "u-1"): "One"}, nil); err != nil {
		t.Fatalf("cannot register a viewer: %v", err)
	}
	// Six reads spread over well past twice the TTL, each landing inside it. Every one renews, so
	// the viewer is still there at the end -- if renewal were missing, the third would come back
	// empty.
	for range 6 {
		time.Sleep(MinSharedTTL / 2)
		fields, err := node.Apply(ctx, key, nil, nil)
		if err != nil {
			t.Fatalf("cannot read: %v", err)
		}
		if len(fields) != 1 {
			t.Fatalf("a busy node's own viewer aged out mid-session: %+v", fields)
		}
	}
}
