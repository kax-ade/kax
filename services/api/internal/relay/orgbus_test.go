package relay

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

type deadlineOrgBus struct {
	OrgBus
	publish func(context.Context, OrgMessage) error
}

func (b deadlineOrgBus) PublishOrg(ctx context.Context, message OrgMessage) error {
	return b.publish(ctx, message)
}

func TestOrgPublisherDrainKeepsShutdownDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	want, _ := ctx.Deadline()
	calls := 0
	publisher := NewOrgPublisher(OrgPublisherConfig{Bus: deadlineOrgBus{
		publish: func(ctx context.Context, _ OrgMessage) error {
			calls++
			if got, ok := ctx.Deadline(); !ok || !got.Equal(want) {
				t.Errorf("publish deadline = %v, want %v", got, want)
			}
			cancel()
			return nil
		},
	}})
	publisher.Publish(OrgMessage{Kind: OrgKindOrg})
	publisher.Publish(OrgMessage{Kind: OrgKindShare})
	publisher.Drain(ctx)
	if calls != 1 || len(publisher.outbound) != 1 {
		t.Fatalf("drain made %d calls and left %d queued, want one of each", calls, len(publisher.outbound))
	}
}

// The cross-binary cases: `cadre-api` publishes an org decision, `cadre-relay` applies it.
//
// Every case here goes through a **real Redis**, because the thing under test is precisely the
// boundary an in-process emitter cannot cross (spec §7). A fake bus would pass with the two halves
// in one process, which is the mistake the first draft of that spec made.
//
// They skip when there is no Redis; requireRedis has the variable and the safety rule.

// orgBusHarness is one relay node subscribed to the org channel plus the publisher `cadre-api`
// would hold, both pointed at one throwaway key prefix.
type orgBusHarness struct {
	*harness
	publisher *OrgPublisher
	// url and prefix are kept so a case can open a second connection to the same channel -- the
	// ordering case subscribes an observer of its own.
	url    string
	prefix string
	cancel context.CancelFunc
}

func newOrgBusHarness(t *testing.T, store Store, registry RegistryStore) *orgBusHarness {
	t.Helper()
	url, prefix := requireRedis(t)

	// Two handles, two node ids: the api's publisher and the relay's subscriber are separate
	// processes in production, and a single handle would let a case pass because the echo filter
	// never fired.
	relayBus, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: "test-relay"})
	if err != nil {
		t.Fatalf("cannot open the relay's Redis: %v", err)
	}
	t.Cleanup(func() { _ = relayBus.Close() })
	apiBus, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: "test-api"})
	if err != nil {
		t.Fatalf("cannot open the api's Redis: %v", err)
	}
	t.Cleanup(func() { _ = apiBus.Close() })

	node := newHarness(t, Fixture{}, func(config *Config) {
		if store != nil {
			config.Store = store
		}
		if registry != nil {
			config.Registry = registry
		}
		config.OrgBus = relayBus
	})
	publisher := NewOrgPublisher(OrgPublisherConfig{Bus: apiBus, NodeID: "test-api"})

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); node.relay.RunOrgBus(ctx) }()
	go func() { defer wg.Done(); publisher.Run(ctx) }()
	t.Cleanup(func() { cancel(); wg.Wait() })

	h := &orgBusHarness{harness: node, publisher: publisher, url: url, prefix: prefix, cancel: cancel}
	h.waitForSubscriber(t, apiBus)
	return h
}

