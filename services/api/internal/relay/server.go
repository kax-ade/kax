package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// Verifier is the token check. `*auth.Verifier` satisfies it, and it is stated as an interface
// for one reason: so this package cannot grow a second verifier. There is one implementation,
// it is the one `cadre-api` uses on its own routes, and the seam exists so a test can inject a
// clock rather than so an alternative can be written.
type Verifier interface {
	Verify(ctx context.Context, token string) (auth.Principal, error)
}

// Config is what a Server needs. Every field is required except Logger and Presence.
type Config struct {
	Store Store
	// Registry is the write side (§10.1's registry half: `Session` and `MachineFence`). Required:
	// a relay with no registry store would accept an `uplink.hello` and silently forget it, which
	// is the failure this whole slice exists to remove.
	Registry RegistryStore
	Verifier Verifier
	Logger   *slog.Logger
	// Presence defaults to a fresh tracker. Injectable so a test can inspect one; there is
	// deliberately no interface here, because there is one implementation -- the Redis-backed
	// variant is the *same* tracker with a Cluster attached (presence.go), rather than a second
	// type with a second set of bugs.
	Presence *PresenceTracker
	// Cluster is the multi-node seam. **Nil is the supported single-node configuration**, not a
	// degraded one: with no cluster this server behaves exactly as it did before cluster.go
	// existed, which is why no pre-existing test needed changing. See cluster.go.
	Cluster *Cluster
	// OrgBus is the cross-process carrier for `cadre-api`'s org decisions. Unlike Cluster, **nil
	// is a degraded configuration rather than a supported one**: the api always serves the routes
	// that raise these events, so a relay with no carrier is one that keeps a revoked role on a
	// daemon until it reconnects. `/health` says so; see orgbus.go and OrgBusStatus.
	OrgBus OrgBus
	// HandshakeTimeout defaults to the protocol's HandshakeTimeout.
	HandshakeTimeout time.Duration
	// MaxMessageBytes defaults to the protocol's MaxMessageBytes.
	MaxMessageBytes int64
	// Sockets bounds the WebSocket connections this node holds, per client and in total. Zero
	// fields take their defaults. See sockets.go.
	Sockets SocketLimits
	// MaxRunningSessionsPerMachine is the soft quota on a machine's running sessions (#747). Zero
	// takes DefaultMaxRunningSessionsPerMachine.
	MaxRunningSessionsPerMachine int
	// RateLimit is the per-client bound Handler puts in front of the REST surface. The **zero
	// value is the TypeScript relay's policy** -- 100 requests a minute per client address -- not
	// "no limiter". See Handler for what it covers and what it deliberately does not.
	RateLimit RateLimit
}

// RateLimit is the policy this relay's limiter runs. See internal/ratelimit.
type RateLimit struct {
	// Global is the bucket every non-exempt path is counted against. Zero takes 100/minute.
	//
	// There is no second, tighter bucket here as there is on `cadre-api`, because this binary
	// serves no credential route: `/auth/login` and the device flow are the identity service's,
	// and this relay's REST surface is §6's archive control plane, every route of which is Bearer
	// authenticated. A credential bucket over a path set this process does not serve would be a
	// configuration knob with nothing behind it.
	Global ratelimit.Policy
	// Trust decides whether `X-Forwarded-For` may name the bucket. **Zero trusts nothing**, and
	// that default is a security decision rather than an omission: see ratelimit.Trust.
	Trust ratelimit.Trust
	// Shared moves the counters to Redis so the limit holds across nodes. Zero counts per
	// process. See internal/ratelimit/redis.go.
	Shared ratelimit.Shared
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
}

// Server is the `/relay/v1` ingress. Safe for concurrent use.
type Server struct {
	store            Store
	registry         RegistryStore
	presence         *PresenceTracker
	machines         *machineRegistry
	cluster          *Cluster
	archiveEvents    chan archiveDelivery
	verifier         Verifier
	log              *slog.Logger
	hub              *Hub
	handshakeTimeout time.Duration
	maxMessageBytes  int64
	nextID           atomic.Uint64
	// announceStripes serialise one subject's presence transitions against each other. See
	// Server.announce for why the announcement needs a lock of its own and why it is striped.
	announceStripes [announceStripeCount]sync.Mutex
	// visibilityStripes serialise one *user's* re-derivation against itself, so the visibility
	// sweep and an org message cannot interleave a stale read with a fresh apply. See
	// Server.resyncVisibility for the room that would otherwise be rejoined after being revoked.
	visibilityStripes [announceStripeCount]sync.Mutex
	// revocations is installed by NewRevocationWatcher, before anything is served, and is nil
	// when no watcher runs (a relay with no epoch database -- see cmd/cadre-relay). Read on every
	// handshake; see dropIfRevoked.
	revocations atomic.Pointer[RevocationWatcher]
	// limiter is the per-client request bound Handler wraps the mux in. See ExemptPaths.
	limiter *ratelimit.Middleware
	// sockets is the per-client connection cap on Path, keyed as the limiter keys a client
	// (trust, then ratelimit.BucketKey). See sockets.go.
	sockets *socketLimiter
	trust   ratelimit.Trust
	// maxRunningSessions is the per-machine running-session quota, and sessionQuotaLogged is when
	// each machine's refusal was last logged (machine id -> time.Time). See sessionFitsQuota.
	maxRunningSessions int
	sessionQuotaLogged sync.Map
	// targetedWithNoRecipient counts the payloads addressed at one named recipient that found no
	// connection in that recipient's room on this node. Named for what it measures rather than for a
	// drop: see fanoutTargeted for why only the targeted path is counted, and for the two things this
	// number is deliberately not (a delivery receipt, and a fault on a clustered deployment).
	targetedWithNoRecipient atomic.Uint64
	// stages is the open-socket count by stage, for /metrics. See metrics.go.
	stages socketStages

	// The org plane's inbound half. orgBus is nil when no carrier is configured, orgResync is the
	// bounded queue behind DeliverOrg's re-derivations, and the counters are what `/health`
	// reports. See orgbus.go.
	orgBus           OrgBus
	orgResync        chan string
	orgSubscribed    atomic.Bool
	orgReceived      atomic.Uint64
	orgResynced      atomic.Uint64
	orgResyncDropped atomic.Uint64

	// routeEpochs voids machine connections' cached recipient verdicts about a user whenever this
	// node learns that user's entitlement may have narrowed. See routeauth.go.
	routeEpochs userEpochs
}

