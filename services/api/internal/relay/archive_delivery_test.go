package relay

import (
	"bytes"
	"log/slog"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

func TestArchiveFanoutChecksTheReceivingMachinesWorkspace(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_uplink_delivery")
	dbtest.SeedWorkspace(t, dsn, "ws-2", "Destination")
	registry := newPostgresRegistryStore(store.writer)
	source := &Server{
		registry: registry, hub: NewHub(), log: slog.New(slog.DiscardHandler),
		cluster: NewCluster(ClusterConfig{NodeID: "source", Bus: &memoryBus{}}),
	}
	receiver := &Server{
		registry: registry, hub: NewHub(), log: source.log, cluster: &Cluster{},
		archiveEvents: make(chan archiveDelivery, 1),
	}
	sourceUplink := &Conn{rooms: make(map[string]struct{}), out: make(chan []byte, 1)}
	receiverUplink := &Conn{rooms: make(map[string]struct{}), out: make(chan []byte, 1)}
	source.hub.join(sourceUplink, uplinkRoom("m-1"))
	receiver.hub.join(receiverUplink, uplinkRoom("m-1"))
	rotation := sessionRotateKeyEvent{
		Type: "session.rotate-key", SessionID: "s-1", ArchiveID: "archive-1", NewKeyID: 1,
	}
	want := event("session.rotate-key", rotation)

	publish := func(workspaceID string) FanoutMessage {
		t.Helper()
		source.emitArchiveEvent(ctx, "m-1", workspaceID, "session.rotate-key", rotation)
		select {
		case message := <-source.cluster.outbound:
			return message
		default:
			t.Fatal("archive event was not queued for other nodes")
			return FanoutMessage{}
		}
	}
	checkDelivered := func(writer *Conn) {
		t.Helper()
		select {
		case payload := <-writer.out:
			if !bytes.Equal(payload, want) {
				t.Fatalf("queued event = %s, want %s", payload, want)
			}
		default:
			t.Fatal("archive event was not queued for the machine")
		}
	}

	deliver := func(message FanoutMessage) {
		t.Helper()
		receiver.deliverFanout(message)
		select {
		case delivery := <-receiver.archiveEvents:
			receiver.enqueueArchiveEvent(ctx, delivery)
		default:
			t.Fatal("archive event was not queued on the receiving node")
		}
	}

	deliver(publish("ws-1"))
	checkDelivered(sourceUplink)
	checkDelivered(receiverUplink)

	queued := publish("ws-1")
	checkDelivered(sourceUplink)
	dbtest.MoveMachineToWorkspace(t, dsn, "m-1", "ws-2")
	deliver(queued)
	if len(receiverUplink.out) != 0 {
		t.Fatal("delayed archive event was queued after the machine moved")
	}
	publish("ws-1")
	if len(sourceUplink.out) != 0 {
		t.Fatal("archive event was queued locally after the machine moved")
	}
}
