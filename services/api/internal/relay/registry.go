package relay

import (
	"context"
	"errors"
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

// machineRegistry is this node's view of which machines have a live uplink and what they said they
// can run, plus -- through the cluster -- the cluster-wide answer to the first of those.
//
// The **count** is per process and stays that way: a daemon reconnecting overlaps two uplinks on
// one node, and that is a question this node can answer without asking anybody. What crosses is
// only the node-level membership, and only on a 0 -> 1 or 1 -> 0 transition of that count. See
// sharedkeys.go.
//
// The advertisement map remains strictly per node, and that is correct rather than a gap: a
// machine's `hello` arrives on the node holding its uplink, and that is the node that announces it
// online. A node with no uplink for a machine has nothing to advertise about it and emits no event
// about it either.
type machineRegistry struct {
	mu sync.Mutex
	// cluster is nil for a single-node relay. Set once at construction; every use is nil-safe.
	cluster *Cluster
	// uplinks counts live uplink connections per machine **on this node**. A count, not a flag: a
	// daemon reconnecting overlaps its old connection with its new one, and a flag would report the
	// machine offline when the old one finally closed.
	uplinks map[string]int
	// advertised is machineId -> what its last hello said. Kept after the uplink goes, exactly as
	// the TypeScript map is: nothing clears it on disconnect there either, so a client listing
	// machines still learns what an offline machine *could* run.
	advertised map[string]MachineAdvertisement
	// presenceSessions is machineId -> the sessions *any* of its uplinks has reported local viewers
	// for, so the last one to leave can clear all of them.
	//
	// Per machine rather than per connection, which is where `live-core.ts` keeps it and where that
	// leaks: a daemon that reconnects overlaps two uplinks, and the older one's set is dropped on
	// the floor when it goes because it was not the last. The sessions it had reported viewers for
	// are then never cleared by anyone -- the survivor clears only its own -- so a merged presence
	// list keeps naming people who stopped watching when that process did.
	presenceSessions map[string]map[string]struct{}
}

func newMachineRegistry(cluster *Cluster) *machineRegistry {
	return &machineRegistry{
		cluster:          cluster,
		uplinks:          make(map[string]int),
		advertised:       make(map[string]MachineAdvertisement),
		presenceSessions: make(map[string]map[string]struct{}),
	}
}

// connect records an uplink and reports whether the machine has just come online -- on this node
// alone, or anywhere in the cluster when one is configured.
//
// Redis is touched only on this node's first uplink for the machine. The daemon reconnect that
// overlaps two uplinks on one node is answered from the count under this mutex and costs nothing.
func (m *machineRegistry) connect(machineID string) bool {
	defer m.cluster.lockSubject(machineKey(machineID))()
	m.mu.Lock()
	m.uplinks[machineID]++
	first := m.uplinks[machineID] == 1
	cluster := m.cluster
	m.mu.Unlock()

	if !cluster.hasShared() || !first {
		return first
	}
	fields, ok := cluster.apply(machineKey(machineID), map[string]string{nodeField(cluster.NodeID()): ""}, nil)
	if !ok {
		// Announce. `registry.machine.online` is idempotent on a client -- it replaces a machine's
		// entry -- so a second one costs a redundant render, while a swallowed one leaves a live
		// machine shown offline until something else happens to it.
		return true
	}
	return len(fields) == 1
}

// disconnect drops an uplink and reports whether the machine has gone offline **anywhere**, along
// with the sessions this node must clear its own local-presence report for.
//
// # The two answers are deliberately scoped differently
//
// `last` is cluster-wide, because it is what emits `registry.machine.offline`, and a machine whose
// daemon reconnected onto another node has not gone offline. `sessions` is node-local, because what
// it clears is *this node's* record of what that daemon reported -- the uplink that reported it is
// gone from here whatever any other node holds, so the report is stale here and must go. The shared
// hash keeps those reports per node (sharedkeys.go), so clearing this node's does not touch another
// node's.
//
// The local half still comes out of one lock acquisition, for the reason it always did: the set is
// only safe to clear precisely when no uplink of this node's remains to have reported it.
func (m *machineRegistry) disconnect(machineID string) (last bool, sessions []string) {
	defer m.cluster.lockSubject(machineKey(machineID))()
	m.mu.Lock()
	current := m.uplinks[machineID]
	if current > 1 {
		m.uplinks[machineID] = current - 1
		m.mu.Unlock()
		return false, nil
	}
	delete(m.uplinks, machineID)
	for sessionID := range m.presenceSessions[machineID] {
		sessions = append(sessions, sessionID)
	}
	delete(m.presenceSessions, machineID)
	cluster := m.cluster
	m.mu.Unlock()

	if current != 1 {
		// Nothing was here. Not this node's uplink to drop, and not this node's membership to
		// withdraw -- withdrawing it would take another node's live uplink offline.
		return false, sessions
	}
	if !cluster.hasShared() {
		return true, sessions
	}
	fields, ok := cluster.apply(machineKey(machineID), nil, []string{nodeField(cluster.NodeID())})
	if !ok {
		return true, sessions
	}
	return len(fields) == 0, sessions
}

// sharedState is the machine memberships this node holds, as the fields it would write to assert
// them. See PresenceTracker.sharedState for why the heartbeat re-writes rather than refreshes.
func (m *machineRegistry) sharedState() map[string]func() map[string]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	node := m.cluster.NodeID()
	state := make(map[string]func() map[string]string, len(m.uplinks))
	for machineID := range m.uplinks {
		state[machineKey(machineID)] = func() map[string]string {
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.uplinks[machineID] == 0 {
				return nil
			}
			return map[string]string{nodeField(node): ""}
		}
	}
	return state
}