func NewServer(config Config) (*Server, error) {
	switch {
	case config.Store == nil:
		return nil, errors.New("relay: a server needs a store")
	case config.Registry == nil:
		return nil, errors.New("relay: a server needs a registry store")
	case config.Verifier == nil:
		return nil, errors.New("relay: a server needs a token verifier")
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	timeout := config.HandshakeTimeout
	if timeout <= 0 {
		timeout = HandshakeTimeout
	}
	limit := config.MaxMessageBytes
	if limit <= 0 {
		limit = MaxMessageBytes
	}
	presence := config.Presence
	if presence == nil {
		presence = NewPresenceTracker()
	}
	// Built here rather than in Handler so that a Server built once and handed to two Handler
	// calls counts against one set of buckets rather than two -- two limiters over one process is
	// twice the limit, arrived at by accident.
	limiter := ratelimit.New(ratelimit.Config{
		Global: config.RateLimit.Global,
		Exempt: ExemptPaths,
		Trust:  config.RateLimit.Trust,
		Shared: config.RateLimit.Shared,
		Now:    config.RateLimit.Now,
	})
	// Attached before the server is returned and therefore before anything is served, so nothing
	// reads `cluster` while it is being written.
	presence.shareVia(config.Cluster)
	return &Server{
		store:            config.Store,
		registry:         config.Registry,
		presence:         presence,
		machines:         newMachineRegistry(config.Cluster),
		cluster:          config.Cluster,
		archiveEvents:    make(chan archiveDelivery, 128),
		verifier:         config.Verifier,
		log:              logger,
		hub:              NewHub(),
		handshakeTimeout: timeout,
		maxMessageBytes:  limit,
		limiter:          limiter,
		sockets:          newSocketLimiter(config.Sockets, logger),
		maxRunningSessions: func() int {
			if config.MaxRunningSessionsPerMachine > 0 {
				return config.MaxRunningSessionsPerMachine
			}
			return DefaultMaxRunningSessionsPerMachine
		}(),
		trust:     config.RateLimit.Trust,
		orgBus:    config.OrgBus,
		orgResync: make(chan string, orgResyncQueueDepth),
	}, nil
}

// ExemptPaths are the two paths no rate-limit bucket applies to.
//
// # `/health`
//
// A 429 is not "this process is alive". A monitor or an orchestrator reading only the status code
// would declare a perfectly healthy relay dead and restart it, which is the exact failure the
// route exists to prevent -- and it is why `packages/relay/src/app.ts` sets `rateLimit: false` on
// the same route. The cost is an unmetered endpoint, which is why the probes behind it are cached
// and single-flighted (health.go): the work an anonymous flood can induce is one round trip per
// dependency per cache interval, not one per request.
//
// # `/relay/v1`, the WebSocket upgrade
//
// The decision, and the argument, because a rejected upgrade and a rejected request are not the
// same thing to a client:
//
//  1. **Parity says no.** The TypeScript relay's limiter never applied here. `@fastify/rate-limit`
//     runs on Fastify's `onRequest` hook, and neither WebSocket ingress goes through Fastify's
//     request pipeline: socket.io is constructed on `app.server` and `attachRawWebSocketIngress`
//     registers its own `server.on("upgrade", ...)` listener (live-ws.ts). Both take the socket
//     off Node's `upgrade` event, which Fastify's hooks never see. So limiting it here would be a
//     new restriction introduced under the banner of restoring one.
//  2. **A 429 on an upgrade cannot be read.** The browser `WebSocket` API surfaces a failed
//     handshake as an untyped error event with no status and no headers, so `Retry-After` -- the
//     entire point of answering 429 rather than dropping the connection -- reaches nobody. The
//     daemon and CLI go through a reconnect loop that observes a closed socket. A limit whose
//     signal cannot be received is not a limit, it is an outage with extra steps.
//  3. **The connection path has its own bounds, and they are tighter than a counter.** An
//     unauthenticated socket is closed after HandshakeTimeout (10s) with close code 4408; every
//     frame is capped at MaxMessageBytes; and the protocol admits nothing until a `hello` carries
//     a verified bearer token. What a flood of upgrades costs is bounded by those, not by how many
//     requests a minute an address may make.
//
// What that leaves unbounded is honest to state: an anonymous caller can open sockets and hold
// each for ten seconds without authenticating. That is a connection-count problem, and the tool
// for it is a connection limit (per-IP concurrent sockets, or the listener's own accept bound) --
// not a request-rate limit that cannot deliver its own refusal. It is named here rather than
// silently covered by a mechanism that does not fit.
//
// `/ready` is exempt for `/health`'s reason, and reads the same cached report.
var ExemptPaths = []string{HealthPath, ReadyPath, Path}

// fanout delivers one already-serialized payload to the rooms it names, here and on every other
// node.
//
// # This is the *only* thing that crosses, and it crosses as an address
//
// Every cross-node delivery in this relay goes through this one function, so the answer to "what
// can another node cause to be delivered to my sockets" is a single call site's worth of reading.
// What travels is the payload and the room names; the *membership* stays where it was derived. A
// socket receives a crossed event because this node's own handshake or this node's own visibility
// sweep put it in that room -- see FanoutMessage for why that is what keeps the lattice from
// widening.
//
// Local delivery happens first and unconditionally. A Redis that is down, slow, or misconfigured
// therefore costs other nodes' clients, never this node's, and a single-node relay never enters the
// second branch at all.
func (s *Server) fanout(payload []byte, rooms ...string) {
	s.hub.emit(payload, rooms...)
	s.cluster.publish(payload, rooms)
}

// fanoutTargeted is fanout for a payload addressed at **one named recipient**, and it counts the
// deliveries that reach nobody here.
//
// # Why only the targeted path is instrumented
//
// A broadcast into an empty room is the ordinary state of a relay: nobody is watching that session,
// and a counter over it would be pure noise. A payload addressed at one user or one machine is the
// opposite -- something decided that *this* recipient should have it, so zero recipients is a fact
// worth having in a log. Before issue #216 the only symptom anywhere in the system was a test
// deadline expiring, which is why the admission window it fixes took a CI flake plus a review pass
// to find. The three call sites are the targeted branch of `onMachineFrame`, `onMachineSignal`, and
// `upsertKeyGrant`; deliverFanout is excluded (the publishing node addressed every node, so most
// nodes hold none of the recipients), and so is `uplink:<id>` (an offline machine is an ordinary
// state, not a lost delivery).
//
// # What the count is not
//
// It is **membership, not a delivery receipt**. Hub.emit reports how many connections held the room,
// and a connection that is in the room but already tearing down swallows the payload in Conn.send --
// so a peer that vanished a microsecond ago counts as reached. Closing that gap would mean threading
// a per-connection "was it queued" answer back through the fan-out, and it would still not mean
// delivered, because the write can fail afterwards. Membership is the fact this counter can state
// exactly, and it is the fact issue #216 was about: whether anybody had joined the room the payload
// was addressed to.
//
// And on a clustered deployment it is not a fault at all -- the recipient is expected to be on
// another node -- which is why noteUndeliveredTargeted logs at debug there.
//
// `kind` names the payload in the log line, because "a targeted frame was lost" and "a key grant was
// lost" want different responses: a frame or a signal is gone, whereas a key grant was stored before
// it was pushed and is still readable over `GET /machines/{id}/keys`.
func (s *Server) fanoutTargeted(payload []byte, room, kind string) {
	delivered := s.hub.emit(payload, room)
	s.cluster.publish(payload, []string{room})
	if delivered == 0 {
		s.noteUndeliveredTargeted(room, kind)
	}
}

// noteUndeliveredTargeted records a targeted payload that found no recipient on this node.
//
// Sampled at one line in sixty-four, like queueOrgResync's drop: the shape this reports is a burst
// -- one peer addressing a recipient that is not here will usually do it many times -- and a line
// per occurrence is how an incident becomes a disk-full incident.
//
// A warning on a single-node relay, where "not here" is the whole truth, and debug when a cluster is
// attached, where it is not: fanoutTargeted has already published the same payload to every other
// node, and the node holding the recipient is expected to be a different one.
//
// The warning names **both** causes rather than asserting the interesting one. A recipient who is
// simply not connected is ordinary -- a machine may seal a key grant for somebody who is offline,
// and a signal may race a tab closing -- so the line says what was not delivered and to which room,
// and leaves the diagnosis to whoever knows whether that recipient should have been there. `payload`
// is what makes it actionable: a `key.grant` has a stored fallback the grantee can still read, a
// `frame` or a `signal` has none.
func (s *Server) noteUndeliveredTargeted(room, kind string) {
	total := s.targetedWithNoRecipient.Add(1)
	if total%64 != 1 {
		return
	}
	if s.cluster != nil {
		s.log.Debug("relay: a targeted payload found no recipient on this node; another node may "+
			"hold it",
			"room", room, "payload", kind, "count", total)
		return
	}
	s.log.Warn("relay: a targeted payload found no recipient, so nothing was delivered and nothing "+
		"retries it; either that recipient is not connected or it had not joined its room yet",
		"room", room, "payload", kind, "count", total)
}

// deliverFanout applies another node's message to this node's rooms. Never re-publishes: the
// publisher already addressed every node, and a re-publish would be a broadcast storm with no
// hop count to stop it.
func (s *Server) deliverFanout(message FanoutMessage) {
	if s.cluster == nil || len(message.Payload) == 0 || len(message.Rooms) == 0 {
		return
	}
	s.cluster.received.Add(1)
	for _, room := range message.Rooms {
		switch {
		case strings.HasPrefix(room, archiveUplinkPrefix):
			s.queueArchiveEvent(room, message.Payload)
			continue
		case strings.HasPrefix(room, "session:"):
			machineID := message.Machine
			if machineID == "" {
				// From a node that predates FanoutMessage.Machine. A session frame still names its
				// machine -- every node has always forced that to the sender's own id -- so it is
				// scoped from the payload; anything else is delivered as that node would have.
				machineID = frameMachineID(message.Payload)
			}
			if machineID != "" {
				s.hub.emitScoped(message.Payload, room, machineID)
				continue
			}
		case strings.HasPrefix(room, "uplink:"):
			// A revocation announced by another node's own routes reaches this node only as the frame
			// it sends the daemon. This node may hold the daemon's uplink -- whose recipient cache
			// must drop the user -- or the user's sockets, whose attachments must be re-checked.
			if revoked, ok := revokedShare(message.Payload); ok {
				s.entitlementsMayHaveNarrowed(revoked.UserID)
				s.queueOrgResync(revoked.UserID)
			}
		}
		s.hub.emit(message.Payload, room)
	}
}

// frameMachineID reads the machine id out of a serialized `frame` event, or "" for anything else.
func frameMachineID(payload []byte) string {
	var envelope struct {
		Type string `json:"type"`
		Data struct {
			MachineID string `json:"machineId"`
		} `json:"data"`
	}
	if !bytes.Contains(payload, []byte(`"frame"`)) || json.Unmarshal(payload, &envelope) != nil || envelope.Type != "frame" {
		return ""
	}
	return envelope.Data.MachineID
}

// revokedShare reads a serialized `share.revoked` event, and reports whether that is what it was.
func revokedShare(payload []byte) (ShareRevoked, bool) {
	if !bytes.Contains(payload, []byte(`"`+machineRevokedEvent+`"`)) {
		return ShareRevoked{}, false
	}
	var envelope struct {
		Type string       `json:"type"`
		Data ShareRevoked `json:"data"`
	}
	if json.Unmarshal(payload, &envelope) != nil || envelope.Type != machineRevokedEvent || envelope.Data.UserID == "" {
		return ShareRevoked{}, false
	}
	return envelope.Data, true
}

// fanoutToSession delivers one payload into a session's room, reaching only the connections that
// joined it against machineID -- on this node and on every other. Every emitter that addresses a
// `session:` room goes through here: a machine's session frame, presence, and mention state. See
// Hub.emitScoped for why the room name alone is not enough.
func (s *Server) fanoutToSession(payload []byte, sessionID, machineID string) {
	room := "session:" + sessionID
	s.hub.emitScoped(payload, room, machineID)
	s.cluster.publishScoped(payload, []string{room}, machineID)
}

// RunCluster runs the cross-node publisher, subscriber and heartbeat until ctx is done. Blocks;
// start it in a goroutine. A single-node relay returns immediately.
func (s *Server) RunCluster(ctx context.Context) {
	if s.cluster == nil {
		return
	}
	go s.runHeartbeat(ctx)
	go s.runArchiveDeliveries(ctx)
	s.cluster.Run(ctx, s.deliverFanout)
}

// runHeartbeat re-asserts everything this node holds in the shared hashes, so nothing it is holding
// is evicted while it is alive -- and so anything a failed write left missing is put back.
//
// Derived from the trackers rather than from a list maintained alongside them, for the reason
// Hub.connectionsByUser gives: a second index is a second place for the same fact to be wrong, and
// the failure it produces here -- a subject missing from the set -- is a live machine going silently
// offline ninety seconds later, which is exactly the kind of bug a periodic task hides well.
func (s *Server) runHeartbeat(ctx context.Context) {
	if !s.cluster.hasShared() {
		return
	}
	ticker := time.NewTicker(s.cluster.heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			state := s.presence.sharedState()
			for key, fields := range s.machines.sharedState() {
				state[key] = fields
			}
			s.cluster.assert(ctx, state)
		}
	}
}

