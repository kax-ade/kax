package relay

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Running more than one of these processes: what crosses between nodes, what deliberately does
// not, and why the difference is not a matter of taste.
//
// Until this file, every room, every presence count and the machine-liveness map lived in one
// process's memory. Two instances behind a load balancer therefore delivered nothing to each
// other's clients: a frame from an uplink on node A reached the room `session:<id>` *on node A*,
// and a client that happened to be balanced onto node B saw silence. Not degraded -- silent, with
// no error anywhere, which is the worst shape a distributed-systems bug can have.
//
// # The whole of the multi-node design, in one sentence each
//
//	  fan-out          | best-effort, over Redis pub/sub  | a missed event is corrected by the next one
//	  presence         | shared state in Redis, TTL'd     | a node that dies stops being counted
//	  machine liveness | shared state in Redis, TTL'd     | ditto
//	  revocation       | **not crossed**                  | every node runs its own durable watcher
//	  visibility       | **not crossed**                  | every node runs its own durable sweep
//	  the writer fence | **not crossed**                  | every node re-reads Postgres (fenceguard.go)
//
// One line was added later and it is the exception the rule below has to survive:
//
//	  org decisions    | best-effort, over Redis pub/sub  | the visibility sweep re-derives the same
//	                   | (from cadre-api, orgbus.go)      | answer from Postgres on a timer
//
// It crosses the *process* boundary rather than the node boundary, and it carries something that
// does gate delivery -- a workspace membership -- so it looks at first like exactly what the rule
// forbids. It is admitted because the second column is not a hope: the sweep is a durable,
// node-local loop over the authoritative table, so a lost message costs latency and nothing else.
// The test for whether a future addition may join that line is the same one: name the loop that
// would have reached the same state without the message, or use a different carrier.
//
// # Why pub/sub is right for fan-out and was rejected for revocation
//
// Earlier in this migration, Redis pub/sub was **deliberately refused** as the transport for
// revocation, and the reason is written out on RevocationWatcher: pub/sub is not durable. A node
// that was down, partitioned, or merely reconnecting its subscriber when the message went out
// misses it *permanently* -- there is no cursor, no redelivery and no acknowledgement -- and a
// principal whose unexpired token is still in hand would go on being served by that node until the
// token aged out. That is a security property decided by whether a TCP connection happened to be
// up, so revocation goes through a durable outbox with a commit-visibility watermark instead.
//
// Room fan-out is a different problem with a different failure. A missed `registry.session.upsert`
// is a session missing from a list until the next event about it, or until the client's next REST
// snapshot; a missed `frame` is a dropped datagram on a transport that is already lossy end to end
// (Conn drops a frame rather than blocking a slow peer, and always has). Nothing is *authorized* by
// receiving one. So the cost of a miss is staleness that converges, the cost of durability would be
// a queue per node with retention, ordering and back-pressure semantics, and pub/sub is the right
// tool **here** precisely because of the property that disqualified it **there**.
//
// The rule to carry away, since the next person will read "we use pub/sub" and reach for it again:
// *pub/sub may carry a fact whose loss is corrected by the next fact. It may never carry a decision
// whose loss leaves a socket serving traffic it is no longer entitled to.*
//
// # Which is why enforcement does not cross at all
//
// The tempting shape for the second category is to broadcast the enforcement -- "node A swept its
// revoked sockets, tell B to sweep its own". That is the downgrade the rule forbids, and this relay
// does not need it, because of how the three enforcement loops were already built:
//
//   - **Revocation.** Every node runs its own RevocationWatcher over `cadre-api`'s lifecycle outbox,
//     with its own cursor, and sweeps against `authorization_epoch` read live. The outbox is
//     durable and each node reads all of it: a node that was down catches up on the events it
//     missed, and one that never saw them still refuses the token at the next handshake because the
//     floor is a live read rather than a fold of the stream. A broadcast would add nothing a node's
//     own watcher does not already do, and would tempt a future reader into thinking the broadcast
//     is what makes revocation work.
//   - **Visibility.** Every node runs its own VisibilityWatcher, re-deriving each connected user's
//     `ws:` and `share:` rooms from Postgres on an interval. A membership removed by a REST route on
//     some third service is enforced on node B by node B's own sweep, on node B's own timer. Again
//     nothing to broadcast: the authority is a table both nodes read.
//   - **The writer fence.** This one *did* have a real cross-node hole, because `fenceOtherUplinks`
//     reached only the sockets in this process's `uplink:<id>` room -- so a daemon superseded by a
//     newer writer that landed on another node kept its uplink and kept writing. fenceguard.go
//     closes it the same durable way rather than over pub/sub: the fence is a row in
//     `public."MachineFence"`, so each node re-reads the row for the machines *it* holds uplinks for
//     and closes its own superseded writers. See that file for the argument in full.
//
// So: three enforcement paths, three node-local loops over authoritative Postgres state, zero
// broadcasts. Each is exactly as durable with two nodes as it was with one, and each survives a
// Redis outage completely -- which a pub/sub design would not.
//
// # Opt-in, and what "off" means
//
// With no Redis configured, Cluster is nil, every seam below short-circuits, and this relay is the
// single-node relay it was before this file existed: the same rooms, the same in-process presence,
// the same machine map, and not one extra allocation on the forwarding path. That is not a
// courtesy to tests -- it is how a single-node deployment should run, and it is why none of the
// pre-existing tests changed.

