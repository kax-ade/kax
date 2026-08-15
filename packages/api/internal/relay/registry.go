package relay

import (
	"context"
	"sync"
	"time"
)

// The registry: what a machine tells the relay about itself, and who is told about it.
//
// A port of `packages/relay/src/live-core.ts`'s uplink half. The three things that make it a port
// rather than a re-derivation, because a plausible reimplementation would get each of them wrong:
//
//  1. **Every registry event is addressed.** `broadcast` takes rooms and an empty list emits
//     nothing at all. That is the fail-closed direction: an event whose subject has no derivable
//     audience is dropped rather than widened. See registry_rooms.go for the defect this replaces.
//  2. **The audience for a removal is resolved *before* the row goes.**
//     `registry.session.removed` carries only a session id, so its address comes from the machine;
//     resolving it after the delete would leave a removal unannounced with nothing to retry from.
//  3. **A fenced uplink's hello is dropped whole.** Not "the fence is recorded and the hello is
//     applied anyway" -- a superseded writer must not repopulate the registry, because the sessions
//     it is describing are the ones the *other* host is now running.

// machineRegistry is the per-process view of which machines have a live uplink and what they said
// they can run.
//
// Per process, and that is the same bound rooms already have: a machine whose uplink landed on
// another node is not in this map, so this node reports it offline. One node, or a pinned client
// and machine -- see the package doc's cross-node entry.
type machineRegistry struct {
	mu sync.Mutex
	// uplinks counts live uplink connections per machine. A count, not a flag: a daemon
	// reconnecting overlaps its old connection with its new one, and a flag would report the
	// machine offline when the old one finally closed.
	uplinks map[string]int
	// advertised is machineId -> what its last hello said. Kept after the uplink goes, exactly as
	// the TypeScript map is: nothing clears it on disconnect there either, so a client listing
	// machines still learns what an offline machine *could* run.
	advertised map[string]MachineAdvertisement
}

func newMachineRegistry() *machineRegistry {
	return &machineRegistry{uplinks: make(map[string]int), advertised: make(map[string]MachineAdvertisement)}
}

// connect records an uplink and reports whether this is the machine's first.
func (m *machineRegistry) connect(machineID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.uplinks[machineID]++
	return m.uplinks[machineID] == 1
}

// disconnect drops an uplink and reports whether it was the machine's last.
func (m *machineRegistry) disconnect(machineID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	current := m.uplinks[machineID]
	if current <= 1 {
		delete(m.uplinks, machineID)
		return current == 1
	}
	m.uplinks[machineID] = current - 1
	return false
}

func (m *machineRegistry) advertise(machineID string, advertisement MachineAdvertisement) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.advertised[machineID] = advertisement
}

func (m *machineRegistry) advertisement(machineID string) MachineAdvertisement {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.advertised[machineID]
}

// broadcast is the single choke point for every registry event, and it has an address.
//
// An empty room list emits nothing. Callers get their rooms from machineRooms / userPresenceRooms /
// machineRoomsUnknown, which decompose EffectiveRole's machine-scope layers rather than restating
// them.
func (s *Server) broadcast(rooms []string, payload any) {
	if len(rooms) == 0 {
		return
	}
	s.hub.emit(event("registry", payload), rooms...)
}

// broadcastForMachine addresses an event by machine id when the machine row is not already in hand.
//
// One primary-key read per session event, deliberately uncached: a cache keyed by machine id would
// have to be invalidated whenever a machine is moved between workspaces, and a stale entry there is
// a delivery to a workspace that no longer owns the machine -- a privacy bug traded for a lookup
// Postgres answers from an index.
func (s *Server) broadcastForMachine(ctx context.Context, machineID string, payload any) {
	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.log.Debug("relay: a registry event has no derivable audience and was dropped",
			"machine", machineID, "error", err)
		s.broadcast(machineRoomsUnknown(machineID), payload)
		return
	}
	s.broadcast(machineRooms(machine), payload)
}

// emitPresence sends a session's merged viewer list to the session's room and to its machine.
func (s *Server) emitPresence(sessionID, machineID string) {
	s.hub.emit(
		event("presence", presenceEvent{Type: "presence", SessionID: sessionID, Viewers: s.presence.ListViewers(sessionID)}),
		"session:"+sessionID, "uplink:"+machineID,
	)
}

// notifyViewerLeft tells the owning machine that a relay viewer is gone. See relayViewerLeft for
// why the merged presence list is not enough.
func (s *Server) notifyViewerLeft(machineID, sessionID, userID string) {
	s.hub.emit(
		event("viewer.left", relayViewerLeft{
			Type: "relay.viewer.left", MachineID: machineID, SessionID: sessionID, UserID: userID,
		}),
		"uplink:"+machineID,
	)
}

