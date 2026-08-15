package relay

import (
	"context"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/lifecycle"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

// Revocation across two nodes, and the point of this file is what is **not** in it.
//
// There is no Redis here at all. Two relay processes, one Postgres, and a principal connected to
// each: both sockets are dropped, each by its own node's watcher, with no message passing between
// them of any kind. That is the argument cluster.go makes, executed -- enforcement crosses by both
// nodes reading the same durable, authoritative state, not by one node telling the other.
//
// Had this been built as a broadcast, this test would need a bus and would be measuring whether a
// pub/sub message happened to arrive. It does not need one, so it is not testing that, and a node
// that was down when the bump committed enforces it on its next poll -- which the second case here
// is exactly the shape of.
//
// Skips with no DATABASE_URL, and writes only to a throwaway `cadre_api_test_*` database. See
// internal/dbtest.

// twoNodeRevocation is two independent relays over one lifecycle database.
type twoNodeRevocation struct {
	nodes    []*harness
	watchers []*RevocationWatcher
	database *db.DB
	store    *lifecycle.Store
	ctx      context.Context
}

func newTwoNodeRevocation(t *testing.T, name string, count int) *twoNodeRevocation {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: revocationSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	store := lifecycle.NewStore(revocationSchema)
	floor := auth.NewLifecycleFloor(store, database.Reader)
	// One lattice, as two nodes of a deployment have.
	lattice := NewFixtureStore(testFixture())

	cluster := &twoNodeRevocation{database: database, store: store, ctx: ctx}
	for range count {
		node := newHarnessWithFloor(t, testFixture(), floor, func(config *Config) {
			config.Store = lattice
			config.Registry = lattice.Registry()
		})
		watcher, err := NewRevocationWatcher(RevocationConfig{
			Server: node.relay, Store: store, Reader: database.Reader,
		})
		if err != nil {
			t.Fatalf("NewRevocationWatcher: %v", err)
		}
		// Primed before anything connects, exactly as cmd/cadre-relay primes before it listens.
		if err := watcher.Prime(ctx); err != nil {
			t.Fatalf("Prime: %v", err)
		}
		cluster.nodes = append(cluster.nodes, node)
		cluster.watchers = append(cluster.watchers, watcher)
	}
	return cluster
}

// bump raises a principal's epoch exactly as `cadre-api` does: the counter and the outbox event in
// one transaction.
func (c *twoNodeRevocation) bump(t *testing.T, kind lifecycle.Kind, id string, reason lifecycle.Reason) {
	t.Helper()
	tx, err := c.database.Writer.BeginTx(c.ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := c.store.BumpEpoch(c.ctx, tx, lifecycle.Subject{Kind: kind, ID: id}, reason, lifecycle.Detail{}); err != nil {
		t.Fatalf("BumpEpoch: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
}

// pollUntilDropped polls one node's watcher until it drops something, or the settle timeout passes.
//
// A poll loop rather than a sleep, because lifecycle.Store.Read withholds an event until the
// cluster-wide commit watermark passes it -- see revocationSettleTimeout for why that bound is
// generous.
func pollUntilDropped(t *testing.T, watcher *RevocationWatcher, ctx context.Context) int {
	t.Helper()
	deadline := time.Now().Add(revocationSettleTimeout)
	total := 0
	for time.Now().Before(deadline) {
		dropped, err := watcher.Poll(ctx)
		if err != nil {
			t.Fatalf("Poll: %v", err)
		}
		total += dropped
		if total > 0 {
			return total
		}
		time.Sleep(100 * time.Millisecond)
	}
	return total
}

// 5. A principal revoked while connected loses the socket on **every** node it is connected to,
// each node acting on its own.
func TestARevocationDropsTheSocketOnEveryNodeIndependently(t *testing.T) {
	cluster := newTwoNodeRevocation(t, "relay_twonode_revocation", 2)
	nodeA, nodeB := cluster.nodes[0], cluster.nodes[1]

	onA := nodeA.dial(t)
	onA.hello(nodeA.tokenAt(t, tokens.KindUser, testOwner, 0), "h-a")
	onB := nodeB.dial(t)
	onB.hello(nodeB.tokenAt(t, tokens.KindUser, testOwner, 0), "h-b")

	cluster.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonShareRevoked)

	// Node B first, deliberately: the brief's case is a principal connected to B, and node B has
	// been told nothing by node A.
	if dropped := pollUntilDropped(t, cluster.watchers[1], cluster.ctx); dropped != 1 {
		t.Fatalf("node B's own watcher dropped %d connections, want 1", dropped)
	}
	revoked := onB.next(5 * time.Second)
	if revoked.Type != "revoked" {
		t.Fatalf("expected a revoked event on node B, got %+v", revoked)
	}
	if code := onB.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Fatalf("node B closed with %d, want %d", code, CloseRevoked)
	}

	// Node A's socket is still open at this point, and that is not a bug -- it is the honest
	// account of what has happened: node A has not polled yet. Nothing has told it to.
	onA.expectNothing(200 * time.Millisecond)

	if dropped := pollUntilDropped(t, cluster.watchers[0], cluster.ctx); dropped != 1 {
		t.Fatalf("node A's own watcher dropped %d connections, want 1", dropped)
	}
	if code := onA.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Fatalf("node A closed with %d, want %d", code, CloseRevoked)
	}
}

// A node that was **down** when the revocation committed enforces it anyway, which is the property
// a pub/sub broadcast could not have given at any price.
//
// The second node here is built after the bump, so it never saw the event: its watcher primes at
// the head of a stream that already contains it. The socket is refused at the handshake by the
// epoch floor -- a live read of `authorization_epoch` rather than a fold of the stream -- and the
// watcher's ignorance costs nothing.
func TestANodeThatMissedTheRevocationStillRefusesTheToken(t *testing.T) {
	cluster := newTwoNodeRevocation(t, "relay_twonode_revocation_late", 1)

	cluster.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonSuspended)
	// One poll, not a wait: whether the event has cleared the commit watermark yet is beside the
	// point, and either way there is no socket open for it to drop.
	if dropped, err := cluster.watchers[0].Poll(cluster.ctx); err != nil || dropped != 0 {
		t.Fatalf("the first node dropped %d connections when none were open (err=%v)", dropped, err)
	}

	// A second node joins the deployment after the fact, primed at the head of the outbox.
	late := newHarnessWithFloor(t, testFixture(), auth.NewLifecycleFloor(cluster.store, cluster.database.Reader), nil)
	watcher, err := NewRevocationWatcher(RevocationConfig{
		Server: late.relay, Store: cluster.store, Reader: cluster.database.Reader,
	})
	if err != nil {
		t.Fatalf("NewRevocationWatcher: %v", err)
	}
	if err := watcher.Prime(cluster.ctx); err != nil {
		t.Fatalf("Prime: %v", err)
	}

	refused := late.dial(t)
	refused.sendJSON("hello", "h", map[string]string{"token": late.tokenAt(t, tokens.KindUser, testOwner, 0)})
	if code := refused.closeCode(5 * time.Second); code != websocket.StatusCode(CloseUnauthorized) {
		t.Fatalf("the late node admitted a revoked principal, closing with %d, want %d",
			code, CloseUnauthorized)
	}
}