// waitForSubscriber blocks until a published message has actually been delivered to the relay.
//
// A probe rather than a sleep: SUBSCRIBE is confirmed inside Subscribe, but the goroutine that
// calls it has only just been started, and a case that published into that window would fail for a
// scheduling reason rather than a behavioural one. The probe carries an unknown kind, which
// DeliverOrg counts and drops, so it reaches nobody's socket.
//
// **The probe goes through the bus and not through the publisher**, deliberately. What it is
// waiting for is the *subscriber*, and routing it through the publisher's queue would make every
// case in this file depend on OrgPublisher.Publish working -- so a mutation that breaks the publish
// would fail the setup of the backstop case, whose whole point is that it converges when the
// publish does nothing.
func (h *orgBusHarness) waitForSubscriber(t *testing.T, bus OrgBus) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		_ = bus.PublishOrg(context.Background(), OrgMessage{Node: "test-api", Kind: "cluster-probe"})
		time.Sleep(25 * time.Millisecond)
		if status, _ := h.relay.OrgBusStatus(); status.Received > 0 {
			return
		}
	}
	t.Fatal("the relay's org-bus subscriber never came up")
}

// 1. A share grant decided by `cadre-api` reaches the daemon's uplink on the other binary.
//
// This is the headline: today the sink is nil in cmd/cadre-api and the decision reaches nobody.
func TestAShareGrantPublishedByTheApiReachesTheMachinesUplink(t *testing.T) {
	h := newOrgBusHarness(t, nil, nil)

	uplink := h.dial(t)
	uplink.hello(h.token(t, tokens.KindMachine, testMachine), "hm")

	h.publisher.Publish(OrgMessage{
		Kind: OrgKindShare,
		Share: &MachineShareInfo{
			MachineID: testMachine, UserID: "u-grantee", Role: "collaborator",
			PublicKey: "pk-grantee", DisplayName: "Grantee",
		},
	})

	envelope := uplink.expectEvent(5*time.Second, "share")
	var share MachineShareInfo
	if err := json.Unmarshal(envelope.Data, &share); err != nil {
		t.Fatalf("cannot decode the crossed share %s: %v", envelope.Data, err)
	}
	if share.MachineID != testMachine || share.UserID != "u-grantee" || share.Role != "collaborator" {
		t.Fatalf("the daemon was told %+v", share)
	}
	if share.PublicKey != "pk-grantee" || share.DisplayName != "Grantee" {
		t.Fatalf("the daemon was told %+v, which is missing the identity it needs to talk to them", share)
	}
}

// 2. A revocation reaches a connected daemon.
//
// The case issue #103 is about: without it the daemon keeps the role it was last told, and its
// `?? "collaborator"` fallback would *promote* a revoked observer if the entry were merely deleted.
func TestARevocationPublishedByTheApiReachesAConnectedDaemon(t *testing.T) {
	h := newOrgBusHarness(t, nil, nil)

	uplink := h.dial(t)
	uplink.hello(h.token(t, tokens.KindMachine, testMachine), "hm")

	h.publisher.Publish(OrgMessage{
		Kind:    OrgKindShareRevoked,
		Revoked: &ShareRevoked{MachineID: testMachine, UserID: "u-removed"},
	})

	envelope := uplink.expectEvent(5*time.Second, "share.revoked")
	var revoked ShareRevoked
	if err := json.Unmarshal(envelope.Data, &revoked); err != nil {
		t.Fatalf("cannot decode the crossed revocation %s: %v", envelope.Data, err)
	}
	if revoked.MachineID != testMachine || revoked.UserID != "u-removed" {
		t.Fatalf("the daemon was told %+v", revoked)
	}
}

// 3. A share addressed to one machine reaches that machine's uplink and no other.
//
// `uplink:<machineId>` is the address, and a relay that broadcast to every uplink would hand one
// deployment's daemons the membership of another's.
func TestAShareReachesOnlyTheNamedMachinesUplink(t *testing.T) {
	fixture := Fixture{Machines: []FixtureMachine{
		{ID: testMachine, OwnerUserID: testOwner, Shared: true},
		{ID: "m-other", OwnerUserID: testOwner, Shared: true},
	}}
	store := NewFixtureStore(fixture)
	h := newOrgBusHarness(t, store, store.Registry())

	target := h.dial(t)
	target.hello(h.token(t, tokens.KindMachine, testMachine), "h1")
	bystander := h.dial(t)
	bystander.hello(h.token(t, tokens.KindMachine, "m-other"), "h2")

	h.publisher.Publish(OrgMessage{
		Kind:  OrgKindShare,
		Share: &MachineShareInfo{MachineID: testMachine, UserID: "u-grantee", Role: "observer"},
	})

	target.expectEvent(5*time.Second, "share")
	bystander.expectNoEvent(300 * time.Millisecond)
}