// retireRelayViewer drops one connection's hold on a session and tells the machine **only when this
// viewer's last connection for it has gone**.
//
// The distinction is the whole point. Relay presence counts per socket, but the daemon knows this
// viewer by one connection id per *user* (`relay:<machineId>:<userId>`), so a per-socket departure
// would retire the daemon's attachment -- and release the turn it was holding -- while another tab
// of the same person is still watching.
func (s *Server) retireRelayViewer(sessionID, userID, machineID string) {
	s.presence.RemoveRelayViewer(sessionID, userID)
	if machineID == "" {
		return
	}
	if !s.presence.StillWatching(sessionID, userID) {
		s.notifyViewerLeft(machineID, sessionID, userID)
	}
	s.emitPresence(sessionID, machineID)
}

// upsertSession writes one session and announces it.
//
// A session whose `machineId` is not the uplink's own is dropped in silence -- the same check
// `onMachineFrame` makes, and for the same reason: an enrolled machine must not be able to write
// rows into another machine's registry.
func (s *Server) upsertSession(ctx context.Context, machineID string, session RegistrySession) {
	if session.MachineID != machineID {
		return
	}
	if err := s.registry.UpsertSession(ctx, session); err != nil {
		s.log.Warn("relay: could not write a session; it will not be announced",
			"machine", machineID, "session", session.SessionID, "error", err)
		return
	}
	// A session is visible to exactly whoever its machine is visible to: this relay has no
	// session-layer grant (see EffectiveRole's layer-1 note), so there is nothing narrower to say.
	s.broadcastForMachine(ctx, machineID, registrySessionUpsert{Type: "registry.session.upsert", Session: session})
}

// removeSession deletes one session and announces it.
func (s *Server) removeSession(ctx context.Context, machineID, sessionID string) {
	sessions, err := s.registry.ListSessions(ctx, machineID)
	if err != nil {
		s.log.Warn("relay: could not read a machine's sessions, so a removal was not applied",
			"machine", machineID, "session", sessionID, "error", err)
		return
	}
	found := false
	for _, candidate := range sessions {
		if candidate.SessionID == sessionID && candidate.MachineID == machineID {
			found = true
			break
		}
	}
	if !found {
		return
	}

	// The audience is resolved *before* the delete. `registry.session.removed` carries only a
	// session id, so its address comes from the machine -- and a lookup that failed after the row
	// was gone would leave the removal unannounced with nothing left to retry from.
	rooms := machineRoomsUnknown(machineID)
	if machine, err := s.store.FindMachine(ctx, machineID); err == nil {
		rooms = machineRooms(machine)
	}
	if err := s.registry.RemoveSession(ctx, sessionID); err != nil {
		s.log.Warn("relay: could not remove a session; it will not be announced",
			"machine", machineID, "session", sessionID, "error", err)
		return
	}
	s.broadcast(rooms, registrySessionRemoved{Type: "registry.session.removed", SessionID: sessionID})
}

// announceMachineOnline emits `registry.machine.online` for one machine.
func (s *Server) announceMachineOnline(ctx context.Context, machineID string) {
	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.log.Debug("relay: a machine came online with no readable identity row, so nobody was told",
			"machine", machineID, "error", err)
		return
	}
	s.broadcast(machineRooms(machine), registryMachineOnline{
		Type:    "registry.machine.online",
		Machine: toMachineInfo(machine, s.machines.advertisement(machineID), true),
	})
}

// fenceOtherUplinks hands the terminal `machine.fenced` reason to every *other* uplink for this
// machine id and closes them.
//
// Emitted before the close so the daemon can log it and stop retrying; Conn.closeWith drains the
// queue before the close frame, which is what makes "before" mean anything. Returns how many live
// uplinks were fenced -- a non-zero count is the duplicate-identity signature, since a plain daemon
// restart has no second live uplink.
func (s *Server) fenceOtherUplinks(machineID, keepConnectionID string, fenced machineFencedEvent) int {
	payload := event("fenced", fenced)
	count := 0
	for _, other := range s.hub.membersIn("uplink:" + machineID) {
		if other.id == keepConnectionID || other.closing() {
			continue
		}
		if !other.claimTerminal() {
			continue
		}
		count++
		other.send(payload)
		// In its own goroutine, like the revocation sweep's: closeWith waits for the queue to
		// drain, and a peer that is not reading must not park the goroutine that is serving the
		// *winning* uplink's hello.
		go other.closeWith(int(CloseRevoked), "identity-fenced")
	}
	return count
}