// Handler mounts the ingress on Path, the health route on HealthPath, the archive control plane and
// the machine plane when they are supplied, and nothing else.
//
// Every other path is 404. `/health` is not a REST route -- it is what a container healthcheck
// asks, it carries no principal's data, and a relay that could not be probed could not be deployed.
// The other two *are* REST, and they are the two groups of §9's routes this binary serves, both by
// the prefix partition of spec §3: §6 keeps the archive control plane relay-side because every chunk
// operation is authorised against `public."MachineFence"`, which is this service's own table, and
// `/machines/*` plus `/ice-servers` are connection state. archive_routes.go and machines.go each list
// their paths and say what a caller asking for anything else under them gets.
//
// A nil reporter mounts no health route at all, nil archive routes mount no `/archives` at all, and
// nil machine routes mount no `/machines` at all -- which is the honest answer for a Server built by
// a test or a deployment that configured neither: a route reporting `disabled` for everything would
// look like a deployment decision rather than an absence, and an `/archives` that 500s on every call
// would look like an outage rather than a relay that was never given an archive store.
func (s *Server) Handler(health *HealthReporter, archive *ArchiveRoutes, machines *MachineRoutes) http.Handler {
	mux := http.NewServeMux()
	mux.Handle(Path, s)
	if health != nil {
		mux.Handle(HealthPath, health)
		mux.Handle(ReadyPath, health.Readiness())
	}
	if archive != nil {
		archive.register(mux)
	}
	if machines != nil {
		machines.register(mux)
	}
	// The per-client bound, in front of the mux rather than inside a route -- which is what makes
	// it run before authentication, as `@fastify/rate-limit`'s `onRequest` hook does. Two of the
	// three path groups above are exempt; ExemptPaths carries the argument for each.
	return s.limiter.Wrap(observe.Routes(mux))
}

// ServeHTTP upgrades one request.
//
// No subprotocol is negotiated and no query parameter is read (§1) -- in particular not a
// token, which is the point of putting the credential in the first message: query strings land
// in access logs, proxy logs and Referer headers.
//
// InsecureSkipVerify is set, and the reason is not laziness. coder/websocket's Origin check
// compares the Origin header's host against the Host header, which is a browser-CSRF defence
// for a cookie-authenticated endpoint. This endpoint has no ambient authority at all: it is
// unauthenticated until a `hello` carries a bearer token, and a browser cannot be made to send
// one it does not have. Meanwhile the check breaks every non-browser client -- the daemon, the
// CLI, the conformance suite -- behind any reverse proxy that rewrites Host. The TypeScript
// ingress performs no origin check either, so enabling one here would be a behavioural
// divergence dressed as hardening.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// The connection cap comes first, before Accept, so a refused socket costs one response.
	// See sockets.go.
	client := ratelimit.BucketKey(ratelimit.ClientIP(r, s.trust))
	slot, refusal := s.sockets.admit(client)
	if refusal != socketAdmitted {
		refuseSocket(w, refusal, s.handshakeTimeout) // logged, sampled, by admit
		return
	}
	defer slot.release()

	socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		// Accept has already written a response.
		s.log.Debug("relay: upgrade refused", "error", err)
		return
	}
	socket.SetReadLimit(s.maxMessageBytes)

	conn := newConn(fmt.Sprintf("go-%d", s.nextID.Add(1)), socket, s.hub)
	conn.slot = slot
	conn.requestID = observe.RequestID(r.Context())
	conn.openedAt = time.Now()
	s.serve(r.Context(), conn)
}