// FanoutMessage is one already-serialized relay payload and the rooms it is addressed to, on its
// way to the other nodes' hubs.
//
// The **rooms** cross, not the recipients. That is the property that keeps the authorization
// lattice from widening: node B delivers to whoever is in `ws:<id>` *on node B*, and a socket is in
// that room on node B only because node B's own handshake read the lattice and put it there, or
// because node B's own visibility sweep did. Node A never names a connection, never names a user,
// and cannot cause a delivery node B's own membership does not already justify. A compromised or
// buggy node can address a room -- it could already do that to its own sockets -- but it cannot
// invent an audience.
type FanoutMessage struct {
	// Node is the publisher, so a subscriber can drop its own echo. Redis pub/sub delivers to
	// every subscriber including the publisher's own connection, and re-emitting locally would
	// double every event on the originating node.
	Node string `json:"node"`
	// Rooms is the address. Empty means nothing is delivered, matching Hub.emit.
	Rooms []string `json:"rooms"`
	// Payload is the exact bytes Hub.emit would have written, serialized once by the publisher.
	// Carried as raw JSON rather than re-encoded, so the two nodes cannot disagree about what the
	// event said.
	Payload json.RawMessage `json:"payload"`
	// Machine, when set, scopes delivery into `session:` rooms to the connections that joined them
	// against this machine (Hub.emitScoped). Optional and additive: a node that predates it ignores
	// the member and delivers to the whole room, which is what every node did before.
	Machine string `json:"machine,omitempty"`
}

// Bus is the cross-node fan-out transport. One implementation (Redis pub/sub, redisbus.go); the
// interface exists so a test can drive two hubs through an in-process bus with no Redis at all,
// and so this file's argument is stated against a seam rather than against a client library.
type Bus interface {
	// Publish hands one message to the other nodes. Best-effort by contract: an error is a
	// dropped event, not a failed operation, and the caller logs rather than retries.
	Publish(ctx context.Context, message FanoutMessage) error
	// Subscribe delivers messages until ctx is done. Blocks. An implementation is responsible for
	// reconnecting; a gap across a reconnect is a gap in a best-effort stream, which is the
	// contract.
	Subscribe(ctx context.Context, deliver func(FanoutMessage)) error
	Close() error
}