// machinesWithUplinks lists the machines this node currently holds at least one uplink for.
//
// The fence guard's whole input, and derived from the uplink count rather than from a scan of the
// hub's rooms so that it is the same fact the online/offline transitions are decided from.
func (m *machineRegistry) machinesWithUplinks() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := make([]string, 0, len(m.uplinks))
	for machineID := range m.uplinks {
		ids = append(ids, machineID)
	}
	return ids
}

// trackPresence records that this machine has reported local viewers for a session.
func (m *machineRegistry) trackPresence(machineID, sessionID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sessions, ok := m.presenceSessions[machineID]
	if !ok {
		sessions = make(map[string]struct{})
		m.presenceSessions[machineID] = sessions
	}
	sessions[sessionID] = struct{}{}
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

// online reports whether this node holds an uplink for the machine -- `deps.online.has(id)`, which
// is what a `MachineInfo` carries.
//
// **Node-local**, from the same counter the online/offline transitions are decided from, and
// deliberately not a shared-hash read: answering it from Redis would be one round trip per machine in
// a `GET /machines` response. See machineLiveness for what that costs a clustered deployment and why
// it is parity with the TypeScript relay rather than a regression.
func (m *machineRegistry) online(machineID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.uplinks[machineID] > 0
}

// The machine plane reads liveness through this type. Asserted at compile time so a change to either
// side is a build failure rather than a nil `Liveness` discovered at wire-up.
var _ machineLiveness = (*machineRegistry)(nil)

// broadcast is the single choke point for every registry event, and it has an address.
//
// An empty room list emits nothing. Callers get their rooms from machineAudience / userPresenceRooms /
// machineRoomsUnknown, which decompose EffectiveRole's machine-scope layers rather than restating
// them.
func (s *Server) broadcast(rooms []string, payload any) {
	if len(rooms) == 0 {
		return
	}
	s.fanout(event("registry", payload), rooms...)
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
	s.broadcast(s.machineAudience(ctx, machine), payload)
}

// machineAudience resolves a machine event's audience, logging a failed read. See machineAudience
// in registry_rooms.go for why a failure still reaches the owner.
func (s *Server) machineAudience(ctx context.Context, machine Machine) []string {
	rooms, err := machineAudience(ctx, s.store, machine)
	if err != nil {
		s.log.Warn("relay: could not resolve a machine's audience; its event reaches the owner alone",
			"machine", machine.ID, "error", err)
	}
	return rooms
}

// emitPresence sends a session's merged viewer list to the session's room and to its machine.
func (s *Server) emitPresence(sessionID, machineID string) {
	presence := presenceEvent{Type: "presence", SessionID: sessionID, Viewers: s.presence.ListViewers(sessionID)}
	s.fanoutToSession(event("presence", presence), sessionID, machineID)
	if s.cluster == nil {
		presence.RelayAudience = s.presence.localAudience(sessionID)
	}
	s.fanout(event("presence", presence), "uplink:"+machineID)
}

// notifyViewerLeft tells the owning machine that a relay viewer is gone. See relayViewerLeft for
// why the merged presence list is not enough.
func (s *Server) notifyViewerLeft(machineID, sessionID, userID string) {
	s.fanout(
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
	_, stillWatching := s.presence.RemoveRelayViewer(sessionID, userID)
	if machineID == "" {
		return
	}
	if !stillWatching {
		s.notifyViewerLeft(machineID, sessionID, userID)
	}
	s.emitPresence(sessionID, machineID)
}

// upsertOwnSession is upsertSession for a machine's own uplink, keeping its routing cache in step.
//
// A write that landed is a row naming this machine, written by this relay a moment ago, so the
// ownership verdict is recorded without reading it back. That replaces whatever was cached -- a
// "not yet" from a frame that beat its own upsert, most often -- and keeps a session's first frames
// from spending the miss budget.
func (s *Server) upsertOwnSession(ctx context.Context, machineID string, routes *machineState, session RegistrySession) {
	if s.upsertSession(ctx, machineID, session) {
		routes.sessions.store(session.SessionID, uint8(sessionOwned), true, 0, sessionOwnedTTL, time.Now())
	}
}

// upsertSession writes one session and announces it, and reports whether it wrote.
//
// A session whose `machineId` is not the uplink's own is dropped in silence -- the same check
// `onMachineFrame` makes, and for the same reason: an enrolled machine must not be able to write
// rows into another machine's registry.
func (s *Server) upsertSession(ctx context.Context, machineID string, session RegistrySession) bool {
	if session.MachineID != machineID {
		return false
	}
	if !s.sessionFitsQuota(ctx, machineID, session) {
		return false
	}
	written, err := s.registry.UpsertSession(ctx, session)
	if err != nil {
		s.log.Warn("relay: could not write a session; it will not be announced",
			"machine", machineID, "session", session.SessionID, "error", err)
		return false
	}
	if !written {
		// The store refused: a row with this id already belongs to another machine. Announcing it
		// would tell this machine's audience about a session it does not have.
		s.log.Warn("relay: refusing an uplink session that names another machine's session id",
			"machine", machineID, "session", session.SessionID)
		return false
	}
	// A session is visible to exactly whoever its machine is visible to: this relay has no
	// session-layer grant (see EffectiveRole's layer-1 note), so there is nothing narrower to say.
	s.broadcastForMachine(ctx, machineID, registrySessionUpsert{Type: "registry.session.upsert", Session: session})
	return true
}

// upsertKeyGrant stores one boxed scope key and hands it to the grantee's live sockets.
//
// # The ownership check is the whole of the authorization here
//
// A grant whose `machineId` is not the uplink's own is dropped, which is the same check
// `onMachineFrame` and `upsertSession` make and it is here for the reason issue #101 taught: the
// payload names the subject, so without it any enrolled machine could write rows into another
// machine's `KeyGrant` and emit a `key.grant` naming that machine to anyone it chose. A client that
// trusted the event would then unbox a key it was handed by the wrong machine, and the row would
// sit in the victim's grant list for `GET /machines/:id/key-grants` to serve. `live-core.ts` makes
// the same check and returns silently; so does this.
//
// Nothing checks the *grantee*, on either implementation. That is not an oversight: the machine is
// boxing its own scope key with its own private key, and who it chooses to box it for is the
// machine's business. The relay cannot read the result either way.
//
// # A write that fails is not announced
//
// The order is write, then emit -- so a grantee is never told about a grant `GET
// /machines/:id/key-grants` will not return. The reverse order would produce a client holding a key
// it cannot re-fetch after a reload, which is worse than not receiving it: the second is a retry,
// the first is a state nothing converges out of.
func (s *Server) upsertKeyGrant(ctx context.Context, machineID string, grant KeyGrant) {
	// Kept even though the store now refuses the same thing (see RegistryStore.UpsertKeyGrant): it
	// is what turns a refusal into a *named* log line and a silent drop, where the store's job is
	// only to refuse. The two are belt and braces, and the store is the belt -- a rewrite of this
	// function can no longer lose the rule, which is the whole reason the store took a `machineID`.
	if grant.MachineID != machineID {
		s.log.Warn("relay: dropping an uplink key grant that names another machine",
			"machine", machineID, "claimed", grant.MachineID)
		return
	}
	if err := s.registry.UpsertKeyGrant(ctx, machineID, grant); err != nil {
		// Loud, because the symptom is silent everywhere else: a grantee that never receives a
		// grant simply cannot open an archive, and nothing on the client says why.
		s.log.Warn("relay: could not store a key grant, so the grantee was not told",
			"machine", machineID, "scope", grant.Scope, "keyId", grant.Epoch(), "error", err)
		return
	}
	// To the grantee's own room and nowhere else. Not the machine's rooms: a grant is addressed to
	// one person, and everyone who can see the machine is a much larger set than everyone who was
	// handed this key.
	//
	// Through fanoutTargeted, so a push that reaches nobody is counted and logged. This is the third
	// interleaving issue #216 named, and the one storage does not cover: the row is safe, but a
	// client whose REST snapshot came back empty has no reason to read again, so a lost *notification*
	// is a grantee who never learns the key exists.
	s.fanoutTargeted(event("key.grant", keyGrantEvent{Type: "key.grant", Grant: grant}),
		userRoom(grant.GranteeUserID), "key.grant")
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
		rooms = s.machineAudience(ctx, machine)
	}
	removed, err := s.registry.RemoveSession(ctx, sessionID, machineID)
	if err != nil {
		s.log.Warn("relay: could not remove a session; it will not be announced",
			"machine", machineID, "session", sessionID, "error", err)
		return
	}
	if !removed {
		// The row changed owner between the ownership check above and the delete, or another uplink
		// removed it first. Either way this machine did not remove anything, so it announces
		// nothing: whoever did remove it announced it themselves.
		return
	}
	// The id is free from here on and any machine may claim it. Viewers still holding its room are
	// not evicted, and need not be: they joined against this machine, and delivery into a session
	// room is scoped to the machine each viewer joined against (Hub.emitScoped).
	s.broadcast(rooms, registrySessionRemoved{Type: "registry.session.removed", SessionID: sessionID})
}

// announce serialises one subject's presence transitions against each other.
//
// The transition itself is decided under the tracker's own lock, and the *announcement* is a
// separate step -- so without this two connections of one principal transitioning at once can
// interleave as "last one leaves (1 -> 0)", "a new one arrives (0 -> 1)", "online is announced",
// "offline is announced", and every client is left believing an online principal is offline.
//
// Striped rather than one lock, because the announcement does a store read: a single mutex would
// serialise every machine's connect on this node behind one another's primary-key lookup, which a
// fleet-wide reconnect would feel. Different subjects take different stripes and proceed in
// parallel; the same subject serialises, which is the whole requirement.
//
// Ordered *above* the hub's lock and the trackers': nothing acquires this while holding one of
// those, so there is no cycle.
func (s *Server) announce(subject string, transition func()) {
	stripe := &s.announceStripes[stripeOf(subject)]
	stripe.Lock()
	defer stripe.Unlock()
	transition()
}

// stripeOf picks a lock for a subject id. FNV-1a, because it is two lines and has no dependency;
// the distribution only has to be better than "everything on stripe 0".
func stripeOf(subject string) uint32 {
	var hash uint32 = 2166136261
	for i := 0; i < len(subject); i++ {
		hash ^= uint32(subject[i])
		hash *= 16777619
	}
	return hash % announceStripeCount
}

// announceStripeCount is the number of presence-announcement stripes. A power of two well above the
// number of transitions in flight at once on a single node.
const announceStripeCount = 64

// seedUserMentions tells one freshly connected client what it is owed an answer to.
//
// Sent **to this connection only**, not to `user:<id>`: a second tab opening must not re-push
// badges at the first, which already has them and would count a replayed snapshot as news.
//
// One event per session, reusing the same `mention.state` shape the live push uses, so a client has
// one code path for "here is the state" rather than a snapshot format plus a delta format. Machine
// principals are skipped -- they are seeded by `seedUplinkMentions` on hello, which carries the
// whole machine rather than one user's slice of it.
func (s *Server) seedUserMentions(ctx context.Context, conn *Conn, isUser bool, userID string) {
	if !isUser {
		return
	}
	rows, err := s.store.MentionsForUser(ctx, userID)
	if err != nil {
		s.log.Warn("relay: could not read the mention seed for a client; its badges will be blank "+
			"until something changes them",
			"principal", userID, "error", err)
		return
	}
	for _, row := range rows {
		conn.send(event("mention.state", mentionStateEvent{
			Type:      "mention.state",
			MachineID: row.MachineID,
			SessionID: row.SessionID,
			// One user's slice. The live push carries the whole session's map, and a client filters
			// it to itself either way, so a one-entry map is the same shape with the same meaning --
			// and sending anybody else's count to a client that is not in the session would hand out
			// metadata this seam has no reason to.
			Pending: map[string]int{userID: row.Count},
		}))
	}
}

// seedUplinkMentions hands a freshly connected uplink the mention counts the relay holds for it.
//
// Sent to **this connection** rather than to `uplink:<machine>`: the room reaches every uplink for
// the identity, and an old one still draining during a replacement would adopt the seed meant for its
// successor. One event per session that has anything outstanding; a machine with none sends nothing,
// which is the common case and costs an empty map read.
func (s *Server) seedUplinkMentions(ctx context.Context, conn *Conn, machineID string) {
	bySession, err := s.store.MentionsForMachine(ctx, machineID)
	if err != nil {
		s.log.Warn("relay: could not read the mention seed for an uplink; its badges will not "+
			"survive this daemon's restart until it reconnects",
			"machine", machineID, "error", err)
		return
	}
	for sessionID, pending := range bySession {
		if len(pending) == 0 {
			continue
		}
		// **This connection, not the machine room.** `uplink:<machine>` reaches every uplink for
		// the identity, and during a replacement an *old* one can still be draining -- it would
		// adopt the new uplink's seed and echo it back. The fence decides who owns the identity
		// next; it does not serialise handlers already in flight. Raised by an independent review.
		conn.send(event("mention.state", mentionStateEvent{
			Type:      "mention.state",
			MachineID: machineID,
			SessionID: sessionID,
			Pending:   pending,
		}))
	}
}

// announceMachineOnline emits `registry.machine.online` for one machine.
func (s *Server) announceMachineOnline(ctx context.Context, machineID string) {
	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.log.Debug("relay: a machine came online with no readable identity row, so nobody was told",
			"machine", machineID, "error", err)
		return
	}
	s.broadcast(s.machineAudience(ctx, machine), registryMachineOnline{
		Type:    "registry.machine.online",
		Machine: toMachineInfo(machine, s.machines.advertisement(machineID), true, newOwnerNames(s.store).of(ctx, machine)),
	})
}

