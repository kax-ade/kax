package orgsink

import (
	"context"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/org"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/relay"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/server"
)

// recordingBus is an OrgBus that keeps what was published, in order.
//
// The ordering is the whole reason it records a slice rather than a set: the one rule these routes
// owe across the boundary is that `DELETE /workspaces/{id}/members/{userId}` emits its `org` event
// before any machine fan-out, and a sink that translated correctly but reordered would satisfy every
// field-by-field assertion.
type recordingBus struct {
	mu        sync.Mutex
	published []relay.OrgMessage
	err       error
}

func (b *recordingBus) PublishOrg(_ context.Context, message relay.OrgMessage) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.err != nil {
		return b.err
	}
	b.published = append(b.published, message)
	return nil
}

func (b *recordingBus) SubscribeOrg(ctx context.Context, _ func(relay.OrgMessage), ready func()) error {
	if ready != nil {
		ready()
	}
	<-ctx.Done()
	return nil
}

func (b *recordingBus) Close() error { return nil }

func (b *recordingBus) taken() []relay.OrgMessage {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]relay.OrgMessage(nil), b.published...)
}

// newSink wires a sink over a recording bus with its publisher goroutine running.
func newSink(t *testing.T) (*Sink, *recordingBus) {
	t.Helper()
	bus := &recordingBus{}
	publisher := relay.NewOrgPublisher(relay.OrgPublisherConfig{Bus: bus, NodeID: "test-api"})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); publisher.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	return New(publisher), bus
}