// SharedHash is the cross-node *state* primitive: one hash per subject, one field per (node,
// member), every field carrying its own expiry.
//
// # One primitive, because three things need the same shape
//
// "Which nodes hold an uplink for this machine", "which nodes hold a socket for this user" and
// "which viewers is each node reporting for this session" are the same question. Giving them one
// primitive means one Lua script, one expiry policy and one place a bug can live.
//
// # The defects this shape makes unreachable
//
// `packages/relay/src/presence-redis.ts` is the TypeScript equivalent and its own comments name
// what is wrong with it. Both defects are properties of *counting in Redis*:
//
//  1. **A lost increment.** It does HGETALL, parses a `{name, count}`, adds one in Node, and HSETs
//     the result. Two nodes doing that concurrently produce a count of 1 where it should be 2, and
//     the viewer then disappears from the list on the first departure while somebody is still
//     watching. There is no count here at all: a node either holds a field or it does not, so the
//     only operations are set and delete, both idempotent, and there is nothing to lose. Counting
//     stays *inside one process* (PresenceTracker still counts a user's sockets under its own
//     mutex, which is a defect-free place to count), and Redis holds only the node-level
//     membership that process derives.
//  2. **~7 sequential round trips per join.** addRelayViewer alone is HGETALL, HSET, EXPIRE, then a
//     merged() that repeats HGETALL and adds a GET. Apply is **one** round trip: the script
//     mutates, expires, renews and returns the surviving state, so a caller that needs the merged
//     list already has it. And it is only issued on a *transition* -- a second tab of a user
//     already counted on this node touches Redis not at all.
//
// # Expiry, which the in-process tracker could not have
//
// Every field carries a deadline and Apply evicts lapsed ones. That is the crash guard: a node
// that dies holding an uplink stops renewing, and the next node to touch that key removes it, so
// the machine goes offline instead of being reported online forever. The key itself also carries a
// TTL, so a subject no node ever touches again disappears rather than leaking. presence.go's third
// stated cost of the in-process tracker -- "nothing expires ... a surviving node has no record to
// expire" -- is what this closes.
type SharedHash interface {
	// Apply sets and deletes fields on one key, evicts every lapsed field, renews this node's
	// surviving fields and the key's own TTL, and returns what is left.
	//
	// All of it atomically, in one round trip: a read-modify-write across two calls is the exact
	// defect named above.
	Apply(ctx context.Context, key string, sets map[string]string, deletes []string) ([]SharedField, error)
	Close() error
}

// SharedField is one surviving field: which node holds it, what it is about, and what it says.
type SharedField struct {
	// Node is the node that holds this field, parsed out of the field name.
	Node string
	// Member is the rest of the field name -- a user id, a marker, or empty for a bare
	// node-level membership.
	Member string
	// Value is whatever the holder stored: a display name, a JSON snapshot, or "".
	Value string
}

// ClusterConfig is what NewCluster needs. Bus and Shared may each be nil independently, which is
// what makes a test able to exercise fan-out with no shared state or the reverse.
type ClusterConfig struct {
	NodeID string
	Bus    Bus
	Shared SharedHash
	Logger *slog.Logger
	// PublishQueueDepth bounds the fan-out backlog. See Cluster.publish.
	PublishQueueDepth int
	// Heartbeat is how often this node renews its shared fields. Defaults to
	// DefaultClusterHeartbeat.
	Heartbeat time.Duration
}

// MinSharedTTL is the shortest TTL the shared hash will work with.
//
// The script's arithmetic is in milliseconds, so anything below one would round to zero and become
// "delete the key you just wrote". A second is far below any sensible deployment value and far
// above the rounding cliff; the tests that want a short TTL use hundreds of milliseconds and are
// clamped up to this, which is why they sleep past it rather than assuming their exact number.
const MinSharedTTL = time.Second

// SharedTTL is how long a shared field survives without a heartbeat.
//
// Ninety seconds, the same number `presence-redis.ts` chose, and for the same reason: it has to be
// comfortably longer than the heartbeat interval so an ordinary GC pause or a slow Redis does not
// evict a live node, and short enough that a crashed node's machines do not stay "online" for long
// enough to matter to a person looking at the UI.
const SharedTTL = 90 * time.Second

