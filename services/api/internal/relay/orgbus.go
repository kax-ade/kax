package relay

import (
	"context"
	"log/slog"
	"reflect"
	"sync/atomic"
	"time"
)

// The org plane's cross-process carrier: the three decisions `cadre-api` makes that a *daemon* and
// a *live socket* have to learn, and the channel that gets them there.
//
// # Why this file exists at all, and why an in-process emit is not it
//
// `live-core.ts:310-360` subscribes to two Node EventEmitters that its own REST handlers raise:
// `share` goes to `uplink:<machineId>` and re-derives the grantee's rooms, and `org` goes to the
// named users and re-derives theirs on the three changes that can move somebody in or out of a
// workspace. Both emitters are *in one process with the routes*.
//
// After the split they are not. `cadre-api` serves the 31 org routes and `cadre-relay` holds the
// sockets, so the emitter has no subscriber and the subscriber has no emitter. The first draft of
// `docs/superpowers/specs/2026-08-16-delete-the-typescript-relay.md` claimed a direct emission would
// do once Go served the routes; §7 records why that is wrong, and it is the same argument
// visibility.go already makes one binary earlier -- *"this binary serves none of the routes that
// raise it."* What is at stake is not token authority (tokens carry no role claims, §2.3) but live
// socket room membership and a daemon's cached role: a user removed from a workspace keeps
// receiving that workspace's registry traffic on an open socket, and the daemon keeps serving them
// at the role it was last told, until something evicts them.
//
// # Message, not shared state -- and the reconciling backstop that makes that safe
//
// cluster.go states the rule this file is bound by: *pub/sub may carry a fact whose loss is
// corrected by the next fact. It may never carry a decision whose loss leaves a socket serving
// traffic it is no longer entitled to.* An org decision is squarely in the second category, so
// pub/sub alone would be the downgrade that rule forbids.
//
// It is still the right carrier, because the *reconciling backstop already exists and is
// authoritative*. VisibilityWatcher re-derives every connected user's `ws:` and `share:` rooms from
// Postgres on a timer, which is the same question this message answers, asked of the same authority.
// So:
//
//   - the **message** is the latency fix -- a removal is enforced in milliseconds instead of up to
//     an interval;
//   - the **ticker** is the correctness floor -- a message lost to a disconnected subscriber
//     degrades a revocation to *late*, never to *never*.
//
// That is why the ticker stays and why its interval may be lengthened rather than deleted:
// `checks.visibility: "stale"` now means the bus is failing rather than being the normal state.
//
// Shared state was considered and rejected for this item. The state these events describe already
// *is* shared, in Postgres, and a Redis projection of it would be a second copy of the authority the
// sweep reads -- one that can be stale in the direction of "no change here", which is precisely the
// answer that reopens the gap. Presence is the opposite case and goes the opposite way; see
// RedisCluster.OnlineUsers.
//
// # What the relay does *not* take from the publisher
//
// The api names **subjects** -- a user id, a machine id -- and never a room. Room names are derived
// here, by registry_rooms.go, from the same functions the handshake uses. That is deliberately
// narrower than FanoutMessage, which does let a peer address a room: a relay node may do that
// because it could already do it to its own sockets, and `cadre-api` holds no sockets and should not
// acquire the capability to address arbitrary rooms by being on the same Redis.
//
// # What still does not cross, stated rather than discovered
//
//  1. **The daemon's backstop is sharesweep.go, and it closes this to the same standard the ticker
//     closes the room half -- with one narrower residual.** When this was written there was none:
//     `computeMachineShares` was unported and Store exposed neither a workspace's members nor a
//     user's public key, so a dropped `share`/`share.revoked` left the daemon holding the role it
//     was last told until its next reconnect, which for a long-lived connection is never.
//     ShareWatcher now re-derives every connected machine's share set on a ticker and announces the
//     difference, so a lost decision is late rather than never -- the same property VisibilityWatcher
//     gives the socket half, and the one this file's argument for pub/sub depends on.
//
//     What is left is a *window*, not a hole: a user removed between a daemon's own
//     `GET /machines/{id}/shares` at connect and that watcher's first look is not revoked by the
//     sweep, because a resync carries grants and cannot carry a revocation for somebody this process
//     never knew the daemon had. Bounded by the sweep interval, and corrected by the next change to
//     that machine's roster or by the daemon's next reconnect. sharesweep.go's header states it and
//     the three other things it does not cover.
//  2. **`share.revoked` now has a consumer** (issue #148's S1). It was emitted here with nothing on
//     the daemon side reading it, so a share withdrawn while a daemon stayed connected was enforced
//     by nobody until its next reconnect. `crates/cadre-forwarder`'s `revoke_sharee` reads it now:
//     the user is dropped from the key-grantee set and their machine-level role is retracted.
//  3. **A user with no live socket is not swept.** The ticker only examines connected users, so a
//     revocation for somebody who is offline is enforced at their next handshake instead -- which
//     reads the lattice fresh, so it is enforced, just not by this loop.

