package relay

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// The heartbeat as a repair mechanism rather than a renewal, which is what an independent review
// turned it into.
//
// The failure it closes: a shared write that fails at exactly the moment a node's *first*
// connection for a subject arrives leaves that node absent from the shared set, and nothing ever
// retries -- the next connection is not a 0 -> 1 transition, so it makes no write, and a heartbeat
// that only refreshed deadlines cannot extend a field that does not exist. The node stays invisible
// until every local connection for that subject has gone.
//
// No Redis here: a fake SharedHash is what makes "the write failed" a thing a test can arrange at
// all, and the property under test is about what the *tracker* asks for rather than about Redis.

// flakySharedHash is a SharedHash that can be told to fail, and that records what it was asked to
// write.
type flakySharedHash struct {
	mu sync.Mutex
	// fields is the state, keyed by key then field. Only what the tracker asserted, with no
	// deadlines: expiry is the script's job and is tested against a real Redis elsewhere.
	fields  map[string]map[string]string
	failing bool
	calls   int
}

func newFlakySharedHash() *flakySharedHash {
	return &flakySharedHash{fields: make(map[string]map[string]string)}
}

func (f *flakySharedHash) Apply(_ context.Context, key string, sets map[string]string, deletes []string) ([]SharedField, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.failing {
		return nil, errors.New("redis is unreachable")
	}
	held, ok := f.fields[key]
	if !ok {
		held = make(map[string]string)
		f.fields[key] = held
	}
	for _, field := range deletes {
		delete(held, field)
	}
	for field, value := range sets {
		held[field] = value
	}
	out := make([]SharedField, 0, len(held))
	for field, value := range held {
		node, member, _ := cutField(field)
		out = append(out, SharedField{Node: node, Member: member, Value: value})
	}
	return out, nil
}

func (f *flakySharedHash) Close() error { return nil }

func (f *flakySharedHash) fail(failing bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failing = failing
}

// holds reports whether one field survives under one key.
func (f *flakySharedHash) holds(key, field string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.fields[key][field]
	return ok
}

// held reports the value of one field, and whether it is there at all.
//
// holds answers the existence question, which is all a repair test needs. A field whose *value* is
// refreshed by later writes -- the avatar token -- needs the value too: "the field exists" passes
// against a stale token, which is precisely the bug the avatar tests are guarding.
func (f *flakySharedHash) held(key, field string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	value, ok := f.fields[key][field]
	return value, ok
}

// cutField splits a field the way RedisCluster.Apply does, so the fake and the real one hand the
// tracker the same shape.
func cutField(field string) (node, member string, ok bool) {
	for i := 0; i+len(fieldSeparator) <= len(field); i++ {
		if field[i:i+len(fieldSeparator)] == fieldSeparator {
			return field[:i], field[i+len(fieldSeparator):], true
		}
	}
	return field, "", false
}

// A shared write lost to a Redis blip is put back by the next heartbeat, without the connection
// that made it reconnecting.
func TestTheHeartbeatRestoresAWriteThatFailed(t *testing.T) {
	shared := newFlakySharedHash()
	cluster := NewCluster(ClusterConfig{NodeID: "node-a", Shared: shared})
	tracker := NewPresenceTracker()
	tracker.shareVia(cluster)

	// The first connection for this user arrives while Redis is unreachable. The local count still
	// advances, and the caller is told to announce -- so the *event* is right and only the shared
	// state is missing.
	shared.fail(true)
	if !tracker.AddOnline("u-1") {
		t.Fatal("a first connection during an outage was not announced online")
	}
	tracker.AddRelayViewer("s-1", PresenceViewer{UserID: "u-1", Name: "One"})
	if shared.holds(onlineKey("u-1"), nodeField("node-a")) {
		t.Fatal("the fake accepted a write while it was failing")
	}

	// A second connection is not a transition, so nothing retries here. This is the state the
	// review named: without a self-healing heartbeat, the node is invisible from now on.
	shared.fail(false)
	if tracker.AddOnline("u-1") {
		t.Fatal("a second connection was announced online")
	}
	if shared.holds(onlineKey("u-1"), nodeField("node-a")) {
		t.Fatal("a non-transition wrote to the shared set, which would make every tab a round trip")
	}

	// The heartbeat asserts what this node holds, and the hole closes.
	cluster.assert(context.Background(), tracker.sharedState())
	if !shared.holds(onlineKey("u-1"), nodeField("node-a")) {
		t.Fatal("the heartbeat did not restore this node's online membership")
	}
	if !shared.holds(sessionKey("s-1"), relayViewerField("node-a", "u-1")) {
		t.Fatal("the heartbeat did not restore this node's session viewer")
	}
}