// DefaultClusterHeartbeat is how often a node re-asserts everything it holds. A third of SharedTTL,
// so two consecutive heartbeats may be lost without anything being evicted.
const DefaultClusterHeartbeat = 30 * time.Second

// assertPassBudget bounds one whole heartbeat pass, not one call within it. See Cluster.assert for
// the failure it prevents. Two thirds of the TTL: long enough that an ordinary pass never hits it,
// short enough that a pass which does is abandoned while there is still time for the next one to
// renew something.
const assertPassBudget = 2 * SharedTTL / 3

// DefaultPublishQueueDepth bounds how many fan-out messages may be waiting for the publisher
// goroutine.
//
// Bounded for the reason Conn's outbound queue is bounded, and dropped rather than blocked for the
// same reason: the goroutine calling publish is a *read loop* -- a machine's uplink forwarding a
// frame, or a client's socket -- and blocking it on a slow Redis would let one slow dependency stall
// a machine. A full queue means Redis is not keeping up, and the honest answer for a best-effort
// stream is to drop and say so in the metric, not to convert the outage into a stall.
const DefaultPublishQueueDepth = 1024

// publishTimeout bounds one PUBLISH. Short: this is the latency budget of a single event on a
// best-effort path, and a Redis that cannot answer in this time is one whose messages are not worth
// waiting for.
const publishTimeout = 2 * time.Second

// sharedTimeout bounds one Apply.
//
// Longer than publishTimeout because these calls are on the *connection* path -- a room join waits
// for one -- and the caller has no useful fallback except a wrong answer. Still short compared to
// the store reads the same handler already makes.
const sharedTimeout = 3 * time.Second

// Cluster is this node's half of a multi-node relay: an id, a publisher, a subscriber and the
// shared-state handle. Nil for a single-node relay, and every method below is nil-safe so callers
// do not branch.
type Cluster struct {
	nodeID string
	bus    Bus
	shared SharedHash
	log    *slog.Logger

	heartbeat time.Duration

	outbound chan FanoutMessage
	// dropped counts fan-out messages the publisher could not accept. Reported at /health, because
	// a relay silently dropping cross-node events looks exactly like a quiet deployment.
	dropped   atomic.Uint64
	published atomic.Uint64
	received  atomic.Uint64
	failed    atomic.Uint64

	// subjectStripes serialise one shared key's local transition against its shared write. See
	// lockSubject.
	subjectStripes [subjectStripeCount]sync.Mutex

	closeOnce sync.Once
	done      chan struct{}
}

// NewCluster wires one node. A nil Bus disables fan-out and a nil SharedHash disables shared
// presence; both nil is a Cluster that does nothing, which is legal and is what a test that only
// wants a node id gets.
func NewCluster(config ClusterConfig) *Cluster {
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	depth := config.PublishQueueDepth
	if depth <= 0 {
		depth = DefaultPublishQueueDepth
	}
	beat := config.Heartbeat
	if beat <= 0 {
		beat = DefaultClusterHeartbeat
	}
	// Sanitised, not merely trimmed. The id is written into shared-hash field names and compared
	// against the ones the script reads back, so it must round-trip through fieldSeparator -- see
	// RedisCluster.NodeID, which applies the same function to the same value.
	nodeID := sanitiseNodeID(strings.TrimSpace(config.NodeID))
	if config.NodeID == "" {
		nodeID = NewNodeID()
	}
	// The node id is written into shared-hash fields by the SharedHash and compared against the
	// publisher of every fan-out message by the Bus, so a Cluster and its handles must agree about
	// it. Nothing in the type system enforces that -- Bus and SharedHash are interfaces, and adding
	// an id to either would put a cluster concern into a transport -- so it is checked against the
	// one implementation that has one, loudly, rather than left to be discovered as "events arrive
	// twice and machines go offline for no reason". Found by an independent review.
	if named, ok := config.Shared.(interface{ NodeID() string }); ok && named.NodeID() != nodeID {
		logger.Error("relay: the cluster and its shared-state handle disagree about this node's id; "+
			"this node will not recognise its own fields to renew them, and will deliver its own "+
			"published events back to itself. Build both from one value",
			"cluster", nodeID, "shared", named.NodeID())
	}
	return &Cluster{
		nodeID: nodeID, bus: config.Bus, shared: config.Shared, log: logger,
		heartbeat: beat,
		outbound:  make(chan FanoutMessage, depth),
		done:      make(chan struct{}),
	}
}