// onUplink handles one `uplink` message from a machine principal (§4.2).
func (s *Server) onUplink(ctx context.Context, conn *Conn, state *machineState, data []byte) {
	machineID := conn.principal.ID
	message, err := DecodeUplinkMessage(data)
	if err != nil {
		// Dropped, and *said*. `frame` and `signal` are fire-and-forget and drop in silence, but an
		// uplink message that fails to parse is a registry that silently does not populate, which
		// is indistinguishable on every client from an idle machine.
		s.log.Info("relay: dropping an unparseable uplink message", "machine", machineID)
		return
	}

	switch message.Kind {
	case UplinkHelloKind:
		s.onUplinkHello(ctx, conn, message)
	case UplinkSessionUpsertKind:
		s.upsertSession(ctx, machineID, message.Session)
	case UplinkSessionRemovedKind:
		s.removeSession(ctx, machineID, message.SessionID)
	case UplinkPresenceKind:
		session, err := s.store.FindSession(ctx, message.SessionID)
		if err != nil || session.MachineID != machineID {
			return
		}
		state.trackPresence(message.SessionID)
		s.presence.SetLocalViewers(message.SessionID, message.Viewers)
		s.emitPresence(message.SessionID, machineID)
	case UplinkKeyGrantKind:
		// Fail closed and say so, rather than acknowledging a write this service does not make.
		// `KeyGrant` is not in the registry half of §10.1's split, so a grant accepted here would
		// be a second writer on a table this relay does not own -- and a grant *dropped* silently
		// leaves a grantee unable to decrypt an archive with nothing anywhere to say why.
		s.log.Warn("relay: refusing an uplink key grant; the archive control plane is not served "+
			"by this relay, so the grant was not stored and the grantee was not told",
			"machine", machineID)
	}
}

// onUplinkHello is F1's claim, the capability advertisement, and the session seed -- in that order,
// because the first can cancel the other two.
func (s *Server) onUplinkHello(ctx context.Context, conn *Conn, message UplinkMessage) {
	machineID := conn.principal.ID

	// The lease claim. This connection authenticated with the machine keypair, which is why raising
	// the high-water mark is only ever allowed here.
	if message.FenceEpoch != nil && message.WriterID != nil {
		now := time.Now()
		claim, err := s.registry.ClaimMachineFence(ctx, FenceClaimInput{
			MachineID: machineID, FenceEpoch: *message.FenceEpoch, WriterID: *message.WriterID, Now: now,
		})
		if err != nil {
			// Includes SQLSTATE 40001: another uplink for this identity committed a claim in the
			// same instant. The hello is dropped whole rather than applied without a decided
			// lease -- applying it is exactly the duplicate-writer state the fence exists to
			// prevent -- and the daemon's reconnect presents the claim again.
			s.log.Warn("relay: a fence claim did not settle, so the hello was dropped",
				"machine", machineID, "error", err)
			return
		}
		if claim != nil && claim.Outcome == FenceFenced {
			// A newer writer holds this identity. Drop the hello whole -- a superseded writer must
			// not repopulate the registry either -- and close this uplink with the terminal reason.
			fenced := machineFencedEvent{
				Type: "machine.fenced", MachineID: machineID, Reason: "identity-fenced",
				FenceEpoch: claim.Fence.FenceEpoch,
			}
			if conn.claimTerminal() {
				conn.send(event("fenced", fenced))
				go conn.closeWith(int(CloseRevoked), "identity-fenced")
			}
			s.log.Warn("relay: identity-fenced: closing an uplink that claimed a superseded lease. "+
				"This machine's state dir appears to be running on more than one host",
				"machine", machineID, "claimed", *message.FenceEpoch,
				"holds", claim.Fence.FenceEpoch, "conflicts", claim.Fence.ConflictCount)
			return
		}
		if claim != nil && claim.Outcome == FenceClaimed && claim.SupersededWriterID != nil {
			fenced := machineFencedEvent{
				Type: "machine.fenced", MachineID: machineID, Reason: "identity-fenced",
				FenceEpoch: claim.Fence.FenceEpoch,
			}
			if count := s.fenceOtherUplinks(machineID, conn.id, fenced); count > 0 {
				// Two uplinks live at once under different writer ids: a restart cannot produce
				// this, so it is worth recording for the operator.
				updated, err := s.registry.RecordMachineFenceConflict(ctx, machineID, now)
				conflicts := -1
				if err == nil && updated != nil {
					conflicts = updated.ConflictCount
				}
				s.log.Warn("relay: identity-fenced: one machine identity had more than one live "+
					"uplink; the newer epoch took the lease and the older writer was disconnected",
					"machine", machineID, "fenced", count, "epoch", *message.FenceEpoch,
					"conflicts", conflicts)
			}
		}
	}

	// Both halves of the advertisement, and `adapters` only when the hello carried it. Writing
	// `[]` in its place would turn "this daemon predates mode advertisement" into "this daemon can
	// run nothing" for every client on the far side of the relay.
	s.machines.advertise(machineID, MachineAdvertisement{
		Capabilities: message.Capabilities,
		Adapters:     message.Adapters,
	})
	for _, session := range message.Sessions {
		s.upsertSession(ctx, machineID, session)
	}
	s.announceMachineOnline(ctx, machineID)
}