// serve is the read loop: handshake, then dispatch until the peer or the relay closes.
func (s *Server) serve(ctx context.Context, conn *Conn) {
	defer s.hub.remove(conn)

	// The lifecycle lines (#749): opened here, authenticated after the handshake, closed on the way
	// out. Together with the request id they answer "why did my teammate not see my session"
	// without a debugger: which principal connected, which rooms it asked for and got, and how and
	// after how much traffic it ended.
	s.log.Info("relay: connection opened", "connection", conn.id, "request_id", conn.requestID)
	s.stages.pending.Add(1)
	stage := &s.stages.pending
	defer func() {
		stage.Add(-1)
		s.logClosed(conn)
	}()

	// The handshake deadline is a timer rather than a context on the first Read, because the two
	// produce different close codes: a cancelled Read tears the socket down without a close
	// frame, and §3 requires 4408.
	//
	// A compare-and-swap decides the race between the deadline and a successful handshake, not a
	// "has it finished yet" check. The first version read a `done` channel and could be
	// descheduled between reading it and closing the connection -- so a handshake that had
	// already succeeded and sent `ready` could be torn down with 4408 afterwards. Caught by an
	// independent review. With a CAS exactly one side wins: either the timer closes the
	// connection and no `ready` is ever written, or `ready` goes out and the timer can no longer
	// fire. `settled` is the seam through which handshake learns which.
	var settled atomic.Bool
	timer := time.AfterFunc(s.handshakeTimeout, func() {
		if settled.CompareAndSwap(false, true) {
			conn.closeWith(CloseHandshakeTimeout, "handshake timeout")
		}
	})
	defer timer.Stop()

	admitted, ok := s.handshake(ctx, conn, &settled)
	timer.Stop()
	if !ok {
		return
	}
	conn.principal = admitted.principal
	// No longer an anonymous socket: it now counts against the looser per-client bound only.
	conn.slot.authenticate()
	stage.Add(-1)
	if admitted.principal.IsUser() {
		stage = &s.stages.user
	} else {
		stage = &s.stages.machine
	}
	stage.Add(1)
	s.log.Info("relay: connection authenticated", "connection", conn.id, "request_id", conn.requestID,
		"principal_kind", string(admitted.principal.Kind), "principal", observe.HashID(admitted.principal.ID))

	// `ready` means attached (issue #216, doc §3). Everything that makes this connection
	// *operational* happens before the byte goes out: the principal room, the revocation re-check,
	// and attach's visibility rooms. So a peer that has read `ready` is in every room its own
	// admission entitles it to, and a targeted frame another connection addresses at it the instant
	// afterwards is delivered rather than fanned out to a room nobody had joined yet.
	//
	// The alternative -- publishing a separate attachment milestone and leaving `ready` where it was
	// -- was rejected: it moves a server-side ordering problem onto every client and every future
	// SDK, for a guarantee clients reasonably assume `ready` already gives them.
	//
	// The rooms a principal holds from the handshake. A user joins `user:<id>` so a machine
	// can address a targeted frame at them; a machine joins `uplink:<id>` so a client's frame
	// can reach it.
	//
	// Named by principalRoom rather than concatenated here, because the revocation sweep has to
	// address the *same* room from an outbox subject: two spellings of one fact is how a
	// revocation ends up sweeping a room nothing joins.
	if room, ok := principalRoom(admitted.principal.Kind, admitted.principal.ID); ok {
		s.hub.join(conn, room)
		// Publish, then re-check. The token was verified against a floor read *before* this
		// connection was in any room, so a revocation that landed in between would have swept an
		// empty room and been consumed. RevocationWatcher's package comment has the ordering
		// argument in full; the short version is that one of the two always sees the other.
		//
		// The encoded `ready` is handed over because this runs before `ready` is written and the
		// refusal has to stay byte-identical on the wire: see dropIfRevoked.
		if s.dropIfRevoked(conn, room, admitted.ready) {
			return
		}
	}
	// #869: a token minted for a device also seats the connection in the device's room, so
	// revoking that device drops this socket -- and only the sockets of that device, not the
	// account's others. The same publish-then-re-check pair as the principal room.
	if deviceID := admitted.principal.DeviceID; deviceID != "" {
		room := deviceRoom(deviceID)
		s.hub.join(conn, room)
		if s.dropIfRevoked(conn, room, admitted.ready) {
			return
		}
	}

	state, announceArrival := s.attach(ctx, conn, admitted.visibility)
	// Detached with the request's *values* but not its cancellation, and bounded. The HTTP server
	// cancels `r.Context()` on shutdown, and a teardown that inherited that would skip its store
	// reads exactly when a deploy is closing every uplink at once -- leaving every machine on this
	// node reported online forever to every client that was watching.
	defer func() {
		teardownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), teardownBudget)
		defer cancel()
		s.detach(teardownCtx, conn, state)
	}()

	conn.send(admitted.ready)
	// A user's own `registry.user.online` is the one thing held back until after `ready`, so no
	// existing client observes a changed ordering on its own socket -- the single real cost of
	// reordering, and one deferred send buys it back. Nothing *inbound* is deferred with it: the
	// presence count was already incremented inside attach, under the announce stripe, because
	// hoisting the decision out here would let a departure be announced between the increment and
	// the broadcast. Deferring only the *send* is safe because the count can fall back to zero
	// only through this connection's own detach, which runs on this goroutine strictly after this
	// line. nil for a machine principal, whose `registry.machine.online` goes to the machine's
	// audience and never to `uplink:<id>`.
	if announceArrival != nil {
		announceArrival()
	}
	// The badge seed, after `ready` for the same reason `registry.user.online` is: nothing before
	// `ready` may be new on an existing client's socket. A user hears what they are owed across
	// **every** machine, including ones that are offline right now -- which is the case Phase 1 could
	// not serve at all, since the only daemon that knew was the one not running.
	s.seedUserMentions(ctx, conn, admitted.principal.IsUser(), admitted.principal.ID)

	for {
		messageType, raw, err := conn.ws.Read(ctx)
		if err != nil {
			// Includes the peer's close, a read past the size ceiling (coder/websocket has
			// already answered 1009), and the HTTP server's context going away. The peer's own
			// code, when it sent one, is kept for the close line: "the client closed with 1001"
			// and "the relay dropped it" are different bug reports.
			conn.notePeerClose(err)
			reason := ""
			if websocket.CloseStatus(err) == -1 {
				// Not a close frame: a read past the size ceiling (the library has already sent
				// 1009 itself), a broken connection, or shutdown. Say which, rather than recording
				// a clean 1000 the wire never carried. The library's error text names no secret.
				reason = "read error: " + err.Error()
				if len(reason) > 160 {
					reason = reason[:160]
				}
			}
			conn.closeWith(int(websocket.StatusNormalClosure), reason)
			return
		}
		conn.messagesIn.Add(1)
		conn.bytesIn.Add(int64(len(raw)))
		metricFrames.Inc("in")
		metricBytes.Add(float64(len(raw)), "in")
		if messageType != websocket.MessageText {
			// Never valid: everything on this seam is sealed base64 inside a JSON payload
			// (§7). Refused rather than dropped so an implementer finds out immediately.
			conn.closeWith(CloseProtocol, "binary frames are not supported")
			return
		}
		envelope, err := decodeEnvelopeBorrowed(raw)
		if err != nil {
			// Ignored, not refused (§2). Only the *first* message has to be well formed.
			continue
		}
		s.dispatch(ctx, conn, state, envelope)
	}
}

// connState is the per-connection bookkeeping the registry needs, and it needs no lock.
//
// Every field is read and written from exactly one goroutine: the connection's own read loop, and
// its deferred teardown, which runs on that same goroutine. Nothing else reaches in -- a fenced
// uplink is closed through Conn, not through its state. The *shared* structures a handler touches
// (the hub, the presence tracker, the machine registry) each carry their own lock.
type connState struct {
	// user is nil for a machine principal. There is no machine half: an uplink's only per-connection
	// state was the set of sessions it had reported local viewers for, and that moved to
	// machineRegistry -- see the comment on its presenceSessions field for the leak that motivated
	// the move.
	user *userState
	// machine is nil for a user principal: the routing cache a machine's frames are authorized
	// from (routeauth.go). Not registry state, so the note above about presenceSessions stands.
	machine *machineState
}

type userState struct {
	displayName string
	// avatarVersion names which profile picture this person has, or "" for none. Read once at
	// attach and not refreshed: a change is uploaded to `cadre-api`, which holds no socket here, so
	// there is nothing to refresh *from*. See `Viewer.avatar` in the protocol.
	//
	// **What that costs, stated exactly, because the obvious guess is wrong.** A later roster does
	// not help: PresenceTracker keeps the token it was handed at the join, so every rebuild reprints
	// this same snapshot. The only thing that refreshes it is *the uploader* reconnecting -- their
	// own client already renders the new picture, and everyone else keeps drawing the old one until
	// then. Closing that window needs a push (a `registry.user.avatar` broadcast) rather than a
	// fresher read here, which is why this field is a snapshot and says so.
	avatarVersion string
	// joined is sessionId -> the machine that session runs on, for every session this connection
	// holds. The machine id is remembered rather than re-read at teardown because the session row
	// may already be gone by then -- a machine that removed a session and disconnected leaves a
	// viewer whose `viewer.left` would otherwise have nowhere to go.
	//
	// Guarded by joinedMu, because two goroutines write it: this connection's read loop (join,
	// leave, teardown) and the attachment re-check (Server.evictViewer), which retires the viewer
	// of a session room the lattice no longer grants (issue #870). Whoever deletes an entry is the
	// one that retires it, so a viewer is retired exactly once whichever of the two gets there
	// first.
	joinedMu sync.Mutex
	joined   map[string]string
}

// takeJoined removes and returns every held session, for the teardown.
func (u *userState) takeJoined() map[string]string {
	u.joinedMu.Lock()
	defer u.joinedMu.Unlock()
	held := u.joined
	u.joined = map[string]string{}
	return held
}