// NodeID is this node's id, and "" for a single-node relay.
func (c *Cluster) NodeID() string {
	if c == nil {
		return ""
	}
	return c.nodeID
}

// hasBus reports whether events cross to other nodes.
func (c *Cluster) hasBus() bool { return c != nil && c.bus != nil }

// hasShared reports whether presence and liveness are shared.
func (c *Cluster) hasShared() bool { return c != nil && c.shared != nil }

// publish queues one payload for the other nodes. Never blocks; see DefaultPublishQueueDepth.
func (c *Cluster) publish(payload []byte, rooms []string) {
	c.publishScoped(payload, rooms, "")
}

// publishScoped is publish with FanoutMessage.Machine set.
func (c *Cluster) publishScoped(payload []byte, rooms []string, machineID string) {
	if !c.hasBus() || len(payload) == 0 || len(rooms) == 0 {
		return
	}
	// The rooms are copied because callers build them from variadic slices they reuse, and the
	// message outlives this call by however long the publisher goroutine is behind.
	addressed := make([]string, len(rooms))
	copy(addressed, rooms)
	message := FanoutMessage{Node: c.nodeID, Rooms: addressed, Payload: json.RawMessage(payload), Machine: machineID}
	select {
	case c.outbound <- message:
	case <-c.done:
	default:
		if c.dropped.Add(1)%256 == 1 {
			// Sampled: a Redis that has stopped answering would otherwise write one line per
			// forwarded frame, which is how an incident becomes a disk-full incident.
			c.log.Warn("relay: the cross-node fan-out queue is full, so events are not reaching "+
				"other nodes; clients on another node will see stale registry state until the next "+
				"event or their next reconnect. Local delivery is unaffected",
				"node", c.nodeID, "dropped", c.dropped.Load())
		}
	}
}

// Run publishes queued messages and delivers subscribed ones until ctx is done. Blocks; start it in
// a goroutine. A nil Cluster, or one with no bus, returns immediately.
func (c *Cluster) Run(ctx context.Context, deliver func(FanoutMessage)) {
	if !c.hasBus() {
		return
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		c.publishLoop(ctx)
	}()
	go func() {
		defer wg.Done()
		// Subscribe reconnects internally; this loop is the outer guard for an implementation that
		// gives up, so a transient Redis failure at boot does not leave the node permanently deaf.
		for ctx.Err() == nil {
			if err := c.bus.Subscribe(ctx, deliver); err != nil && ctx.Err() == nil {
				c.log.Error("relay: the cross-node subscriber stopped; this node is no longer "+
					"receiving other nodes' events and will retry",
					"node", c.nodeID, "error", err)
				select {
				case <-ctx.Done():
				case <-time.After(time.Second):
				}
			}
		}
	}()
	wg.Wait()
}

func (c *Cluster) publishLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case message := <-c.outbound:
			publishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), publishTimeout)
			err := c.bus.Publish(publishCtx, message)
			cancel()
			if err != nil {
				if c.failed.Add(1)%256 == 1 {
					c.log.Warn("relay: could not publish a cross-node event; clients on other "+
						"nodes will not see it. Local delivery is unaffected",
						"node", c.nodeID, "rooms", message.Rooms, "error", err)
				}
				continue
			}
			c.published.Add(1)
		}
	}
}