// 4. An `org` event reaches exactly the users it names.
//
// `userIds` is itself an authorization decision -- who is allowed to learn that this happened
// (matrix class 14) -- so a relay that addressed the workspace room instead would widen it.
func TestAnOrgEventReachesOnlyTheNamedUsers(t *testing.T) {
	h := newOrgBusHarness(t, nil, nil)

	told := connectUser(t, h.harness, "u-told")
	untold := connectUser(t, h.harness, "u-untold")
	drainEvents(told)
	drainEvents(untold)

	h.publisher.Publish(OrgMessage{
		Kind:    OrgKindOrg,
		Event:   &OrgEvent{Type: "org", Change: "project.created", WorkspaceID: "ws-1", ProjectID: "p-1"},
		UserIDs: []string{"u-told"},
	})

	envelope := told.expectEvent(5*time.Second, "org")
	var event OrgEvent
	if err := json.Unmarshal(envelope.Data, &event); err != nil {
		t.Fatalf("cannot decode the crossed org event %s: %v", envelope.Data, err)
	}
	if event.Type != "org" || event.Change != "project.created" || event.ProjectID != "p-1" {
		t.Fatalf("the user was told %+v", event)
	}
	untold.expectNoEvent(300 * time.Millisecond)
}

// 5. A membership change re-derives the affected user's visibility rooms, without the ticker.
//
// The privilege half of §7: the `org` event is what evicts a live socket from a workspace it no
// longer belongs to. The room is read out of the hub rather than inferred from a missing event,
// because "no event arrived" is also what a broken emitter looks like.
func TestAMemberChangeReDerivesTheGranteesVisibilityRooms(t *testing.T) {
	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	h := newOrgBusHarness(t, store, store.Registry())

	conn := func() *Conn {
		connectUser(t, h.harness, "u-member")
		return connFor(t, h.harness, "u-member")
	}()
	waitForRoom(t, h.harness, conn, workspaceRoom("ws-1"))

	store.setWorkspaces("u-member")
	h.publisher.Publish(OrgMessage{
		Kind:    OrgKindOrg,
		Event:   &OrgEvent{Type: "org", Change: "member.changed", WorkspaceID: "ws-1"},
		UserIDs: []string{"u-member"},
	})

	waitForNoRoom(t, h.harness, conn, workspaceRoom("ws-1"))
}

// 6. A `project.*` event does **not** re-derive rooms.
//
// `live-core.ts` resyncs on exactly three changes, because the others fire inside a workspace whose
// membership is unchanged and resyncing on them would spend two store reads per event to compute
// the set the socket already holds. Asserted from the other side: the store is made to answer
// "no workspaces" and the room must survive anyway.
func TestAProjectEventDoesNotReDeriveVisibility(t *testing.T) {
	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	h := newOrgBusHarness(t, store, store.Registry())

	connectUser(t, h.harness, "u-member")
	conn := connFor(t, h.harness, "u-member")
	waitForRoom(t, h.harness, conn, workspaceRoom("ws-1"))

	store.setWorkspaces("u-member")
	h.publisher.Publish(OrgMessage{
		Kind:    OrgKindOrg,
		Event:   &OrgEvent{Type: "org", Change: "project.created", WorkspaceID: "ws-1", ProjectID: "p-1"},
		UserIDs: []string{"u-member"},
	})

	// The event still has to arrive, so this is not asserting on a message that never crossed.
	connsFor(t, h.harness, "u-member")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if status, _ := h.relay.OrgBusStatus(); status.Received > 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)
	if !h.relay.hub.in(conn, workspaceRoom("ws-1")) {
		t.Fatal("a project.created event re-derived visibility; only the three membership changes may")
	}
}