// attach joins the rooms a principal's *visibility* entitles it to and announces its arrival.
//
// # It runs before `ready`, and it cannot refuse
//
// Since issue #216 this is on the near side of the handshake response, so nothing here may invent a
// new way to be refused: the room joins cannot fail, a FindUserDisplayName error falls back to the
// user id, and announceMachineOnline logs and announces nothing when the identity row will not read.
// What *did* move ahead of `ready` is the store reads -- and, on a clustered deployment,
// presence.AddOnline's Redis round trip -- so a database that has stopped answering now delays
// `ready` where it used to delay an invisible attach. That lands on the client's own connect
// deadline, which retries, and it is the same class of exposure readVisibility already had on this
// path. No separate attach budget is imposed, deliberately: cutting attach short would turn a hang
// into a `registry.machine.online` nobody ever receives, which is the failure this ordering exists
// to remove.
//
// Two consequences of that state are worth naming rather than discovering. The handshake deadline can
// no longer fire -- `settled` was claimed before this ran, which is what stops a 4408 landing on an
// admitted connection -- so nothing server-side bounds it; the bound is the client's own connect
// deadline. And this connection is now in its rooms while it waits, so a flood addressed at it can
// fill its outbound queue and abort it before `ready` is written. That is the ordinary
// slow-consumer policy (Conn.send) reached in an unusual place, and its outcome is the same: the
// socket goes away and the client redials.
//
// # The second return is the arrival announcement, for the caller to run after `ready`
//
// Non-nil for a user principal only, and it carries *just the broadcast*: the presence count is
// incremented here, inside the announce stripe, because the increment and the decision to announce
// must not be separable -- see Server.serve for why deferring only the send is safe, and the repo
// owner's decision on issue #216 for why a user's own `registry.user.online` is held back at all.
// A machine returns nil: `registry.machine.online` is addressed at the machine's audience and never
// at `uplink:<id>`, so no uplink observes its own arrival event and there is no ordering to preserve.
func (s *Server) attach(ctx context.Context, conn *Conn, visibility Visibility) (*connState, func()) {
	if conn.principal.IsUser() {
		userID := conn.principal.ID
		// Derived in the handshake, joined synchronously here: from this line on, this connection
		// is in exactly the rooms its workspace memberships and explicit shares entitle it to, and
		// in no room that grants sight of anything else.
		//
		// Not kept afterwards. The set is true at this instant and stops being true the moment a
		// membership changes, so the *hub* is the only place a connection's current visibility
		// lives -- visibility.go corrects it there, and detach reads it back from there.
		for _, room := range visibilityRooms(visibility) {
			s.hub.join(conn, room)
		}
		state := &userState{displayName: userID, joined: map[string]string{}}
		// Published for the attachment re-check, which runs on another goroutine and has only the
		// Conn. Stored before any `session.join` can run: those arrive on the read loop, after
		// attach has returned.
		conn.viewer.Store(state)
		// One read for both fields; see FindUserIdentity for why this is not two. The fallback is
		// unchanged and still cannot refuse: a failure leaves the user id as the display name and
		// no picture, which is a roster entry that renders rather than a connect that fails.
		if identity, err := s.store.FindUserIdentity(ctx, userID); err == nil {
			if identity.DisplayName != "" {
				state.displayName = identity.DisplayName
			}
			state.avatarVersion = identity.AvatarVersion
		}
		var arrival func()
		s.announce(userID, func() {
			if s.presence.AddOnline(userID) {
				arrival = func() {
					s.broadcast(userPresenceRooms(userID, visibility.WorkspaceIDs),
						registryUserPresence{Type: "registry.user.online", UserID: userID})
				}
			}
		})
		return &connState{user: state}, arrival
	}

	machineID := conn.principal.ID
	s.announce(machineID, func() {
		if s.machines.connect(machineID) {
			// Announced before any `uplink.hello`, exactly as `connectMachine` does: a machine is
			// online because its uplink is up, not because it has got around to describing itself.
			// The hello announces it again with the advertisement attached.
			s.announceMachineOnline(ctx, machineID)
		}
	})
	return &connState{machine: &machineState{}}, nil
}

// detach is the teardown half of attach. Runs on the read loop's goroutine.
func (s *Server) detach(ctx context.Context, conn *Conn, state *connState) {
	// Out of every room *first*, so this connection is not one of the recipients of the presence
	// update its own departure produces. socket.io clears a socket's rooms before its `disconnect`
	// handler runs, so this is the ordering the other implementation has. Idempotent, which is why
	// the read loop's own deferred remove can still run after it.
	//
	// The workspaces this connection held come back out of the same call, in one lock acquisition.
	// Not the set captured at the handshake: since the visibility watcher re-derives rooms on a live
	// socket, the two can differ, and announcing `registry.user.offline` to a workspace this user
	// was removed from would leak a presence transition through the very room the sweep spent two
	// queries taking away. Not a separate read either -- read-then-remove would leave a window for
	// the sweep to land between them, which is the same leak in miniature.
	heldWorkspaces := s.hub.removeAndReport(conn, workspaceRoomPrefix)

	if state.user != nil {
		userID := conn.principal.ID
		for sessionID, machineID := range state.user.takeJoined() {
			s.retireRelayViewer(sessionID, userID, machineID)
		}
		s.announce(userID, func() {
			if s.presence.RemoveOnline(userID) {
				// The rooms this connection was actually in, snapshotted above -- not a fresh
				// query. `live-core.ts` re-reads at this point; a read here would be a third
				// answer, taken later than either the `online` announcement or the last sweep, and
				// it would fail exactly when the database is unreachable, which is when a teardown
				// most needs to finish.
				s.broadcast(userPresenceRooms(userID, heldWorkspaces),
					registryUserPresence{Type: "registry.user.offline", UserID: userID})
			}
		})
		return
	}

	machineID := conn.principal.ID
	s.announce(machineID, func() {
		last, sessions := s.machines.disconnect(machineID)
		if !last {
			return
		}
		for _, sessionID := range sessions {
			s.presence.SetLocalViewers(sessionID, nil)
			s.emitPresence(sessionID, machineID)
		}
		s.broadcastForMachine(ctx, machineID, registryMachineOffline{
			Type: "registry.machine.offline", MachineID: machineID,
		})
	})
}

// admission is what a successful handshake produces: who the peer is, what it may see, and the
// `ready` bytes the *caller* writes once the connection is operational.
//
// The encoded response travels rather than being sent here, and that is the whole of issue #216's
// fix at this seam: `ready` has to be the last thing the admission path does, after the principal
// room, the revocation re-check and attach -- so it cannot be written by the function that decides
// the admission. Encoded here anyway, because this is where the correlation id to echo lives.
type admission struct {
	principal  auth.Principal
	visibility Visibility
	// ready is the encoded `ready` envelope, and it is also what dropIfRevoked writes when it
	// refuses a latecomer: a `revoked` with no `ready` in front of it would be a new wire shape.
	ready []byte
}