// Close releases the bus and the shared handle. Idempotent.
func (c *Cluster) Close() error {
	if c == nil {
		return nil
	}
	var err error
	c.closeOnce.Do(func() {
		close(c.done)
		if c.bus != nil {
			err = c.bus.Close()
		}
		if c.shared != nil {
			if shutErr := c.shared.Close(); err == nil {
				err = shutErr
			}
		}
	})
	return err
}

// ClusterStatus is what an operator can learn without a Redis round trip. Diagnostics only.
type ClusterStatus struct {
	NodeID string
	// Fanout is true when events cross to other nodes.
	Fanout bool
	// Shared is true when presence and machine liveness are shared.
	Shared    bool
	Published uint64
	Received  uint64
	// Dropped is the queue-full count and Failed is the publish-error count. Two numbers rather
	// than one, because they name different problems: the first is Redis being slow, the second is
	// Redis being unreachable.
	Dropped uint64
	Failed  uint64
}

func (c *Cluster) Status() (ClusterStatus, bool) {
	if c == nil {
		return ClusterStatus{}, false
	}
	return ClusterStatus{
		NodeID: c.nodeID, Fanout: c.bus != nil, Shared: c.shared != nil,
		Published: c.published.Load(), Received: c.received.Load(),
		Dropped: c.dropped.Load(), Failed: c.failed.Load(),
	}, true
}

// subjectStripeCount is how many locks serialise a subject's local transition against its shared
// write. A power of two well above the number of transitions in flight at once on one node, for the
// reason announceStripeCount is.
const subjectStripeCount = 128

// lockSubject serialises everything that happens to one shared key **on this node**, and returns the
// unlock.
//
// # The race this closes, which an independent review found
//
// Every transition below is "mutate a counter under a Go mutex, release it, then tell Redis". Those
// are two steps, and for one subject they can interleave in the wrong order: a departure decrements
// to zero, releases the mutex, and is descheduled; an arrival increments to one and HSETs this
// node's field; the departure then wakes and HDELs it. The node now holds a live connection and is
// absent from the shared set, so another node reads the subject as gone -- a machine reported
// offline while its uplink is up, or a viewer dropped from the list while they are watching.
//
// Serialising per *subject* rather than per tracker is what makes it safe to hold this across the
// Redis round trip. Two different sessions, or two different users, never wait for each other; only
// the operations that would have raced do. The tracker's own mutex is still never held across I/O,
// and the lock order is always stripe -> tracker mutex, so there is no cycle.
//
// A nil Cluster returns a no-op: with no shared state there is no second step to order, and a
// single-node relay pays nothing for this.
func (c *Cluster) lockSubject(key string) func() {
	if !c.hasShared() {
		return func() {}
	}
	stripe := &c.subjectStripes[stripeOf(key)%subjectStripeCount]
	stripe.Lock()
	return stripe.Unlock
}

// tryLockSubject is for the heartbeat, which must not wait behind a transition longer than its
// pass budget. A skipped key is retried on the next heartbeat.
func (c *Cluster) tryLockSubject(key string) func() {
	if !c.hasShared() {
		return func() {}
	}
	stripe := &c.subjectStripes[stripeOf(key)%subjectStripeCount]
	if !stripe.TryLock() {
		return nil
	}
	return stripe.Unlock
}

// apply is the nil-safe, deadline-bounded wrapper around SharedHash.Apply.
//
// Returns ok=false when there is no shared state or the call failed, and every caller reads that as
// "answer from local state instead". Presence is not an authorization decision -- nothing is
// admitted or refused by it -- so falling back to this node's own view during a Redis outage
// degrades a viewer list rather than opening a hole, and is strictly better than failing the room
// join that asked.
func (c *Cluster) apply(key string, sets map[string]string, deletes []string) ([]SharedField, bool) {
	if !c.hasShared() {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), sharedTimeout)
	defer cancel()
	fields, err := c.shared.Apply(ctx, key, sets, deletes)
	if err != nil {
		c.log.Warn("relay: a shared presence update failed, so this node answered from its own "+
			"view; viewers and machine liveness held by other nodes are missing from that answer",
			"node", c.nodeID, "key", key, "error", err)
		return nil, false
	}
	return fields, true
}