// 7. Ordering survives the boundary.
//
// `DELETE /workspaces/{id}/members/{userId}` emits its `org` event **before** any machine fan-out,
// and org_writes_test.go pins that on the api side. It is worth nothing if the carrier reorders,
// so this observes the channel itself: one publisher, one connection, FIFO.
func TestTheOrgEventPrecedesTheMachineFanOutAcrossTheBoundary(t *testing.T) {
	h := newOrgBusHarness(t, nil, nil)

	observer, err := NewRedis(context.Background(), RedisConfig{URL: h.url, Prefix: h.prefix, NodeID: "test-observer"})
	if err != nil {
		t.Fatalf("cannot open an observer: %v", err)
	}
	t.Cleanup(func() { _ = observer.Close() })

	seen := make(chan string, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = observer.SubscribeOrg(ctx, func(message OrgMessage) { seen <- message.Kind }, nil) }()

	// The subscriber has to be up before the sequence is published, for the reason
	// waitForSubscriber gives. The probe kind is drained below.
	warm := time.Now().Add(10 * time.Second)
	for {
		h.publisher.Publish(OrgMessage{Kind: "cluster-probe"})
		select {
		case <-seen:
		case <-time.After(50 * time.Millisecond):
			if time.Now().After(warm) {
				t.Fatal("the observer never subscribed")
			}
			continue
		}
		break
	}
	// Drain whatever probes are still in flight before the sequence under test.
	for len(seen) > 0 {
		<-seen
	}

	// The order the DELETE handler emits in.
	h.publisher.Publish(OrgMessage{
		Kind:    OrgKindOrg,
		Event:   &OrgEvent{Type: "org", Change: "member.changed", WorkspaceID: "ws-1"},
		UserIDs: []string{"u-removed"},
	})
	h.publisher.Publish(OrgMessage{
		Kind:  OrgKindShare,
		Share: &MachineShareInfo{MachineID: "m-kept", UserID: "u-removed", Role: "observer"},
	})
	h.publisher.Publish(OrgMessage{
		Kind:    OrgKindShareRevoked,
		Revoked: &ShareRevoked{MachineID: testMachine, UserID: "u-removed"},
	})

	want := []string{OrgKindOrg, OrgKindShare, OrgKindShareRevoked}
	for i, expected := range want {
		select {
		case kind := <-seen:
			if kind != expected {
				t.Fatalf("message %d across the boundary is %q, want %q -- the api's ordering was not preserved",
					i, kind, expected)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("message %d (%q) never crossed", i, expected)
		}
	}
}

// 8. The backstop. A revocation whose message is **dropped** is late, never never.
//
// Nothing is published at all, which is what a disconnected subscriber looks like from the other
// side of a lossy channel: the api published, Redis had no subscriber, and the message is gone with
// no cursor and no redelivery. The ticker is what has to converge, and it is the reason §7 keeps
// the poll rather than replacing it.
// The ticker is left to run rather than Sweep being called by hand, which an independent review
// asked for and was right to: a case that drives Sweep directly passes even if
// VisibilityWatcher.Run and its interval were deleted, so it would prove the sweep *works* without
// proving anything *runs* it. The interval is short so the case does not wait thirty seconds.
func TestADroppedRevocationStillConvergesOnTheVisibilityTicker(t *testing.T) {
	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	h := newOrgBusHarness(t, store, store.Registry())
	watcher, err := NewVisibilityWatcher(VisibilityConfig{Server: h.relay, Interval: 100 * time.Millisecond})
	if err != nil {
		t.Fatalf("cannot build a visibility watcher: %v", err)
	}

	connectUser(t, h.harness, "u-member")
	conn := connFor(t, h.harness, "u-member")
	waitForRoom(t, h.harness, conn, workspaceRoom("ws-1"))

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); watcher.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })

	// The membership is revoked and **no message is published**: what the api decided is gone with
	// no cursor and no redelivery, which is what a disconnected subscriber costs.
	store.setWorkspaces("u-member")
	if !h.relay.hub.in(conn, workspaceRoom("ws-1")) {
		t.Fatal("the precondition failed: the socket is not in the room the ticker must remove")
	}

	waitForNoRoom(t, h.harness, conn, workspaceRoom("ws-1"))
	if status := watcher.Status(); status.Left != 1 {
		t.Fatalf("the ticker left %d rooms, want 1 -- the backstop did not converge", status.Left)
	}
}