// The three kinds, spelled once. The strings are the wire, so they are the frame names the client
// already knows (`org` and `share` are in docs/relay-ws-protocol.md §4) rather than an internal
// vocabulary that would have to be translated on arrival.
const (
	OrgKindOrg          = "org"
	OrgKindShare        = "share"
	OrgKindShareRevoked = "share.revoked"
)

// The `change` values that move a user in or out of a workspace, and therefore the only ones that
// re-derive rooms.
//
// `live-core.ts` resyncs on exactly these three. `project.*` and `checkout.*` fire inside a
// workspace whose membership is unchanged, so resyncing on them would spend two store reads per
// event to compute the set the socket already holds.
var orgChangesThatMoveMembership = map[string]bool{
	"member.changed":    true,
	"workspace.created": true,
	"workspace.removed": true,
}

// OrgEvent is the `org` frame's payload (`packages/protocol/src/relay.ts`'s `OrgEvent`).
//
// `Type` is carried rather than filled in on arrival because it is part of the payload the client
// parses, and a relay that synthesised it would be free to synthesise it wrongly.
type OrgEvent struct {
	Type        string `json:"type"`
	Change      string `json:"change"`
	WorkspaceID string `json:"workspaceId"`
	ProjectID   string `json:"projectId,omitempty"`
	CheckoutID  string `json:"checkoutId,omitempty"`
}

// MachineShareInfo is the `share` frame's payload: what a daemon is told about who may talk to it,
// at what role, and with which keys.
//
// # Two key members, and neither one is redundant
//
// `Devices` is every live device this user holds (issue #180: a human signed in on two machines has
// two device keypairs, and a machine that seals to one of them is unreachable from the other).
// `PublicKey` is the *oldest* of those, which is exactly what this member carried before -- kept
// because `MachineShareInfo.publicKey` is `z.string().min(1)` in the shared schema and a daemon
// that predates `devices` reads that member and nothing else. Dropping it would take the fleet from
// "one device works" to "none do".
//
// So the rule for anything writing this struct is: set both, from the same read. A `publicKey` that
// is not `Devices[0].PublicKey` is a daemon and its older self disagreeing about who they are
// talking to.
//
// # What `Devices` tells a daemon that it did not know before
//
// How many machines this person is signed in on, each device's opaque id, and -- because the sweep
// re-announces on a change -- roughly when they enrol or retire one. That is a real widening of the
// metadata a daemon sees, and it is accepted rather than overlooked: a machine that must seal one
// box per device has to be given each device's key, the keys are themselves correlatable across
// machines, and the id is what makes the resulting grants addressable rather than collide on one
// row. The audience is unchanged -- this frame goes to the uplink of a machine the user already
// holds a role on. Raised by an independent review.
type MachineShareInfo struct {
	MachineID   string      `json:"machineId"`
	UserID      string      `json:"userId"`
	Role        string      `json:"role"`
	PublicKey   string      `json:"publicKey"`
	Devices     []DeviceKey `json:"devices"`
	DisplayName string      `json:"displayName"`
	// UPK is the sharee's root public key (`User."recoveryPublicKey"`), for machineOwnerResponse's
	// reason: a daemon pins it the first time it sees this sharee and from then on seals only to
	// devices whose certificate verifies against the pin (issue #924). `omitempty` because an
	// account that never provisioned recovery has none, and an empty pin would refuse everything.
	UPK string `json:"upk,omitempty"`
}

// sameShare reports whether two announcements say the same thing.
//
// This exists because MachineShareInfo stopped being comparable when `Devices` arrived, and the
// share sweep's diff was `held == share`. The property that `==` gave -- *the whole value is
// compared, so this cannot silently start ignoring a member somebody adds to the struct* -- is the
// reason the sweep works at all, and reflect.DeepEqual is the one replacement that keeps it. A
// hand-written field-by-field comparison is the version that quietly stops noticing a new member,
// which is the failure the sweep exists to catch.
func sameShare(a, b MachineShareInfo) bool { return reflect.DeepEqual(a, b) }