// assert re-writes everything this node holds, one key at a time, and renews it in the same call.
//
// # Bounded as a whole, not only per call
//
// One round trip per key, and a *pass* budget over all of them. Without the pass budget a node
// holding many keys against a Redis that is answering slowly can spend far longer than the TTL on a
// single beat -- a thousand keys each taking the full sharedTimeout is most of an hour -- so the
// fields at the end of the pass expire while the pass that would have renewed them is still on the
// fields at the start. An independent review found that; the budget turns it into a truncated pass
// that says so, and the next beat starts again from a map whose iteration order Go randomises, so
// no subject is systematically last.
func (c *Cluster) assert(ctx context.Context, state map[string]func() map[string]string) {
	if !c.hasShared() {
		return
	}
	passCtx, cancelPass := context.WithTimeout(ctx, assertPassBudget)
	defer cancelPass()

	const assertConcurrency = 16
	sem := make(chan struct{}, assertConcurrency)
	var wg sync.WaitGroup
	var asserted atomic.Int64
	var timedOut atomic.Bool

	for key, readFields := range state {
		if ctx.Err() != nil {
			break
		}
		if passCtx.Err() != nil {
			timedOut.Store(true)
			break
		}
		select {
		case sem <- struct{}{}:
		case <-passCtx.Done():
			if ctx.Err() == nil {
				timedOut.Store(true)
			}
			goto done
		}
		wg.Add(1)
		go func(key string, readFields func() map[string]string) {
			defer wg.Done()
			defer func() { <-sem }()
			if ctx.Err() != nil {
				return
			}
			if passCtx.Err() != nil {
				timedOut.Store(true)
				return
			}
			unlock := c.tryLockSubject(key)
			if unlock == nil {
				return
			}
			err := func() error {
				defer unlock()
				fields := readFields()
				if len(fields) == 0 {
					return nil
				}
				callCtx, cancel := context.WithTimeout(passCtx, sharedTimeout)
				defer cancel()
				_, err := c.shared.Apply(callCtx, key, fields, nil)
				return err
			}()
			if err != nil && ctx.Err() == nil {
				if passCtx.Err() != nil {
					timedOut.Store(true)
					return
				}
				c.log.Warn("relay: could not re-assert a shared presence key; if this keeps failing for "+
					"longer than the TTL, other nodes will treat what this node holds as gone",
					"node", c.nodeID, "key", key, "ttl", SharedTTL, "error", err)
				return
			}
			asserted.Add(1)
		}(key, readFields)
	}
done:
	wg.Wait()
	if timedOut.Load() && ctx.Err() == nil {
		c.log.Warn("relay: the shared-presence heartbeat ran out of time before it had "+
			"re-asserted everything this node holds; some of it may be treated as gone by other "+
			"nodes until a later beat reaches it",
			"node", c.nodeID, "asserted", asserted.Load(), "held", len(state), "budget", assertPassBudget)
	}
}