// The heartbeat asserts the daemon-local snapshot too, so a node that lost that write does not go
// on reporting an empty unverified list to every other node.
func TestTheHeartbeatRestoresADaemonSnapshot(t *testing.T) {
	shared := newFlakySharedHash()
	cluster := NewCluster(ClusterConfig{NodeID: "node-a", Shared: shared})
	tracker := NewPresenceTracker()
	tracker.shareVia(cluster)

	shared.fail(true)
	tracker.SetLocalViewers("s-1", []PresenceViewer{{UserID: "u-local", Name: "Local"}})
	shared.fail(false)

	cluster.assert(context.Background(), tracker.sharedState())
	if !shared.holds(sessionKey("s-1"), localViewerField("node-a")) {
		t.Fatal("the heartbeat did not restore this node's daemon snapshot")
	}
}

func TestHeartbeatUsesCurrentPresenceWhenApplying(t *testing.T) {
	shared := newFlakySharedHash()
	cluster := NewCluster(ClusterConfig{NodeID: "node-a", Shared: shared})
	tracker := NewPresenceTracker()
	tracker.shareVia(cluster)
	tracker.AddOnline("u-1")

	subjects := tracker.sharedState()
	tracker.RemoveOnline("u-1")
	cluster.assert(context.Background(), subjects)

	if shared.holds(onlineKey("u-1"), nodeField("node-a")) {
		t.Fatal("the heartbeat asserted a user who had already disconnected")
	}
}

// One subject's local transition and its shared write happen in one order or the other, never
// interleaved.
//
// The race an independent review found: a departure decrements to zero, releases the tracker mutex
// and is descheduled; an arrival increments to one and writes this node's field; the departure then
// wakes and deletes it. The node holds a live connection and is absent from the shared set. This
// hammers the two against each other and asserts the invariant that must hold at rest -- if this
// node's count is non-zero, its field is there.
func TestATransitionAndItsSharedWriteAreNotInterleaved(t *testing.T) {
	shared := newFlakySharedHash()
	// A shared handle that is slow enough to lose the race reliably if the lock were missing: the
	// window is exactly the time between releasing the tracker mutex and finishing the write.
	slow := &slowSharedHash{inner: shared, delay: time.Millisecond}
	cluster := NewCluster(ClusterConfig{NodeID: "node-a", Shared: slow})
	tracker := NewPresenceTracker()
	tracker.shareVia(cluster)

	for range 50 {
		// One tab already here, and therefore one field already written: the dangerous interleaving
		// is a *last* departure racing a *first* arrival, and with the counter at zero the departure
		// is a no-op that touches nothing.
		tracker.AddOnline("u-1")

		var wg sync.WaitGroup
		wg.Add(2)
		// That tab leaves while another arrives. Whichever wins, the pair must end consistent.
		go func() {
			defer wg.Done()
			tracker.RemoveOnline("u-1")
		}()
		go func() {
			defer wg.Done()
			tracker.AddOnline("u-1")
		}()
		wg.Wait()

		tracker.mu.Lock()
		count := tracker.online["u-1"]
		tracker.mu.Unlock()
		held := shared.holds(onlineKey("u-1"), nodeField("node-a"))
		if count > 0 && !held {
			t.Fatalf("this node holds %d connections for u-1 and is absent from the shared set", count)
		}
		if count == 0 && held {
			t.Fatal("this node holds no connection for u-1 and is still in the shared set")
		}
		// Leave the counter at zero for the next iteration whichever order won.
		for {
			tracker.mu.Lock()
			remaining := tracker.online["u-1"]
			tracker.mu.Unlock()
			if remaining == 0 {
				break
			}
			tracker.RemoveOnline("u-1")
		}
	}
}

// slowSharedHash widens the window between a local transition and its shared write.
type slowSharedHash struct {
	inner *flakySharedHash
	delay time.Duration
}

func (s *slowSharedHash) Apply(ctx context.Context, key string, sets map[string]string, deletes []string) ([]SharedField, error) {
	time.Sleep(s.delay)
	return s.inner.Apply(ctx, key, sets, deletes)
}

func (s *slowSharedHash) Close() error { return nil }