// ShareRevoked is the retraction half.
//
// An event rather than an omission, which is issue #103's finding: a bare delete of the daemon's
// entry would leave its `?? "collaborator"` fallback free to *promote* a revoked observer the next
// time it looked them up.
type ShareRevoked struct {
	MachineID string `json:"machineId"`
	UserID    string `json:"userId"`
}

// OrgMessage is one org-plane decision on its way from `cadre-api` to every relay node.
//
// One envelope with three shapes rather than three channels, so the *order* the api emitted in is
// preserved: Redis delivers one channel's messages to one subscriber in publish order, and
// `DELETE /workspaces/{id}/members/{userId}` owes an ordering (`org` before any machine fan-out)
// that three channels could not carry.
//
// **What that guarantees is the order of the messages that arrive, not that both arrive**, and an
// independent review was right that the first version of this comment blurred them. Each message is
// dropped independently -- by a full queue, by a failed PUBLISH, by a subscriber that was down for
// one and up for the next -- so the `org` half can be lost while the `share.revoked` after it lands.
// The consequence is bounded and is the ordinary one: the daemon is told and the user's socket keeps
// its rooms until the visibility sweep, rather than losing them a moment earlier. An atomic
// "both or neither" would need a durable log with a cursor, which is what cluster.go rejects for
// this class of event and what the ticker exists instead of.
type OrgMessage struct {
	// Node is the publisher, so a subscriber can drop its own echo -- the same reason
	// FanoutMessage carries one. `cadre-api` and `cadre-relay` never share an id, but a second
	// api replica publishing onto the same channel would otherwise be indistinguishable from a
	// relay's own echo if a relay ever published here.
	Node string `json:"node"`
	// Kind is one of the three constants above. An unrecognised kind is counted and dropped, for
	// the reason RedisCluster.Subscribe drops an unparseable payload: the channel outlives any one
	// version, and a subscriber that died on an unknown shape would make adding one a coordinated
	// deploy.
	Kind string `json:"kind"`

	// Event and UserIDs carry OrgKindOrg. UserIDs is itself an authorization decision -- who is
	// allowed to learn that this happened (matrix class 14) -- which is why it travels rather than
	// being re-derived here from the workspace.
	Event   *OrgEvent `json:"event,omitempty"`
	UserIDs []string  `json:"userIds,omitempty"`

	// Share carries OrgKindShare.
	Share *MachineShareInfo `json:"share,omitempty"`
	// Revoked carries OrgKindShareRevoked.
	Revoked *ShareRevoked `json:"revoked,omitempty"`
}

// OrgBus is the carrier seam, mirroring Bus. One implementation (Redis pub/sub, redisbus.go); the
// interface exists so a test can drive both halves without Redis, and so this file's argument is
// stated against a seam rather than against a client library.
type OrgBus interface {
	// PublishOrg hands one decision to every relay node. Best-effort by contract: an error is a
	// dropped message, not a failed operation, and the ticker is what makes that survivable.
	PublishOrg(ctx context.Context, message OrgMessage) error
	// SubscribeOrg delivers messages until ctx is done. Blocks. An implementation reconnects
	// internally; a gap across a reconnect is a gap in a best-effort stream, which is the contract.
	//
	// `ready` is called once, when the subscription has been **confirmed by the server** -- not
	// when the call was made. The distinction is the whole reason it is a parameter rather than
	// inferred by the caller: an independent review found that a relay which set its health flag
	// before calling this would report `orgbus: "up"` for the retry interval of every failed
	// attempt, so a permanently unreachable Redis would *flap* rather than read as down. A nil
	// `ready` is legal and means "never report subscribed", which is the honest answer for an
	// implementation that cannot tell.
	SubscribeOrg(ctx context.Context, deliver func(OrgMessage), ready func()) error
	Close() error
}

// DefaultOrgQueueDepth bounds how many decisions may be waiting for the publisher goroutine.
//
// Bounded and dropped rather than blocked, for the reason DefaultPublishQueueDepth is: the
// goroutine calling Publish is an **HTTP handler** finishing a member mutation, and blocking it on a
// slow Redis would convert a dependency's latency into the api's. It is also what keeps the
// 2026-08-14 architecture §5's rule -- no synchronous call from `cadre-api` to `cadre-relay` on a hot
// path -- true of Redis as well: the handler hands the decision to a queue and returns.
//
// Deeper than the fan-out queue because these are rare (one per member mutation, not one per frame)
// and each is worth more, so a burst -- an operator removing thirty people from a workspace --
// should be absorbed rather than dropped.
const DefaultOrgQueueDepth = 4096