// handshake reads the first message and authenticates it (§3).
//
// # Pipelining is served by not reading, which is a divergence worth naming
//
// §3 allows a client to send `hello` and its first `room` in the same tick, and says the relay
// queues up to 64 KiB of that and closes 4400 beyond it. This implementation authenticates
// *synchronously* in the read loop, so there is no queue: anything the client pipelined stays
// in the socket receive buffer and is read, in order, the moment the handshake completes. The
// promise §3 actually makes to a client -- pipelined messages are processed in order after
// `ready` -- holds. The 64 KiB bound is unobservable here, and a client that exceeded it is
// served rather than closed. Recorded in the findings note as a place the document specifies
// an artifact of one implementation's event loop as if it were wire behaviour.
// # Visibility is read here, in the handshake, and a failure refuses the connection
//
// The rooms a user socket joins have to be joined *synchronously* with its admission. Two store
// reads after the connection is established would leave a window in which a registry event is lost
// for good: the client's REST snapshot has already been taken, and the event that would have
// updated it was addressed to a room nobody had joined yet.
//
// A read failure therefore refuses the connection, with the same 4401 every other handshake failure
// gets. That is the right end of the trade: the client's reconnect loop recovers, whereas admitting
// a connection with empty visibility would produce a permanently registry-blind connection that
// looks exactly like an idle deployment.
func (s *Server) handshake(ctx context.Context, conn *Conn, settled *atomic.Bool) (admission, bool) {
	messageType, raw, err := conn.ws.Read(ctx)
	if err != nil {
		// The peer went away, or the handshake timer closed the socket under us. Either way
		// the close code is already decided. A peer that closed before saying hello is recorded
		// as such for the close line, rather than as the relay's 1002.
		conn.notePeerClose(err)
		conn.closeWith(CloseProtocol, "no hello")
		return admission{}, false
	}
	if messageType != websocket.MessageText {
		conn.closeWith(CloseProtocol, "binary frames are not supported")
		return admission{}, false
	}
	envelope, err := DecodeEnvelope(raw)
	if err != nil || envelope.Type != "hello" {
		conn.closeWith(CloseProtocol, "expected hello")
		return admission{}, false
	}
	hello, ok := DecodeHello(envelope.Data)
	if !ok {
		conn.closeWith(CloseUnauthorized, "unauthorized")
		return admission{}, false
	}

	principal, err := s.verifier.Verify(ctx, hello.Token)
	if err != nil {
		// One verdict, whatever the rule was: §3 says a refusal says nothing beyond the code.
		// The reason goes to the log, where an operator can see it and a peer cannot.
		s.log.Info("relay: handshake refused", "connection", conn.id, "request_id", conn.requestID, "error", err)
		observe.AuthFailures.Inc("ws")
		conn.closeWith(CloseUnauthorized, "unauthorized")
		return admission{}, false
	}
	if principal.Kind != tokens.KindUser && principal.Kind != tokens.KindMachine {
		// Unreachable through auth.Verifier, which refuses any other kind. Kept because
		// everything below branches on the kind, and "some third kind reaches a handler" is
		// the failure this file must not have.
		conn.closeWith(CloseUnauthorized, "unauthorized")
		return admission{}, false
	}

	// The possession proof, before anything this connection could be seen through (issue #153).
	// pop.go carries the placement argument in full; the one line worth having here is that a
	// peer which cannot prove possession is not the machine, so it must never reach the principal
	// room, `dropIfRevoked` or `attach` -- and that this runs while the handshake deadline is
	// still armed, so it needs no timeout of its own.
	if principal.Kind == tokens.KindMachine && !s.proveMachineKey(ctx, conn, principal, envelope.ID) {
		return admission{}, false
	}

	// A machine principal has no registry visibility of its own: it hears about itself through
	// `uplink:<id>`, and nothing addresses a `ws:` or `share:` room at it.
	var visibility Visibility
	if principal.Kind == tokens.KindUser {
		visibility, err = readVisibility(ctx, s.store, principal.ID)
		if err != nil {
			s.log.Warn("relay: refusing a handshake whose visibility could not be read; a "+
				"connection admitted without it would be registry-blind for its whole life",
				"connection", conn.id, "principal", principal.ID, "error", err)
			conn.closeWith(CloseUnauthorized, "unauthorized")
			return admission{}, false
		}
	}

	// The deadline's other half. Claiming `settled` here means the timer can no longer fire;
	// losing it means the timer already closed this connection, so `ready` must not be written
	// and the caller must not treat the principal as admitted.
	if !settled.CompareAndSwap(false, true) {
		return admission{}, false
	}
	// Encoded, not sent. The caller writes it after the principal room, the revocation re-check and
	// attach, so that `ready` means attached (§3, issue #216). Claiming `settled` still happens here
	// and still means the deadline can no longer fire -- the timer's contract is "either 4408 or an
	// admitted connection", and an admitted connection whose `ready` is a few store reads away must
	// not be torn down with 4408 in the meantime.
	return admission{
		principal:  principal,
		visibility: visibility,
		ready: mustEncode(Envelope{
			Type: "ready",
			ID:   envelope.ID,
			Data: readyData(principal),
		}),
	}, true
}

// dispatch routes one decoded envelope by `type` (§4).
//
// An unknown type is ignored and never refused: the protocol grows additively (architecture
// §2.2), and a client speaking a newer relay's vocabulary must not be disconnected for it. A
// repeated `hello` lands here too -- identity is fixed at the handshake (§3).
func (s *Server) dispatch(ctx context.Context, conn *Conn, state *connState, envelope Envelope) {
	isUser := conn.principal.IsUser()
	switch envelope.Type {
	case "room":
		if !isUser {
			// §5's one deliberate divergence from socket.io, and it is in the document: a
			// machine principal gets `{"ok":false}` here, where socket.io registers no `room`
			// listener at all and leaves the client's callback pending forever.
			s.ackIfCorrelated(conn, envelope, false)
			return
		}
		request, reqErr := DecodeRoomRequest(envelope.Data)
		granted := reqErr == nil && s.onRoomRequest(ctx, conn, state.user, request)
		s.logRoomRequest(conn, request, reqErr, granted)
		s.ackIfCorrelated(conn, envelope, granted)
	case "frame":
		if isUser {
			s.onUserFrameValidated(conn, envelope.Data, true)
			return
		}
		s.onMachineFrameValidated(ctx, conn, state, envelope.Data, true)
	case "signal":
		if isUser {
			s.onUserSignal(conn, envelope.Data)
			return
		}
		s.onMachineSignal(ctx, conn, state, envelope.Data)
	case "uplink":
		// A user principal sending `uplink` is ignored, not refused: socket.io registers no
		// `uplink` listener on a user socket, so the message reaches nothing there either.
		if isUser {
			return
		}
		s.onUplink(ctx, conn, state.machine, envelope.Data)
	default:
	}
}

// ackIfCorrelated answers a `room` request that carried a correlation id (§5).
//
// A request with no id is processed and not answered, matching socket.io, where the ack
// callback is optional and a client that passes none never learns the verdict.
// An id that is present and *empty* is still an id: the other implementation admits `""` and
// acks it, so a client correlating on it is answered there and must be answered here.
func (s *Server) ackIfCorrelated(conn *Conn, envelope Envelope, ok bool) {
	if envelope.ID == nil {
		return
	}
	conn.send(ack(envelope.ID, ok))
}

// onRoom authorizes and applies a room request (§4.1).
//
// Every denial is `false` and they are indistinguishable: a machine that does not exist and a
// machine this user may not see produce the same answer, which is the uniform deny the
// TypeScript relay gives and the reason a client cannot probe for machine ids here.
func (s *Server) onRoom(ctx context.Context, conn *Conn, state *userState, data []byte) bool {
	request, err := DecodeRoomRequest(data)
	if err != nil {
		// Includes a `type` this relay does not serve. Fail closed: a room request naming a
		// scope that is out of scope is denied, not silently accepted.
		return false
	}
	return s.onRoomRequest(ctx, conn, state, request)
}