// waitFor blocks until the bus has seen `count` messages, so a case asserts on a settled queue
// rather than racing the publisher goroutine.
func waitFor(t *testing.T, bus *recordingBus, count int) []relay.OrgMessage {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if published := bus.taken(); len(published) >= count {
			return published
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("only %d of %d messages reached the carrier", len(bus.taken()), count)
	return nil
}

// The three decisions arrive intact. Field by field, because each field is load-bearing: the role
// is what a daemon's authorizer reads, and the public key is what makes it possible to talk to the
// grantee at all.
func TestTheThreeDecisionsCrossIntact(t *testing.T) {
	sink, bus := newSink(t)
	ctx := context.Background()

	sink.Org(ctx, server.OrgEvent{Change: "member.changed", WorkspaceID: "w1"}, []string{"u1", "u2"})
	sink.Share(ctx, server.MachineShare{
		MachineID: "m1", UserID: "u1", Role: "observer", PublicKey: "pk1",
		Devices:     []org.DeviceKey{{DeviceID: "d1", PublicKey: "pk1"}, {DeviceID: "d2", PublicKey: "pk2"}},
		DisplayName: "One",
	})
	sink.ShareRevoked(ctx, "m2", "u2")

	published := waitFor(t, bus, 3)

	orgMsg := published[0]
	if orgMsg.Kind != relay.OrgKindOrg || orgMsg.Event == nil {
		t.Fatalf("the first message is %+v, want an org event", orgMsg)
	}
	// `type` is part of the payload the client parses, and the api's OrgEvent does not carry it --
	// so the sink is what supplies it, and a client would silently reject the frame without it.
	if orgMsg.Event.Type != "org" {
		t.Errorf(`the org payload's type is %q, want "org"`, orgMsg.Event.Type)
	}
	if orgMsg.Event.Change != "member.changed" || orgMsg.Event.WorkspaceID != "w1" {
		t.Errorf("the org payload is %+v", orgMsg.Event)
	}
	if len(orgMsg.UserIDs) != 2 || orgMsg.UserIDs[0] != "u1" || orgMsg.UserIDs[1] != "u2" {
		t.Errorf("the audience is %v, want [u1 u2] -- who may learn this is itself a decision", orgMsg.UserIDs)
	}

	share := published[1]
	if share.Kind != relay.OrgKindShare || share.Share == nil {
		t.Fatalf("the second message is %+v, want a share", share)
	}
	// Every member, including the device set: a share that crossed with `devices` dropped would
	// leave a daemon sealing to the grantee's oldest device only, which is issue #180 restored by
	// the one hop that translates between the two packages' vocabularies.
	if !reflect.DeepEqual(*share.Share, relay.MachineShareInfo{
		MachineID: "m1", UserID: "u1", Role: "observer", PublicKey: "pk1",
		Devices:     []relay.DeviceKey{{DeviceID: "d1", PublicKey: "pk1"}, {DeviceID: "d2", PublicKey: "pk2"}},
		DisplayName: "One",
	}) {
		t.Errorf("the share payload is %+v", share.Share)
	}

	revoked := published[2]
	if revoked.Kind != relay.OrgKindShareRevoked || revoked.Revoked == nil {
		t.Fatalf("the third message is %+v, want a revocation", revoked)
	}
	if *revoked.Revoked != (relay.ShareRevoked{MachineID: "m2", UserID: "u2"}) {
		t.Errorf("the revocation payload is %+v", revoked.Revoked)
	}
}

// The ordering the DELETE handler owes survives the sink.
//
// org_writes_test.go pins the order the handler calls the sink in; this pins that the sink hands
// them to the carrier in the same order. Between them and
// TestTheOrgEventPrecedesTheMachineFanOutAcrossTheBoundary, the chain is covered end to end.
func TestTheSinkPreservesTheHandlersOrdering(t *testing.T) {
	sink, bus := newSink(t)
	ctx := context.Background()

	// The DELETE order: the org event, then the surviving shares, then the revocations.
	sink.Org(ctx, server.OrgEvent{Change: "member.changed", WorkspaceID: "w1"}, []string{"u1"})
	sink.Share(ctx, server.MachineShare{MachineID: "m-kept", UserID: "u1", Role: "observer"})
	sink.ShareRevoked(ctx, "m-lost", "u1")

	published := waitFor(t, bus, 3)
	want := []string{relay.OrgKindOrg, relay.OrgKindShare, relay.OrgKindShareRevoked}
	for i, kind := range want {
		if published[i].Kind != kind {
			t.Fatalf("message %d is %q, want %q", i, published[i].Kind, kind)
		}
	}
}

// A sink with no carrier drops rather than panicking or blocking.
//
// The development deployment with no Redis. It has to keep serving: the routes still answer, the
// mutations still commit, and what is lost is the notification -- which `/health` reports through
// `checks.orgbus`, so it is degraded rather than silent.
func TestASinkWithNoCarrierDropsAndSaysSoInItsStatus(t *testing.T) {
	sink := New(relay.NewOrgPublisher(relay.OrgPublisherConfig{}))
	sink.Org(context.Background(), server.OrgEvent{Change: "member.changed", WorkspaceID: "w1"}, []string{"u1"})
	sink.Share(context.Background(), server.MachineShare{MachineID: "m1", UserID: "u1"})
	sink.ShareRevoked(context.Background(), "m1", "u1")

	if health := sink.Health(); health.Configured {
		t.Fatal("a sink with no carrier reports one configured")
	}
}

// A nil publisher is a nil sink is a no-op, so cmd/cadre-api can wire one unconditionally.
func TestANilSinkIsSafeToCall(t *testing.T) {
	var sink *Sink
	sink.Org(context.Background(), server.OrgEvent{Change: "member.changed"}, []string{"u1"})
	sink.Share(context.Background(), server.MachineShare{MachineID: "m1"})
	sink.ShareRevoked(context.Background(), "m1", "u1")
	if health := sink.Health(); health.Configured || health.Failing {
		t.Fatalf("a nil sink reports %+v", health)
	}
}

// A carrier that refuses is reported failing, which is what turns a silent drop into a degraded
// health report.
func TestAFailingCarrierIsReportedFailing(t *testing.T) {
	bus := &recordingBus{err: errFailed}
	publisher := relay.NewOrgPublisher(relay.OrgPublisherConfig{Bus: bus, NodeID: "test-api"})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); publisher.Run(ctx) }()
	defer func() { cancel(); <-done }()

	sink := New(publisher)
	sink.ShareRevoked(context.Background(), "m1", "u1")

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if health := sink.Health(); health.Configured && health.Failing {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("a carrier that refused every publish reports %+v", sink.Health())
}

// The sink is what cadre-api actually wires, so the compiler is made to prove it fits both seams.
var (
	_ server.OrgEventSink = (*Sink)(nil)
	_ server.OnlineUsers  = (*relay.RedisCluster)(nil)
)

type constantError string

func (e constantError) Error() string { return string(e) }

const errFailed = constantError("the carrier refused")