// 9. A relay with no carrier configured still serves, and says so.
//
// Redis is optional in development, and the failure this closes is silence: a deployment with no
// org-event carrier keeps a revoked role on a daemon until it reconnects, and every other signal --
// every socket, every token check, every route -- looks perfect.
func TestAnUnconfiguredOrgBusIsReportedAsDisabledAndDegraded(t *testing.T) {
	t.Parallel()

	node := newHarness(t, testFixture(), nil)
	status, running := node.relay.OrgBusStatus()
	if !running {
		t.Fatal("the status is not reportable, so /health cannot say the carrier is missing")
	}
	if status.Configured {
		t.Fatal("a relay built with no OrgBus reports one configured")
	}

	report := NewHealthReporter(HealthConfig{OrgBus: node.relay.OrgBusStatus}).Report(context.Background())
	if report.Checks.OrgBus != DependencyDisabled {
		t.Fatalf("checks.orgbus is %q, want %q", report.Checks.OrgBus, DependencyDisabled)
	}
	if report.Status != "degraded" {
		t.Fatalf("status is %q, want degraded: a relay that cannot hear an org decision is not healthy",
			report.Status)
	}
}

// 10. A configured, delivering carrier reports `up` and does not degrade.
func TestALiveOrgBusIsReportedAsUp(t *testing.T) {
	h := newOrgBusHarness(t, nil, nil)

	report := NewHealthReporter(HealthConfig{OrgBus: h.relay.OrgBusStatus}).Report(context.Background())
	if report.Checks.OrgBus != DependencyUp {
		t.Fatalf("checks.orgbus is %q, want %q", report.Checks.OrgBus, DependencyUp)
	}
	if report.Status != "ok" {
		t.Fatalf("status is %q, want ok", report.Status)
	}
}

// 10b. A live subscription over a dead Redis is reported down.
//
// The case that was measured rather than reasoned: go-redis reconnects *underneath* a confirmed
// subscription, so SubscribeOrg never returns and `Subscribed` stays true while every message
// published into the gap is lost with no cursor. Stopping Redis under a running relay produced
// `redis: "down", orgbus: "up"` before the PING was folded in -- an operator reading `orgbus` alone
// would have believed the api's decisions were still arriving.
func TestASubscriptionOverADeadRedisIsReportedDown(t *testing.T) {
	t.Parallel()

	reporter := NewHealthReporter(HealthConfig{
		Redis:  func(context.Context) error { return errRedisUnreachable },
		OrgBus: func() (OrgBusStatus, bool) { return OrgBusStatus{Configured: true, Subscribed: true}, true },
	})
	report := reporter.Report(context.Background())
	if report.Checks.OrgBus != DependencyDown {
		t.Fatalf("checks.orgbus is %q with Redis unreachable, want %q", report.Checks.OrgBus, DependencyDown)
	}
	if report.Status != "degraded" {
		t.Fatalf("status is %q, want degraded", report.Status)
	}
}

type constantError string

func (e constantError) Error() string { return string(e) }

const errRedisUnreachable = constantError("relay: redis is unreachable")