// What is still wrong with two nodes, stated rather than discovered
//
// None of these is a hole in the lattice; each is a way a client's *view* can be behind or a way a
// dependency's failure shows through. They are here so the next person inherits a list instead of a
// surprise.
//
//  1. **A client that connects after the fact learns nothing.** `registry.machine.online` is an
//     event, not a snapshot: a client joining node B while a machine's uplink has been up on node A
//     for an hour is told nothing about it and depends on its REST snapshot, exactly as it does on
//     one node. What is fixed here is the *transition*, which is what was silently lost before.
//  2. **The advertisement is per node.** `MachineAdvertisement` -- what a daemon said it can run --
//     is held only by the node that received the `hello`. That node is also the only node that
//     emits events about the machine, so no event is emitted with a missing advertisement; but a
//     future feature that wanted to answer "what can machine M run" from any node would have to
//     share it.
//  3. **A daemon-local viewer snapshot outlives its node by up to the TTL.** If the node holding a
//     machine's uplink dies, the `l` field it wrote stays in the session hash until it lapses, so
//     for up to SharedTTL other nodes report unverified viewers that a dead daemon connection
//     reported. Bounded, self-correcting, and strictly better than the alternative before this
//     change, which was reporting nothing at all.
//  4. **Expiry reclaims state but announces nothing.** When a node dies its fields lapse and the
//     next node to touch that key removes them, so the shared state becomes right. No
//     `registry.machine.offline` or `registry.user.offline` is emitted for it, because nothing
//     *watches* for an expiry: a surviving node has no reason to look at a key for a machine it
//     never held, and finding one would mean scanning a key space this relay deliberately never
//     scans. A client therefore keeps showing a crashed node's machine online until its next REST
//     snapshot. Named by an independent review; the honest fix is a REST snapshot that reads the
//     shared set, which belongs with the REST surface rather than here.
//  5. **A failed departure degrades to this node's own answer.** Every shared call falls back to
//     local state, and for a *departure* that means a node whose Redis is unreachable announces
//     `offline` and sends `viewer.left` on its own last connection, even though another node may
//     still hold one. It is the same degradation as everywhere else in this file -- a node that
//     cannot reach Redis behaves as a single-node relay -- and it is the direction that
//     self-corrects: a wrong `offline` is fixed by the next event or snapshot, while a swallowed
//     one leaves a ghost for the life of the process. The specific cost is that a person watching
//     from another node can have their turn released by their own departing tab during an outage.
//  6. **Fan-out is best-effort and its failure is only visible in aggregate.** A dropped message is
//     counted (ClusterStatus.Dropped / .Failed) and sampled into the log, and nothing tells you
//     *which* event was lost. That is inherent to the choice; the mitigation is that no decision
//     rides on it.
//  7. **The heartbeat is one round trip per key.** A node holding a thousand sessions issues a
//     thousand small calls every 30 seconds. assertPassBudget stops a slow pass from outliving the
//     TTL it is meant to defend, and a truncated pass says so in the log -- but the real answer is
//     a pipeline, and this has not been measured under that load.
//  8. **Two nodes' clocks decide expiry together.** Each Apply passes its own `now`, so a node with
//     a badly skewed clock can evict a live node's field early or renew its own late. NTP-level
//     skew is far inside SharedTTL; minutes of skew is not, and would show as machines flapping
//     offline.

// NewNodeID mints an id for this process.
//
// Hostname plus randomness, in that order, because both halves earn their place: the hostname makes
// a log line and a `HGETALL` legible to an operator, and the random suffix is what keeps two
// processes on one host -- a rolling restart's overlap, or two containers in one pod -- from
// sharing a node identity. Sharing one would be a real bug rather than a cosmetic one: node
// membership is what decides "is this machine still online anywhere", so two processes writing the
// same field would let the first to disconnect declare the second's uplink gone.
func NewNodeID() string {
	var suffix [6]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		// Unreachable in practice; a time-based fallback is still unique enough for a field name,
		// and refusing to start over it would be worse.
		return "node-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "node"
	}
	return sanitiseNodeID(host) + "-" + hex.EncodeToString(suffix[:])
}

// sanitiseNodeID strips what would make a field name ambiguous.
//
// The field separator above all: a node id containing it would split into the wrong halves when a
// field is parsed back, so a hostile or merely unusual hostname cannot forge another node's
// membership. Everything outside a conservative set is replaced rather than rejected, because the
// alternative is a relay that refuses to start on a host whose name has a dot in an unexpected
// place.
func sanitiseNodeID(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	out := b.String()
	if len(out) > 64 {
		out = out[:64]
	}
	if out == "" {
		return "node"
	}
	return out
}