// orgPublishTimeout bounds one PUBLISH. The same two seconds fan-out gets, and for the same reason:
// a Redis that cannot answer in this time is one whose messages are not worth waiting for, and the
// ticker is behind this.
const orgPublishTimeout = 2 * time.Second

// OrgPublisherConfig is what NewOrgPublisher needs. A nil Bus is a publisher that drops
// everything -- the honest state for a deployment with no Redis, which Status reports and
// `/health` surfaces.
type OrgPublisherConfig struct {
	Bus    OrgBus
	NodeID string
	Logger *slog.Logger
	// QueueDepth defaults to DefaultOrgQueueDepth.
	QueueDepth int
}

// OrgPublisher is `cadre-api`'s half: a bounded queue and one goroutine draining it.
//
// One goroutine rather than a publish per handler, and that is the ordering guarantee rather than
// an optimisation. A FIFO drained by a single writer on a single Redis connection is what makes
// `org` arrive before the `share` fan-out that followed it in the handler; a goroutine per call
// would race, and the ordering `DELETE /workspaces/{id}/members/{userId}` is written to preserve
// would be preserved on the api side and lost on the wire.
type OrgPublisher struct {
	bus    OrgBus
	nodeID string
	log    *slog.Logger

	outbound chan OrgMessage
	done     chan struct{}

	published atomic.Uint64
	dropped   atomic.Uint64
	failed    atomic.Uint64
	// failing is set when the most recent attempt did not land and cleared when one does. It is
	// what `/health` reads: a cumulative counter cannot say whether the carrier is broken *now*.
	failing atomic.Bool
}

func NewOrgPublisher(config OrgPublisherConfig) *OrgPublisher {
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	depth := config.QueueDepth
	if depth <= 0 {
		depth = DefaultOrgQueueDepth
	}
	return &OrgPublisher{
		bus: config.Bus, nodeID: sanitiseNodeID(config.NodeID), log: logger,
		outbound: make(chan OrgMessage, depth), done: make(chan struct{}),
	}
}

// Publish queues one decision. Never blocks, and is nil-safe so a caller does not branch.
func (p *OrgPublisher) Publish(message OrgMessage) {
	if p == nil || p.bus == nil {
		return
	}
	message.Node = p.nodeID
	select {
	case p.outbound <- message:
	default:
		p.failing.Store(true)
		if p.dropped.Add(1)%64 == 1 {
			// Sampled, for the reason Cluster.publish samples: a Redis that has stopped answering
			// would otherwise write one line per mutation.
			p.log.Error("cadre-api: the org-event queue is full, so an authorization decision is not "+
				"reaching the relay; a daemon will keep the role it was last told and a live socket "+
				"will keep its rooms until the relay's visibility sweep corrects it",
				"node", p.nodeID, "dropped", p.dropped.Load())
		}
	}
}

// Run drains the queue until ctx is done. Blocks; start it in a goroutine. A publisher with no bus
// returns immediately.
func (p *OrgPublisher) Run(ctx context.Context) {
	if p == nil {
		return
	}
	defer close(p.done)
	if p == nil || p.bus == nil {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case message := <-p.outbound:
			p.publish(message, ctx)
		}
	}
}

// Wait waits for the live queue consumer to stop before a shutdown drain takes ownership of the
// remaining FIFO.
func (p *OrgPublisher) Wait(ctx context.Context) bool {
	if p == nil || p.bus == nil {
		return true
	}
	select {
	case <-p.done:
		return true
	case <-ctx.Done():
		return false
	}
}

// Drain publishes queued decisions until the queue is empty or ctx expires.
func (p *OrgPublisher) Drain(ctx context.Context) {
	if p == nil || p.bus == nil {
		return
	}
	for {
		select {
		case message := <-p.outbound:
			p.publish(message, ctx)
		case <-ctx.Done():
			return
		default:
			return
		}
	}
}

func (p *OrgPublisher) publish(message OrgMessage, ctx context.Context) {
	// Keep a shutdown drain independent of the signal context. The per-message timeout bounds the
	// carrier call.
	publishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), orgPublishTimeout)
	err := p.bus.PublishOrg(publishCtx, message)
	cancel()
	if err != nil {
		p.failing.Store(true)
		if p.failed.Add(1)%64 == 1 {
			p.log.Error("cadre-api: could not publish an org decision to the relay; a daemon "+
				"will keep the role it was last told until the relay's visibility sweep or its "+
				"own reconnect corrects it",
				"node", p.nodeID, "kind", message.Kind, "error", err)
		}
		return
	}
	p.failing.Store(false)
	p.published.Add(1)
}

