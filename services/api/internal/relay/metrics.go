package relay

import (
	"sync/atomic"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
)

// The relay's own series (#749). Package-level because they count process-wide traffic, which is
// what /metrics reports; per-Server values (sockets, rooms) are gauge functions registered by
// cmd/cadre-relay over the one Server it runs, so a test that builds several Servers does not have
// them fight over one counter.
var (
	metricFrames = observe.Default.Counter("cadre_relay_messages_total",
		"WebSocket messages after the handshake, by direction (in = read from a peer, out = written to one).",
		"direction")
	metricBytes = observe.Default.Counter("cadre_relay_message_bytes_total",
		"WebSocket message payload bytes after the handshake, by direction.", "direction")
	metricTurnCredentials = observe.Default.Counter("cadre_relay_turn_credentials_issued_total",
		"TURN credentials minted by GET /ice-servers.")
	metricVisibilitySweep = observe.Default.Histogram("cadre_relay_visibility_sweep_seconds",
		"Duration of one visibility sweep: the relay's dominant steady-state database cost.",
		[]float64{0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30})
	metricRoomRequests = observe.Default.Counter("cadre_relay_room_requests_total",
		"Room requests from user sockets, by request type and outcome.", "type", "outcome")
	metricCloses = observe.Default.Counter("cadre_relay_socket_closes_total",
		"Closed relay sockets, by the close code the relay sent or the peer's (peer_<code>).", "code")
	metricSocketRefusals = observe.Default.Counter("cadre_relay_socket_refusals_total",
		"WebSocket upgrades refused by the connection cap, by the bound that refused them.", "bound")
)

// socketStages is how many sockets a Server holds, by the stage they are at. Pending is a socket
// that has connected but not yet completed `hello`; the other two are admitted principals. Kept
// apart from the connection cap's own counts (sockets.go), which are per client address and exist
// to refuse, where these exist to report.
type socketStages struct {
	pending atomic.Int64
	user    atomic.Int64
	machine atomic.Int64
}

// SocketSamples reports the open sockets by principal kind, for `cadre_relay_sockets`.
func (s *Server) SocketSamples() []observe.Sample {
	return []observe.Sample{
		{Labels: []string{"pending"}, Value: float64(s.stages.pending.Load())},
		{Labels: []string{"user"}, Value: float64(s.stages.user.Load())},
		{Labels: []string{"machine"}, Value: float64(s.stages.machine.Load())},
	}
}

// RoomCount is how many rooms have at least one member on this node, for `cadre_relay_rooms`.
func (s *Server) RoomCount() float64 {
	s.hub.mu.Lock()
	defer s.hub.mu.Unlock()
	return float64(len(s.hub.rooms))
}

// TargetedWithNoRecipient exposes the counter fanoutTargeted keeps, for
// `cadre_relay_targeted_undelivered_total`.
func (s *Server) TargetedWithNoRecipient() float64 {
	return float64(s.targetedWithNoRecipient.Load())
}

// RegisterMetrics exports this Server's gauges on the default registry. Called once by main.
func (s *Server) RegisterMetrics() {
	observe.Default.GaugeVecFunc("cadre_relay_sockets", "Open relay WebSockets, by principal kind (pending = before hello).",
		[]string{"principal_kind"}, s.SocketSamples)
	observe.Default.GaugeFunc("cadre_relay_rooms", "Rooms with at least one member on this node.", s.RoomCount)
	observe.Default.CounterVecFunc("cadre_relay_targeted_undelivered_total",
		"Targeted payloads that found no recipient on this node.", nil,
		func() []observe.Sample { return []observe.Sample{{Value: s.TargetedWithNoRecipient()}} })
}