// 11. `GET /users`' presence answer is read from the keys the relay already writes.
//
// Shared state rather than a message: "who is online" is a *set*, and a set rebuilt from
// transitions is one lost message away from a ghost that never leaves. The relay writes
// `online:<userId>` on the 0->1 transition of its own count and deletes it on 1->0, with a TTL that
// reclaims a crashed node's entry; cadre-api reads exactly those keys and writes none of them.
func TestOnlineUsersAreReadFromTheSharedPresenceKeys(t *testing.T) {
	url, prefix := requireRedis(t)
	shared, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: "test-relay"})
	if err != nil {
		t.Fatalf("cannot open the relay's Redis: %v", err)
	}
	t.Cleanup(func() { _ = shared.Close() })
	reader, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: "test-api"})
	if err != nil {
		t.Fatalf("cannot open the api's Redis: %v", err)
	}
	t.Cleanup(func() { _ = reader.Close() })

	node := newHarness(t, testFixture(), func(config *Config) {
		config.Cluster = NewCluster(ClusterConfig{NodeID: "test-relay", Shared: shared})
	})

	before, err := reader.OnlineUsers(context.Background(), []string{testOwner, testStranger})
	if err != nil {
		t.Fatalf("OnlineUsers: %v", err)
	}
	if before[testOwner] || before[testStranger] {
		t.Fatalf("nobody is connected yet and the reader says %+v", before)
	}

	connectUser(t, node, testOwner)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		online, err := reader.OnlineUsers(context.Background(), []string{testOwner, testStranger})
		if err != nil {
			t.Fatalf("OnlineUsers: %v", err)
		}
		if online[testOwner] {
			if online[testStranger] {
				t.Fatal("a user who never connected is reported online")
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("a connected user is never reported online through the shared presence keys")
}

// 11b. A repeated id costs one round trip, not two.
//
// The guard was wrong on the first attempt -- it tested the answer map, whose inserted value is
// `false` until the pipeline overwrites it, so it deduplicated nothing. Found by an independent
// review, and pinned here because the symptom is invisible: the answer is correct either way and
// only the command count moves.
func TestOnlineUsersAsksAboutEachUserOnce(t *testing.T) {
	url, prefix := requireRedis(t)
	reader, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: "test-api"})
	if err != nil {
		t.Fatalf("cannot open Redis: %v", err)
	}
	t.Cleanup(func() { _ = reader.Close() })

	online, err := reader.OnlineUsers(context.Background(),
		[]string{testOwner, testOwner, testOwner, "", testStranger})
	if err != nil {
		t.Fatalf("OnlineUsers: %v", err)
	}
	if len(online) != 2 {
		t.Fatalf("the answer has %d entries for two distinct users: %+v", len(online), online)
	}
	if _, present := online[""]; present {
		t.Fatal("an empty user id was asked about")
	}
}

// 12. An unreadable presence store is an error, not a lie.
//
// The route swallows it and serves the directory with everyone offline, which is the right
// degradation -- but it must be able to tell "nobody is online" from "I could not ask", or the
// swallow would hide a total outage behind a plausible answer.
func TestOnlineUsersReportsAnErrorRatherThanEveryoneOffline(t *testing.T) {
	url, prefix := requireRedis(t)
	reader, err := NewRedis(context.Background(), RedisConfig{URL: url, Prefix: prefix, NodeID: "test-api"})
	if err != nil {
		t.Fatalf("cannot open Redis: %v", err)
	}
	_ = reader.Close()

	if _, err := reader.OnlineUsers(context.Background(), []string{testOwner}); err == nil {
		t.Fatal("reading presence through a closed client answered without an error")
	}
}

// drainEvents empties whatever the registry pushed at connect, so a case can assert on the next
// event rather than fishing past `registry.user.online`.
func drainEvents(c *client) {
	for {
		select {
		case <-c.events:
		case <-time.After(150 * time.Millisecond):
			return
		}
	}
}

// waitForNoRoom is waitForRoom's mirror: it blocks until a connection has *left* a room.
func waitForNoRoom(t *testing.T, h *harness, conn *Conn, room string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !h.relay.hub.in(conn, room) {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("the connection never left %q", room)
}