// OrgPublisherStatus is what `/health` can learn without a round trip.
type OrgPublisherStatus struct {
	// Configured is false when no carrier is wired at all.
	Configured bool
	// Failing is true when the most recent attempt -- a publish, or an enqueue against a full
	// queue -- did not land.
	Failing   bool
	Published uint64
	Dropped   uint64
	Failed    uint64
}

// Status is the publisher's own view of itself. Nil-safe: a nil publisher is an unconfigured one.
func (p *OrgPublisher) Status() OrgPublisherStatus {
	if p == nil {
		return OrgPublisherStatus{}
	}
	return OrgPublisherStatus{
		Configured: p.bus != nil, Failing: p.failing.Load(),
		Published: p.published.Load(), Dropped: p.dropped.Load(), Failed: p.failed.Load(),
	}
}

// Close releases the carrier.
func (p *OrgPublisher) Close() error {
	if p == nil || p.bus == nil {
		return nil
	}
	return p.bus.Close()
}

// --- the relay's half ----------------------------------------------------------------------------

// orgResyncQueueDepth bounds how many re-derivations may be waiting for the resync worker.
//
// The re-derivation is two indexed store reads, so it is done on its own goroutine rather than on
// the subscriber's: a subscriber that blocked on Postgres would stop delivering *every* org message,
// including the ones whose emit needs no database at all. Dropping when full is safe for the same
// reason the whole message is: the sweep re-derives the same users on its own timer.
const orgResyncQueueDepth = 1024

// OrgBusStatus is the relay's view of the carrier.
type OrgBusStatus struct {
	// Configured is false when no carrier is wired.
	Configured bool
	// Subscribed is true from the moment the carrier **confirmed** a subscription until that
	// subscription ends, and false while the loop is retrying a failed one.
	//
	// Two things it deliberately does not claim, because an independent review read more into an
	// earlier version of it than was there:
	//
	//   - It is not set on the *attempt*. Setting it when SubscribeOrg was called made an
	//     unreachable Redis flap `up`/`down` at the retry interval, so a probe could sample a
	//     healthy answer for a carrier that had never once connected.
	//   - It cannot see a reconnect *inside* a live subscription. go-redis reconnects under the
	//     channel, and messages published during that gap are gone with no cursor and no
	//     redelivery. Nothing at this layer can observe that, which is the ordinary condition
	//     pub/sub is chosen under -- and it is exactly what the visibility ticker is the floor for.
	Subscribed bool
	Received   uint64
	// Resynced counts users whose rooms were re-derived because of a message, and Dropped counts
	// re-derivations abandoned because the queue was full.
	Resynced uint64
	Dropped  uint64
}

// OrgBusStatus reports the carrier's state. The second return is false only for a nil server, so
// `/health` can distinguish "not wired into this reporter" from "wired and unconfigured" -- the
// second is a fault and the first is a fixture.
func (s *Server) OrgBusStatus() (OrgBusStatus, bool) {
	if s == nil {
		return OrgBusStatus{}, false
	}
	return OrgBusStatus{
		Configured: s.orgBus != nil,
		Subscribed: s.orgSubscribed.Load(),
		Received:   s.orgReceived.Load(),
		Resynced:   s.orgResynced.Load(),
		Dropped:    s.orgResyncDropped.Load(),
	}, true
}

// RunOrgBus subscribes to the org channel and applies what arrives, until ctx is done. Blocks;
// start it in a goroutine. A relay with no carrier returns immediately.
func (s *Server) RunOrgBus(ctx context.Context) {
	// The resync worker runs with or without a carrier: the relay's own share routes queue to it
	// too (emitToUplink), and a single-node relay has no bus at all.
	go s.runOrgResync(ctx)
	if s.orgBus == nil {
		return
	}
	for ctx.Err() == nil {
		// Set by the carrier on confirmation, cleared unconditionally when the subscription ends.
		// Not set here: see OrgBusStatus.Subscribed for the flap that produced.
		err := s.orgBus.SubscribeOrg(ctx, s.DeliverOrg, func() { s.orgSubscribed.Store(true) })
		s.orgSubscribed.Store(false)
		if err != nil && ctx.Err() == nil {
			s.log.Error("relay: the org-event subscriber stopped; membership and share decisions "+
				"made by cadre-api are not reaching this node's sockets, and only the visibility "+
				"sweep is enforcing them. Retrying",
				"error", err)
			select {
			case <-ctx.Done():
			case <-time.After(time.Second):
			}
		}
	}
}