func (s *Server) onRoomRequest(ctx context.Context, conn *Conn, state *userState, request RoomRequest) bool {
	userID := conn.principal.ID

	if request.Type == RoomSessionLeave {
		// Always succeeds, and needs no authorization: leaving a room you are not in is a
		// no-op, and leaving one you are in is your right.
		s.hub.leave(conn, "session:"+request.SessionID)
		state.joinedMu.Lock()
		machineID, held := state.joined[request.SessionID]
		delete(state.joined, request.SessionID)
		state.joinedMu.Unlock()
		if held {
			s.retireRelayViewer(request.SessionID, userID, machineID)
		}
		return true
	}

	// Taken before any of the reads below, so the attachment is stamped with when its verdict was
	// formed rather than when it was applied. See Hub.leaveAttachment. The user's epoch is read at
	// the same point for the race that stamp cannot close; see joinUnlessNarrowed.
	ticket := s.hub.ticket()
	epoch := s.routeEpochs.load(userID)

	// The machine the request is about. For a session join that is the session's machine, so a
	// session id that names no session denies -- with the same `false` as a session on a
	// machine this user cannot see.
	machineID := request.MachineID
	if request.Type == RoomSessionJoin {
		session, err := s.store.FindSession(ctx, request.SessionID)
		if err != nil {
			s.logStoreError(err, "find session", conn)
			return false
		}
		machineID = session.MachineID
	}

	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.logStoreError(err, "find machine", conn)
		return false
	}

	// The scope carries the *found* machine's id, not the requested one, exactly as
	// `live-core.ts` passes `machine?.id`. Identical when the row exists, and the difference
	// only shows up on a path that has already denied.
	scope := RoleScope{MachineID: machine.ID}
	if request.Type == RoomSessionJoin {
		scope.SessionID = request.SessionID
	}
	role, err := EffectiveRole(ctx, s.store, userID, scope)
	if err != nil {
		s.logStoreError(err, "resolve the effective role", conn)
		return false
	}
	if !CanRead(role) {
		return false
	}

	if request.Type == RoomMachineJoin {
		return s.joinUnlessNarrowed(conn, "machine:"+machine.ID, machine.ID, ticket, epoch)
	}
	if !s.joinUnlessNarrowed(conn, "session:"+request.SessionID, machine.ID, ticket, epoch) {
		return false
	}

	// Idempotent per (connection, session). AddRelayViewer counts, and the teardown decrements
	// once per entry in `joined` -- a map -- so a retried join, which is the ordinary case for an
	// attach retry loop, would otherwise inflate the count past what any departure could undo. The
	// TypeScript relay ghosted the viewer forever when this guard was missing.
	//
	// A held entry naming a *different* machine is a session id that was removed and claimed again
	// since this connection joined it. That old attachment is retired first, so the departure is
	// told to the machine the viewer was attached to and the new one hears of the arrival.
	// One critical section for the room check, the entry and the roster (issue #870). The attachment
	// re-check can evict this room from another goroutine at any point after the join above; doing
	// the bookkeeping under joinedMu -- which evictViewer also takes -- means an eviction either
	// lands before this section, and then the room is gone and the join answers `false`, or after
	// it, and then it finds the entry and the roster row this section wrote and retires both. A
	// roster row added after an eviction had run would otherwise be a ghost nothing retires until
	// the socket goes away.
	state.joinedMu.Lock()
	if !s.hub.in(conn, "session:"+request.SessionID) {
		state.joinedMu.Unlock()
		return false
	}
	if previous, held := state.joined[request.SessionID]; held && previous != machine.ID {
		delete(state.joined, request.SessionID)
		s.retireRelayViewer(request.SessionID, userID, previous)
	}
	if _, already := state.joined[request.SessionID]; !already {
		state.joined[request.SessionID] = machine.ID
		s.presence.AddRelayViewer(request.SessionID, PresenceViewer{
			UserID: userID, Name: state.displayName,
			// Only the relay stamps this. A daemon's own viewers are self-declared and have no
			// account to hang a picture off, so `avatar` is absent on every row a daemon sends and
			// present on every row added here for somebody who has set one.
			Avatar: optionalAvatar(state.avatarVersion),
		})
	}
	state.joinedMu.Unlock()
	// Emitted either way: a retried join still wants to be told who is watching.
	s.emitPresence(request.SessionID, machine.ID)
	return true
}

// joinUnlessNarrowed joins an attachment room, then undoes the join if the user's entitlement may
// have narrowed while it was being authorized.
//
// The re-check (recheckAttachments) judges the rooms a connection holds when it snapshots them, so a
// join that read the store before a revocation committed and is applied after the re-check's
// snapshot is judged by nobody until the next sweep. Every narrowing bumps the user's epoch after it
// is committed, so a join that sees the epoch move across its own reads cannot tell whether its
// verdict is stale -- and answers `false`, which the client's attach retry turns into a fresh read.
func (s *Server) joinUnlessNarrowed(conn *Conn, room, machineID string, ticket, epoch uint64) bool {
	s.hub.joinAttachment(conn, room, machineID, ticket)
	if s.routeEpochs.load(conn.principal.ID) != epoch {
		s.hub.leaveAttachment(conn, room, machineID, ticket+1)
		return false
	}
	return true
}

// onUserFrame forwards a client's frame to the machine's uplink (§4.1).
func (s *Server) onUserFrame(conn *Conn, data []byte) {
	s.onUserFrameValidated(conn, data, false)
}

func (s *Server) onUserFrameValidated(conn *Conn, data []byte, prevalidated bool) {
	frame, err := decodeWireFrame(data, prevalidated)
	if err != nil {
		return // dropped in silence, exactly as a failed `safeParse` is
	}
	// `attachedTo` answers both halves at once: does this connection hold the room the frame's
	// scope names, and -- for a session scope -- was that room joined against the machine the frame
	// now claims? Both matter because the *destination* is the machine: `session.join` resolved the
	// session's own machine and joined on that verdict, so a frame naming a different machine would
	// reach an uplink whose authorization was never asked for. The address below is the machine the
	// join recorded, which after this check is also the one the payload names.
	machineID, ok := s.hub.attachedTo(conn, frame.Room(frame.MachineID))
	if !ok || machineID != frame.MachineID {
		// Dropped rather than re-addressed: a frame whose two ids disagree is malformed or hostile,
		// and delivering it to the session's own machine would forward a payload that names a
		// different one.
		return // not authorized for this scope
	}
	// senderUserId is relay-verified and always overwritten; targetUserId is daemon-only and
	// is stripped. Neither is trusted from a client -- which is the whole of 3R's sender
	// identity, and is why these two lines are the ones the conformance suite asserts on.
	frame.SenderUserID = pointer(conn.principal.ID)
	frame.TargetUserID = nil
	s.fanout(frame.encodeEvent(), "uplink:"+machineID)
}

// onUserSignal forwards a client's signal to the machine's uplink, under the same
// authorization a machine-scoped frame gets.
//
// A signal has no session scope, so the address and the authorization are the same machine and
// `attachedTo` is a membership read with a tidier return value.
func (s *Server) onUserSignal(conn *Conn, data []byte) {
	signal, err := DecodeSignal(data)
	if err != nil {
		return
	}
	machineID, ok := s.hub.attachedTo(conn, "machine:"+signal.MachineID)
	if !ok {
		return
	}
	signal.SenderUserID = pointer(conn.principal.ID)
	signal.TargetUserID = nil
	s.fanout(event("signal", signal), "uplink:"+machineID)
}

// onMachineFrame forwards a machine's frame to the room it addresses, or to one user (§4.2).
//
// A frame whose `machineId` is not this machine's own is dropped. That check is what stops an
// enrolled machine from injecting traffic into another machine's rooms, and it is the reason
// the room name below is built from the *authenticated* id rather than from the payload.
//
// # Two more rules, because that one is not enough on its own
//
// Declaring yourself the owner of a frame says nothing about what the frame may *name*, and both
// values it can name are chosen by the sender:
//
//   - **A session scope names a session**, and `frame.Room` builds `session:<id>` from the payload.
//     A machine may never address a session whose row names *another* machine
//     (sessionVerdictFor).
//   - **A target names a user**, and `fanoutTargeted` addresses `user:<id>` -- a room every user
//     socket joins at the handshake, so it bypasses the room lattice entirely. A recipient who
//     cannot read this machine is not a recipient (machineMayReach).
//
// Both are answered from a per-connection cache; routeauth.go says why that is sound and what each
// verdict is worth.
//
// # A session with no row at all
//
// Is not refused. The daemon sends exactly that for its refusals -- "unknown session" is a
// session-scoped reply naming whatever id the client asked about, addressed to the asker -- and
// dropping it would turn a refusal into a client that waits out its deadline. Nothing is exposed by
// allowing it: an id with no row has no owner to protect, a targeted recipient must still be able to
// read this machine, and a broadcast into the room reaches only viewers who joined it against this
// same machine (fanoutToSession) -- which, for a session with no row, is nobody but this machine's
// own former audience.
func (s *Server) onMachineFrame(ctx context.Context, conn *Conn, state *connState, data []byte) {
	s.onMachineFrameValidated(ctx, conn, state, data, false)
}

func (s *Server) onMachineFrameValidated(ctx context.Context, conn *Conn, state *connState, data []byte, prevalidated bool) {
	frame, err := decodeWireFrame(data, prevalidated)
	if err != nil || frame.MachineID != conn.principal.ID {
		return
	}
	// A session-scoped frame is checked whether or not it is targeted: the client routes it by its
	// session id, so a targeted one naming a foreign session is the same injection with one reader.
	if frame.Scope == ScopeSession {
		switch s.sessionVerdictFor(ctx, conn, state.machine, *frame.SessionID) {
		case sessionOwned, sessionAbsent:
		default:
			return // another machine's session, or a verdict that could not be formed
		}
	}
	if frame.TargetUserID != nil && *frame.TargetUserID != "" {
		if !s.machineMayReach(ctx, conn, state.machine, *frame.TargetUserID) {
			return
		}
		// Targeted, so a delivery that reaches nobody is counted: see fanoutTargeted.
		s.fanoutTargeted(frame.encodeEvent(), "user:"+*frame.TargetUserID, "frame")
		return
	}
	if frame.Scope == ScopeSession {
		s.fanoutToSession(frame.encodeEvent(), *frame.SessionID, conn.principal.ID)
		return
	}
	s.fanout(frame.encodeEvent(), frame.Room(conn.principal.ID))
}