// announceMachineUpdated emits `registry.machine.updated` for one machine, to the same audience
// `registry.machine.online` reaches.
//
// `online` is read from the live uplink set rather than asserted, which is the whole difference
// between this event and that one: a rename says nothing about whether the machine is up, and a
// hardcoded `true` here would resurrect an offline machine in every client's roster the moment
// somebody renamed it.
func (s *Server) announceMachineUpdated(ctx context.Context, machineID string) {
	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.log.Debug("relay: a machine changed with no readable identity row, so nobody was told",
			"machine", machineID, "error", err)
		return
	}
	s.broadcast(s.machineAudience(ctx, machine), registryMachineUpdated{
		Type: "registry.machine.updated",
		Machine: toMachineInfo(
			machine,
			s.machines.advertisement(machineID),
			s.machines.online(machineID),
			newOwnerNames(s.store).of(ctx, machine),
		),
	})
}

// reconcileMachineDefaultName applies what a daemon says it should be called, and reports whether
// anything changed.
//
// **A nil `advertised` is not a rename to nothing.** It is the state of every daemon whose operator
// has configured no name, and of every daemon built before the field existed; both mean "I am not
// steering my name", and the answer to that is to leave the stored default exactly where it is. The
// alternative -- reading absence as "call me by my hostname" -- would rename every machine enrolled
// with `--name` the first time an upgraded daemon connected.
//
// Only `Machine.name` moves. A workspace that has renamed this machine keeps its name while the
// default changes underneath it; that is the inherit-versus-override rule, and it is enforced in
// SetMachineDefaultName's statement rather than here.
func (s *Server) reconcileMachineDefaultName(ctx context.Context, machineID string, advertised *string) bool {
	if advertised == nil || *advertised == "" {
		return false
	}
	changed, err := s.registry.SetMachineDefaultName(ctx, machineID, *advertised)
	if err != nil {
		// Best-effort, like the mention seed: a relay that cannot write this must still admit the
		// uplink. The cost is a machine listed under its previous default until the next connect,
		// which is strictly better than refusing the connection over a display string.
		s.log.Warn("relay: could not record a machine's advertised name",
			"machine", machineID, "error", err)
		return false
	}
	return changed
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
func (s *Server) onUplink(ctx context.Context, conn *Conn, routes *machineState, data []byte) {
	machineID := conn.principal.ID
	// A connection whose terminal is already claimed is on its way out, and for an uplink that
	// almost always means F1: `fenceOtherUplinks` claims the loser from the *winner's* goroutine and
	// defers the close, so this read loop keeps running for a moment with whatever the daemon
	// pipelined still in the socket. Serving those messages is the duplicate-writer state the fence
	// exists to prevent -- a superseded host writing over the one that holds the lease -- so they
	// are dropped. See Conn.terminalClaimed.
	if conn.terminalClaimed() {
		s.log.Debug("relay: dropping an uplink message from a connection that is being closed",
			"machine", machineID, "connection", conn.id)
		return
	}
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
		s.onUplinkHello(ctx, conn, routes, message)
	case UplinkSessionUpsertKind:
		s.upsertOwnSession(ctx, machineID, routes, message.Session)
	case UplinkSessionRemovedKind:
		// Forgotten before the delete, so this connection re-reads the row from here on: once the
		// id is free another machine may claim it, and a *targeted* frame -- which no room scoping
		// filters -- must then be refused as naming a foreign session.
		routes.sessions.forget(message.SessionID)
		s.removeSession(ctx, machineID, message.SessionID)
	case UplinkPresenceKind:
		session, err := s.store.FindSession(ctx, message.SessionID)
		if err != nil || session.MachineID != machineID {
			return
		}
		s.machines.trackPresence(machineID, message.SessionID)
		s.presence.SetLocalViewers(message.SessionID, message.Viewers)
		s.emitPresence(message.SessionID, machineID)
	case UplinkKeyGrantKind:
		s.upsertKeyGrant(ctx, machineID, message.Grant)
	case UplinkMentionStateKind:
		s.onUplinkMentionState(ctx, machineID, message)
	case UplinkMachineNameKind:
		// Announced only when something actually moved. A daemon is free to re-send this frame, and
		// a broadcast per send would be a rename event for a name nobody changed.
		if s.reconcileMachineDefaultName(ctx, machineID, message.DefaultName) {
			s.announceMachineUpdated(ctx, machineID)
		}
	}
}