// DeliverOrg applies one decision to this node's sockets.
//
// Exported because it is the seam a test drives directly, and because it is the whole of what
// another process can cause here: one function's worth of reading answers "what can cadre-api make
// this relay do".
//
// The emit is synchronous and the re-derivation is queued, which is what preserves the api's
// ordering on the wire while keeping a database read off the subscriber's goroutine. A room left a
// moment after the event is the same lag the sweep has always had -- see visibility.go on why a
// room left is not an event un-sent.
func (s *Server) DeliverOrg(message OrgMessage) {
	s.orgReceived.Add(1)
	switch message.Kind {
	case OrgKindOrg:
		if message.Event == nil {
			return
		}
		payload := event("org", message.Event)
		for _, userID := range message.UserIDs {
			if userID == "" {
				continue
			}
			// One emit per user, addressed to that user's own room. Not the workspace room: the
			// audience is the `userIds` the api decided, and a workspace room would deliver to
			// members the api chose not to tell.
			s.hub.emit(payload, userRoom(userID))
		}
		if orgChangesThatMoveMembership[message.Event.Change] {
			s.entitlementsMayHaveNarrowed(message.UserIDs...)
			s.queueOrgResync(message.UserIDs...)
		}
	case OrgKindShare:
		if message.Share == nil || message.Share.MachineID == "" {
			return
		}
		// A `share` can narrow as well as widen: a role change, or a `denied` row. So it bumps too.
		s.entitlementsMayHaveNarrowed(message.Share.UserID)
		s.hub.emit(event("share", message.Share), uplinkRoom(message.Share.MachineID))
		// A full re-derivation rather than a bare join, for `live-core.ts`'s reason: this kind
		// carries two different things -- a real `Share` row, and a `MachineShareInfo` fanned out
		// per machine purely to tell a daemon a role with no `Share` behind it -- and a blind join
		// would put a user in a room their entitlement does not come from. A resync is subtractive,
		// so the same call also *removes* the room when the grant is gone.
		s.queueOrgResync(message.Share.UserID)
	case OrgKindShareRevoked:
		if message.Revoked == nil || message.Revoked.MachineID == "" {
			return
		}
		s.entitlementsMayHaveNarrowed(message.Revoked.UserID)
		s.hub.emit(event("share.revoked", message.Revoked), uplinkRoom(message.Revoked.MachineID))
		s.queueOrgResync(message.Revoked.UserID)
	}
}

// queueOrgResync asks for these users' visibility rooms to be re-derived. Never blocks.
func (s *Server) queueOrgResync(userIDs ...string) {
	for _, userID := range userIDs {
		if userID == "" {
			continue
		}
		select {
		case s.orgResync <- userID:
		default:
			if s.orgResyncDropped.Add(1)%64 == 1 {
				s.log.Warn("relay: the org re-derivation queue is full, so a membership change is "+
					"not being applied to live sockets immediately; the visibility sweep will "+
					"correct them on its next tick",
					"dropped", s.orgResyncDropped.Load())
			}
		}
	}
}

// runOrgResync re-derives one user's rooms at a time.
//
// Serial, for VisibilityWatcher.Sweep's reason: a goroutine per user turns a burst of membership
// changes into a burst of concurrent queries against a pool sized for the connection path.
func (s *Server) runOrgResync(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case userID := <-s.orgResync:
			conns := s.hub.membersIn(userRoom(userID))
			if len(conns) == 0 {
				// Nothing connected here. Another node holds their socket and applies the same
				// message to it; this node has nothing to correct.
				continue
			}
			if _, _, err := s.resyncVisibility(ctx, userID, conns); err != nil {
				// Fails open, exactly as the sweep does: an unreachable database is not evidence of
				// a revocation. The sweep retries on its own timer, which is what makes this loop's
				// failure late rather than permanent.
				s.log.Warn("relay: could not re-derive a user's visibility after an org event; "+
					"their rooms are unchanged until the next visibility sweep",
					"user", userID, "error", err)
				continue
			}
			s.orgResynced.Add(1)
		}
	}
}

// uplinkRoom is where a machine's own daemon connection sits. Written as a function rather than
// spelled inline for the fourth time, because this file addresses it from two branches.
func uplinkRoom(machineID string) string { return "uplink:" + machineID }
