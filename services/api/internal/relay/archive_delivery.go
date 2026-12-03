package relay

import (
	"context"
	"net/url"
	"strings"
	"time"
)

const archiveUplinkPrefix = "archive-uplink:"

type archiveDelivery struct {
	machineID   string
	workspaceID string
	payload     []byte
}

func (s *Server) emitArchiveEvent(ctx context.Context, machineID, workspaceID, name string, data any) {
	payload := event(name, data)
	s.enqueueArchiveEvent(context.WithoutCancel(ctx), archiveDelivery{machineID, workspaceID, payload})
	// Every receiving node checks the workspace before queueing the event for its own uplink.
	address := archiveUplinkPrefix + url.PathEscape(machineID) + "/" + url.PathEscape(workspaceID)
	s.cluster.publish(payload, []string{address})
}

func (s *Server) queueArchiveEvent(address string, payload []byte) {
	machine, workspace, ok := strings.Cut(strings.TrimPrefix(address, archiveUplinkPrefix), "/")
	if !ok {
		return
	}
	machineID, machineErr := url.PathUnescape(machine)
	workspaceID, workspaceErr := url.PathUnescape(workspace)
	if machineErr != nil || workspaceErr != nil || machineID == "" || workspaceID == "" {
		return
	}
	if len(s.hub.membersIn(uplinkRoom(machineID))) == 0 {
		return
	}
	select {
	case s.archiveEvents <- archiveDelivery{machineID, workspaceID, payload}:
	default:
		s.log.Warn("relay: archive event delivery queue is full", "machine", machineID)
	}
}

func (s *Server) runArchiveDeliveries(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case delivery := <-s.archiveEvents:
			s.enqueueArchiveEvent(ctx, delivery)
		}
	}
}

func (s *Server) enqueueArchiveEvent(ctx context.Context, delivery archiveDelivery) {
	room := uplinkRoom(delivery.machineID)
	if len(s.hub.membersIn(room)) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := s.registry.WithMachineWorkspace(ctx, delivery.machineID, delivery.workspaceID, func() {
		s.hub.emit(delivery.payload, room)
	}); err != nil {
		s.log.Warn("relay: could not authorize archive event delivery", "machine", delivery.machineID, "error", err)
	}
}