// onUplinkMentionState persists one session's @-mention counts and tells the people they name.
//
// # Recipients are checked, not taken on trust
//
// An enrolled machine is not a trusted peer here -- the same posture `UpsertSession` takes when it
// refuses to let one machine name another's session -- so every id in `pending` is filtered against
// what that user may actually see of this machine (`entitledRecipients`). Without it a compromised
// or simply buggy daemon could badge somebody with no access, handing them a machine and session id
// they are not entitled to and a notification they can never clear. Raised by an independent review.
//
// # Why the fan-out is to user rooms and not to the session room
//
// A badge exists for a conversation the reader is **not** watching -- that is the whole point of one
// -- so `session:<id>`, which presence uses, addresses precisely the wrong set: everybody already
// looking. `user:<id>` is where a client hears about itself, and it is the same address
// `upsertKeyGrant` uses to reach a grantee who is not in any particular room. The session room is
// addressed too, so a viewer with the chat open sees the count move without waiting for a reconnect.
//
// # Why a nil map is ignored and an empty one is not
//
// An empty `pending` is how a session says every badge is cleared, so suppressing it would leave
// counts standing for ever. A **nil** map means the message carried no `pending` member at all,
// which is a sender this build does not understand rather than a clear; applying it would wipe state
// on the strength of a field that was never sent. See `decodeMentionPending`.
func (s *Server) onUplinkMentionState(ctx context.Context, machineID string, message UplinkMessage) {
	if message.Pending == nil {
		s.log.Info("relay: dropping an uplink mention state with no pending map",
			"machine", machineID, "session", message.SessionID)
		return
	}
	// The same containment presence applies, and for the same reason: `sessionId` is chosen by the
	// daemon, so without this any enrolled machine could rewrite the badges of another machine's
	// session.
	session, err := s.store.FindSession(ctx, message.SessionID)
	if err != nil || session.MachineID != machineID {
		return
	}

	// Who has to be told: everybody in the new map, **plus** everybody who was in the old one. The
	// second half is what delivers a *clear* -- a user whose count just went to zero is absent from
	// the new map, so a fan-out computed from it alone would never reach the one person whose badge
	// needs to disappear.
	pending := s.entitledRecipients(ctx, machineID, message.Pending)

	told := map[string]struct{}{}
	before, err := s.store.MentionsForMachine(ctx, machineID)
	if err != nil {
		// The write still goes ahead: durability is what this table is for, and losing it to a
		// transient read would be the worse failure. What is lost is knowing who to tell about a
		// *clear*, so a badge can stay on screen until the next change or the reader's next
		// reconnect seed. Said out loud rather than hidden behind a silently empty set. Raised by an
		// independent review.
		s.log.Warn("relay: could not read the previous mention state, so a cleared badge may not "+
			"reach its owner until they reconnect",
			"machine", machineID, "session", message.SessionID, "error", err)
	}
	for userID := range before[message.SessionID] {
		told[userID] = struct{}{}
	}
	for userID := range pending {
		told[userID] = struct{}{}
	}

	if err := s.registry.ReplaceSessionMentions(ctx, SessionMentions{
		MachineID: machineID,
		SessionID: message.SessionID,
		Pending:   pending,
		From:      message.MentionFrom,
		At:        time.Now(),
	}); err != nil {
		// Said rather than swallowed: a badge that silently does not persist is indistinguishable
		// on every client from one nobody was owed, and it comes back on the next daemon restart as
		// a question that was never asked.
		s.log.Warn("relay: could not persist an uplink mention state",
			"machine", machineID, "session", message.SessionID, "error", err)
		return
	}

	// The whole map goes to `session:<id>` and only there, where it is not news: everyone in that
	// room can read the transcript the mentions are in, so the counts are derivable anyway.
	s.fanoutToSession(event("mention.state", mentionStateEvent{
		Type:      "mention.state",
		MachineID: machineID,
		SessionID: message.SessionID,
		Pending:   pending,
	}), message.SessionID, machineID)
	// Each user room hears **only its own line**. Sending the whole map here would hand Alice both
	// Bob's id and Bob's count -- exactly what `seedUserMentions` already refused to do a few
	// functions up. Raised by an independent review.
	for userID := range told {
		s.fanout(event("mention.state", mentionStateEvent{
			Type:      "mention.state",
			MachineID: machineID,
			SessionID: message.SessionID,
			// An explicit zero for somebody absent from `pending`, rather than an empty map: their
			// badge has to be *told* to clear, and an empty map addressed at one user is
			// indistinguishable from "nothing to say about you".
			Pending: map[string]int{userID: pending[userID]},
		}), userRoom(userID))
	}
}