// onMachineSignal returns a machine's answer to the addressed user alone (§4.2).
//
// Without a `targetUserId` it is dropped: machine signaling always replies to a specific
// offerer, and a signal broadcast to a room would hand one peer's SDP to another. With one, the
// recipient must be able to read this machine, for onMachineFrame's reason and through its cache.
func (s *Server) onMachineSignal(ctx context.Context, conn *Conn, state *connState, data []byte) {
	signal, err := DecodeSignal(data)
	if err != nil || signal.MachineID != conn.principal.ID {
		return
	}
	if signal.TargetUserID == nil || *signal.TargetUserID == "" {
		return
	}
	if !s.machineMayReach(ctx, conn, state.machine, *signal.TargetUserID) {
		return
	}
	s.fanoutTargeted(event("signal", signal), "user:"+*signal.TargetUserID, "signal")
}

// logStoreError records the difference the wire cannot carry.
//
// A missing row and an unreachable database are one verdict to the client (§4.1's uniform
// deny) and must not be one line in the log: the first is a client asking about something that
// is not there, the second is an outage. ErrNotFound is therefore dropped at debug and
// everything else is a warning.
func (s *Server) logStoreError(err error, what string, conn *Conn) {
	if errors.Is(err, ErrNotFound) {
		s.log.Debug("relay: denying a room request", "reason", what, "connection", conn.id)
		return
	}
	s.log.Warn("relay: a store read failed, denying the request",
		"operation", what, "connection", conn.id, "error", err)
}

// dropIfRevoked closes a just-joined connection that a revocation already passed over, and
// reports whether it did.
//
// The second half of the publish-then-re-check pair described on RevocationWatcher. It is a map
// lookup, not a database read: the authoritative floor was already read by the verifier, and what
// this closes is the window between that read and the join.
//
// # It writes `ready` itself, and that is load-bearing
//
// It runs *before* `ready` now (issue #216 moved the join ahead of the response), so the encoded
// response is passed in and written here, ahead of `revoked` and the close. On **this** path the
// wire shape is therefore unchanged: the client receives `ready`, then `revoked`, then the close --
// a connection that was admitted and immediately revoked, which is an accurate account of what
// happened and one every client already handles, since a bump one millisecond later produces the
// same three messages. Every existing revocation test passes unmodified because of it.
//
// It is written here rather than left to the caller because a `revoked` with **no** `ready` in front
// of it is a shape whose danger is invisible: `CloseRevoked` is 1000, indistinguishable from an
// ordinary hang-up, so a client that classifies a close by its code alone reads a refused token as a
// blip and reconnects against it forever.
//
// What this does *not* do is make that shape impossible, and the difference is worth being exact
// about. Between the join above and this check, a concurrent revocation sweep or the writer-lease
// fence can win `claimTerminal` first, or close the connection while attach is still running -- and
// then the terminal event goes out with no `ready` before it, because there is no longer a moment at
// which this goroutine could have written one. That is a genuinely new interleaving, it is why doc §3
// says a client must process what it reads before `ready`, and it is what
// `cadre-relay-client`'s handshake loop was taught to classify by the event rather than by the close
// code. Reordered to make it impossible, the fix would have to hold `ready` until after attach *and*
// write it before the join, which is a contradiction.
func (s *Server) dropIfRevoked(conn *Conn, room string, ready []byte) bool {
	watcher := s.revocations.Load()
	if watcher == nil {
		return false
	}
	notice, ok := watcher.notice(room)
	if !ok {
		return false
	}
	if clearsFloor(conn.principal, lifecycle.Kind(notice.PrincipalKind), notice.Epoch) {
		return false
	}
	// Losing the claim means a sweep is already dropping this connection, so the terminal event
	// is on its way and this goroutine's job is only to stop serving it.
	if conn.claimTerminal() {
		conn.send(ready)
		conn.send(event("revoked", notice))
		conn.closeWith(CloseRevoked, "revoked")
	}
	s.log.Info("relay: dropped a connection that authenticated into a revocation",
		"connection", conn.id, "principal", conn.principal.ID, "epoch", notice.Epoch)
	return true
}

// readyData is the `ready` payload: the principal the relay authenticated (§3).
//
// `aze` is deliberately absent. The claim is the relay's business, not the client's, and a
// client that learned its own epoch would have one more thing to get wrong on reconnect.
func readyData(principal auth.Principal) []byte {
	type wirePrincipal struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	}
	payload, err := json.Marshal(struct {
		Principal wirePrincipal `json:"principal"`
	}{Principal: wirePrincipal{Kind: string(principal.Kind), ID: principal.ID}})
	if err != nil {
		return nil
	}
	return payload
}

// teardownBudget bounds the store reads a disconnect makes.
//
// A disconnect's work -- announcing a machine offline, retiring viewers -- must finish or fail
// quickly: it runs on the read loop's goroutine, and a teardown blocked on an unreachable database
// is a goroutine and a set of room memberships that outlive the socket. Generous compared with a
// primary-key read and short compared with any shutdown grace period.
const teardownBudget = 5 * time.Second

// logRoom records one room request's outcome. Every denial is one `false` on the wire (§4.1's
// uniform deny), so this line is the only place an operator can see *that* a user asked for a
// session and was refused. The machine is hashed like any principal id: a machine id is a
// principal id.
func (s *Server) logRoomRequest(conn *Conn, request RoomRequest, err error, granted bool) {
	kind := "invalid"
	if err == nil {
		kind = string(request.Type)
	}
	outcome := "denied"
	if granted {
		outcome = "granted"
	}
	metricRoomRequests.Inc(kind, outcome)
	attrs := []any{"connection", conn.id, "request_id", conn.requestID, "type", kind, "outcome", outcome}
	if err == nil && request.MachineID != "" {
		attrs = append(attrs, "machine", observe.HashID(request.MachineID))
	}
	if err == nil && request.SessionID != "" {
		attrs = append(attrs, "session", request.SessionID)
	}
	s.log.Info("relay: room request", attrs...)
}

// logClosed is a socket's last line: who, for how long, how it ended, and how much it carried.
func (s *Server) logClosed(conn *Conn) {
	code, reason := conn.closeCause()
	label := fmt.Sprintf("%d", code)
	peer := conn.peerClose.Load()
	if peer != 0 {
		// The peer closed first; our close afterwards is only the handshake's reply. The label is
		// bounded for the metric; the raw code still goes on the log line below.
		label = peerCloseLabel(int(peer))
		reason = "peer closed"
	} else if code == -1 {
		label = "abort"
	}
	metricCloses.Inc(label)
	attrs := []any{
		"connection", conn.id, "request_id", conn.requestID,
		"close", label, "reason", reason,
		"messages_in", conn.messagesIn.Load(), "bytes_in", conn.bytesIn.Load(),
		"messages_out", conn.messagesOut.Load(), "bytes_out", conn.bytesOut.Load(),
	}
	if peer != 0 {
		attrs = append(attrs, "peer_code", peer)
	}
	if !conn.openedAt.IsZero() {
		attrs = append(attrs, "duration_s", time.Since(conn.openedAt).Seconds())
	}
	if conn.principal.Kind != "" {
		attrs = append(attrs, "principal_kind", string(conn.principal.Kind), "principal", observe.HashID(conn.principal.ID))
	}
	s.log.Info("relay: connection closed", attrs...)
}

// peerCloseLabel bounds the peer's close code for a metric label and a log attribute. The code is
// the peer's choice -- an unauthenticated socket can send any of 3000-4999 -- and every distinct
// label value is a series that is never deleted, so an anonymous caller could otherwise mint
// thousands of them. Found by an independent review.
func peerCloseLabel(code int) string {
	switch code {
	case 1000, 1001, 1002, 1003, 1005, 1006, 1007, 1008, 1009, 1010, 1011,
		CloseProtocol, CloseUnauthorized, CloseProofFailed, CloseHandshakeTimeout:
		return fmt.Sprintf("peer_%d", code)
	}
	return "peer_other"
}