// entitledRecipients drops anybody who may not see this machine.
//
// Mirrors what `permission_routes.go` resolves for the permission grid -- the workspace role through
// the machine's grid, unioned with an explicit share, a denial winning outright -- because two
// answers to "what may this user see of this machine" is how one of them ends up wrong.
//
// A store failure drops the recipient. Failing **closed** is the direction to lose in here: the cost
// is a badge that does not appear until the next change, and the alternative is persisting and
// announcing an entitlement nobody could confirm.
func (s *Server) entitledRecipients(
	ctx context.Context, machineID string, pending map[string]int,
) map[string]int {
	// Non-nil even when empty: an empty map is a clear, and returning nil would make the caller read
	// it as "this build has nothing to say about mentions".
	allowed := map[string]int{}
	if len(pending) == 0 {
		return allowed
	}
	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.log.Warn("relay: could not read a machine while filtering mention recipients",
			"machine", machineID, "error", err)
		return allowed
	}
	/*
	   **The sharing switch, repeated here because this function is a second derivation.**

	   Everything else that answers "what may this user see of this machine" goes through
	   `EffectiveRole`, which gates itself (see rolelattice's machine layer). This one walks the grid
	   and the share by hand -- deliberately, per the doc above -- so the gate does not reach it, and
	   an @-mention on an unshared machine would otherwise be persisted for a workspace member and
	   announced into their `user:<id>` room carrying this machine's id and the session's. That is the
	   leak the switch exists to close, arriving through the one door that does not ask the lattice.

	   # Why it returns here rather than filtering inside the loop below

	   Three things follow from the fact that on an unshared machine the owner is the *only* possible
	   survivor, so nothing under this line can change the answer:

	     - **The grid read is skipped.** It cannot affect the outcome, and skipping it is what makes
	       the owner's own badges immune to a `MachineRoleGrid` failure -- which would otherwise
	       return the empty `allowed` map, and an empty map is a *clear*. An owner losing their
	       badges because a table they do not depend on could not be read is the "owner must never
	       lose access" invariant failing on an unrelated outage. (Raised by an independent review.)
	     - **One log line per machine, not one per rejected user.** `pending` is whatever the
	       machine's daemon reported, so a per-user line here is a log volume an unshared machine's
	       own traffic controls.
	     - The share read below is skipped too, for the same reason: a grant cannot survive the gate.

	   # The duplication is the defect underneath this line

	   Replacing this walk with `CanRead(EffectiveRole(...))` is the real fix, and it is a change to
	   what the mention filter *reads* rather than to what sharing means -- so it is not made here. A
	   third rule that has to be remembered in two places is exactly how #164 happened, and this is
	   the second place. `TestTheMentionFilterObeysTheSharingSwitch` is what makes that survivable.
	*/
	if !machine.Shared {
		s.log.Info("relay: an unshared machine's mentions reach its owner alone", "machine", machineID)
		if count, mentioned := pending[machine.OwnerUserID]; mentioned && machine.OwnerUserID != "" {
			allowed[machine.OwnerUserID] = count
		}
		return allowed
	}

	grid, err := s.store.MachineRoleGrid(ctx, machineID)
	if err != nil {
		s.log.Warn("relay: could not read a role grid while filtering mention recipients",
			"machine", machineID, "error", err)
		return allowed
	}

	for userID, count := range pending {
		if userID == "" {
			continue
		}
		if userID == machine.OwnerUserID {
			allowed[userID] = count
			continue
		}
		effective := PermissionNone
		if machine.WorkspaceID != "" {
			role, roleErr := s.store.FindWorkspaceMember(ctx, machine.WorkspaceID, userID)
			switch {
			case roleErr == nil:
				effective = GridPermissionFor(grid, role)
			case errors.Is(roleErr, ErrNotFound):
				// Not a member. Still reachable through an explicit share below.
			default:
				continue
			}
		}
		grant, grantErr := s.store.FindShare(ctx, machineID, userID)
		switch {
		case grantErr == nil && grant == ShareDenied:
			// A deny is not a zero to be maximised against; it wins outright.
			effective = PermissionNone
		case grantErr == nil:
			effective = MaxPermission(PermissionOfShare(grant), effective)
		case errors.Is(grantErr, ErrNotFound):
			// No explicit share; whatever the workspace role gave stands.
		default:
			continue
		}
		if effective == PermissionNone {
			s.log.Info("relay: dropping an @-mention for a user with no access to the machine",
				"machine", machineID, "user", userID)
			continue
		}
		allowed[userID] = count
	}
	return allowed
}

// onUplinkHello is F1's claim, the capability advertisement, and the session seed -- in that order,
// because the first can cancel the other two.
func (s *Server) onUplinkHello(ctx context.Context, conn *Conn, routes *machineState, message UplinkMessage) {
	machineID := conn.principal.ID

	// The lease claim. This connection authenticated with the machine keypair, which is why raising
	// the high-water mark is only ever allowed here.
	//
	// Both halves or neither. `WriterLeaseFields` makes them independently optional, and
	// `live-core.ts` claims only when both are present, so a hello carrying one is served as an
	// unfenced one -- refusing it here would disconnect daemons the TypeScript relay admits. It is
	// logged rather than left silent, because a daemon that thinks it presented a lease and was not
	// fenced has a bug nothing else would surface.
	if (message.FenceEpoch == nil) != (message.WriterID == nil) {
		s.log.Warn("relay: an uplink presented half a writer lease, so no fence claim was made; "+
			"fenceEpoch and writerId are only meaningful together",
			"machine", machineID, "hasEpoch", message.FenceEpoch != nil, "hasWriterId", message.WriterID != nil)
	}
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
		// The claim survived, so this connection is a writer the fence orders. Recorded on the
		// connection because `fenceOtherUplinks` reaches only this process's sockets: the node that
		// *loses* a later race may be a different one, and its own FenceGuard needs to know what
		// each of its uplinks claimed in order to compare it against the row. See fenceguard.go.
		//
		// Written for `held` as well as `claimed`: a daemon re-presenting its own lease after a
		// reconnect holds it just as much, and leaving that connection unrecorded would exempt it
		// from every later sweep.
		if claim != nil {
			conn.lease.Store(&FenceClaim{FenceEpoch: *message.FenceEpoch, WriterID: *message.WriterID})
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

	// Update `Machine.lastSeenAt` whenever an uplink successfully checks in (#169 §B Q4).
	if toucher, ok := s.registry.(interface {
		TouchMachine(ctx context.Context, machineID string, now time.Time) error
	}); ok {
		if err := toucher.TouchMachine(ctx, machineID, time.Now()); err != nil {
			s.log.Warn("relay: failed to update Machine.lastSeenAt", "machine", machineID, "error", err)
		}
	}

	// Both halves of the advertisement, and `adapters` only when the hello carried it. Writing
	// `[]` in its place would turn "this daemon predates mode advertisement" into "this daemon can
	// run nothing" for every client on the far side of the relay.
	s.machines.advertise(machineID, MachineAdvertisement{
		Capabilities: message.Capabilities,
		Adapters:     message.Adapters,
		// Same rule, one field over: only when the hello carried it. `[]` in its place would tell
		// every client that a machine which has simply not started a session yet can run no model
		// at all.
		Models: message.Models,
		// Copied, never interpreted -- for the two styles this build knows. An unrecognised one
		// has already become nil in the decode, so this relay does not forward a style it cannot
		// name; it erases it, and the far side reads that as "did not say".
		PathStyle: message.PathStyle,
	})
	for _, session := range message.Sessions {
		s.upsertOwnSession(ctx, machineID, routes, session)
	}
	// **The @-mention seed, and it is a correctness requirement rather than an optimisation.**
	//
	// The daemon's mention map is complete for a session and the relay's write is a *replace*, so a
	// daemon that has just restarted -- counters empty, because they are rebuilt from an in-memory
	// replay ring -- would wipe this table the first time anybody else was mentioned. Sending the
	// durable counts back makes its map complete again before any of its writes are believed.
	//
	// After the session seed above, because the daemon needs the conversations to exist before it can
	// attribute counts to them; and best-effort, because a relay that cannot read this must still
	// admit the uplink. A failure costs the badges their durability until the next reconnect, which
	// is Phase 1's behaviour, not a regression below it.
	s.seedUplinkMentions(ctx, conn, machineID)
	// Before the announce, deliberately: the broadcast below reads the row, so reconciling first
	// means a daemon that changed its name while it was disconnected is announced under the new one
	// in a single event. Reconciling after would need a second event, and every client would see
	// the machine flicker through its old name on every reconnect.
	s.reconcileMachineDefaultName(ctx, machineID, message.DefaultName)
	s.announceMachineOnline(ctx, machineID)
}

// DefaultMaxRunningSessionsPerMachine is the soft quota on a machine's running sessions (#747): far
// above what one person drives on one machine, and a bound on what one enrolled machine can make
// every viewer of it -- and this relay's registry -- carry.
const DefaultMaxRunningSessionsPerMachine = 100

// runningSessionWindow is how recently a running row must have been updated to count against the
// quota. A daemon that crashed, or lost its state directory, never reports its running sessions
// ended and the relay never ages them out, so without a window those rows would hold the machine at
// its limit for good. A day is long enough that a live session that is merely quiet still counts on
// any day it is used, and short enough that a machine recovers from a crash by itself.
const runningSessionWindow = 24 * time.Hour

// sessionQuotaLogEvery bounds how often one machine's refusals are logged.
const sessionQuotaLogEvery = time.Minute

// sessionFitsQuota refuses a new session that would take its machine past the running-session
// quota.
//
// # What is refused, and what never is
//
// Only a **new** session id reported running, when the machine already has the limit of running
// sessions updated within runningSessionWindow. Everything else goes through:
//
//   - an update to a session the relay already stores, whatever its status -- including an ended
//     session reported running again, which a mirrored session does every time it wakes. Refusing
//     that transition would leave the stored row saying `ended` about a live session;
//   - a session reported ended or in error, which adds no live load.
//
// Rows are therefore not bounded by this (a machine can store any number of ended sessions); the
// live load one machine imposes on its viewers and on the registry is.
//
// # How it is refused, and what that costs
//
// Like the registry's other refusals: not written and not announced. The uplink protocol has no
// refusal frame, so the daemon learns of it only from the absence -- a session spawned from another
// device past the quota runs on the machine and cannot be joined, and the daemon re-sends it only on
// its next state change or reconnect, when it is judged again. docs/known-limitations.md says so.
// The relay's log is where the refusal is stated, sampled per machine so one busy machine cannot
// hide another's.
//
// # A soft bound
//
// The count and the write are two statements. One uplink connection handles its frames in order,
// but a machine can briefly hold two -- during a hand-over between nodes, or across an unfenced
// hello -- and each can admit one session past the limit. That is acceptable for a quota whose
// purpose is to bound load, not to be exact.
func (s *Server) sessionFitsQuota(ctx context.Context, machineID string, session RegistrySession) bool {
	if session.Status != SessionStatusRunning {
		return true
	}
	exists, err := s.registry.SessionExists(ctx, session.SessionID)
	if err != nil || exists {
		// An existing row is always updated (above). On an error: fails open -- a quota whose read
		// is failing is not a reason to hide a session; the write that follows reports its own
		// failure if the database is really down.
		return true
	}
	running, err := s.registry.CountRunningSessions(ctx, machineID, session.SessionID,
		time.Now().Add(-runningSessionWindow))
	if err != nil {
		s.log.Debug("relay: could not count a machine's running sessions; admitting the session",
			"machine", machineID, "error", err)
		return true
	}
	if running < s.maxRunningSessions {
		return true
	}
	now := time.Now()
	if last, ok := s.sessionQuotaLogged.Load(machineID); !ok || now.Sub(last.(time.Time)) >= sessionQuotaLogEvery {
		s.sessionQuotaLogged.Store(machineID, now)
		s.log.Warn("relay: refusing a new session past the machine's running-session quota; it will not be announced",
			"machine", machineID, "session", session.SessionID, "running", running, "limit", s.maxRunningSessions)
	}
	return false
}
